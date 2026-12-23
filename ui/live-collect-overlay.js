/**
 * live-collect-overlay.js —— 线索采集（MediaCrawler）实况画面：把采集窗口的实时抓帧
 * 画到实况大屏对应账号的卡片里（注入式，不改大屏渲染逻辑，只往 .task-window 里叠一层 <img>）。
 *
 * 数据来源：后端 /live-collect/frames（账号 → 抓帧状态）+ /live-collect/frame/<key>（JPEG）。
 * 对应关系：大屏卡片节点带 data-account="<账号id>"（Dashboard bundle 里给 .task-window 打的标记），
 * 采集子进程按 MC_ACCOUNT_ID 把画面写到 live_collect/<账号id>.jpg。
 */
(function () {
  if (window.__LIVE_COLLECT_OVERLAY__) return;
  window.__LIVE_COLLECT_OVERLAY__ = true;

  var POLL_MS = 1000;

  function findCard(accountId) {
    var cards = document.querySelectorAll(".task-window[data-account]");
    for (var i = 0; i < cards.length; i++) {
      if (cards[i].getAttribute("data-account") === String(accountId)) return cards[i];
    }
    return null;
  }

  function layerOf(card) {
    var children = card.children;
    for (var i = 0; i < children.length; i++) {
      if (children[i].classList && children[i].classList.contains("live-collect-layer")) return children[i];
    }
    var layer = document.createElement("div");
    layer.className = "live-collect-layer";
    // 盖在卡片内容区（顶部 24px 是窗口标题栏）；层级高于「画面已暂停」遮罩（z-index:11），
    // 但 pointer-events:none，卡片点击/停止按钮仍可正常操作。
    layer.style.cssText = "position:absolute;left:0;right:0;top:24px;bottom:0;z-index:12;" +
      "background:#0b0f19;overflow:hidden;pointer-events:none;";
    var img = document.createElement("img");
    img.className = "live-collect-img";
    img.alt = "采集实况";
    img.style.cssText = "width:100%;height:100%;object-fit:contain;display:none;background:#0b0f19;";
    var tip = document.createElement("div");
    tip.className = "live-collect-tip";
    tip.style.cssText = "position:absolute;left:0;right:0;top:0;bottom:0;display:flex;align-items:center;" +
      "justify-content:center;color:#93a4bf;font-size:12px;letter-spacing:.5px;text-align:center;padding:0 16px;";
    tip.textContent = "采集窗口启动中，正在等待首帧…";
    var badge = document.createElement("div");
    badge.className = "live-collect-badge";
    badge.textContent = "采集实况 · 实时抓帧";
    badge.style.cssText = "position:absolute;left:8px;top:8px;padding:1px 7px;border-radius:4px;" +
      "background:rgba(8,15,30,.72);color:#7dd3fc;font-size:10px;" +
      "border:1px solid rgba(125,211,252,.35);line-height:18px;";
    layer.appendChild(img);
    layer.appendChild(tip);
    layer.appendChild(badge);
    card.appendChild(layer);
    return layer;
  }

  function applyFrames(frames) {
    var shown = {};
    for (var i = 0; i < frames.length; i++) {
      var f = frames[i];
      if (!f || !f.accountId || !f.active) continue;
      var card = findCard(f.accountId);
      if (!card) continue;
      shown[f.accountId] = true;
      var layer = layerOf(card);
      var img = layer.querySelector(".live-collect-img");
      var tip = layer.querySelector(".live-collect-tip");
      if (!img || !tip) continue;
      if (f.hasFrame && f.capturedAt) {
        var src = "/live-collect/frame/" + encodeURIComponent(f.key) + "?t=" + encodeURIComponent(f.capturedAt);
        if (img.getAttribute("data-src") !== src) {
          img.setAttribute("data-src", src);
          img.src = src;
        }
        img.style.display = "block";
        tip.style.display = "none";
      } else {
        img.style.display = "none";
        tip.style.display = "flex";
        tip.textContent = f.error ? ("采集窗口异常：" + f.error) : "采集窗口启动中，正在等待首帧…";
      }
    }
    var layers = document.querySelectorAll(".task-window[data-account] > .live-collect-layer");
    for (var j = 0; j < layers.length; j++) {
      var parent = layers[j].parentElement;
      var acc = parent ? (parent.getAttribute("data-account") || "") : "";
      if (!shown[acc] && layers[j].parentNode) layers[j].parentNode.removeChild(layers[j]);
    }
  }

  function poll() {
    if (typeof fetch !== "function") return;
    fetch("/live-collect/frames", { cache: "no-store" })
      .then(function (resp) { return resp.ok ? resp.json() : null; })
      .then(function (data) {
        if (data && data.success && Array.isArray(data.frames)) applyFrames(data.frames);
      })
      .catch(function () { /* 后端暂时不可达：保留上一帧，下一轮再试 */ });
  }

  setInterval(poll, POLL_MS);
  setTimeout(poll, 1200);
  window.addEventListener("hashchange", poll);
})();
