/**
 * desktop-shell/preload.js
 *
 * 向页面世界暴露最小桌面能力：
 *  - __DESKTOP_SHELL: true  → live-bridge 据此把「窗口类通道」交给原生 BrowserView
 *  - __desktopShell.viewInvoke(channel, argsJson) → 主进程处理视图通道
 *  - __desktopShell.onStatus(cb) → 主进程推送视图状态（creator-view-status 等）
 *
 * 不暴露 Node 能力、不暴露远程模块；数据通道仍走页面自己的 fetch（同源 /ipc）。
 */
const { contextBridge, ipcRenderer } = require("electron");
const os = require("os");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

/**
 * 本机机器码（平台激活一机一码绑定）。
 * 首次优先 Windows MachineGuid（重装本软件、换网卡、改主机名都不变），取不到才用
 * 主机名 + 平台 + CPU + 网卡 MAC 的哈希；结果固化到 userData/machine-guid.txt 并缓存优先，
 * 避免受限环境（如沙箱禁 reg.exe）与正常环境算出两套机器码，被误判「已绑定其他电脑」。
 * 渲染进程经 window.__desktopShell.machineCode 读取。
 */
function computeMachineCode() {
  try {
    var cachePath = "";
    try {
      cachePath = path.join(
        process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
        "nanxi-desktop-shell", "machine-guid.txt"
      );
    } catch (e) { cachePath = ""; }
    var cached = "";
    if (cachePath) {
      try { cached = String(fs.readFileSync(cachePath, "utf8") || "").trim().toLowerCase(); } catch (e) {}
    }
    function hashSeed(s) {
      var hex = crypto.createHash("sha256").update(s).digest("hex").toUpperCase().slice(0, 16);
      return "MC-" + hex.slice(0, 4) + "-" + hex.slice(4, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16);
    }
    function fallbackSeed() {
      var parts = ["host:" + os.hostname(), "plat:" + process.platform + ":" + process.arch];
      try { var cpus = os.cpus() || []; if (cpus[0]) parts.push("cpu:" + (cpus[0].model || "")); } catch (e) {}
      try {
        var macs = [];
        var ifs = os.networkInterfaces() || {};
        Object.keys(ifs).forEach(function (k) {
          (ifs[k] || []).forEach(function (ni) {
            if (ni && ni.mac && ni.mac !== "00:00:00:00:00:00" && !ni.internal) macs.push(String(ni.mac).toLowerCase());
          });
        });
        if (macs.length) parts.push("mac:" + macs.sort().join(","));
      } catch (e) {}
      return parts.join("|");
    }
    function saveCache(v) {
      if (!cachePath) return;
      try {
        fs.mkdirSync(path.dirname(cachePath), { recursive: true });
        fs.writeFileSync(cachePath, v, "utf8");
      } catch (e) { /* 缓存写失败不影响 */ }
    }
    // 缓存优先：机器码一经确定就固定，reg.exe 时通时不通也不再变
    if (/^mc-[0-9a-f]{4}(-[0-9a-f]{4}){3}$/.test(cached)) return cached.toUpperCase();
    if (/^[0-9a-f-]{16,64}$/.test(cached)) return hashSeed("machine-guid:" + cached);
    if (process.platform === "win32") {
      try {
        var out = execFileSync(
          "reg",
          ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
          { encoding: "utf8", windowsHide: true, timeout: 1500 },
        );
        var mm = /MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]+)/.exec(String(out || ""));
        if (mm) {
          var guid = mm[1].toLowerCase();
          saveCache(guid);
          return hashSeed("machine-guid:" + guid);
        }
      } catch (e) { /* 受限环境退回硬件组合 */ }
    }
    var code = hashSeed(fallbackSeed());
    saveCache(code);
    return code;
  } catch (e) {
    return "";
  }
}

var MACHINE_CODE = computeMachineCode();

contextBridge.exposeInMainWorld("__DESKTOP_SHELL__", true);
contextBridge.exposeInMainWorld("__desktopShell", {
  version: "1.0.0",
  machineCode: MACHINE_CODE,
  getMachineCode: function () { return MACHINE_CODE; },
  commentLikeReal: true,
  leadgenReal: true,
  leadgenPlanVersion: 4,
  viewInvoke: (channel, argsJson) =>
    ipcRenderer.invoke("desktop:view-invoke", channel, argsJson),
  /* 主进程通知：某个AI平台 内嵌帧的深海军蓝主题已就绪（video 创作/探店/数字人），宿主据此再显示 iframe，
     避免先闪出AI平台 原始页面。payload: { url, path } */
  onGgaiThemed: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_event, payload) => {
      try { cb(payload); } catch (e) { /* 页面回调异常不进主进程 */ }
    };
    ipcRenderer.on("ggai-themed", handler);
    return () => ipcRenderer.removeListener("ggai-themed", handler);
  },
  onStatus: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_event, payload) => {
      try { cb(payload); } catch (e) { /* 页面回调异常不进主进程 */ }
    };
    ipcRenderer.on("view-status", handler);
    return () => ipcRenderer.removeListener("view-status", handler);
  },
});
