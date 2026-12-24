/**
 * desktop/ggai-works.js —— 「视频创作 · 我的作品」读取与下载入库
 *
 * 背景：作品发布编辑页的「作品素材」要自动收录用户在AI平台「视频创作」里已经生成的视频，
 * 勾选后自动下载到本机作品库目录，再交给发布页原生素材列表（mediaList）使用。
 *
 * 数据来源（AI平台 前端同款接口，见 ggai.quantv.com 前端包）：
 *  - 列表：GET  https://ggai.quantv.com/models-api/gen/tasks?mediaType=video&status=completed&cursor=…
 *          响应 { items, hasMore, dayTotals }；item.results 是 JSON 字符串，里面递归藏着成片 URL。
 *  - 下载：POST https://ggai.quantv.com/models-api/downloads/tickets { url, filename } → { url, filename }
 *          拿不到凭据时退回 GET /models-api/gen/download-asset?taskId=…&index=0 或直连成片 URL。
 *  - 鉴权：Authorization: Bearer <token>；token 在AI平台 内嵌帧的 localStorage.token / refreshToken，
 *          401 时用 POST /models-api/auth/refresh { refreshToken } 换新并写回帧里。
 *
 * 纪律：只读作品列表、只下载用户自己勾选的作品到本机；不删除云端作品、不代替登录。
 * 作品在云端只保留 7 天，下载到本机后长期可用（目录：<DATA_DIR>/work_publish_library）。
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ORIGIN = "https://ggai.quantv.com";
const API = ORIGIN + "/models-api";
const GGAI_FRAME_RE = /^https?:\/\/([a-z0-9-]+\.)?ggai\.quantv\.com\//i;
const VIDEO_RE = /\.(mp4|webm|mov|m4v)(\?|#|$)/i;
const MAX_VIDEO_BYTES = 16 * 1024 * 1024 * 1024;
const READ_TOKEN_JS =
  '(function(){try{return JSON.stringify({token:localStorage.getItem("token")||"",refreshToken:localStorage.getItem("refreshToken")||""});}catch(e){return "";}})()';

let memAuth = null; // 最近一次使用的 { token, refreshToken, at }
let uiBase = "";    // 本机界面地址（http://127.0.0.1:8899/ui/），用于在隐藏窗口里复现「同站点下嵌 ggai」的登录分区

function configure(opts) {
  if (opts && opts.uiBase) uiBase = String(opts.uiBase || "");
}

/* ------------------------------ 自建平台作品（AI 创作平台 /api/platform/works） ------------------------------ */
/* 2026-12-24 改造后「视频创作」已是自建平台门户（iframe ./platform/index.html，同源 localStorage 存 platform_token_v1），
   不再依赖 ggai.quantv.com 的 localStorage.token；作品发布页的「视频创作 · 我的作品」改为直接读平台作品接口。 */
function platformOrigin() {
  try { if (uiBase) return new URL(uiBase).origin; } catch (e) { /* ignore */ }
  return "http://127.0.0.1:8899";
}

function isPlatformWorkUrl(url) {
  return /\/api\/platform\/works\/[^/]+\/file\/\d+/i.test(String(url || ""));
}

/* 取平台令牌与机器码：优先用渲染进程传来的 payload，其次从主窗口 localStorage 读取 */
async function platformAuth(win, payload) {
  const p = payload || {};
  let token = String(p.platformToken || p.token || "").trim();
  let machine = String(p.machineCode || p.machine || "").trim();
  if ((!token || !machine) && win && !win.isDestroyed()) {
    try {
      const raw = await win.webContents.executeJavaScript(
        '(function(){try{return JSON.stringify({token:localStorage.getItem("platform_token_v1")||"",machine:(window.__desktopShell&&window.__desktopShell.machineCode)||(window.__platformMachine&&window.__platformMachine())||""});}catch(e){return "";}})()',
        true
      );
      const j = JSON.parse(raw || "{}");
      if (!token) token = String(j.token || "").trim();
      if (!machine) machine = String(j.machine || "").trim();
    } catch (e) { /* ignore */ }
  }
  return { token, machine };
}

function platformNeedLogin() {
  return { success: false, needLogin: true, error: "还没有登录 AI 创作平台，请先打开「视频创作」登录后再试" };
}

async function listPlatformWorks(win, payload) {
  const dir = libraryDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  const { token, machine } = await platformAuth(win, payload);
  if (!token) return platformNeedLogin();
  const base = platformOrigin();
  let res;
  try {
    res = await rawFetch(base + "/api/platform/works?limit=80", {
      method: "GET",
      headers: { Accept: "application/json", Authorization: "Bearer " + token, "X-Platform-Machine": machine },
    }, 20000);
  } catch (e) {
    return { success: false, error: "连接 AI 创作平台失败：" + String((e && e.message) || e).slice(0, 80) };
  }
  if (res.status === 401) return platformNeedLogin();
  if (!res.ok) return { success: false, error: "读取作品失败（HTTP " + res.status + "）" };
  let data = null;
  try { data = await res.json(); } catch (e) { return { success: false, error: "作品接口返回了无法解析的内容" }; }
  const rawItems = Array.isArray(data && data.items) ? data.items : [];
  const items = [];
  for (const w of rawItems) {
    if (!w || w.status !== "succeeded" || w.kind !== "video") continue; // 作品发布只收视频成片
    const f = (w.files || [])[0];
    if (!f || f.pending) continue;
    const filePath = String(f.url || ("/api/platform/works/" + encodeURIComponent(w.id) + "/file/0"));
    const item = {
      id: "pf_" + String(w.id || ""),
      platform: true,
      platformWorkId: String(w.id || ""),
      title: String(w.title || w.modelTitle || "视频作品").slice(0, 30),
      modelName: String(w.modelTitle || ""),
      source: "platform:" + String(w.module || ""),
      createdAt: String(w.createdAt || ""),
      completedAt: String(w.updatedAt || w.createdAt || ""),
      url: base + filePath + "?t=" + encodeURIComponent(token) + "&m=" + encodeURIComponent(machine),
      count: (w.files || []).length,
    };
    const dest = path.join(dir, fileNameFor(item));
    try {
      const st = fs.statSync(dest);
      if (st.size > 0) {
        item.downloaded = true;
        item.file = fileMeta(dest, item);
      }
    } catch (e) { /* 未下载 */ }
    items.push(item);
  }
  return { success: true, items, libraryDir: dir };
}


function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function libraryDir() {
  const base = process.env.DATA_DIR || path.join(require("electron").app.getPath("userData"), "data");
  return path.join(base, "work_publish_library");
}

function electron() { return require("electron"); }

async function rawFetch(url, opts, timeoutMs) {
  const { session, net } = electron();
  const ctl = new AbortController();
  const timer = setTimeout(() => { try { ctl.abort(); } catch (e) {} }, timeoutMs || 25000);
  try {
    const merged = Object.assign({}, opts || {}, { signal: ctl.signal });
    try {
      if (session && session.defaultSession && typeof session.defaultSession.fetch === "function") {
        return await session.defaultSession.fetch(url, merged);
      }
    } catch (e) { /* 退回 net.fetch */ }
    return await net.fetch(url, merged);
  } finally {
    clearTimeout(timer);
  }
}

function withAuth(opts, token) {
  const o = Object.assign({}, opts || {});
  const h = Object.assign({}, o.headers || {});
  if (token) h.Authorization = "Bearer " + token;
  o.headers = h;
  return o;
}

/* ------------------------------ 鉴权 ------------------------------ */

function listGgaiFrames(win) {
  if (!win || win.isDestroyed()) return [];
  let frames = [];
  try { frames = win.webContents.mainFrame.framesInSubtree || []; } catch (e) { return []; }
  return frames.filter((f) => {
    try { return GGAI_FRAME_RE.test(f.url || ""); } catch (e) { return false; }
  });
}

async function readFromFrames(win) {
  let best = null;
  for (const f of listGgaiFrames(win)) {
    try {
      const raw = await f.executeJavaScript(READ_TOKEN_JS, false);
      if (!raw) continue;
      const o = JSON.parse(raw);
      if (o && o.token) {
        best = { token: o.token, refreshToken: o.refreshToken || "" };
        if (o.refreshToken) return best;
      }
    } catch (e) { /* 帧正在导航，忽略 */ }
  }
  return best;
}

/** 没有AI平台 内嵌帧时，用同 session 的隐藏窗口打开本机宿主页（同站点下嵌 ggai iframe）。
 *  为什么不是直接开 ggai.quantv.com：Chromium 的第三方存储分区按「顶层站点 + 来源」分桶，
 *  用户在「视频创作」iframe 里登录拿到的 token 存在 http://127.0.0.1 这个顶层站点下的分区里，
 *  直接开 ggai 顶层页读到的是另一份（空的）localStorage，会误判成未登录。 */
async function readFromHiddenWindow() {
  const { BrowserWindow } = electron();
  const hostUrl = uiBase ? (uiBase.replace(/\/?$/, "/") + "ggai-auth-host.html") : "";
  const targets = hostUrl ? [hostUrl, ORIGIN + "/ai-video"] : [ORIGIN + "/ai-video"];
  for (const target of targets) {
    let w = null;
    try {
      w = new BrowserWindow({
        show: false,
        width: 1000,
        height: 720,
        backgroundColor: "#0b0e14",
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      try { w.webContents.setWindowOpenHandler(() => ({ action: "deny" })); } catch (e) {}
      const loaded = await new Promise((resolve) => {
        let done = false;
        const fin = (v) => { if (done) return; done = true; resolve(v); };
        w.webContents.once("did-finish-load", () => fin(true));
        w.webContents.once("did-fail-load", () => fin(false));
        setTimeout(() => fin(false), 15000);
        w.loadURL(target).catch(() => fin(false));
      });
      if (!loaded) { try { if (!w.isDestroyed()) w.destroy(); } catch (e) {} continue; }
      for (let i = 0; i < 10; i++) {
        await sleep(400);
        const auth = await readFromFrames(w);
        if (auth && auth.token) return auth;
      }
    } catch (e) {
      /* 换下一个目标再试 */
    } finally {
      try { if (w && !w.isDestroyed()) w.destroy(); } catch (e) {}
    }
  }
  return null;
}

async function getAuth(win) {
  const frames = listGgaiFrames(win);
  const fromFrames = await readFromFrames(win);
  if (fromFrames && fromFrames.token) {
    memAuth = Object.assign({ at: Date.now() }, fromFrames);
    return fromFrames;
  }
  if (memAuth && memAuth.token && Date.now() - memAuth.at < 30 * 60 * 1000) {
    return { token: memAuth.token, refreshToken: memAuth.refreshToken || "" };
  }
  /* 已经有AI平台 内嵌帧但帧里没有 token = 还没登录，不再白开隐藏窗口 */
  if (frames.length) return null;
  const hidden = await readFromHiddenWindow();
  if (hidden && hidden.token) {
    memAuth = Object.assign({ at: Date.now() }, hidden);
    return hidden;
  }
  return null;
}

async function writeAuthToFrames(win, auth) {
  if (!win || win.isDestroyed() || !auth) return;
  let frames = [];
  try { frames = win.webContents.mainFrame.framesInSubtree || []; } catch (e) { return; }
  const js = '(function(){try{' +
    'localStorage.setItem("token",' + JSON.stringify(String(auth.token || "")) + ');' +
    (auth.refreshToken ? 'localStorage.setItem("refreshToken",' + JSON.stringify(String(auth.refreshToken)) + ');' : '') +
    'return "ok";}catch(e){return "";}})()';
  for (const f of frames) {
    let u = "";
    try { u = f.url || ""; } catch (e) { continue; }
    if (!GGAI_FRAME_RE.test(u)) continue;
    try { await f.executeJavaScript(js, false); } catch (e) {}
  }
}

async function refreshAuth(win, auth) {
  if (!auth || !auth.refreshToken) return null;
  try {
    const res = await rawFetch(API + "/auth/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: auth.refreshToken }),
    }, 15000);
    if (!res.ok) return null;
    let j = null;
    try { j = await res.json(); } catch (e) { return null; }
    const d = (j && j.data) || j || {};
    const token = String(d.accessToken || d.token || "").trim();
    if (!token) return null;
    const next = { token, refreshToken: String(d.refreshToken || auth.refreshToken || "") };
    memAuth = Object.assign({ at: Date.now() }, next);
    writeAuthToFrames(win, next);
    return next;
  } catch (e) {
    return null;
  }
}

/** 带鉴权请求；401 自动刷新一次。返回 { res } 或 { needLogin, error }。 */
async function authedFetch(win, url, opts, timeoutMs) {
  let auth = await getAuth(win);
  if (!auth || !auth.token) {
    return { needLogin: true, error: "还没有登录AI平台，请先打开「视频创作」登录后再试" };
  }
  let res;
  try {
    res = await rawFetch(url, withAuth(opts, auth.token), timeoutMs);
  } catch (e) {
    return { error: "连接AI平台 失败：" + String((e && e.message) || e).slice(0, 80) };
  }
  if (res.status === 401) {
    const next = await refreshAuth(win, auth);
    if (next) {
      try {
        res = await rawFetch(url, withAuth(opts, next.token), timeoutMs);
      } catch (e) {
        return { error: "连接AI平台 失败：" + String((e && e.message) || e).slice(0, 80) };
      }
    }
  }
  if (res.status === 401 || res.status === 403) {
    return { needLogin: true, status: res.status, error: "AI平台 登录已过期，请到「视频创作」重新登录后再试" };
  }
  if (!res.ok) {
    let detail = "";
    try { const j = await res.json(); detail = (j && (j.message || j.error)) || ""; } catch (e) {}
    return { error: "AI平台 接口返回 " + res.status + (detail ? "：" + String(detail).slice(0, 80) : "") };
  }
  return { res };
}

/* ------------------------------ 解析作品 ------------------------------ */

function isHttp(s) { return typeof s === "string" && /^https?:\/\//i.test(s); }

function collectHttpStrings(value, out, depth) {
  if (value == null || (depth || 0) > 8) return out;
  if (typeof value === "string") {
    const s = value.trim();
    if (!s) return out;
    if (isHttp(s)) { out.push(s); return out; }
    if ((s.charAt(0) === "[" || s.charAt(0) === "{") && s.length < 2000000) {
      try { collectHttpStrings(JSON.parse(s), out, (depth || 0) + 1); } catch (e) {}
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectHttpStrings(v, out, (depth || 0) + 1);
    return out;
  }
  if (typeof value === "object") {
    for (const k of Object.keys(value)) collectHttpStrings(value[k], out, (depth || 0) + 1);
  }
  return out;
}

function extractUrls(results) {
  const all = collectHttpStrings(results, [], 0);
  const seen = new Set();
  const videos = [];
  for (const u of all) {
    if (seen.has(u)) continue;
    seen.add(u);
    if (VIDEO_RE.test(u.split("#")[0])) videos.push(u);
  }
  return videos;
}

function extractCover(results) {
  const all = collectHttpStrings(results, [], 0);
  for (const u of all) {
    if (/\.(jpg|jpeg|png|webp)(\?|#|$)/i.test(u.split("#")[0])) return u;
  }
  return "";
}

function extOf(url) {
  try {
    const p = new URL(url).pathname.toLowerCase();
    const m = /\.(mp4|webm|mov|m4v)$/.exec(p);
    if (m) return m[1];
  } catch (e) {}
  return "mp4";
}

function safeBase(s) {
  const v = String(s || "")
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 36);
  return v || "视频作品";
}

function shortId(id) {
  const v = String(id || "").replace(/[^\w]/g, "");
  if (v.length <= 6) return v || Date.now().toString(36).slice(-6);
  return v.slice(-6);
}

function fileNameFor(task) {
  const t = task || {};
  const ext = extOf(t.url || "");
  return safeBase(t.title || t.modelName || "视频作品") + "_" + shortId(t.id) + "." + ext;
}

function fileMeta(fullPath, task) {
  const st = fs.statSync(fullPath);
  let seconds = null;
  try {
    const ext = (path.extname(fullPath).slice(1) || "").toLowerCase();
    if (ext === "mp4" || ext === "mov" || ext === "m4v") {
      seconds = require("./cookie-session").mp4DurationSeconds(fullPath);
    }
  } catch (e) { seconds = null; }
  const base = path.basename(fullPath, path.extname(fullPath)).replace(/[^\w.-]/g, "_").slice(0, 32);
  return {
    id: "media_" + st.size + "_" + base,
    type: "video",
    filePath: fullPath,
    filePaths: [fullPath],
    fileName: path.basename(fullPath),
    sizeBytes: st.size,
    durationSeconds: seconds != null ? Math.round(seconds) : null,
    durationKnown: seconds != null,
    origin: "ggai_works",
    workId: String((task && task.id) || ""),
  };
}

function parseJsonSafe(v) {
  if (v && typeof v === "object") return v;
  if (typeof v !== "string" || !v.trim()) return null;
  try { return JSON.parse(v); } catch (e) { return null; }
}

function clipText(s, n) {
  s = String(s || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  return s.length > n ? s.slice(0, n) + "…" : s;
}

/** 源文件名里常带业务名（如「Ontology本体论-口播配音-教育培训版v2-马哥音色.mp3」），去掉哈希/占位名后当标题用 */
function prettyMediaName(url) {
  let base = "";
  try {
    const p = new URL(String(url)).pathname;
    base = decodeURIComponent(p.split("/").pop() || "");
  } catch (e) { return ""; }
  base = base.replace(/\.(mp4|mov|m4v|webm|mp3|wav|m4a|aac|ogg)(\?.*)?$/i, "").trim();
  if (!base) return "";
  if (/^(dh_|avatar|input|output|video|audio|temp|out|file|参考视频|样片|成品)[\w-]*$/i.test(base)) return "";
  if (/^\d{10,}$/.test(base)) return "";
  base = base.replace(/^(dh_(audio|avatar|video)_\d+_?)/i, "");
  base = base.replace(/^(img|vid|video|audio|out|output|result)[_-]\d{8,}[_-]?/i, "");
  base = base.replace(/[_-]?(口播配音|配音|音色)$/i, "");
  if (base.length < 4) return "";
  return clipText(base, 26);
}

function titleFor(r, params) {
  const modelName = String((r && r.modelName) || "").trim();
  const generic = !modelName || /^(digital ?human|video|untitled|works?|作品)$/i.test(modelName);
  if (params && typeof params === "object") {
    for (const k of ["title", "name", "prompt", "text", "topic", "actionName", "description"]) {
      const v = clipText(params[k], 26);
      if (v && v.length >= 2) return v;
    }
    const dh = params.__dhWorkspace;
    if (dh && typeof dh === "object") {
      for (const k of ["title", "videoTitle", "script", "copywriting", "copyText"]) {
        const v = clipText(dh[k], 26);
        if (v && v.length >= 2) return v;
      }
    }
    for (const k of ["source_audio_url", "source_video_url", "videoUrl"]) {
      const v = prettyMediaName(params[k]);
      if (v) return v;
    }
  }
  if (!generic) return clipText(modelName, 26);
  const source = String((r && r.source) || "");
  const labels = [
    [/digital_human|^skill$/i, "数字人成片"],
    [/ai_video/i, "AI 视频"],
    [/video_clone/i, "视频克隆"],
    [/store_visit/i, "探店视频"],
    [/video_recreation/i, "视频复刻"],
    [/product_video/i, "商品视频"],
    [/video_high_definition/i, "视频高清"],
    [/video_subtitle_removal/i, "视频去字幕"],
  ];
  for (const [re, label] of labels) if (re.test(source)) return label;
  return "视频作品";
}

function toWorkItem(raw, dir) {
  const r = raw || {};
  const urls = extractUrls(r.results);
  const createdAt = r.completedAt || r.createdAt || r.updatedAt || "";
  const modelName = String(r.modelName || r.model || "").trim();
  const params = parseJsonSafe(r.params);
  const title = titleFor(r, params);
  const item = {
    id: String(r.id || ""),
    title: title,
    modelName: modelName,
    source: String(r.source || ""),
    createdAt: String(r.createdAt || ""),
    completedAt: String(r.completedAt || ""),
    updatedAt: String(r.updatedAt || ""),
    createdAtLabel: String(createdAt),
    url: urls[0] || "",
    urls: urls,
    count: urls.length,
    cover: extractCover(r.results),
    points: Number(r.costPoints || 0) || 0,
  };
  if (item.id && dir) {
    const dest = path.join(dir, fileNameFor(item));
    try {
      const st = fs.statSync(dest);
      if (st.size > 0) {
        item.downloaded = true;
        item.file = fileMeta(dest, item);
      }
    } catch (e) {}
  }
  return item;
}

/* ------------------------------ 列表 ------------------------------ */

/* 作品列表：读自建平台作品（当前「视频创作」已迁到平台门户，不再走 ggai.quantv.com） */
async function listWorks(win, payload) {
  return listPlatformWorks(win, payload || {});
}

/* 旧版：ggai.quantv.com 作品列表（保留给未迁移的老账号/排查用） */
async function listGgaiLegacy(win, payload) {
  const p = payload || {};
  const dir = libraryDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  const maxPages = Math.max(1, Math.min(6, Number(p.maxPages) || 3));
  let cursor = "";
  const seen = new Set();
  const items = [];
  let hasMore = false;
  let lastError = "";

  for (let page = 0; page < maxPages; page++) {
    const qs = new URLSearchParams({ mediaType: "video", status: "completed", includeStats: "false" });
    if (cursor) qs.set("cursor", cursor);
    const r = await authedFetch(win, API + "/gen/tasks?" + qs.toString(), { method: "GET", headers: { Accept: "application/json" } }, 25000);
    if (!r.res) {
      if (page === 0) return { success: false, needLogin: !!r.needLogin, error: r.error || "读取作品失败" };
      lastError = r.error || "";
      break;
    }
    let data = null;
    try { data = await r.res.json(); } catch (e) {
      if (page === 0) return { success: false, error: "AI平台 作品接口返回了无法解析的内容" };
      break;
    }
    const rawItems = Array.isArray(data && data.items) ? data.items : (Array.isArray(data) ? data : []);
    let added = 0;
    for (const raw of rawItems) {
      const it = toWorkItem(raw, dir);
      if (!it.id || seen.has(it.id)) continue;
      seen.add(it.id);
      items.push(it);
      added++;
    }
    hasMore = !!(data && data.hasMore);
    if (!hasMore || !rawItems.length || !added) break;
    const last = rawItems[rawItems.length - 1] || {};
    const nextCursor = String(last.createdAt || last.completedAt || last.id || "");
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }

  items.sort(function (a, b) {
    const ta = Date.parse(a.createdAt || a.completedAt || 0) || 0;
    const tb = Date.parse(b.createdAt || b.completedAt || 0) || 0;
    return tb - ta;
  });

  return { success: true, items, hasMore, warning: lastError || undefined, libraryDir: dir };
}

/* ------------------------------ 下载入库 ------------------------------ */

async function fetchTicket(win, url, filename) {
  const r = await authedFetch(win, API + "/downloads/tickets", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ url: url, filename: filename }),
  }, 20000);
  if (!r.res) return null;
  try {
    const j = await r.res.json();
    if (j && j.url) {
      let target = String(j.url);
      if (!isHttp(target)) target = new URL(target, ORIGIN).toString();
      return { url: target, filename: String(j.filename || filename) };
    }
  } catch (e) {}
  return null;
}

async function streamToFile(url, headers, dest, timeoutMs) {
  const res = await rawFetch(url, { method: "GET", headers: headers || {} }, timeoutMs || 60000);
  if (!res.ok) {
    const err = new Error("HTTP " + res.status);
    err.status = res.status;
    throw err;
  }
  const len = Number(res.headers.get("content-length") || 0);
  if (len > MAX_VIDEO_BYTES) throw new Error("视频超过 16GB 上限");
  const tmp = dest + ".part-" + process.pid + "-" + Date.now() + ".tmp";
  try {
    if (!res.body || typeof require("stream").Readable.fromWeb !== "function") {
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(tmp, buf);
    } else {
      const { Readable } = require("stream");
      const { pipeline } = require("stream/promises");
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
    }
    const st = fs.statSync(tmp);
    if (!st.size) throw new Error("下载到的是空文件");
    if (st.size > MAX_VIDEO_BYTES) throw new Error("视频超过 16GB 上限");
    try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch (e) {}
    fs.renameSync(tmp, dest);
    return st.size;
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e2) {}
    throw e;
  }
}

function ggaiHeaders(token) {
  const h = {};
  if (token) h.Authorization = "Bearer " + token;
  return h;
}

function headersForUrl(url, token) {
  try {
    if (/(^|\.)ggai\.quantv\.com$/i.test(new URL(url).hostname)) return ggaiHeaders(token);
  } catch (e) {}
  return {};
}

async function downloadWork(win, payload) {
  const p = payload || {};
  const task = Object.assign({}, p.task || {}, {
    id: String(p.taskId || (p.task && p.task.id) || ""),
    url: String(p.url || (p.task && p.task.url) || ""),
    title: String(p.title || (p.task && (p.task.title || p.task.modelName)) || "视频作品"),
  });
  const dir = libraryDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  if (!task.id && !task.url) return { success: false, error: "缺少作品信息" };

  const dest = path.join(dir, fileNameFor(task));
  try {
    const st = fs.statSync(dest);
    if (st.size > 0) return { success: true, cached: true, file: fileMeta(dest, task) };
  } catch (e) {}

  /* 自建平台作品：直接带平台令牌下载（?t=&m= 查询参数鉴权），不依赖 ggai 登录态 */
  if (task.platform || isPlatformWorkUrl(task.url)) {
    const { token, machine } = await platformAuth(win, p);
    if (!token) return platformNeedLogin();
    let dlUrl = task.url;
    try {
      const u = new URL(task.url);
      u.searchParams.set("t", token);
      if (machine) u.searchParams.set("m", machine);
      dlUrl = u.toString();
    } catch (e) { /* 用原地址 */ }
    try {
      await streamToFile(dlUrl, {}, dest, 180000);
      return { success: true, file: fileMeta(dest, task) };
    } catch (e) {
      return { success: false, error: "下载作品失败（" + String((e && e.message) || e).slice(0, 60) + "）" };
    }
  }

  const auth = await getAuth(win);
  if (!auth || !auth.token) {
    return { success: false, needLogin: true, error: "还没有登录AI平台，请先打开「视频创作」登录后再试" };
  }

  const attempts = [];
  if (task.url) {
    const ticket = await fetchTicket(win, task.url, fileNameFor(task));
    const cur = memAuth && memAuth.token ? memAuth : auth;
    if (ticket && ticket.url) attempts.push({ label: "ticket", url: ticket.url, headers: {} });
    attempts.push({ label: "direct", url: task.url, headers: headersForUrl(task.url, cur.token) });
  }
  if (task.id) {
    const cur = memAuth && memAuth.token ? memAuth : auth;
    attempts.push({ label: "asset", url: API + "/gen/download-asset?taskId=" + encodeURIComponent(task.id) + "&index=0", headers: ggaiHeaders(cur.token) });
  }

  let lastErr = "";
  const tryAttempts = async () => {
    for (const a of attempts) {
      try {
        await streamToFile(a.url, a.headers, dest, 60000);
        return true;
      } catch (e) {
        lastErr = (a.label === "ticket" ? "下载凭据地址失效" : a.label === "asset" ? "成品资源下载失败" : "成片直连下载失败") +
          "（" + String((e && e.message) || e).slice(0, 60) + "）";
      }
    }
    return false;
  };

  let ok = await tryAttempts();
  if (!ok && task.id) {
    /* 成片链接可能过期：回查任务详情拿最新 results 再试一次 */
    try {
      const r = await authedFetch(win, API + "/gen/tasks/" + encodeURIComponent(task.id), { method: "GET", headers: { Accept: "application/json" } }, 20000);
      if (r.res) {
        const fresh = await r.res.json();
        const urls = extractUrls(fresh && fresh.results);
        if (urls[0] && urls[0] !== task.url) {
          const ticket = await fetchTicket(win, urls[0], fileNameFor(task));
          const cur2 = memAuth && memAuth.token ? memAuth : auth;
          if (ticket && ticket.url) attempts.unshift({ label: "ticket", url: ticket.url, headers: {} });
          attempts.unshift({ label: "direct", url: urls[0], headers: headersForUrl(urls[0], cur2.token) });
          ok = await tryAttempts();
        }
      }
    } catch (e) {}
  }
  if (!ok) return { success: false, error: lastErr || "下载作品失败，请稍后重试" };
  try {
    return { success: true, file: fileMeta(dest, task) };
  } catch (e) {
    return { success: false, error: "作品已下载但读取失败：" + String((e && e.message) || e).slice(0, 60) };
  }
}

module.exports = {
  configure,
  listWorks,
  downloadWork,
  // 供单测/排查使用
  _internals: { extractUrls, extractCover, toWorkItem, fileNameFor, safeBase, extOf, collectHttpStrings, libraryDir },
};
