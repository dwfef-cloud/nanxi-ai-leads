(function () {
  "use strict";
  if (!window.__DESKTOP_SHELL__ || window.__CHAT_VIEW_ZOOM__) return;

  var minimum = 0.5;
  var maximum = 2;
  var step = 0.1;
  var refreshId = 0;
  var controls = null;

  function invoke(channel, payload) {
    var bridge = window.ipcRenderer;
    if (!bridge || typeof bridge.invoke !== "function")
      return Promise.reject(new Error("桌面通信未就绪"));
    return bridge.invoke(channel, payload || {});
  }

  function render(factor) {
    if (!controls) return;
    var value = Math.max(minimum, Math.min(maximum, Number(factor) || 1));
    controls.dataset.zoomFactor = String(value);
    controls.querySelector("[data-zoom-value]").textContent = Math.round(value * 100) + "%";
    controls.querySelector('[data-zoom-action="out"]').disabled = value <= minimum;
    controls.querySelector('[data-zoom-action="in"]').disabled = value >= maximum;
  }

  function setEnabled() {
    var enabled = !!document.querySelector(".account-card.active");
    if (controls) controls.querySelectorAll("button").forEach(function (button) {
      button.disabled = !enabled;
    });
  }

  async function refresh() {
    var id = ++refreshId;
    setEnabled();
    if (!document.querySelector(".account-card.active")) return;
    try {
      var result = await invoke("get-chat-view-zoom");
      if (id !== refreshId || !result || result.success !== true) return;
      render(result.zoomFactor);
    } catch (_) { /* 窗口尚未就绪时保留上次显示值 */ }
  }

  async function change(amount) {
    if (!document.querySelector(".account-card.active")) return;
    try {
      var current = await invoke("get-chat-view-zoom");
      if (!current || current.success !== true || !current.viewKey) return;
      var factor = amount === 0 ? 1 : Math.max(minimum, Math.min(maximum,
        Math.round((Number(current.zoomFactor || 1) + amount * step) * 10) / 10));
      var result = await invoke("set-chat-view-zoom", {
        viewKey: current.viewKey,
        zoomFactor: factor,
      });
      if (result && result.success) render(result.zoomFactor);
    } catch (_) { /* 缩放失败时不更新界面状态 */ }
  }

  function install() {
    if (controls) return;
    var actions = document.querySelector(".chat-actions");
    if (!actions) return;

    var group = document.createElement("div");
    group.className = "chat-view-zoom";
    group.setAttribute("aria-label", "消息窗口缩放");
    group.innerHTML = '<button type="button" data-zoom-action="out" aria-label="缩小消息窗口" title="缩小消息窗口">-</button>' +
      '<button type="button" data-zoom-value aria-label="恢复消息窗口为 100%" title="恢复 100%">100%</button>' +
      '<button type="button" data-zoom-action="in" aria-label="放大消息窗口" title="放大消息窗口">+</button>';
    group.addEventListener("click", function (event) {
      var button = event.target.closest("button");
      if (!button || button.disabled) return;
      var action = button.getAttribute("data-zoom-action");
      change(action === "in" ? 1 : action === "out" ? -1 : 0);
    });
    actions.appendChild(group);
    controls = group;
    render(1);
    refresh();
  }

  var style = document.createElement("style");
  style.textContent = ".chat-view-zoom{display:inline-flex;align-items:center;gap:3px;padding:2px;border:1px solid rgba(148,163,184,.2);border-radius:6px;background:var(--surface-35,#202a3b)}" +
    ".chat-view-zoom button{min-width:26px;height:24px;padding:0 5px;border:0;border-radius:4px;background:transparent;color:var(--text-secondary,#cbd5e1);font:12px/1 system-ui,sans-serif;cursor:pointer}" +
    ".chat-view-zoom button[data-zoom-value]{min-width:42px;font-size:11px}" +
    ".chat-view-zoom button:hover:not(:disabled){background:rgba(59,130,246,.18);color:var(--text-main,#fff)}" +
    ".chat-view-zoom button:disabled{opacity:.45;cursor:default}";
  document.head.appendChild(style);

  var observer = new MutationObserver(function (records) {
    var selectionChanged = records.some(function (record) {
      return record.type === "attributes" && record.target.matches(".account-card");
    });
    install();
    if (controls && !controls.isConnected) controls = null;
    if (!controls) install();
    setEnabled();
    if (selectionChanged) refresh();
  });
  observer.observe(document.body, {childList: true, subtree: true, attributes: true,
    attributeFilter: ["class"]});
  install();
  var bridge = window.ipcRenderer;
  if (bridge && typeof bridge.on === "function") {
    bridge.on("chat-view-zoom-changed", function (_event, payload) {
      if (!payload || !payload.viewKey) return;
      invoke("get-chat-view-zoom").then(function (result) {
        if (result && result.success && result.viewKey === payload.viewKey)
          render(payload.zoomFactor);
      }).catch(function () {});
    });
  }
  window.__CHAT_VIEW_ZOOM__ = {refresh: refresh};
})();
