/**
 * machine.js —— 本机机器码（平台激活/登录的硬件绑定标识）
 *
 * 1. 桌面软件内：优先读 preload 注入的 window.__desktopShell.machineCode（由 Windows MachineGuid + 硬件信息哈希，重装不变）；
 * 2. 浏览器访问（调试/预览）：用稳定浏览器指纹或本地存储里的 WEB-XXXX-XXXX-XXXX-XXXX 兜底。
 * 页面通过 window.__platformMachine() 取值；所有平台接口带 X-Platform-Machine 头。
 */
(function () {
  "use strict";
  if (window.__platformMachine) return;
  var KEY = "platform_machine_code_v1";
  var HEX = "0123456789ABCDEF";

  function normalize(v) { return String(v || "").replace(/\s+/g, "").toUpperCase(); }

  function readStored() {
    try { return normalize(localStorage.getItem(KEY) || ""); } catch (e) { return ""; }
  }

  function hash16(text) {
    /* 4 组独立 FNV-1a 32 位混合 → 16 位十六进制，足够区分浏览器调试设备 */
    var h1 = 0x811c9dc5 >>> 0, h2 = 0x9e3779b9 >>> 0, h3 = 0x85ebca6b >>> 0, h4 = 0xc2b2ae35 >>> 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
      h2 = Math.imul(h2 ^ (c + i), 2246822519) >>> 0;
      h3 = Math.imul(h3 ^ (c * 131 + i), 3266489917) >>> 0;
      h4 = Math.imul(h4 ^ (c + i * 17), 668265263) >>> 0;
    }
    function hex8(n) { return ("00000000" + (n >>> 0).toString(16).toUpperCase()).slice(-8); }
    return (hex8(h1) + hex8(h2) + hex8(h3) + hex8(h4)).slice(0, 16);
  }

  function format(code16) {
    return "WEB-" + code16.slice(0, 4) + "-" + code16.slice(4, 8) + "-" + code16.slice(8, 12) + "-" + code16.slice(12, 16);
  }

  function browserMachine() {
    var stored = readStored();
    if (stored) return stored;
    var fp = "";
    try {
      var n = navigator || {};
      var s = window.screen || {};
      fp = [n.platform || "", n.language || "", (n.languages || []).join(","), n.hardwareConcurrency || "",
        n.deviceMemory || "", s.width || 0, s.height || 0, s.colorDepth || 0, window.devicePixelRatio || 1,
        (function () { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) { return ""; } })()].join("|");
    } catch (e) { fp = ""; }
    var code16 = fp ? hash16(fp) : "";
    if (!code16 || code16 === "0000000000000000") {
      var s2 = "";
      try {
        var a = new Uint8Array(8);
        (window.crypto || window.msCrypto).getRandomValues(a);
        for (var i = 0; i < 8; i++) s2 += HEX[a[i] >> 4] + HEX[a[i] & 15];
      } catch (e2) {
        for (var j = 0; j < 16; j++) s2 += HEX[Math.floor(Math.random() * 16)];
      }
      code16 = s2;
    }
    var code = format(code16);
    try { localStorage.setItem(KEY, code); } catch (e3) { /* 隐私模式忽略 */ }
    return code;
  }

  /* 桌面壳机器码：本页在壳主窗里直接读 window；平台门户是嵌在壳主窗里的同源 iframe，
     preload 只注入顶层窗口，这时向上找 parent/top 的 __desktopShell（同源才读得到）。
     否则 iframe 会退回浏览器指纹 WEB- 码，与激活时绑定的 MC- 码不一致而被误判“换机”。 */
  function nativeMachine() {
    var wins = [window];
    try { if (window.parent && window.parent !== window) wins.push(window.parent); } catch (e) { /* ignore */ }
    try { if (window.top && window.top !== window && window.top !== window.parent) wins.push(window.top); } catch (e) { /* ignore */ }
    for (var i = 0; i < wins.length; i++) {
      try {
        var ds = wins[i].__desktopShell;
        var native = ds && (ds.machineCode || (typeof ds.getMachineCode === "function" ? ds.getMachineCode() : ""));
        native = normalize(native);
        if (native) return native;
      } catch (e2) { /* 跨域父窗忽略 */ }
    }
    return "";
  }

  window.__platformMachine = function () {
    var native = nativeMachine();
    if (native) return native;
    return browserMachine();
  };
})();
