/**
 * desktop-shell/patch-updater.js -- 文件级增量更新（壳侧实现）
 *
 * 与 updater.js 的全量安装包装更新不同，本模块只下载/覆盖「变更的文件」：
 *   - target=ui      -> resources/ui/<path>      覆盖即生效（前端刷新）
 *   - target=backend -> resources/backend/<path> 覆盖后重启后端进程生效
 *   - target=asar    -> resources/app.asar       整份替换，退出时执行 + relaunch
 *
 * 清单格式（由打包端生成，见 backend/tools/build_patch.py）：
 *   { "version": "1.0.24", "kind": "patch",
 *     "files": [
 *       {"target":"ui","path":"theme-global.css","url":"https://...","sha256":"...","size":16000},
 *       {"target":"backend","path":"app/execution/live_scope.py","url":"...","sha256":"...","size":19000},
 *       {"target":"asar","path":"app.asar","url":"...","sha256":"...","size":830000}
 *     ],
 *     "notes":"...", "force":false }
 *
 * 安全约束：
 *   - path 必须为相对路径、不含 ..、不绝对；target 必须在白名单内
 *   - 每个文件下载后校验 sha256，全部通过后才开始覆盖
 *   - 覆盖前把原文件备份到 updates/patch-<version>/backup/，任一步失败整体回滚
 *   - asar 正在运行不可覆盖，暂存 staging，退出时由 finalizeAsar() 替换
 */
"use strict";

// Electron 主进程里 require("fs") 被 asar 补丁接管：对以 .asar 结尾的路径
// （如 staging/asar/app.asar、resources/app.asar）做 write/copy/rename/read 时，
// 会被当成打开归档解析并抛 "Invalid package <路径>"。
// 补丁搬运 asar 必须走 original-fs 绕过这层拦截。
let fs;
try { fs = require("original-fs"); } catch (_) { fs = require("fs"); }
const path = require("path");
const crypto = require("crypto");
const http = require("http");
const https = require("https");

const VALID_TARGETS = new Set(["ui", "backend", "asar"]);
const DOWNLOAD_STALL_MS = 60000;
const MAX_FILE_BYTES = 64 * 1024 * 1024; // 单文件上限 64MB，防御性
const MAX_TOTAL_BYTES = 200 * 1024 * 1024; // 单补丁总量上限 200MB

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    const rs = fs.createReadStream(file);
    rs.on("data", (c) => h.update(c));
    rs.on("error", reject);
    rs.on("end", () => resolve(h.digest("hex")));
  });
}

function safeRelPath(p) {
  const s = String(p || "").trim();
  if (!s) return null;
  if (path.isAbsolute(s)) return null;
  const norm = path.normalize(s).replace(/\\/g, "/");
  if (norm.split("/").some((seg) => seg === "..")) return null;
  if (/^[a-zA-Z]:/.test(norm)) return null;
  return norm;
}

function getNet(ctx) {
  if (ctx.net !== undefined) return ctx.net;
  try { return require("electron").net || null; } catch (_) { return null; }
}

function fetchBuffer(rawUrl, timeoutMs, redirects) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(rawUrl); } catch (_) { reject(new Error("bad url")); return; }
    if (!/^https?:$/.test(url.protocol)) { reject(new Error("unsupported protocol")); return; }
    const mod = url.protocol === "https:" ? https : http;
    const req = mod.get(url, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if ((redirects || 0) >= 5) { reject(new Error("too many redirects")); return; }
        let next = null;
        try { next = new URL(res.headers.location, url); } catch (_) {}
        if (!next) { reject(new Error("bad redirect")); return; }
        fetchBuffer(next.toString(), timeoutMs, (redirects || 0) + 1).then(resolve, reject);
        return;
      }
      if (status < 200 || status >= 300) { res.resume(); reject(new Error("HTTP " + status)); return; }
      const len = Number(res.headers["content-length"] || 0) || 0;
      if (len > MAX_FILE_BYTES) { res.resume(); reject(new Error("file too large")); return; }
      const chunks = [];
      let got = 0;
      let lastTick = Date.now();
      res.on("data", (c) => {
        got += c.length;
        lastTick = Date.now();
        if (got > MAX_FILE_BYTES) { req.destroy(new Error("file too large")); return; }
        chunks.push(c);
      });
      res.on("end", () => resolve({ buffer: Buffer.concat(chunks), total: len || got }));
      res.on("error", reject);
      const watchdog = setInterval(() => { if (Date.now() - lastTick > DOWNLOAD_STALL_MS) req.destroy(new Error("stall")); }, 5000);
      if (watchdog && watchdog.unref) watchdog.unref();
      res.on("end", () => clearInterval(watchdog));
      res.on("close", () => clearInterval(watchdog));
    });
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error("timeout")));
  });
}

async function fetchBufferViaNet(netz, rawUrl, timeoutMs) {
  if (!netz || typeof netz.fetch !== "function") return fetchBuffer(rawUrl, timeoutMs, 0);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await netz.fetch(rawUrl, { signal: ctl.signal, headers: { "Cache-Control": "no-cache" } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const len = Number(res.headers.get("content-length") || 0) || 0;
    if (len > MAX_FILE_BYTES) throw new Error("file too large");
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_FILE_BYTES) throw new Error("file too large");
    return { buffer: buf, total: len || buf.length };
  } finally {
    clearTimeout(timer);
  }
}

function createPatchUpdater(ctx) {
  const app = ctx.app;
  const updatesDir = ctx.updatesDir;
  const resourcesDir = ctx.resourcesDir; // resources 根目录
  const log = typeof ctx.log === "function" ? ctx.log : () => {};
  const sendEvent = typeof ctx.sendEvent === "function" ? ctx.sendEvent : () => {};
  const onBackendRestart = typeof ctx.onBackendRestart === "function" ? ctx.onBackendRestart : () => {};
  const onUiReload = typeof ctx.onUiReload === "function" ? ctx.onUiReload : () => {};

  let staged = null; // 当前已下载并校验通过的补丁
  let applying = false;

  function patchDir(version) {
    return path.join(updatesDir, "patch-" + String(version || "unknown").replace(/[^0-9A-Za-z._-]/g, "_"));
  }
  function stagingDir(version) { return path.join(patchDir(version), "staging"); }
  function backupDir(version) { return path.join(patchDir(version), "backup"); }
  const statePath = () => path.join(updatesDir, "patch-state.json");
  const pendingAsarPath = () => path.join(updatesDir, "pending-asar.json");

  function readState() {
    try { return JSON.parse(fs.readFileSync(statePath(), "utf8")) || {}; } catch (_) { return {}; }
  }
  function writeState(obj) {
    try { fs.mkdirSync(updatesDir, { recursive: true }); fs.writeFileSync(statePath(), JSON.stringify(obj, null, 2), "utf8"); }
    catch (e) { log("patch state write failed", (e && e.message) || e); }
  }

  /** 校验清单结构，返回规范化后的 files 列表；非法项直接剔除。 */
  function normalizeFiles(manifest) {
    const out = [];
    const seen = new Set();
    let total = 0;
    for (const f of (manifest && Array.isArray(manifest.files) ? manifest.files : [])) {
      const target = String(f.target || "").trim();
      const rel = safeRelPath(f.path);
      const url = String(f.url || "").trim();
      const sha = String(f.sha256 || "").trim().toLowerCase();
      const size = Number(f.size || 0) || 0;
      if (!VALID_TARGETS.has(target)) { log("patch: bad target", target); continue; }
      if (!rel) { log("patch: bad path", f.path); continue; }
      if (!/^https?:$/.test((() => { try { return new URL(url).protocol; } catch (_) { return ""; } })())) {
        log("patch: bad url", url); continue;
      }
      if (!/^[0-9a-f]{64}$/.test(sha)) { log("patch: bad sha256", rel); continue; }
      const key = target + ":" + rel;
      if (seen.has(key)) continue;
      seen.add(key);
      total += size;
      if (total > MAX_TOTAL_BYTES) { log("patch: total too large"); break; }
      out.push({ target, path: rel, url, sha256: sha, size });
    }
    return out;
  }

  /** 目标文件在 resources 下的绝对路径。 */
  function targetPath(target, rel) {
    if (target === "asar") return path.join(resourcesDir, "app.asar");
    if (target === "ui") return path.join(resourcesDir, "ui", rel);
    if (target === "backend") return path.join(resourcesDir, "backend", rel);
    return null;
  }

  /** 下载全部变更文件到 staging 并校验；返回 staged 描述。 */
  async function download(manifest, progressCb) {
    if (applying) throw new Error("补丁正在应用，请稍候");
    const version = String(manifest.version || "").trim();
    const files = normalizeFiles(manifest);
    if (!files.length) throw new Error("补丁清单没有可用文件");

    const stage = stagingDir(version);
    fs.mkdirSync(stage, { recursive: true });
    const netz = getNet(ctx);
    const downloaded = [];

    try {
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const destRel = f.target + "/" + f.path;
        const dest = path.join(stage, destRel.replace(/\//g, path.sep));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const { buffer } = await fetchBufferViaNet(netz, f.url, 30000);
        const digest = crypto.createHash("sha256").update(buffer).digest("hex");
        if (digest !== f.sha256) {
          throw new Error("文件校验失败（" + destRel + "），已停止更新");
        }
        fs.writeFileSync(dest, buffer);
        downloaded.push({ ...f, stagePath: dest, digest });
        if (typeof progressCb === "function") progressCb(i + 1, files.length, destRel);
      }
    } catch (e) {
      try { fs.rmSync(stage, { recursive: true, force: true }); } catch (_) {}
      throw e;
    }

    staged = {
      version,
      notes: String(manifest.notes || manifest.title || "").trim(),
      force: Boolean(manifest.force || manifest.isForce),
      files: downloaded,
      stageDir: stage,
      backupRoot: backupDir(version),
    };
    return { version: version, fileCount: downloaded.length, staged: staged };
  }

  /**
   * 应用补丁：备份 -> 覆盖 -> 生效。
   * asar 不在此覆盖，写入 pendingAsar 标记，退出时 finalizeAsar() 处理。
   * 返回 { needsRestart, changed:{ui,backend,asar}, ok }
   */
  async function apply() {
    if (!staged) throw new Error("没有已下载的补丁");
    applying = true;
    const backups = [];
    const changed = { ui: 0, backend: 0, asar: 0 };
    try {
      fs.mkdirSync(staged.backupRoot, { recursive: true });

      // 第一阶段：全部备份 + 覆盖（非 asar）
      for (const f of staged.files) {
        if (f.target === "asar") continue;
        const dest = targetPath(f.target, f.path);
        if (!dest) throw new Error("非法目标路径");
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const backup = path.join(staged.backupRoot, (f.target + "/" + f.path).replace(/\//g, path.sep));
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        if (fs.existsSync(dest)) {
          fs.copyFileSync(dest, backup);
          backups.push({ from: backup, to: dest });
        } else {
          backups.push({ from: null, to: dest }); // 新增文件，回滚时删除
        }
        fs.copyFileSync(f.stagePath, dest);
        changed[f.target]++;
      }

      // asar：写入待替换标记，退出时执行
      const asarFile = staged.files.find((f) => f.target === "asar");
      if (asarFile) {
        fs.writeFileSync(pendingAsarPath(), JSON.stringify({
          src: asarFile.stagePath,
          dest: path.join(resourcesDir, "app.asar"),
          sha256: asarFile.sha256,
          version: staged.version,
        }, null, 2), "utf8");
        changed.asar = 1;
      }

      writeState({ appliedVersion: staged.version, appliedAt: Date.now(), files: staged.files.map((f) => f.target + ":" + f.path) });
      applying = false;

      // 生效动作：ui 通知刷新、backend 重启（异步，不阻塞）
      if (changed.ui > 0) { try { onUiReload(); } catch (_) {} }
      if (changed.backend > 0) { try { onBackendRestart(); } catch (_) {} }

      const needsRestart = changed.asar > 0;
      sendEvent("patch-applied", { version: staged.version, changed, needsRestart });
      return { ok: true, needsRestart, changed, version: staged.version };
    } catch (e) {
      // 回滚
      for (const b of backups.reverse()) {
        try {
          if (b.from && fs.existsSync(b.from)) fs.copyFileSync(b.from, b.to);
          else if (fs.existsSync(b.to)) fs.unlinkSync(b.to);
        } catch (_) {}
      }
      applying = false;
      throw e;
    }
  }

  /** 退出时替换 asar（正在运行时不可覆盖）。返回是否实际替换。 */
  function finalizeAsar() {
    try {
      const p = pendingAsarPath();
      if (!fs.existsSync(p)) return { replaced: false };
      const info = JSON.parse(fs.readFileSync(p, "utf8"));
      if (!info.src || !fs.existsSync(info.src)) return { replaced: false, error: "staged asar missing" };
      const digest = crypto.createHash("sha256").update(fs.readFileSync(info.src)).digest("hex");
      if (digest !== info.sha256) return { replaced: false, error: "asar sha256 mismatch" };
      // 备份当前 asar
      const cur = info.dest;
      if (fs.existsSync(cur)) {
        try { fs.copyFileSync(cur, cur + ".bak-" + String(info.version || "patch").replace(/[^0-9A-Za-z._-]/g, "_")); } catch (_) {}
      }
      fs.copyFileSync(info.src, cur);
      fs.unlinkSync(p);
      return { replaced: true, version: info.version };
    } catch (e) {
      log("finalizeAsar failed", (e && e.message) || e);
      return { replaced: false, error: (e && e.message) || e };
    }
  }

  function hasPendingAsar() {
    try { return fs.existsSync(pendingAsarPath()); } catch (_) { return false; }
  }

  function abort() {
    try { if (staged && staged.stageDir) fs.rmSync(staged.stageDir, { recursive: true, force: true }); } catch (_) {}
    staged = null;
  }

  return {
    normalizeFiles,
    download,
    apply,
    finalizeAsar,
    hasPendingAsar,
    abort,
    getStaged: () => staged,
    _sha256File: sha256File,
  };
}

module.exports = { createPatchUpdater, VALID_TARGETS, safeRelPath };
