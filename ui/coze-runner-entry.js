/**
 * coze-runner-entry.js —— 「视频创作」侧栏入口（扣子工作流运行台）
 *
 * 沿用 history-entry.js 的注入模式：不改编译产物、不覆盖任何已有节点。
 * 克隆侧栏「评论获客」的 nav-item，插到它下方，命名为「视频创作」；
 * 点击后把运行台作为嵌入面板放进主内容区（.main-content），与侧栏/顶栏共存。
 * iframe 用相对路径 ./coze-runner.html（宿主页在 /ui/ 下，绝对路径会 404）。
 * Vue 重渲染若移除注入节点，由 MutationObserver 自动补回。
 */
(function () {
  "use strict";
  if (window.__COZE_RUNNER_ENTRY__) return;
  var params = new URLSearchParams(window.location.search);
  if (params.get("demo") === "1") return;

  var NAV_ID = "coze-nav-entry";
  var PANE_ID = "coze-embed-pane";

  var style = document.createElement("style");
  style.textContent = [
    /* 嵌入面板：盖住主工作区（顶栏 64px 以下），侧栏与顶栏保持可点 */
    ".main-content{position:relative!important}",
    "#" + PANE_ID + "{position:absolute;left:0;right:0;top:64px;bottom:0;z-index:60;",
    "display:flex;flex-direction:column;background:#0b0e14}",
    "#" + PANE_ID + " iframe{flex:1;width:100%;height:100%;border:0;background:#0b0e14}",
    /* 面板打开时，压掉底层其他导航项的高亮，避免同时亮两项 */
    "body.coze-pane-open .nav-item.active:not(#" + NAV_ID + "){background:transparent!important;",
    "color:var(--text-dim)!important;font-weight:400!important;box-shadow:none!important;border-color:transparent!important}",
  ].join("");
  document.documentElement.appendChild(style);

  function navItems() {
    return Array.prototype.slice.call(document.querySelectorAll(".nav-item"));
  }
  function anchorItem() {
    return navItems().filter(function (el) {
      var lab = el.querySelector(".nav-item-label");
      return lab && lab.textContent.trim() === "评论获客";
    })[0] || null;
  }
  function headerTitle() {
    return document.querySelector(".app-header h2");
  }

  var savedTitle = null;
  function markNav(on) {
    document.body.classList.toggle("coze-pane-open", !!on);
    var item = document.getElementById(NAV_ID);
    if (item) item.classList.toggle("active", !!on);
    var h = headerTitle();
    if (on) {
      if (savedTitle === null && h) savedTitle = h.textContent;
      if (h) h.textContent = "视频创作";
    } else if (h && savedTitle !== null) {
      h.textContent = savedTitle;
      savedTitle = null;
    }
  }

  function open() {
    if (document.getElementById(PANE_ID)) return;
    var main = document.querySelector(".main-content");
    if (!main) return;

    var pane = document.createElement("div");
    pane.id = PANE_ID;

    var frame = document.createElement("iframe");
    /* 宿主页在 /ui/ 下：必须用相对路径，绝对 /coze-runner.html 会 404 */
    var runnerUrl = new URL("./coze-runner.html", window.location.href);
    runnerUrl.searchParams.set("embedded", "1");
    frame.src = runnerUrl.href;
    frame.setAttribute("title", "视频创作 · 爆款复刻工作台");

    pane.appendChild(frame);
    main.appendChild(pane);
    document.addEventListener("keydown", onKey);
    markNav(true);
    try {
      var u = new URL(window.location.href);
      if (u.searchParams.get("pane")) {
        u.searchParams.delete("pane");
        window.history.replaceState({}, "", u.pathname + u.search + u.hash);
      }
    } catch (e) { /* 老浏览器忽略 */ }
  }

  function onKey(e) { if (e.key === "Escape") shutdown(); }

  function shutdown() {
    var pane = document.getElementById(PANE_ID);
    if (pane && pane.parentNode) pane.parentNode.removeChild(pane);
    document.removeEventListener("keydown", onKey);
    markNav(false);
  }

  /* 克隆「评论获客」节点：保留 Vue 的 scoped 属性、图标与样式，去掉 Vue 的事件（vnode 事件不在 DOM 上） */
  function buildNav(anchor) {
    var item = anchor.cloneNode(true);
    item.id = NAV_ID;
    item.removeAttribute("title");
    item.setAttribute("title", "视频创作 · 爆款复刻工作台 + 数字人口播");
    item.classList.remove("active");
    var lab = item.querySelector(".nav-item-label");
    if (lab) lab.textContent = "视频创作";
    return item;
  }

  function mountNav() {
    if (document.getElementById(NAV_ID)) return;
    var anchor = anchorItem();
    if (!anchor || !anchor.parentNode) return;
    anchor.parentNode.insertBefore(buildNav(anchor), anchor.nextSibling);
  }

  /* 事件委托：点自己开面板；点其他菜单退出面板（让宿主正常切页） */
  document.addEventListener("click", function (e) {
    var t = e.target;
    while (t && t !== document) {
      if (t.id === NAV_ID) { open(); return; }
      if (t.classList && t.classList.contains("nav-item") && document.getElementById(PANE_ID)) {
        shutdown();
        return;
      }
      t = t.parentNode;
    }
  }, true);

  /* Vue 重渲染补回注入项 / 面板（限频，避免自触发循环） */
  var repairTimer = null;
  function scheduleRepair() {
    if (repairTimer) return;
    repairTimer = setTimeout(function () {
      repairTimer = null;
      var wasOpen = !!document.getElementById(PANE_ID);
      mountNav();
      if (wasOpen && !document.getElementById(PANE_ID)) {
        var main = document.querySelector(".main-content");
        if (main) open();
      } else if (wasOpen) {
        markNav(true);
      }
    }, 80);
  }

  function mount() {
    mountNav();
    /* 宿主首屏可能还未渲染导航，短暂轮询 */
    if (!document.getElementById(NAV_ID)) {
      var tries = 0;
      var timer = setInterval(function () {
        mountNav();
        if (document.getElementById(NAV_ID) || ++tries > 60) clearInterval(timer);
      }, 200);
    }
    /* 脚本位于 <head>，此处 document.body 已存在，才能挂观察者 */
    if (window.MutationObserver && document.body) {
      new MutationObserver(scheduleRepair).observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount);
  } else {
    mount();
  }
  window.__COZE_RUNNER_ENTRY__ = { open: open, close: shutdown };

  if (params.get("pane") === "coze") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function () { setTimeout(open, 300); });
    } else {
      setTimeout(open, 300);
    }
  }
})();
