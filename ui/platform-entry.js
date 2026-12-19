/**
 * platform-entry.js —— 「AI创作平台」侧栏入口（激活/登录后进入四模块自建创作台）
 *
 * 沿用 coze-runner-entry.js / industry-playbook-entry.js 的注入模式：
 * 不改编译 bundle、不覆盖任何已有节点。克隆侧栏 nav-item，命名为「AI创作平台」；
 * navigation-groups.js 把它编进「内容获客」分组标签页。
 * 点击后在主内容区嵌入 ./platform/index.html（平台门户：爆款复刻 / 视频创作 /
 * 探店视频 / 数字人 / 我的作品 / 账户与充值），与侧栏/顶栏共存。
 * Vue 重渲染若移除注入节点，由 MutationObserver 自动补回。
 */
(function () {
  "use strict";
  if (window.__PLATFORM_ENTRY__) return;
  var params = new URLSearchParams(window.location.search);
  if (params.get("demo") === "1") return; // 演示模式不挂真数据入口

  var NAV_ID = "platform-nav-entry";
  var PANE_ID = "platform-embed-pane";
  var NAV_LABEL = "AI创作平台";

  var style = document.createElement("style");
  style.textContent = [
    ".main-content{position:relative!important}",
    "#" + PANE_ID + "{position:absolute;left:0;right:0;top:64px;bottom:0;z-index:59;",
    "display:none;flex-direction:column;background:var(--bg-app,#04101f)}",
    "#" + PANE_ID + ".open{display:flex}",
    "#" + PANE_ID + " iframe{flex:1;width:100%;height:100%;border:0;background:var(--bg-app,#04101f)}",
    /* 面板打开时压掉底层其他导航项的高亮，避免同时亮两项 */
    "body.platform-pane-open .nav-item.active:not(#" + NAV_ID + "){background:transparent!important;",
    "color:var(--text-dim)!important;font-weight:400!important;box-shadow:none!important;border-color:transparent!important}",
  ].join("");
  document.documentElement.appendChild(style);

  function navItems() {
    return Array.prototype.slice.call(document.querySelectorAll(".nav-item"));
  }
  function anchorItem() {
    var order = ["评论获客", "IP定位"];
    for (var i = 0; i < order.length; i++) {
      var hit = navItems().filter(function (el) {
        var lab = el.querySelector(".nav-item-label");
        return lab && lab.textContent.trim() === order[i];
      })[0];
      if (hit) return hit;
    }
    return navItems().filter(function (el) { return !el.classList.contains("disabled"); })[0] || null;
  }
  function headerTitle() {
    return document.querySelector(".app-header h2");
  }

  var savedTitle = null;
  function markNav(on) {
    document.body.classList.toggle("platform-pane-open", !!on);
    var item = document.getElementById(NAV_ID);
    if (item) item.classList.toggle("active", !!on);
    var h = headerTitle();
    if (on) {
      if (savedTitle === null && h) savedTitle = h.textContent;
      if (h) h.textContent = NAV_LABEL;
    } else if (h && savedTitle !== null) {
      h.textContent = savedTitle;
      savedTitle = null;
    }
  }

  function open() {
    if (document.getElementById(PANE_ID)) {
      document.getElementById(PANE_ID).classList.add("open");
      markNav(true);
      return;
    }
    var main = document.querySelector(".main-content");
    if (!main) return;

    var pane = document.createElement("div");
    pane.id = PANE_ID;
    pane.className = "open";

    var frame = document.createElement("iframe");
    /* 宿主页在 /ui/ 下：必须用相对路径 */
    var portalUrl = new URL("./platform/index.html", window.location.href);
    portalUrl.searchParams.set("embedded", "1");
    frame.src = portalUrl.href;
    frame.setAttribute("title", "AI创作平台");
    frame.setAttribute("allow", "clipboard-read; clipboard-write");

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
    if (pane) pane.classList.remove("open");
    document.removeEventListener("keydown", onKey);
    markNav(false);
  }

  /* 克隆现有 nav-item：保留 Vue 的 scoped 属性、图标与样式 */
  function buildNav(anchor) {
    var item = anchor.cloneNode(true);
    item.id = NAV_ID;
    item.removeAttribute("title");
    item.setAttribute("title", "AI创作平台 · 爆款复刻 / 视频创作 / 探店视频 / 数字人");
    item.classList.remove("active");
    var lab = item.querySelector(".nav-item-label");
    if (lab) lab.textContent = NAV_LABEL;
    var badge = item.querySelector(".nav-message-badge, .nav-locked-badge");
    if (badge && badge.parentNode) badge.parentNode.removeChild(badge);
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
      if (t.classList && t.classList.contains("nav-item") && document.getElementById(PANE_ID) &&
          document.getElementById(PANE_ID).classList.contains("open")) {
        shutdown();
        return;
      }
      t = t.parentNode;
    }
  }, true);

  /* Vue 重渲染补回注入项（限频，避免自触发循环） */
  var repairTimer = null;
  function scheduleRepair() {
    if (repairTimer) return;
    repairTimer = setTimeout(function () {
      repairTimer = null;
      var wasOpen = !!document.getElementById(PANE_ID) && document.getElementById(PANE_ID).classList.contains("open");
      mountNav();
      if (wasOpen) markNav(true);
    }, 80);
  }

  function mount() {
    mountNav();
    if (!document.getElementById(NAV_ID)) {
      var tries = 0;
      var timer = setInterval(function () {
        mountNav();
        if (document.getElementById(NAV_ID) || ++tries > 60) clearInterval(timer);
      }, 200);
    }
    if (window.MutationObserver && document.body) {
      new MutationObserver(scheduleRepair).observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount);
  } else {
    mount();
  }
  window.__PLATFORM_ENTRY__ = { open: open, close: shutdown };

  if (params.get("pane") === "platform") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function () { setTimeout(open, 300); });
    } else {
      setTimeout(open, 300);
    }
  }
})();
