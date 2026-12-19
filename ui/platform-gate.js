/**
 * platform-gate.js —— 软件启动门禁（机器码 + 激活码绑定）
 *
 * 放在 ui/index.html <head> 最前面、主界面脚本执行之前同步完成判断：
 *  1. 本机已激活过（/api/platform/device-auth 命中机器码）→ 自动取会话，直接进软件，不再显示登录页；
 *  2. 本地已有会话 → 带机器码校验 /api/platform/me，通过就直接进；
 *  3. 未激活的新机器 → 跳 /ui/platform/?gate=1（首次激活页），激活成功后回到软件。
 * 使用同步 XHR 的原因：必须在主界面 bundle 执行前恢复会话，避免异步等待期间主界面先以未登录态启动。
 * 运营后台 /ui/platform/admin.html 不经过本脚本；演示模式（?demo=1）不启用门禁。
 */
(function () {
  "use strict";
  try {
    var params = new URLSearchParams(window.location.search);
    if (params.get("demo") === "1") return;
  } catch (e) { return; }

  var TOKEN_KEY = "platform_token_v1";

  function machine() {
    try {
      if (typeof window.__platformMachine === "function") return window.__platformMachine();
      var ds = window.__desktopShell;
      var native = ds && (ds.machineCode || (typeof ds.getMachineCode === "function" ? ds.getMachineCode() : ""));
      return String(native || "").replace(/\s+/g, "").toUpperCase();
    } catch (e) { return ""; }
  }

  function gateUrl() {
    var next = window.location.pathname + window.location.search + window.location.hash;
    var url = "/ui/platform/?gate=1";
    if (next && next.indexOf("/ui/") === 0 && next.indexOf("/ui/platform") !== 0) {
      url += "&next=" + encodeURIComponent(next);
    }
    return url;
  }

  function toGate() {
    try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* ignore */ }
    window.location.replace(gateUrl());
  }

  function request(method, url, body, headers) {
    var x = new XMLHttpRequest();
    try {
      x.open(method, url, false); // 同步：门禁必须在 bundle 前出结果（本机/集中服务同源）
      var h = headers || {};
      Object.keys(h).forEach(function (k) { if (h[k]) x.setRequestHeader(k, h[k]); });
      if (body) x.setRequestHeader("Content-Type", "application/json");
      x.send(body ? JSON.stringify(body) : null);
      var data = null;
      try { data = JSON.parse(x.responseText || "null"); } catch (e) { data = null; }
      return { status: x.status, data: data };
    } catch (e) {
      return { status: 0, data: null };
    }
  }

  var mc = machine();
  var token = "";
  try { token = localStorage.getItem(TOKEN_KEY) || ""; } catch (e) { token = ""; }

  if (token) {
    var me = request("GET", "/api/platform/me", null, {
      Authorization: "Bearer " + token,
      "X-Platform-Machine": mc,
    });
    if (me.status === 200) return;          // 会话有效：直接进入软件
    if (me.status === 0) return;            // 网络瞬时异常：不拦，交给主界面自己提示
    try { localStorage.removeItem(TOKEN_KEY); } catch (e2) { /* ignore */ }
  }

  // 没有有效会话：先看本机是否已激活过（机器码换免密会话）
  if (!mc) { toGate(); return; }
  var dev = request("POST", "/api/platform/device-auth", { machineCode: mc }, {
    "X-Platform-Machine": mc,
  });
  if (dev.status === 200 && dev.data && dev.data.token) {
    try { localStorage.setItem(TOKEN_KEY, dev.data.token); } catch (e3) { /* ignore */ }
    return;                                  // 已激活机器：自动登录，不显示登录页
  }
  toGate();                                  // 新机器 / 已解绑 / 账号停用 → 激活页
})();
