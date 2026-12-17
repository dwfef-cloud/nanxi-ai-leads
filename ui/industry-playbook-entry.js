/**
 * industry-playbook-entry.js —— 「行业获客方案库」侧栏入口
 *
 * 沿用 coze-runner-entry.js / history-entry.js 的注入模式：
 * 不改编译 bundle、不覆盖任何已有节点。克隆侧栏「线索库」的 nav-item，
 * 插入到「线索库」下方，命名为「行业获客方案库」；点击后把方案库
 * 作为嵌入面板放进主内容区（.main-content），与侧栏/顶栏共存。
 *
 * iframe 用相对路径 ./industry-playbook/index.html?embedded=1
 * （宿主页在 /ui/ 下，绝对路径会 404；?embedded=1 让方案库收起自身导航，
 *  避免出现双层侧栏与重复顶栏）。
 * Vue 重渲染若移除注入节点，由 MutationObserver 自动补回。
 */
(function () {
  "use strict";
  if (window.__INDUSTRY_PLAYBOOK_ENTRY__) return;
  var params = new URLSearchParams(window.location.search);
  if (params.get("demo") === "1") return; // 演示模式不挂真数据入口

  var NAV_ID = "industry-playbook-nav-entry";
  var PANE_ID = "industry-playbook-embed-pane";

  var style = document.createElement("style");
  style.textContent = [
    ".main-content{position:relative!important}",
    "#" + PANE_ID + "{position:absolute;left:0;right:0;top:64px;bottom:0;z-index:58;",
    "display:none;flex-direction:column;background:var(--bg-app,#04101f)}",
    "#" + PANE_ID + ".open{display:flex}",
    "#" + PANE_ID + " iframe{flex:1;width:100%;height:100%;border:0;background:transparent}",
    /* 面板打开时压掉底层其他导航项高亮，避免同时亮两项 */
    "body.playbook-pane-open .nav-item.active:not(#" + NAV_ID + "){background:transparent!important;",
    "color:var(--text-dim)!important;font-weight:400!important;box-shadow:none!important;border-color:transparent!important}",
  ].join("");
  document.documentElement.appendChild(style);

  function navItems() {
    return Array.prototype.slice.call(document.querySelectorAll(".nav-item"));
  }
  function anchorItem() {
    // 锚定「评论获客」——入口要放在它「上面」。
    // 不用「线索库」：该菜单被 navigation-groups 分组隐藏，插入后位置会错乱。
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

  /* 主题同步：方案库页面自身写死 data-theme="dark"，宿主切浅色时必须跟着切，
     否则全局配色会在这一页破口（白壳里嵌一块深色面板）。 */
  function currentTheme() {
    var t = document.documentElement.getAttribute("data-theme");
    if (t === "light" || t === "dark") return t;
    try {
      return localStorage.getItem("ui_theme") === "light" ? "light" : "dark";
    } catch (e) { return "dark"; }
  }

  function applyFrameTheme(frame) {
    if (!frame) return;
    var theme = currentTheme();
    try {
      var doc = frame.contentDocument;
      if (doc && doc.documentElement) {
        doc.documentElement.setAttribute("data-theme", theme);
        doc.documentElement.style.colorScheme = theme;
      }
    } catch (e) { /* 跨源或未就绪：等 load 事件再试 */ }
  }

  function watchTheme() {
    if (window.__PLAYBOOK_THEME_WATCH__) return;
    window.__PLAYBOOK_THEME_WATCH__ = true;
    if (window.MutationObserver) {
      new MutationObserver(function () {
        var f = document.querySelector("#" + PANE_ID + " iframe");
        if (f) applyFrameTheme(f);
      }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    }
    window.addEventListener("storage", function (e) {
      if (e.key && e.key !== "ui_theme") return;
      var f = document.querySelector("#" + PANE_ID + " iframe");
      if (f) applyFrameTheme(f);
    });
  }

  function markNav(on) {
    document.body.classList.toggle("playbook-pane-open", !!on);
    var item = document.getElementById(NAV_ID);
    if (item) item.classList.toggle("active", !!on);
    var h = headerTitle();
    if (on) {
      if (savedTitle === null && h) savedTitle = h.textContent;
      if (h) h.textContent = "行业获客方案库";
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
    var runnerUrl = new URL("./industry-playbook/index.html", window.location.href);
    runnerUrl.searchParams.set("embedded", "1");
    runnerUrl.searchParams.set("theme", currentTheme());
    frame.src = runnerUrl.href;
    frame.setAttribute("title", "行业获客方案库");
    frame.setAttribute("allow", "clipboard-read; clipboard-write");
    frame.addEventListener("load", function () { applyFrameTheme(frame); });
    watchTheme();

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
    item.setAttribute("title", "行业获客方案库 · 33 行业 / 关键词 / 1200 评论 / 交付方案");
    item.classList.remove("active");
    var lab = item.querySelector(".nav-item-label");
    if (lab) lab.textContent = "行业获客方案库";
    var badge = item.querySelector(".nav-message-badge, .nav-locked-badge");
    if (badge && badge.parentNode) badge.parentNode.removeChild(badge);
    return item;
  }

  /* 宿主 navigation-groups.js 用 CSS order 重排菜单：IP定位/养号/评论获客/实况大屏
     是负 order 排在前面，分组是正 order 排在后面。要让入口稳定落在「评论获客」
     正上方，必须给它一个比评论获客略小、比养号略大的 order。
     本脚本在 navigation-groups 之后加载，此时 order 已设好，可直接读锚点。 */
  function placeBeforeAnchor(item, anchor) {
    var host = (anchor.parentElement && anchor.parentElement.parentElement &&
      anchor.parentElement.parentElement.classList.contains("nav-menu"))
      ? anchor.parentElement : anchor;
    var order = parseFloat(host.style.order);
    /* CSS order 只认整数：取「评论获客」(-6) 前方第二个槽位 -8，给「内容获客」分组留出 -7
       （宿主给直连项按 3 留间隔） */
    if (!isNaN(order)) item.style.order = String(Math.floor(order) - 2);
    // 插到锚点前面（同一父容器、同一 flex 层，order 才能正确参与排序）
    if (item.nextSibling !== anchor) {
      anchor.parentNode.insertBefore(item, anchor);
    }
    return item;
  }

  function mountNav() {
    var anchor = anchorItem();
    if (!anchor || !anchor.parentNode) return;
    var item = document.getElementById(NAV_ID);
    if (!item) {
      item = buildNav(anchor);
      placeBeforeAnchor(item, anchor);
    } else {
      // 已存在也要重排（Vue 重渲染或 order 变化后纠正位置）
      placeBeforeAnchor(item, anchor);
    }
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
  window.__INDUSTRY_PLAYBOOK_ENTRY__ = { open: open, close: shutdown };

  if (params.get("pane") === "playbook") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function () { setTimeout(open, 300); });
    } else {
      setTimeout(open, 300);
    }
  }
})();
