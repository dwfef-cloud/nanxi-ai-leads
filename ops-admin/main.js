/**
 * 运营后台 · 独立桌面软件（Electron）
 *
 * 直接打开 doudouai.top 的运营后台网页（https://doudouai.top/ui/platform/admin.html）。
 *  · 域名整站有 Basic Auth（网关账号口令）：首次进入显示本软件内置的授权页，
 *    账号口令用系统加密（Windows DPAPI / safeStorage）保存在本机，下次启动自动带入；
 *    账号口令错误时自动清除保存并回到授权页；不勾选「记住」则只保留到本次关闭软件；
 *  · 域名暂时不可达（网络断开 / 网络网关 502 等）时显示状态页，每 3 秒自动探测，恢复后自动进入；
 *  · 需要连别的地址时：--server=https://host[:port] 或环境变量 OPS_ADMIN_SERVER（本机 http://127.0.0.1:8899 也可）；
 *  · 站外链接一律交给系统默认浏览器打开；同一时间只允许运行一个实例。
 */
const { app, BrowserWindow, Menu, ipcMain, shell, safeStorage } = require("electron");
const path = require("path");
const http = require("http");
const https = require("https");
const fs = require("fs");

const DEFAULT_BASE = "https://doudouai.top";
const ADMIN_PATH = "/ui/platform/admin.html";

function resolveBase() {
  const arg = process.argv.find((a) => a && a.startsWith("--server="));
  const raw = (arg ? arg.slice("--server=".length) : "") || process.env.OPS_ADMIN_SERVER || DEFAULT_BASE;
  return String(raw).trim().replace(/\/+$/, "") || DEFAULT_BASE;
}
const BASE = resolveBase();
const BASE_HOST = (() => {
  try { return new URL(BASE).host; } catch (e) { return BASE; }
})();
const IS_HTTPS = /^https:/i.test(BASE);
const ADMIN_URL = BASE + ADMIN_PATH;
const OFFLINE_HTML = path.join(__dirname, "offline.html");
const AUTH_HTML = path.join(__dirname, "auth.html");

/* ------------------------------------------------------------------ Basic Auth 账号口令保存 */

const AUTH_FILE = path.join(app.getPath("userData"), "basic-auth.json");

function loadAuthStore() {
  try {
    const obj = JSON.parse(fs.readFileSync(AUTH_FILE, "utf8"));
    return obj && typeof obj === "object" ? obj : {};
  } catch (e) {
    return {};
  }
}
function saveAuthStore(obj) {
  try {
    fs.mkdirSync(path.dirname(AUTH_FILE), { recursive: true });
    fs.writeFileSync(AUTH_FILE, JSON.stringify(obj), "utf8");
  } catch (e) { /* 目录不可写就只保留本次会话 */ }
}
function encryptCred(user, pass) {
  const raw = JSON.stringify({ user, pass });
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return { enc: safeStorage.encryptString(raw).toString("base64") };
    }
  } catch (e) { /* 回退到本地混淆存储 */ }
  return { plain: Buffer.from(raw, "utf8").toString("base64") };
}
function decryptCred(rec) {
  if (!rec || typeof rec !== "object") return null;
  try {
    if (rec.enc) {
      if (!safeStorage.isEncryptionAvailable()) return null;
      return JSON.parse(safeStorage.decryptString(Buffer.from(rec.enc, "base64")));
    }
    if (rec.plain) return JSON.parse(Buffer.from(rec.plain, "base64").toString("utf8"));
  } catch (e) { /* ignore */ }
  return null;
}

let sessionCred = null; // 本次运行内的网关账号口令（未勾选「记住」时只在这里）
let authTries = 0;      // 自动带入后连续被拒的次数
let authMemo = "";      // 预填到授权页的用户名

/* ------------------------------------------------------------------ 探测 / 状态页 */

let win = null;
let manual = "";        // "" 正常后台 | "offline" 连不上 | "auth" 网关授权页
let pollTimer = null;
let offlineKey = "";

function probeServer(timeout = 2500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      resolve(ok);
    };
    try {
      const mod = IS_HTTPS ? https : http;
      // 网关可能要求 Basic Auth，/api/platform/config 在未授权时有时会一直等待。
      // 后台页面入口会立即返回 200/401，都能准确表示服务器已可连接。
      const req = mod.get(ADMIN_URL, { timeout }, (res) => {
        res.resume();
        // 401（需要网关 Basic Auth）也说明域名/网关是通的
        finish(!!res.statusCode && res.statusCode < 500);
      });
      req.on("timeout", () => { req.destroy(); finish(false); });
      req.on("error", () => finish(false));
    } catch (e) {
      finish(false);
    }
  });
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(async () => {
    if (manual !== "offline" || !win || win.isDestroyed()) return;
    if (await probeServer()) loadAdmin();
  }, 3000);
}

function showOffline(detail) {
  if (!win || win.isDestroyed()) return;
  manual = "offline";
  const key = "offline|" + (detail || "");
  startPolling();
  if (key === offlineKey) return;
  offlineKey = key;
  win.loadFile(OFFLINE_HTML, { query: { base: BASE, detail: detail || "" } }).catch(() => {});
}

function showAuthPage(msg) {
  if (!win || win.isDestroyed()) return;
  manual = "auth";
  offlineKey = "";
  stopPolling();
  win.loadFile(AUTH_HTML, { query: { host: BASE_HOST, user: authMemo || "", msg: msg || "" } }).catch(() => {});
}

/* ------------------------------------------------------------------ 本机免密令牌（发行方自用）
 * userData/admin-session.json 存 {"token":"..."}（或纯文本令牌）。
 * 打开后台时以「唯一查询参数 + #token=」带入：hash 不发送到服务器，页面读到后写入本地并抹掉地址栏；
 * 令牌由服务端持久化会话校验（登录一次长期有效、使用中自动续期）。文件不存在则照常走口令登录。 */
const SESSION_FILE = path.join(app.getPath("userData"), "admin-session.json");
function loadAdminToken() {
  try {
    const raw = fs.readFileSync(SESSION_FILE, "utf8").trim();
    if (!raw) return "";
    let tok = raw;
    if (raw.startsWith("{")) {
      try { tok = String(JSON.parse(raw).token || ""); } catch (e) { return ""; }
    }
    tok = String(tok || "").trim();
    return /^[A-Za-z0-9_\-]{20,}$/.test(tok) ? tok : "";
  } catch (e) { return ""; }
}

function loadAdmin() {
  if (!win || win.isDestroyed()) return;
  manual = "";
  offlineKey = "";
  stopPolling();
  const tok = loadAdminToken();
  // 带随机查询参数保证每次都整页加载、重新读取令牌（否则仅 hash 变化可能被当成页内跳转）
  const url = tok ? ADMIN_URL + "?_ops=" + Date.now() + "#token=" + encodeURIComponent(tok) : ADMIN_URL;
  win.loadURL(url).catch(() => {});
}

async function ensureAndLoad() {
  if (!win || win.isDestroyed()) return;
  if (await probeServer()) loadAdmin();
  else showOffline("");
  if (manual === "offline" && !pollTimer) startPolling();
}

/* ------------------------------------------------------------------ 窗口 */

function createWindow() {
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 1080,
    minHeight: 680,
    title: "运营后台",
    backgroundColor: "#08192e",
    autoHideMenuBar: true,
    show: false,
    icon: path.join(__dirname, "assets", "icon.ico"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  win.once("ready-to-show", () => {
    if (win && !win.isDestroyed()) win.show();
  });

  // 新窗口一律外部浏览器打开，本窗口专注运营后台
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url && /^https?:/i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });

  // 站外跳转交给默认浏览器，窗口不离开运营后台
  win.webContents.on("will-navigate", (ev, url) => {
    if (url && !url.startsWith(BASE) && !url.startsWith("file:")) {
      ev.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });

  win.webContents.on("did-fail-load", (ev, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    if (errorCode === -3) return; // ABORTED：被新的导航取代，不算失败
    if (manual === "auth") return; // 授权页流程中，忽略被取消的 401 请求
    if (validatedURL && validatedURL.startsWith(BASE)) {
      showOffline(errorDescription || "");
    }
  });

  win.webContents.on("did-finish-load", () => {
    if (!win || win.isDestroyed()) return;
    if (manual === "" && (win.webContents.getURL() || "").startsWith(BASE)) {
      authTries = 0;
      win.setTitle("运营后台");
    }
  });

  win.on("closed", () => {
    win = null;
    stopPolling();
  });

  ensureAndLoad();
}

/* ------------------------------------------------------------------ 网关 Basic Auth */

function isOurBasicLogin(details, authInfo) {
  if (!authInfo || authInfo.isProxy) return false;
  const scheme = String(authInfo.scheme || "").toLowerCase();
  if (scheme && scheme !== "basic") return false;
  let host = "";
  try { host = new URL(details && details.url ? details.url : BASE).host; } catch (e) { host = BASE_HOST; }
  return host === BASE_HOST;
}

app.on("login", (event, webContents, details, authInfo, callback) => {
  if (!isOurBasicLogin(details, authInfo)) return;
  event.preventDefault();
  const origin = BASE;
  const store = loadAuthStore();
  const saved = decryptCred(store[origin]);
  const cred = sessionCred || saved;
  if (cred && cred.user && authTries < 2) {
    authMemo = cred.user;
    authTries += 1;
    callback(cred.user, cred.pass || "");
    return;
  }
  // 没有保存的账号或连续被拒：取消本次请求，改由软件内置授权页收集
  let msg = "";
  if (cred) {
    msg = "网关账号或口令不正确，请重新输入";
    sessionCred = null;
    if (store[origin]) {
      delete store[origin];
      saveAuthStore(store);
    }
  }
  authTries = 0;
  try { callback("", ""); } catch (e) { /* ignore */ }
  showAuthPage(msg);
});

/* ------------------------------------------------------------------ IPC */

ipcMain.on("ops-admin:retry", () => {
  if (!win || win.isDestroyed()) return;
  offlineKey = "";
  ensureAndLoad();
});

ipcMain.handle("ops-admin:save-auth", (ev, payload) => {
  const user = String((payload && payload.user) || "").trim();
  const pass = String((payload && payload.pass) || "");
  const remember = !!(payload && payload.remember);
  if (!user || !pass) return { ok: false, error: "请填写账号和口令" };
  authMemo = user;
  sessionCred = { user, pass };
  authTries = 0;
  const store = loadAuthStore();
  if (remember) store[BASE] = encryptCred(user, pass);
  else delete store[BASE];
  saveAuthStore(store);
  loadAdmin();
  return { ok: true };
});

ipcMain.handle("ops-admin:forget-auth", () => {
  sessionCred = null;
  authMemo = "";
  const store = loadAuthStore();
  if (store[BASE]) {
    delete store[BASE];
    saveAuthStore(store);
  }
  return { ok: true };
});

/* ------------------------------------------------------------------ 启动 */

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
  app.whenReady().then(() => {
    app.setAppUserModelId("com.nanxi.ops-admin");
    createWindow();
  });
  app.on("before-quit", () => stopPolling());
  app.on("window-all-closed", () => app.quit());
}
