/* leadgen-kb-longtail-entry.js —— 评论获客 · 搜索关键词：从知识库「采集长尾词」批量选词追加
 *
 * 场景：知识库 → 行业 → 采集长尾词（抖音搜索下拉联想，存入该行业 keywords._raw.来源 = 抖音长尾词）。
 * 这些词就是用户会在抖音搜索框里敲的词，评论获客的「搜索关键词」入口应该直接搜它们。
 * 做法：在评论获客任务配置弹窗的「搜索关键词（全局，多个关键词用逗号隔开）」标签旁追加一个链接按钮
 *      「从知识库选长尾词」→ 弹出选择器（选行业 / 搜索 / 勾选 / 全选）→ 追加进原生 textarea 并触发 input，
 *      让原来的 antd 表单与保存逻辑原样接管（不改 bundle）。
 */
(function () {
  "use strict";
  var LT_SOURCE = "抖音长尾词";
  var STYLE_ID = "lgkb-style";
  var TOAST_ID = "lgkb-toast";

  var CSS = [
    ".lgkb-entry{margin-left:10px;background:none;border:0;padding:0 4px;height:24px;line-height:24px;color:#3f8dff;font-size:12px;cursor:pointer;white-space:nowrap}",
    ".lgkb-entry:hover{color:#6aa8ff}",
    ".search-keywords-label{flex-wrap:wrap;row-gap:2px}",
    ".lgkb-mask{position:fixed;inset:0;z-index:4000;display:flex;align-items:center;justify-content:center;background:rgba(2,8,18,.66);backdrop-filter:blur(2px)}",
    ".lgkb-dlg{width:min(780px,calc(100vw - 40px));max-height:86vh;display:flex;flex-direction:column;border-radius:14px;border:1px solid rgba(110,160,230,.3);background:linear-gradient(180deg,#102544,#0a1b31);color:#e6eefb;box-shadow:0 24px 60px rgba(0,0,0,.5);font-size:13px}",
    ".lgkb-head{display:flex;align-items:flex-start;gap:10px;padding:16px 18px 10px}",
    ".lgkb-head .grow{flex:1}",
    ".lgkb-title{font-size:15px;font-weight:600;color:#f2f7ff;display:flex;align-items:center;gap:8px}",
    ".lgkb-title em{font-style:normal;font-size:11px;font-weight:500;color:#8ec0ff;border:1px solid rgba(110,170,255,.35);border-radius:999px;padding:1px 8px}",
    ".lgkb-sub{margin-top:5px;font-size:12px;line-height:1.6;color:#8ea9c9}",
    ".lgkb-x{margin-left:auto;flex:none;width:28px;height:28px;border-radius:8px;border:1px solid transparent;background:none;color:#8ea9c9;font-size:14px;cursor:pointer}",
    ".lgkb-x:hover{color:#fff;background:rgba(120,170,255,.12);border-color:rgba(120,170,255,.25)}",
    ".lgkb-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:4px 18px 10px}",
    ".lgkb-bar .grow,.lgkb-foot .grow{flex:1;min-width:8px}",
    ".lgkb-f{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:#8ea9c9}",
    ".lgkb-f select,.lgkb-search input{height:30px;border-radius:8px;border:1px solid rgba(120,170,255,.26);background:rgba(4,16,31,.55);color:#e6eefb;font-size:12px;outline:none;padding:0 8px}",
    ".lgkb-f select{max-width:230px}",
    ".lgkb-f select:focus,.lgkb-search input:focus{border-color:rgba(90,160,255,.75)}",
    ".lgkb-search input{width:230px}",
    ".lgkb-btn{height:30px;padding:0 12px;border-radius:8px;border:1px solid rgba(120,170,255,.28);background:rgba(120,180,255,.07);color:#cfe2ff;font-size:12px;cursor:pointer;white-space:nowrap}",
    ".lgkb-btn:hover{background:rgba(120,180,255,.15);color:#fff}",
    ".lgkb-btn:disabled{opacity:.45;cursor:not-allowed}",
    ".lgkb-btn.lgkb-primary{border-color:transparent;background:linear-gradient(135deg,#3f8dff,#2e7dff);color:#fff;font-weight:600}",
    ".lgkb-btn.lgkb-primary:hover{background:linear-gradient(135deg,#59a1ff,#3a86ff)}",
    ".lgkb-info{padding:0 18px 8px;font-size:12px;color:#8ea9c9;display:flex;gap:8px;flex-wrap:wrap;align-items:center}",
    ".lgkb-info b{color:#8ec0ff;font-weight:600}",
    ".lgkb-info .lgkb-chip{border:1px solid rgba(120,170,255,.25);border-radius:999px;padding:1px 8px;color:#bfe0ff;background:rgba(46,125,255,.1)}",
    ".lgkb-list{flex:1;min-height:140px;overflow:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(172px,1fr));gap:8px;padding:4px 18px 12px;align-content:start}",
    ".lgkb-item{display:flex;align-items:center;gap:7px;min-width:0;padding:7px 9px;border-radius:9px;border:1px solid rgba(120,170,255,.18);background:rgba(4,16,31,.36);color:#c7d8ee;font-size:12.5px;cursor:pointer;text-align:left}",
    ".lgkb-item:hover{border-color:rgba(120,170,255,.45);color:#fff}",
    ".lgkb-item i{flex:none;width:14px;height:14px;border-radius:4px;border:1px solid rgba(140,185,255,.45);background:rgba(4,16,31,.5);position:relative}",
    ".lgkb-item.on{border-color:rgba(63,141,255,.75);background:rgba(46,125,255,.16);color:#fff}",
    ".lgkb-item.on i{border-color:#3f8dff;background:#2e7dff}",
    ".lgkb-item.on i::after{content:'';position:absolute;left:4px;top:1px;width:4px;height:8px;border:solid #fff;border-width:0 2px 2px 0;transform:rotate(45deg)}",
    ".lgkb-item b{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}",
    ".lgkb-item em{flex:none;font-style:normal;font-size:10.5px;color:#7f9dc2}",
    ".lgkb-item.on em{color:#a9ccff}",
    ".lgkb-empty{grid-column:1/-1;padding:26px 8px;text-align:center;color:#7f9dc2;font-size:12.5px;line-height:1.8}",
    ".lgkb-foot{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 18px 14px;border-top:1px solid rgba(110,160,230,.16)}",
    ".lgkb-tip{font-size:12px;color:#8ea9c9}",
    ".lgkb-tip b{color:#8ec0ff}",
    "#lgkb-toast{position:fixed;left:50%;bottom:34px;transform:translateX(-50%);z-index:4200;max-width:70vw;padding:9px 16px;border-radius:10px;border:1px solid rgba(120,170,255,.32);background:#10284a;color:#eaf3ff;font-size:12.5px;box-shadow:0 12px 30px rgba(0,0,0,.45);opacity:0;transition:opacity .18s;pointer-events:none}",
    "#lgkb-toast.show{opacity:1}"
  ].join("\n");

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }
  function installCSS() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement("style");
    st.id = STYLE_ID;
    st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }
  function toast(msg) {
    var t = document.getElementById(TOAST_ID);
    if (!t) { t = document.createElement("div"); t.id = TOAST_ID; document.body.appendChild(t); }
    t.textContent = msg; t.classList.add("show");
    clearTimeout(toast._tm);
    toast._tm = setTimeout(function () { t.classList.remove("show"); }, 3400);
  }
  function ipc(channel, payload) {
    if (!window.ipcRenderer || typeof window.ipcRenderer.invoke !== "function") return Promise.reject(new Error("桌面桥接尚未就绪"));
    return window.ipcRenderer.invoke(channel, payload || {});
  }

  /* ---------- 读取知识库：各行业「采集长尾词」 ---------- */
  function pickKbWords(resp) {
    var d = (resp && resp.data) || resp || {};
    var db = d.db || {};
    var out = [];
    (db.industries || []).forEach(function (x) {
      var name = String((x && x.name) || "").trim(); if (!name) return;
      var words = [], seen = {};
      (x.keywords || []).forEach(function (k) {
        var raw = (k && k._raw) || {};
        if (raw["来源"] !== LT_SOURCE) return;
        var w = String((k && k.text) || "").trim();
        if (!w || seen[w]) return;
        seen[w] = true;
        words.push({
          w: w, score: Number(raw["热度分"]) || 0, hits: Number(raw["命中次数"]) || 0,
          trig: String(raw["触发词"] || ""), core: String(raw["核心词"] || ""), type: String(k.type || "")
        });
      });
      if (!words.length) return;
      words.sort(function (a, b) { return (b.score - a.score) || (b.hits - a.hits) || a.w.localeCompare(b.w, "zh"); });
      out.push({ name: name, words: words });
    });
    out.sort(function (a, b) { return (b.words.length - a.words.length) || a.name.localeCompare(b.name, "zh"); });
    return out;
  }
  function existingSet(text) {
    var m = {};
    String(text || "").split(/[,，、;；\n\r]+/).forEach(function (s) { var t = s.trim(); if (t) m[t] = true; });
    return m;
  }

  /* ---------- 选择器 ---------- */
  var P = null; // {ta, list, ind, q, sel:{}, mask}

  function closePicker() {
    if (P && P.mask && P.mask.parentNode) P.mask.parentNode.removeChild(P.mask);
    P = null;
    document.removeEventListener("keydown", onKey, true);
  }
  function onKey(e) { if (e.key === "Escape" && P) { e.preventDefault(); e.stopPropagation(); closePicker(); } }

  function openPicker(ta) {
    installCSS();
    if (P) closePicker();
    P = { ta: ta, list: null, ind: "", q: "", sel: {}, mask: null };
    var mask = document.createElement("div");
    mask.className = "lgkb-mask";
    mask.innerHTML = '<div class="lgkb-dlg" role="dialog" aria-modal="true" aria-label="从知识库选长尾词">' +
      '<div class="lgkb-head"><div><div class="lgkb-title">从知识库选长尾词<em>采集长尾词</em></div>' +
      '<div class="lgkb-sub">把知识库里采集好的抖音搜索下拉长尾词，批量追加到这里的搜索关键词（全局词库）。追加后仍是原生输入框，可继续手动改；点任务弹窗的「保存」才生效。</div></div>' +
      '<button type="button" class="lgkb-x" data-act="close" aria-label="关闭">✕</button></div>' +
      '<div class="lgkb-bar"><label class="lgkb-f"><span>来源行业</span><select id="lgkbInd" disabled></select></label>' +
      '<div class="lgkb-search"><input id="lgkbQ" placeholder="筛选关键词 / 触发词" autocomplete="off" spellcheck="false"></div>' +
      '<span class="grow"></span>' +
      '<button type="button" class="lgkb-btn" data-act="all">全选当前结果</button>' +
      '<button type="button" class="lgkb-btn" data-act="none">清空选择</button></div>' +
      '<div class="lgkb-info" id="lgkbInfo"></div>' +
      '<div class="lgkb-list" id="lgkbList"><div class="lgkb-empty">正在读取知识库…</div></div>' +
      '<div class="lgkb-foot"><span class="lgkb-tip" id="lgkbTip"></span><span class="grow"></span>' +
      '<button type="button" class="lgkb-btn" data-act="close">取消</button>' +
      '<button type="button" class="lgkb-btn lgkb-primary" data-act="add" disabled>追加到搜索关键词</button></div></div>';
    document.body.appendChild(mask);
    P.mask = mask;
    document.addEventListener("keydown", onKey, true);

    mask.addEventListener("mousedown", function (e) { if (e.target === mask) closePicker(); });
    mask.addEventListener("click", function (e) {
      var b = e.target.closest("[data-act]"); if (!b) return;
      var act = b.getAttribute("data-act");
      if (act === "close") { closePicker(); return; }
      if (act === "all") { currentWords().forEach(function (w) { P.sel[w.w] = true; }); paintList(); return; }
      if (act === "none") { P.sel = {}; paintList(); return; }
      if (act === "add") doAdd();
    });
    mask.addEventListener("input", function (e) {
      if (e.target && e.target.id === "lgkbQ") { P.q = e.target.value || ""; paintList(); }
    });
    mask.addEventListener("change", function (e) {
      if (e.target && e.target.id === "lgkbInd") {
        P.ind = e.target.value; P.q = ""; var q = mask.querySelector("#lgkbQ"); if (q) q.value = ""; paintList();
      }
    });
    // 列表项：事件委托（点击切换勾选）
    mask.querySelector("#lgkbList").addEventListener("click", function (e) {
      var it = e.target.closest(".lgkb-item"); if (!it) return;
      var w = it.getAttribute("data-w"); if (!w) return;
      if (P.sel[w]) delete P.sel[w]; else P.sel[w] = true;
      it.classList.toggle("on", !!P.sel[w]);
      paintInfo();
    });

    ipc("get-knowledge-base", {}).then(function (resp) {
      if (!P || P.mask !== mask) return;
      var list = pickKbWords(resp);
      P.list = list;
      var sel = mask.querySelector("#lgkbInd");
      if (!list.length) {
        sel.innerHTML = '<option value="">（知识库里还没有采集长尾词）</option>';
        mask.querySelector("#lgkbList").innerHTML = '<div class="lgkb-empty">知识库里还没有「采集长尾词」数据。<br>先到「知识库 → 选一个行业 → 采集长尾词」里输入核心词采集，完成后再回来这里选词。</div>';
        paintInfo();
        return;
      }
      sel.disabled = false;
      sel.innerHTML = list.map(function (x) { return '<option value="' + esc(x.name) + '">' + esc(x.name) + "（" + x.words.length + " 个）</option>"; }).join("");
      P.ind = list[0].name; sel.value = P.ind;
      paintList();
    }).catch(function (e) {
      if (!P || P.mask !== mask) return;
      mask.querySelector("#lgkbList").innerHTML = '<div class="lgkb-empty">读取知识库失败：' + esc((e && e.message) || e || "请稍后重试") + "</div>";
    });
  }

  function curIndustry() {
    if (!P || !P.list) return null;
    for (var i = 0; i < P.list.length; i++) if (P.list[i].name === P.ind) return P.list[i];
    return P.list[0] || null;
  }
  function currentWords() {
    var ind = curIndustry(); if (!ind) return [];
    var q = String(P.q || "").trim().toLowerCase();
    if (!q) return ind.words;
    return ind.words.filter(function (w) {
      return w.w.toLowerCase().indexOf(q) >= 0 || w.trig.toLowerCase().indexOf(q) >= 0 || w.core.toLowerCase().indexOf(q) >= 0;
    });
  }
  function paintList() {
    if (!P) return;
    var box = P.mask.querySelector("#lgkbList");
    var ind = curIndustry();
    if (!ind) return;
    var words = currentWords();
    if (!words.length) {
      box.innerHTML = '<div class="lgkb-empty">没有匹配「' + esc(P.q) + "」的长尾词，换个词试试，或清空筛选看全部 " + ind.words.length + " 个。</div>";
    } else {
      box.innerHTML = words.map(function (w) {
        var tip = w.w + (w.trig ? " · 触发词：" + w.trig : "") + (w.core ? " · 核心词：" + w.core : "") + " · 热度 " + w.score + " · 命中 " + w.hits + " 次" + (w.type ? " · " + w.type : "");
        return '<button type="button" class="lgkb-item' + (P.sel[w.w] ? " on" : "") + '" data-w="' + esc(w.w) + '" title="' + esc(tip) + '"><i></i><b>' + esc(w.w) + "</b><em>" + w.score + "</em></button>";
      }).join("");
    }
    paintInfo();
  }
  function paintInfo() {
    if (!P) return;
    var mask = P.mask, ind = curIndustry();
    var ex = existingSet(P.ta ? P.ta.value : "");
    var selAll = Object.keys(P.sel);
    var fresh = selAll.filter(function (w) { return !ex[w]; });
    var dup = selAll.length - fresh.length;
    var info = mask.querySelector("#lgkbInfo");
    if (info) {
      if (!ind) { info.innerHTML = ""; }
      else {
        info.innerHTML = "当前筛选 <b>" + currentWords().length + "</b> / 共 <b>" + ind.words.length + "</b> 个长尾词（按热度分排序）" +
          (selAll.length ? ' · 已选 <span class="lgkb-chip">' + selAll.length + " 个</span>" + (dup ? ' · <span class="lgkb-chip">' + dup + " 个已在关键词里，会跳过</span>" : "") : "");
      }
    }
    var tip = mask.querySelector("#lgkbTip");
    if (tip) {
      if (!ind) tip.textContent = "";
      else if (!selAll.length) tip.textContent = "勾选要追加的长尾词（可多选）；搜索关键词里已有 " + Object.keys(ex).length + " 个词。";
      else tip.innerHTML = "将追加 <b>" + fresh.length + "</b> 个到搜索关键词" + (dup ? "（另有 " + dup + " 个已存在，自动跳过）" : "") + "。";
    }
    var btn = mask.querySelector('[data-act="add"]');
    if (btn) {
      btn.disabled = fresh.length <= 0;
      btn.textContent = fresh.length > 0 ? "追加 " + fresh.length + " 个到搜索关键词" : "追加到搜索关键词";
    }
  }
  function doAdd() {
    if (!P || !P.ta) return;
    var ex = existingSet(P.ta.value);
    var add = Object.keys(P.sel).filter(function (w) { return !ex[w]; });
    if (!add.length) return;
    // 保持勾选顺序按行业热度排序更稳定：按当前词表顺序重排
    var order = {};
    (P.list || []).forEach(function (x) { x.words.forEach(function (w, i) { order[w.w] = i; }); });
    add.sort(function (a, b) { return (order[a] == null ? 1e9 : order[a]) - (order[b] == null ? 1e9 : order[b]); });
    var cur = String(P.ta.value || "").replace(/\s+$/, "");
    var sep = !cur ? "" : (/[,，]\s*$/.test(cur) ? " " : "，");
    var next = cur + sep + add.join("，");
    var ta = P.ta;
    ta.value = next;
    try { ta.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) { /* ignore */ }
    try { ta.dispatchEvent(new Event("change", { bubbles: true })); } catch (e) { /* ignore */ }
    var skipped = Object.keys(P.sel).length - add.length;
    closePicker();
    toast("已追加 " + add.length + " 个搜索关键词" + (skipped ? "（" + skipped + " 个已存在，已跳过）" : "") + "，点任务弹窗的「保存」后生效");
  }

  /* ---------- 往评论获客任务配置的搜索关键词标签旁挂入口 ---------- */
  /* 「新建任务」弹窗与「编辑任务」弹窗的容器类名不一样（新建是普通 .ant-modal，没有 .leadgen-config-modal），
     所以按标签本身找，凡是可见弹窗里的「搜索关键词（全局…）」都挂上入口。 */
  function injectInto(lab) {
    if (!lab || lab.querySelector(".lgkb-entry")) return;
    var b = document.createElement("button");
    b.type = "button";
    b.className = "ant-btn ant-btn-link ant-btn-sm lgkb-entry";
    b.innerHTML = "<span>从知识库选长尾词</span>";
    b.title = "把知识库当前行业「采集长尾词」的抖音搜索下拉长尾词，批量追加到搜索关键词";
    b.addEventListener("click", function (e) {
      e.preventDefault(); e.stopPropagation();
      var field = lab.closest(".field") || lab.parentElement;
      var ta = field && field.querySelector("textarea");
      if (!ta) { toast("没找到搜索关键词输入框，请刷新后重试"); return; }
      openPicker(ta);
    });
    lab.appendChild(b);
    installCSS();
  }
  function inject() {
    var labs = document.querySelectorAll(".search-keywords-label");
    for (var i = 0; i < labs.length; i++) {
      var lab = labs[i];
      if (!lab.getClientRects().length) continue;       // 不可见（弹窗没开/已隐藏）的跳过
      injectInto(lab);
    }
  }

  function boot() {
    installCSS();
    setInterval(function () { try { inject(); } catch (e) { /* ignore */ } }, 500);
    window.addEventListener("DOMContentLoaded", function () { try { inject(); } catch (e) { /* ignore */ } });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
})();
