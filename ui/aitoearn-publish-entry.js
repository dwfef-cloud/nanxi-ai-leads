/**
 * aitoearn-publish-entry.js —— 「作品发布」改为内嵌本机 AIToEarn 发布日历
 *
 * 沿用 coze-runner-entry.js / industry-playbook-entry.js 的注入模式：不改编译 bundle。
 * 点击侧栏或顶栏的「作品发布」后，让宿主照常切到作品发布视图（原生高亮由 Vue 维护），
 * 再在主内容区（顶栏以下）盖一层全尺寸 iframe，加载本机自托管 AIToEarn
 * （D:\workbuddy\aitoearn-selfhost，默认 127.0.0.1:8080）的发布日历页。
 * iframe 带 ?embed=1，由 aitoearn 的 nginx 注入样式隐藏其自带侧栏，避免双层侧栏。
 * 切到其他任何导航项即移除面板；再次点「作品发布」重新加载。
 */
(function () {
  "use strict";
  if (window.__AITOEARN_PUBLISH_ENTRY__) return;
  var params = new URLSearchParams(window.location.search);
  if (params.get("demo") === "1") return;

  var PANE_ID = "aitoearn-publish-pane";
  var LABEL = "作品发布";
  var ORIGIN = (location.protocol === "https:" ? "https:" : "http:") + "//" +
    (location.hostname || "127.0.0.1") + ":8080";
  var PAGE_URL = ORIGIN + "/zh-CN/accounts?embed=1";

  var style = document.createElement("style");
  style.textContent = [
    ".main-content{position:relative!important}",
    "#" + PANE_ID + "{position:absolute;left:0;right:0;top:64px;bottom:0;z-index:62;",
    "display:none;overflow:hidden;background:#fbf9ff}",
    "#" + PANE_ID + ".open{display:block}",
    "#" + PANE_ID + " iframe{position:absolute;inset:0;width:100%;height:100%;border:0;",
    "background:#fff;opacity:0;transition:opacity .2s ease}",
    "#" + PANE_ID + ".ready iframe{opacity:1}",
    "#" + PANE_ID + " .ait-mask{position:absolute;inset:0;display:flex;flex-direction:column;",
    "align-items:center;justify-content:center;gap:10px;padding:24px;text-align:center;",
    "background:#fbf9ff;color:#6b7280;font-size:13px;line-height:1.7}",
    "#" + PANE_ID + ".ready .ait-mask{display:none}",
    "#" + PANE_ID + " .ait-spin{width:18px;height:18px;border:2px solid #e5e7eb;",
    "border-top-color:#7c3aed;border-radius:50%;animation:ait-ea-spin .8s linear infinite}",
    "@keyframes ait-ea-spin{to{transform:rotate(360deg)}}",
    "#" + PANE_ID + " .ait-off{display:none;flex-direction:column;align-items:center;gap:8px}",
    "#" + PANE_ID + ".offline .ait-spin," + "#" + PANE_ID + ".offline .ait-text{display:none}",
    "#" + PANE_ID + ".offline .ait-off{display:flex}",
    "#" + PANE_ID + " .ait-off b{font-size:15px;color:#374151}",
    "#" + PANE_ID + " .ait-off .ait-sub{font-size:12px;color:#9ca3af;max-width:560px;word-break:break-all}",
    "#" + PANE_ID + " .ait-btn{border:1px solid #d1d5db;background:#fff;color:#374151;",
    "border-radius:8px;padding:6px 16px;font-size:13px;cursor:pointer}",
    "#" + PANE_ID + " .ait-btn:hover{background:#f3f4f6}",
  ].join("");
  document.documentElement.appendChild(style);

  function labelOf(item) {
    var lab = item && item.querySelector(".nav-item-label");
    return lab ? lab.textContent.trim() : "";
  }
  /* 只认宿主原生（Vue 维护）的激活项；其他入口克隆出来的 nav-item（id 以 -nav-entry 结尾）不算 */
  function activeNavLabel() {
    var items = document.querySelectorAll(".nav-item.active");
    for (var i = 0; i < items.length; i++) {
      if (items[i].id && /nav-entry$/.test(items[i].id)) continue;
      return labelOf(items[i]);
    }
    return "";
  }
  function otherPaneOpen() {
    return document.body.classList.contains("coze-pane-open") ||
      document.body.classList.contains("playbook-pane-open");
  }
  function paneEl() { return document.getElementById(PANE_ID); }

  /* 面板顶边跟随外壳顶栏实际高度（顶栏在 .main-content 内最上方） */
  function syncTop() {
    var pane = paneEl();
    var main = document.querySelector(".main-content");
    var header = main && main.querySelector(".app-header");
    if (!pane || !main || !header) return;
    try {
      var mt = main.getBoundingClientRect().top;
      var hb = header.getBoundingClientRect().bottom;
      var top = Math.round(hb - mt);
      if (top > 0) pane.style.top = top + "px";
    } catch (e) {}
  }

  var probeTimer = null;
  var retryTimer = null;
  var readyTimer = null;

  function clearTimers() {
    if (probeTimer) { clearTimeout(probeTimer); probeTimer = null; }
    if (retryTimer) { clearInterval(retryTimer); retryTimer = null; }
    if (readyTimer) { clearTimeout(readyTimer); readyTimer = null; }
  }

  function reloadFrame(pane) {
    var frame = pane && pane.querySelector("iframe");
    if (!frame) return;
    pane.classList.remove("ready");
    frame.src = PAGE_URL + "&_r=" + Date.now();
  }

  /* 探测 AIToEarn 是否在跑：no-cors 只要网络通即 resolve，不依赖其 CORS 头 */
  function probeAlive(cb) {
    var done = false;
    var timer = setTimeout(function () {
      if (!done) { done = true; cb(false); }
    }, 2500);
    try {
      fetch(ORIGIN + "/_nhealth", { mode: "no-cors", cache: "no-store" })
        .then(function () { if (!done) { done = true; clearTimeout(timer); cb(true); } })
        .catch(function () { if (!done) { done = true; clearTimeout(timer); cb(false); } });
    } catch (e) {
      if (!done) { done = true; clearTimeout(timer); cb(false); }
    }
  }

  function watchOffline(pane) {
    if (retryTimer) return;
    retryTimer = setInterval(function () {
      if (!pane || !pane.isConnected) { clearInterval(retryTimer); retryTimer = null; return; }
      if (!pane.classList.contains("offline")) return;
      probeAlive(function (ok) {
        if (!ok) return;
        pane.classList.remove("offline");
        reloadFrame(pane);
        armReadyCheck(pane);
      });
    }, 5000);
  }

  function armReadyCheck(pane) {
    if (readyTimer) clearTimeout(readyTimer);
    readyTimer = setTimeout(function () {
      readyTimer = null;
      if (!pane || !pane.isConnected || pane.classList.contains("ready")) return;
      probeAlive(function (ok) {
        if (!pane.isConnected || pane.classList.contains("ready")) return;
        if (ok) return; /* 服务在，只是页面还慢：继续等 iframe load */
        pane.classList.add("offline");
        watchOffline(pane);
      });
    }, 2200);
  }

  function open() {
    var main = document.querySelector(".main-content");
    if (!main) return;
    var pane = paneEl();
    if (pane) {
      pane.classList.add("open");
      syncTop();
      return;
    }

    pane = document.createElement("div");
    pane.id = PANE_ID;
    pane.className = "open";

    var frame = document.createElement("iframe");
    frame.setAttribute("title", "作品发布 · AIToEarn 发布日历");
    frame.setAttribute("allow", "clipboard-read; clipboard-write; fullscreen; autoplay; downloads");
    frame.src = PAGE_URL;
    frame.addEventListener("load", function () {
      var p = paneEl();
      if (!p || !p.contains(frame)) return;
      p.classList.remove("offline");
      p.classList.add("ready");
      if (readyTimer) { clearTimeout(readyTimer); readyTimer = null; }
    });

    var mask = document.createElement("div");
    mask.className = "ait-mask";
    mask.innerHTML =
      '<div class="ait-spin"></div>' +
      '<div class="ait-text">正在打开发布日历…</div>' +
      '<div class="ait-off">' +
        '<b>AIToEarn 发布服务未就绪</b>' +
        '<div>无法连接 ' + ORIGIN.replace(/^https?:/, "") + '，请确认本机 Docker 已启动并运行 aitoearn 容器。</div>' +
        '<div class="ait-sub">启动方式：在 D:\\workbuddy\\aitoearn-selfhost 目录执行 docker compose up -d</div>' +
        '<button type="button" class="ait-btn">重试</button>' +
      '</div>';

    pane.appendChild(frame);
    pane.appendChild(mask);
    main.appendChild(pane);
    syncTop();
    window.addEventListener("resize", syncTop);

    mask.querySelector(".ait-btn").addEventListener("click", function () {
      var p = paneEl();
      if (!p) return;
      p.classList.remove("offline");
      p.classList.remove("ready");
      reloadFrame(p);
      armReadyCheck(p);
    });

    armReadyCheck(pane);
  }

  function close() {
    var pane = paneEl();
    if (pane && pane.parentNode) pane.parentNode.removeChild(pane);
    clearTimers();
  }

  /* 点击侧栏导航（顶栏分组标签的 onclick 也是触发源 nav-item 的 click）：
     - 点「作品发布」：放行给 Vue 切页，切页渲染后把 iframe 面板盖上去
     - 点其他导航项：收起本面板，让宿主/其他入口正常展示 */
  document.addEventListener("click", function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var item = t.closest(".nav-item");
    if (!item) return;
    if (labelOf(item) === LABEL) {
      setTimeout(function () {
        if (!otherPaneOpen()) open();
      }, 30);
    } else {
      close();
    }
  }, true);

  /* Vue 重渲染若把面板/激活态改掉，按「当前是否停在作品发布」自动补回或收起 */
  var repairTimer = null;
  function ensure() {
    var active = activeNavLabel();
    var pane = paneEl();
    if (active === LABEL && !otherPaneOpen()) {
      if (!pane) open();
      else if (!pane.classList.contains("open")) { pane.classList.add("open"); syncTop(); }
    } else if (pane) {
      close();
    }
  }
  function scheduleRepair() {
    if (repairTimer) return;
    repairTimer = setTimeout(function () { repairTimer = null; ensure(); }, 60);
  }

  function mount() {
    ensure();
    var tries = 0;
    var timer = setInterval(function () {
      ensure();
      if (paneEl() || ++tries > 60) clearInterval(timer);
    }, 250);
    if (window.MutationObserver && document.body) {
      new MutationObserver(scheduleRepair).observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();

  window.__AITOEARN_PUBLISH_ENTRY__ = { open: open, close: close };
})();
