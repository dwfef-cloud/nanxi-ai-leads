/**
 * desktop-shell/updater.js -- 桌面壳自动更新（壳侧实现）
 *
 * 前端 bundle 已内置整套更新弹窗（检查更新 / 下载进度 / 立即安装），
 * 但壳与后端此前从未接通这些通道：check-update 落到 handleViewChannel 兜底、
 * get-pending-update 永远返回 null，点「检查更新」只会无条件提示「已是最新版本」。
 *
 * 本模块沿用前端既有协议补齐壳侧实现，不改 bundle：
 *   通道（ui/live-bridge.js 原生转发 -> main.js handleViewChannel）：
 *     check-update / get-pending-update / dismiss-pending-update /
 *     get-last-update-download-path / start-download / run-installer /
 *     apply-update-and-exit / reveal-update-installer
 *   事件（view-status -> preload onStatus -> live-bridge emit -> 页面 ipcRenderer.on）：
 *     update-available / download-progress / download-success / download-error
 *
 * 更新清单为公开静态 JSON（与下载页同一 COS 桶根目录）：
 *   https://doudouai.top/download/latest.json
 *   { "version": "1.0.22",
 *     "url": "https://doudouai.top/download/hongdoupu-setup-1.0.22.exe",
 *     "title": "更新说明", "notes": "...", "force": false,
 *     "sha256": "...", "size": 12345678 }
 *
 * 增量补丁清单（kind=patch，见 patch-updater.js）：
 *   { "version": "1.0.24", "kind": "patch", "notes": "...", "force": false,
 *     "files": [ {"target":"ui|backend|asar","path":"相对路径","url":"...","sha256":"...","size":123} ] }
 *   kind=patch 时走文件级增量下载/覆盖，不下载整包 exe；无 files 或解析失败回退全量。
 *
 *   环境变量 LEADS_UPDATE_MANIFEST_URL 可覆盖清单地址（验收/测试用）。
 *
 * 安装包只接受清单登记过的 URL，且只允许执行 updates 目录内的 .exe。
 */
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const http = require("http");
const https = require("https");
const { spawn } = require("child_process");

const DEFAULT_MANIFEST_URLS = [
  "https://doudouai.top/download/latest.json",
  "https://hongdoupu-download-1490863071.cos.ap-guangzhou.myqcloud.com/latest.json",
];
const CHECK_TIMEOUT_MS = 8000;
const DOWNLOAD_STALL_MS = 60000;
const STARTUP_DELAY_MS = 10000;
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

function createUpdater(ctx) {
  const app = ctx.app;
  const getWindow = typeof ctx.getWindow === "function" ? ctx.getWindow : () => null;
  const dataDir = ctx.dataDir;
  const updatesDir = ctx.updatesDir;
  const onQuitRequested = typeof ctx.onQuitRequested === "function"
    ? ctx.onQuitRequested : () => app.quit();
  const log = typeof ctx.log === "function" ? ctx.log : () => {};
  // 增量更新器由 main.js 注入（patch-updater.js）；未注入时自动回退全量更新。
  const patchUpdater = ctx.patchUpdater || null;

  const statePath = path.join(dataDir, "update-state.json");
  let state = { dismissedVersion: "", lastDownloadPath: "", lastDownloadVersion: "" };
  let pending = null;
  let checkingPromise = null;
  let downloading = null;
  let announcedVersion = "";
  let pendingInstaller = "";
  let started = false;
  let cachedNet;

  loadState();

  function appVersion() {
    try { return String(app.getVersion() || ""); } catch (_) { return ""; }
  }

  function loadState() {
    try {
      const obj = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (obj && typeof obj === "object") {
        state = {
          dismissedVersion: String(obj.dismissedVersion || ""),
          lastDownloadPath: String(obj.lastDownloadPath || ""),
          lastDownloadVersion: String(obj.lastDownloadVersion || ""),
        };
      }
    } catch (_) { /* 首次运行或文件损坏：用默认值 */ }
  }

  function saveState() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
    } catch (e) { log("save update state failed", (e && e.message) || e); }
  }

  function getNet() {
    if (ctx.net !== undefined) return ctx.net;
    if (cachedNet !== undefined) return cachedNet;
    try { cachedNet = require("electron").net || null; } catch (_) { cachedNet = null; }
    return cachedNet;
  }

  function sendEvent(channel, payload) {
    try {
      const w = getWindow();
      if (!w || (w.isDestroyed && w.isDestroyed())) return;
      if (w.webContents && !w.webContents.isDestroyed()) {
        w.webContents.send("view-status", { channel, payload });
      }
    } catch (e) { log("send update event failed", channel, (e && e.message) || e); }
  }

  function parseArgs(argsJson) {
    try {
      const args = JSON.parse(argsJson || "[]");
      const first = Array.isArray(args) ? args[0] : args;
      return first && typeof first === "object" ? first : {};
    } catch (_) { return {}; }
  }

  function parseVersion(v) {
    return String(v || "").trim().replace(/^v/i, "").split(/[^0-9]+/)
      .filter(Boolean).slice(0, 3).map((n) => parseInt(n, 10) || 0);
  }

  function isNewer(candidate, current) {
    const a = parseVersion(candidate);
    const b = parseVersion(current);
    for (let i = 0; i < 3; i++) {
      const x = a[i] || 0;
      const y = b[i] || 0;
      if (x !== y) return x > y;
    }
    return false;
  }

  function friendlyError(err) {
    const msg = String((err && err.message) || err || "").trim();
    if (!msg) return "网络异常";
    if (/abort|timeout|timed out/i.test(msg)) return "连接更新服务器超时，请检查网络后重试";
    if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|fetch failed/i.test(msg)) {
      return "无法连接更新服务器，请检查网络后重试";
    }
    return msg.slice(0, 160);
  }

  function getTextViaNode(url, timeoutMs, redirects) {
    return new Promise((resolve, reject) => {
      const mod = url.protocol === "https:" ? https : http;
      const req = mod.get(url, (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if ((redirects || 0) >= 5) { reject(new Error("too many redirects")); return; }
          let next = null;
          try { next = new URL(res.headers.location, url); } catch (_) {}
          if (!next) { reject(new Error("bad redirect")); return; }
          getTextViaNode(next, timeoutMs, (redirects || 0) + 1).then(resolve, reject);
          return;
        }
        if (status < 200 || status >= 300) { res.resume(); reject(new Error("HTTP " + status)); return; }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
          if (body.length > 512 * 1024) req.destroy(new Error("manifest too large"));
        });
        res.on("end", () => resolve(body));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.setTimeout(timeoutMs, () => { req.destroy(new Error("timeout")); });
    });
  }

  async function getText(rawUrl, timeoutMs) {
    const url = new URL(rawUrl);
    if (!/^https?:$/.test(url.protocol)) throw new Error("unsupported protocol");
    const netz = getNet();
    if (netz && typeof netz.fetch === "function") {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        const res = await netz.fetch(url.toString(), {
          signal: ctl.signal,
          headers: { "Cache-Control": "no-cache", "User-Agent": "nanxi-leads-updater/" + appVersion() },
        });
        if (!res.ok) throw new Error("HTTP " + res.status);
        return await res.text();
      } finally {
        clearTimeout(timer);
      }
    }
    return await getTextViaNode(url, timeoutMs, 0);
  }

  async function fetchManifest() {
    const envUrl = String(process.env.LEADS_UPDATE_MANIFEST_URL || "").trim();
    const urls = envUrl ? [envUrl] : DEFAULT_MANIFEST_URLS;
    let lastError = null;
    for (const u of urls) {
      try {
        const sep = u.indexOf("?") >= 0 ? "&" : "?";
        const text = String(await getText(u + sep + "_t=" + Date.now(), CHECK_TIMEOUT_MS))
          .replace(/^\uFEFF/, "").trim();
        let data = null;
        try { data = JSON.parse(text); } catch (_) { throw new Error("invalid manifest json"); }
        if (!data || typeof data !== "object" || !data.version) throw new Error("manifest missing version");
        return data;
      } catch (e) {
        lastError = e;
        log("fetch manifest failed", u, (e && e.message) || e);
      }
    }
    throw lastError || new Error("no manifest url reachable");
  }

  function normalizeManifest(m) {
    const version = String(m.version || "").trim().replace(/^v/i, "");
    const notes = String(m.notes || m.content || m.changelog || "").trim();
    const base = {
      hasUpdate: true,
      version: version,
      title: String(m.title || "更新说明").trim() || "更新说明",
      content: notes || ("新版本 v" + version + " 已发布，建议尽快更新。"),
      isForce: Boolean(m.force || m.isForce || m.forceUpdate),
    };

    // 增量补丁清单：kind=patch 且有 patchUpdater 且 files 可用 -> 走增量。
    if (patchUpdater && String(m.kind || "").trim().toLowerCase() === "patch") {
      const files = patchUpdater.normalizeFiles ? patchUpdater.normalizeFiles(m) : [];
      if (files.length) {
        return Object.assign(base, {
          kind: "patch",
          files: files,
        });
      }
      log("patch manifest has no valid files, fallback to full installer");
    }

    // 全量安装包（兜底）。
    let url = String(m.url || m.downloadUrl || m.download_url || "").trim();
    if (url.startsWith("/")) url = "https://doudouai.top" + url;
    let parsed = null;
    try { parsed = new URL(url); } catch (_) {}
    if (!parsed || !/^https?:$/.test(parsed.protocol)) throw new Error("invalid download url in manifest");
    return Object.assign(base, {
      kind: "client",
      url: url,
      sha256: String(m.sha256 || "").trim().toLowerCase(),
      size: Number(m.size || 0) || 0,
    });
  }

  /* ---------------- check ---------------- */

  function performCheck() {
    if (checkingPromise) return checkingPromise;
    const p = (async () => {
      const manifest = await fetchManifest();
      let effective = manifest;
      // 发布端 build_patch.py 默认把 latest.json 写成 {kind:"patch", url:".../patch.json"}，
      // 真正的 files 清单在 url 指向的 patch.json 里；需二次拉取，否则会回退全量并
      // 把 patch.json 误当成 .exe 下载（表现为点「立即更新」后软件退出且无安装界面）。
      if (patchUpdater && String(manifest.kind || "").trim().toLowerCase() === "patch"
          && !Array.isArray(manifest.files) && manifest.url) {
        const detailUrl = String(manifest.url).trim();
        const text = String(await getText(detailUrl, CHECK_TIMEOUT_MS))
          .replace(/^\uFEFF/, "").trim();
        const detail = JSON.parse(text);
        if (!detail || typeof detail !== "object") throw new Error("invalid patch manifest json");
        effective = Object.assign({}, detail, {
          version: manifest.version,
          notes: manifest.notes || detail.notes,
          force: Boolean(manifest.force || detail.force),
          kind: "patch",
        });
      }
      const update = normalizeManifest(effective);
      if (!isNewer(update.version, appVersion())) return { hasUpdate: false };
      pending = update;
      return update;
    })();
    checkingPromise = p;
    const clear = () => { if (checkingPromise === p) checkingPromise = null; };
    p.then(clear, clear);
    return p;
  }

  function getPending() {
    if (pending && pending.hasUpdate && state.dismissedVersion !== pending.version) return pending;
    return { hasUpdate: false };
  }

  function dismissPending() {
    state.dismissedVersion = (pending && pending.version) || "";
    saveState();
    return { success: true };
  }

  function runAutoCheck() {
    performCheck().then((result) => {
      if (result && result.hasUpdate) {
        if (state.dismissedVersion !== result.version && announcedVersion !== result.version) {
          announcedVersion = result.version;
          log("update available", result.version, "current", appVersion());
          sendEvent("update-available", result);
        }
      } else {
        log("auto update check: up to date", appVersion());
      }
    }).catch((e) => log("auto update check failed (ignored)", (e && e.message) || e));
  }

  function start() {
    if (started) return;
    started = true;
    const t = setTimeout(runAutoCheck, STARTUP_DELAY_MS);
    if (t && typeof t.unref === "function") t.unref();
    const timer = setInterval(runAutoCheck, CHECK_INTERVAL_MS);
    if (timer && typeof timer.unref === "function") timer.unref();
  }

  /* ---------------- download ---------------- */

  function sanitizeFileName(name, version) {
    let base = String(name || "").trim();
    base = base.split(/[\\/]/).pop() || "";
    base = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
    if (!/\.(exe|msi)$/i.test(base)) {
      base = "hongdoupu-setup-" + (String(version || "").replace(/[^0-9.]/g, "") || "latest") + ".exe";
    }
    return base.slice(0, 120);
  }

  function fileNameFromUrl(url) {
    try {
      const p = new URL(url).pathname.split("/").pop() || "";
      try { return decodeURIComponent(p); } catch (_) { return p; }
    } catch (_) { return ""; }
  }

  function makeProgressEmitter() {
    let lastAt = 0;
    let lastPct = -1;
    return function report(downloaded, total, force) {
      const pct = total > 0 ? Math.min(100, Math.round((downloaded / total) * 1000) / 10) : 0;
      const now = Date.now();
      if (!force && now - lastAt < 250 && pct === lastPct) return;
      lastAt = now;
      lastPct = pct;
      sendEvent("download-progress", { percent: pct, downloaded: downloaded, total: total });
    };
  }

  function writeChunk(ws, buf) {
    return new Promise((resolve, reject) => {
      if (ws.write(buf)) { resolve(); return; }
      const onDrain = () => { cleanup(); resolve(); };
      const onErr = (e) => { cleanup(); reject(e); };
      const cleanup = () => {
        ws.removeListener("drain", onDrain);
        ws.removeListener("error", onErr);
      };
      ws.once("drain", onDrain);
      ws.once("error", onErr);
    });
  }

  async function doDownload(url, tmpPath, target) {
    const netz = getNet();
    let fetchFn = null;
    if (netz && typeof netz.fetch === "function") {
      fetchFn = netz.fetch.bind(netz);
    } else if (typeof globalThis.fetch === "function") {
      fetchFn = globalThis.fetch.bind(globalThis);
    }
    if (!fetchFn) throw new Error("当前环境不支持网络下载");
    const ws = fs.createWriteStream(tmpPath, { flags: "w" });
    const hash = crypto.createHash("sha256");
    const report = makeProgressEmitter();
    let downloaded = 0;
    let total = Number(target.size || 0) || 0;
    let lastTick = Date.now();
    const ctl = new AbortController();
    const watchdog = setInterval(() => {
      if (Date.now() - lastTick > DOWNLOAD_STALL_MS) ctl.abort();
    }, 5000);
    if (watchdog && typeof watchdog.unref === "function") watchdog.unref();
    try {
      const res = await fetchFn(url, {
        signal: ctl.signal,
        headers: { "User-Agent": "nanxi-leads-updater/" + appVersion() },
      });
      if (!res.ok) throw new Error("下载失败（HTTP " + res.status + "）");
      const len = Number(res.headers.get("content-length") || 0) || 0;
      if (len > 0) total = len;
      if (!res.body) throw new Error("服务器未返回文件内容");
      report(0, total, true);
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        lastTick = Date.now();
        const buf = Buffer.from(value);
        downloaded += buf.length;
        hash.update(buf);
        await writeChunk(ws, buf);
        report(downloaded, total);
      }
      await new Promise((resolve, reject) => {
        ws.end(resolve);
        ws.once("error", reject);
      });
    } catch (e) {
      try { ws.destroy(); } catch (_) {}
      throw e;
    } finally {
      clearInterval(watchdog);
    }
    const digest = hash.digest("hex");
    if (target.sha256 && digest !== target.sha256) {
      throw new Error("安装包校验失败（SHA256 不匹配），请重新下载");
    }
    if (total > 0 && downloaded !== total) {
      throw new Error("安装包下载不完整，请重新下载");
    }
    if (/\.exe$/i.test(tmpPath) && !isValidInstaller(tmpPath)) {
      throw new Error("下载内容不是有效的 Windows 安装程序，已取消安装");
    }
    return { downloaded: downloaded, total: total, sha256: digest };
  }

  function startDownload(payload) {
    if (downloading) {
      sendEvent("download-error", "已有更新正在下载中，请稍候");
      return { success: false, error: "busy" };
    }
    const target = pending;
    if (!target) {
      sendEvent("download-error", "未找到可下载的更新信息，请先检查更新");
      return { success: false, error: "no-pending-update" };
    }

    // 增量补丁：文件级下载，全部校验通过后再允许安装。
    if (target.kind === "patch" && patchUpdater) {
      log("start incremental download", target.version, target.files.length, "files");
      downloading = (async () => {
        try {
          const info = await patchUpdater.download(target, (done, total, rel) => {
            const pct = total > 0 ? Math.min(100, Math.round((done / total) * 1000) / 10) : 0;
            sendEvent("download-progress", { percent: pct, downloaded: done, total: total, file: rel });
          });
          log("patch downloaded", info.version, info.fileCount, "files");
          sendEvent("download-success", {
            savePath: "", finalPath: "", platform: process.platform,
            versionedFileName: "patch-" + info.version,
            version: info.version, isPatch: true, fileCount: info.fileCount,
            needsPostExitReplace: false, isPortable: false,
          });
        } catch (e) {
          log("patch download failed", (e && e.message) || e);
          sendEvent("download-error", friendlyError(e));
        } finally {
          downloading = null;
        }
      })();
      return { success: true, started: true, isPatch: true, version: target.version };
    }

    if (!target.url) {
      sendEvent("download-error", "未找到可下载的更新信息，请先检查更新");
      return { success: false, error: "no-pending-update" };
    }
    const url = String((payload && payload.url) || "").trim() || target.url;
    if (url !== target.url) {
      sendEvent("download-error", "下载地址与更新清单不一致，已取消");
      return { success: false, error: "url-mismatch" };
    }
    const fileName = sanitizeFileName((payload && payload.fileName) || fileNameFromUrl(url), target.version);
    const finalPath = path.join(updatesDir, fileName);
    const tmpPath = finalPath + ".part";
    try {
      fs.mkdirSync(updatesDir, { recursive: true });
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (e) {
      sendEvent("download-error", "无法写入更新目录：" + ((e && e.message) || e));
      return { success: false, error: "fs" };
    }
    log("start download", target.version, url, "->", finalPath);
    downloading = (async () => {
      try {
        await doDownload(url, tmpPath, target);
        try { if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath); } catch (_) {}
        fs.renameSync(tmpPath, finalPath);
        state.lastDownloadPath = finalPath;
        state.lastDownloadVersion = target.version;
        saveState();
        log("update downloaded", finalPath);
        sendEvent("download-success", {
          savePath: finalPath,
          finalPath: finalPath,
          platform: process.platform,
          versionedFileName: fileName,
          version: target.version,
          needsPostExitReplace: false,
          isPortable: false,
        });
      } catch (e) {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
        log("download failed", (e && e.message) || e);
        sendEvent("download-error", friendlyError(e));
      } finally {
        downloading = null;
      }
    })();
    return { success: true, started: true, path: finalPath };
  }

  /* ---------------- install ---------------- */

  function existingLastPath() {
    const p = String(state.lastDownloadPath || "");
    // 忽略旧版留在 userData/updates 的历史安装包，避免跨目录安装被 isInsideUpdates 拒绝。
    if (!isInsideUpdates(p)) return "";
    try { return p && fs.existsSync(p) ? p : ""; } catch (_) { return ""; }
  }

  function isInsideUpdates(file) {
    try {
      const root = path.resolve(updatesDir) + path.sep;
      return path.resolve(file).toLowerCase().startsWith(root.toLowerCase());
    } catch (_) { return false; }
  }

  // 必须是真正的 Windows PE 安装程序（MZ 头 + 合理体积），防止把错误页面/JSON 当 exe 执行。
  function isValidInstaller(file) {
    try {
      const st = fs.statSync(file);
      if (!st.isFile() || st.size < 1024 * 1024) return false;
      const fd = fs.openSync(file, "r");
      try {
        const head = Buffer.alloc(2);
        fs.readSync(fd, head, 0, 2, 0);
        return head[0] === 0x4D && head[1] === 0x5A;
      } finally { fs.closeSync(fd); }
    } catch (_) { return false; }
  }

  function launchInstaller(exe) {
    try {
      if (!isValidInstaller(exe)) {
        log("launch installer aborted: not a valid PE installer", exe);
        return;
      }
      const startedAt = Date.now();
      const child = spawn(exe, ["/S", "--force-run"], {
        detached: true, stdio: "ignore", windowsHide: true,
      });
      child.on("error", (e) => log("launch installer failed", (e && e.message) || e));
      // 安装器秒退说明升级没有真正开始，重新拉起壳，避免用户桌面只剩空白。
      child.on("exit", (code) => {
        if (Date.now() - startedAt < 3000 && code !== 0) {
          log("installer exited too early, relaunch shell", code);
          try { app.relaunch(); } catch (_) {}
        }
      });
      child.unref();
      log("installer launched", exe);
    } catch (e) {
      log("launch installer exception", (e && e.message) || e);
    }
  }

  function runInstaller() {
    // 增量补丁：应用文件覆盖，按需重启后端/壳。
    if (pending && pending.kind === "patch" && patchUpdater) {
      let result;
      try {
        result = patchUpdater.apply();
      } catch (e) {
        return { success: false, msg: "补丁应用失败：" + ((e && e.message) || e) };
      }
      const needRestartShell = !!(result && result.needsRestart);
      log("patch applied", JSON.stringify(result));
      const doRestart = () => {
        setTimeout(() => {
          try { onQuitRequested(); } catch (e) { log("quit for patch failed", (e && e.message) || e); }
        }, 300);
      };
      if (needRestartShell) {
        // asar 已变更：退出时 finalizeAsar 替换，再 relaunch。
        pendingInstaller = null;
        doRestart();
      }
      return {
        success: true, isPatch: true, needsRestart: needRestartShell,
        changed: result && result.changed, version: result && result.version,
        msg: needRestartShell ? "补丁已应用，正在重启以完成更新" : "补丁已应用，无需重启",
      };
    }

    const exe = existingLastPath();
    if (!exe) return { success: false, msg: "未找到已下载的安装包，请重新下载更新" };
    if (!isInsideUpdates(exe) || !/\.exe$/i.test(exe)) {
      return { success: false, msg: "安装包路径异常，已取消安装" };
    }
    if (!isValidInstaller(exe)) {
      return { success: false, msg: "安装包文件异常，请重新下载更新" };
    }
    pendingInstaller = exe;
    log("exit to install update", exe);
    setTimeout(() => {
      try { onQuitRequested(); } catch (e) { log("quit for update failed", (e && e.message) || e); }
    }, 250);
    return { success: true, path: exe };
  }

  function revealInstaller() {
    const exe = existingLastPath();
    if (!exe) return { success: false, msg: "尚未下载更新安装包" };
    try {
      const { shell } = require("electron");
      shell.showItemInFolder(exe);
      return { success: true };
    } catch (e) {
      return { success: false, msg: (e && e.message) || "打不开文件夹" };
    }
  }

  if (app && typeof app.once === "function") {
    app.once("will-quit", () => {
      if (pendingInstaller) launchInstaller(pendingInstaller);
    });
  }

  function handleChannel(channel, argsJson) {
    switch (channel) {
      case "check-update":
        return performCheck()
          .then((r) => (r && r.hasUpdate ? r : { hasUpdate: false }))
          .catch((e) => ({ hasUpdate: false, error: friendlyError(e) }));
      case "get-pending-update":
        return Promise.resolve(getPending());
      case "dismiss-pending-update":
        return Promise.resolve(dismissPending());
      case "get-last-update-download-path":
        return Promise.resolve({ success: true, path: existingLastPath() });
      case "start-download":
        try { return Promise.resolve(startDownload(parseArgs(argsJson))); }
        catch (e) { return { success: false, error: (e && e.message) || "start-failed" }; }
      case "run-installer":
      case "apply-update-and-exit":
        return Promise.resolve(runInstaller());
      case "reveal-update-installer":
        return Promise.resolve(revealInstaller());
      default:
        return undefined;
    }
  }

  return {
    start: start,
    handleChannel: handleChannel,
    _checkNow: performCheck,
    _getState: () => ({ pending: pending, state: Object.assign({}, state) }),
  };
}

module.exports = { createUpdater: createUpdater, DEFAULT_MANIFEST_URLS: DEFAULT_MANIFEST_URLS };
