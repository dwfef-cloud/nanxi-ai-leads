/* 平台门户 · 四大模块工作台（公共内核：状态 / 报价 / 生成 / 作品 / 弹层 / 事件总线）
   由 portal.js 的 window.__Portal 提供状态与接口；各模块脚本向 window.__PM 注册自己的渲染与处理器。 */
(function () {
  "use strict";
  var P = window.__Portal;
  if (!P) { return; }
  var S = P.S, api = P.api, esc = P.esc, money = P.money, fmtTime = P.fmtTime, toast = P.toast;
  var viewEl = document.getElementById("view");
  var modalRoot = document.getElementById("modalRoot");

  function freshUI() {
    return {
      video: { panelTab: "ex", topicId: "" },
      store: { panelTab: "ex", scroll: 0 },
      avatar: { view: "flow", running: false, canceled: false, progress: 0, stage: "空闲", logs: [], importedUrl: "", voices: null }
    };
  }
  var PM = {
    P: P, S: S, UI: freshUI(),
    esc: esc, money: money, fmtTime: fmtTime, toast: toast, api: api, tokenQuery: P.tokenQuery,
    clickHandlers: [], changeHandlers: [], inputHandlers: [], validate: {},
    worksCache: { video: null, store: null, avatar: null }
  };
  window.__PM = PM;

  /* ---------------- 小工具 ---------------- */
  PM.ext = function (module) {
    S.extra[module] = S.extra[module] || {};
    return S.extra[module];
  };
  PM.sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  PM.paramOfType = function (model, type) {
    var sc = (model && model.schema) || [];
    for (var i = 0; i < sc.length; i++) if (sc[i].type === type) return sc[i];
    return null;
  };
  PM.paramMax = function (p, dflt) { return p && p.maxSize ? p.maxSize : dflt; };
  PM.fileUrl = function (w, i) { return P.fileUrl(w, i); };
  PM.selectedLabel = function (p, pv) {
    var v = pv[p.key] !== undefined ? pv[p.key] : (p.options && p.options[0] && p.options[0].value);
    var lab = v === undefined || v === null ? "" : String(v);
    (p.options || []).forEach(function (o) { if (String(o.value) === String(v)) lab = o.label; });
    return lab;
  };
  PM.modelOptionsHtml = function (module, selectedId) {
    var list = S.models[module] || [];
    function opt(m) { return '<option value="' + esc(m.id) + '"' + (m.id === selectedId ? " selected" : "") + '>' + esc(m.title) + '</option>'; }
    if (module === "video") {
      var vids = list.filter(function (m) { return m.type !== "image"; });
      var imgs = list.filter(function (m) { return m.type === "image"; });
      if (vids.length && imgs.length) {
        return '<optgroup label="视频模型">' + vids.map(opt).join("") + '</optgroup>' +
          '<optgroup label="图片模型">' + imgs.map(opt).join("") + '</optgroup>';
      }
    }
    return list.map(opt).join("");
  };
  /* 视频/探店底部的「视频设置」摘要与弹层 */
  PM.settingsSummary = function (module) {
    var model = P.currentModel(module); if (!model) return "默认参数";
    var pv = S.params[module] || {}; var parts = [];
    (model.schema || []).forEach(function (p) {
      if (p.type !== "select") return;
      var lab = PM.selectedLabel(p, pv);
      if (lab) parts.push(lab);
    });
    return parts.length ? parts.join(" · ") : "默认参数";
  };
  PM.settingsPopHtml = function (module) {
    var model = P.currentModel(module); if (!model) return "";
    var pv = S.params[module] || {};
    var sels = (model.schema || []).filter(function (p) { return p.type === "select"; });
    if (!sels.length) return '<div class="tiny muted" style="padding:4px 2px">当前模型无可选参数</div>';
    return sels.map(function (p) {
      var v = pv[p.key] !== undefined ? pv[p.key] : (p.options && p.options[0] && p.options[0].value);
      return '<label>' + esc(p.label || p.key) + '<select data-p="' + module + ':' + esc(p.key) + '">' +
        (p.options || []).map(function (o) {
          return '<option value="' + esc(String(o.value)) + '"' + (String(o.value) === String(v) ? " selected" : "") + '>' + esc(o.label) + '</option>';
        }).join("") + '</select></label>';
    }).join("");
  };
  PM.updateSettingsSummary = function (module) {
    var txt = PM.settingsSummary(module);
    Array.prototype.forEach.call(document.querySelectorAll('[data-set-summary="' + module + '"]'), function (el) { el.textContent = txt; });
  };
  PM.closePops = function () {
    Array.prototype.forEach.call(document.querySelectorAll(".vd-ctl.open"), function (el) { el.classList.remove("open"); });
  };

  /* ---------------- AI 价目（/ai/prices，供按钮展示 "（¥0.30）"） ---------------- */
  PM.aiPrices = null;
  PM.loadAiPrices = async function (force) {
    if (PM.aiPrices && !force) return PM.aiPrices;
    try {
      var r = await api("/ai/prices");
      PM.aiPrices = (r && r.prices) || {};
    } catch (e) { PM.aiPrices = PM.aiPrices || {}; }
    return PM.aiPrices;
  };
  PM.aiPrice = function (key) {
    var v = PM.aiPrices ? PM.aiPrices[key] : null;
    return v === null || v === undefined ? null : Number(v);
  };
  PM.aiCost = function (key) {
    var c = PM.aiPrice(key);
    return "";
  };

  /* ---------------- 模型加载 ---------------- */
  var loading = {};
  PM.loading = loading;
  PM.ensureModels = async function (module, force) {
    var list = S.models[module];
    if (force || !list || !list.length) {
      if (!loading[module]) {
        loading[module] = (async function () {
          var res = await api("/models?module=" + encodeURIComponent(module));
          var items = res || [];
          if (module === "video") {
            // 双保险：视频创作保留「生视频 + 生成图片」两类模型，剔除无 prompt 的工具模型（旧后端/缓存仍可能混入）；
            // 视频模型排前、图片模型排后
            items = items.filter(function (m) {
              if (!m || (m.type !== "video" && m.type !== "image")) return false;
              return (m.schema || []).some(function (p) { return p && p.key === "prompt"; });
            });
            items.sort(function (a, b) { return (a.type === "video" ? 0 : 1) - (b.type === "video" ? 0 : 1); });
          }
          S.models[module] = items;
          return S.models[module];
        })();
      }
      try { list = await loading[module]; } finally { delete loading[module]; }
    }
    if (!list || !list.length) throw new Error("平台暂未配置可用模型，请联系平台运营");
    if (!P.currentModel(module)) {
      var pick = list[0];
      if (module === "video") {
        for (var i = 0; i < list.length; i++) if (list[i].type === "video") { pick = list[i]; break; }
      }
      P.selectModel(module, pick.id);
    }
    return list;
  };
  PM.sync = function (module) {
    var fn = PM["sync_" + module];
    if (fn) { try { fn(); } catch (e) { /* ignore */ } }
  };
  PM.retryHtml = function (module, msg) {
    return '<div class="mx-page"><div class="empty" style="margin:auto;max-width:430px"><b>模型加载失败</b>' + esc(msg || "请稍后重试") +
      '<div style="margin-top:12px"><button type="button" class="btn ghost sm" data-mx-retry="' + module + '">重新加载</button></div></div></div>';
  };

  /* ---------------- 报价刷新 ---------------- */
  PM.onQuote = function (module) {
    var q = S.quote[module] || null, err = S.quoteErr[module] || "", busy = !!S.busy[module];
    var model = P.currentModel(module);
    var txt = "";
    Array.prototype.forEach.call(document.querySelectorAll('[data-mq="' + module + '"]'), function (el) {
      el.textContent = txt;
      if (err) el.title = err; else el.removeAttribute("title");
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-mgen="' + module + '"]'), function (btn) {
      btn.disabled = busy || !!err || !q || !model;
    });
    if (module === "avatar" && PM.refreshAvatarAuto) { try { PM.refreshAvatarAuto(); } catch (e) { /* ignore */ } }
  };

  /* ---------------- 提交生成（四模块共用） ---------------- */
  /* 视频/探店提交成功后自动切到右栏「我的作品」并预置生成中卡片，避免停在「作品示例」看不到任务状态 */
  PM.showWorksAfterGenerate = function (module, works) {
    if (module !== "video" && module !== "store") return;
    if (!works || !works.length) return;
    var c = PM.worksCache[module];
    if (!c) c = PM.worksCache[module] = { items: [], loaded: true, loading: false, error: "" };
    var seen = {};
    works.forEach(function (w) { seen[w.id] = 1; });
    c.items = works.concat((c.items || []).filter(function (x) { return !seen[x.id]; })).slice(0, 30);
    c.loaded = true; c.error = "";
    if (PM.UI[module]) PM.UI[module].panelTab = "works";
    if (S.view === module) PM.repaintPanel(module);
  };
  PM.generate = async function (module, opts) {
    opts = opts || {};
    if (S.busy[module]) return null;
    var model = P.currentModel(module);
    if (!model) { toast("请先选择模型", true); return null; }
    PM.sync(module);
    if (PM.validate[module]) {
      var verr = PM.validate[module]();
      if (verr) { toast(verr, true); return null; }
    }
    if (module === "avatar" && PM.avatarPromptText) {
      S.params.avatar = S.params.avatar || {};
      S.params.avatar.prompt = PM.avatarPromptText();
    }
    var params = P.buildParams(module) || {};
    S.busy[module] = true;
    PM.onQuote(module);
    try {
      var body = { module: module, modelId: model.id, params: params, segments: module === "bokuan" ? P.segOf(module) : 1 };
      if (opts.title) body.title = String(opts.title).slice(0, 80);
      var res = await api("/generate", { method: "POST", body: body });
      var works = (res && res.works) || [];
      S.results[module] = works.concat(S.results[module] || []).slice(0, 20);
      works.forEach(function (w) { P.watchWork(w.id, module); });
      PM.showWorksAfterGenerate(module, works);
      if (!opts.silent) toast("已提交生成");
      P.refreshMe();
      return res;
    } catch (e) {
      if (!opts.silent) toast(e.message || "提交失败", true);
      if (opts.onError) opts.onError(e);
      return null;
    } finally {
      S.busy[module] = false;
      PM.onQuote(module);
    }
  };

  /* ---------------- 模块作品列表（作品示例面板 / 数字人作品页） ---------------- */
  function wc(module) {
    if (!PM.worksCache[module]) PM.worksCache[module] = { items: [], loaded: false, loading: false, error: "" };
    return PM.worksCache[module];
  }
  PM.workExCard = function (w) {
    var badge = '<span class="badge-tl">' + esc(w.title || "未命名作品") + '</span>';
    if (w.status === "succeeded" && w.files && w.files.length && !w.files[0].pending) {
      var url = P.fileUrl(w, 0);
      if (w.kind === "image") {
        return '<div class="ex-card">' + badge + '<img src="' + esc(url) + '" alt="" data-img-zoom="' + esc(url) + '" data-img-zoom-title="' + esc(w.title || "") + '" title="点击放大" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:1;cursor:zoom-in"></div>';
      }
      return '<div class="ex-card">' + badge + '<video src="' + esc(url) + '" controls playsinline preload="metadata"></video></div>';
    }
    if (w.status === "failed") {
      return '<div class="ex-card">' + badge + '<div class="poster"><span class="big">⚠️</span><span class="sub">' + esc(w.error || "生成失败，费用已退回") + '</span></div>' +
        '<div class="ctrl"><span class="sp"></span><button type="button" class="av-btn tiny danger" data-mx-delwork="' + esc(w.id) + '" data-mx-mod="' + esc(w.module) + '">删除</button></div></div>';
    }
    return '<div class="ex-card">' + badge + '<div class="status-overlay"><span class="spinner"></span><span>' + (w.status === "running" ? "生成中…" : "排队中…") + '</span></div></div>';
  };
  PM.worksTabHtml = function (module) {
    var c = PM.worksCache[module];
    if (!c || (!c.loaded && !c.loading)) return '<div class="ex-empty">加载中…</div>';
    if (!c.loaded && c.loading) return '<div class="ex-empty"><span class="spinner"></span> 加载我的作品…</div>';
    if (c.error && !(c.items && c.items.length)) return '<div class="ex-empty">加载失败：' + esc(c.error) + '</div>';
    if (!c.items || !c.items.length) return '<div class="ex-empty">还没有作品，在左侧填写内容后点击生成，成品会出现在这里。</div>';
    return '<div class="mx-ex-grid" id="' + module + 'WorksGrid">' + c.items.map(PM.workExCard).join("") + '</div>';
  };
  PM.loadModuleWorks = async function (module, force) {
    var c = wc(module);
    if (c.loading) return;
    if (c.loaded && !force) return;
    c.loading = true;
    if (!c.loaded) {
      c.loaded = false;
      if (S.view === module && (module === "video" || module === "store") && (PM.UI[module].panelTab || "ex") === "works") PM.repaintPanel(module);
    }
    try {
      var res = await api("/works?limit=30&module=" + encodeURIComponent(module));
      c.items = (res && res.items) || [];
      c.loaded = true; c.error = "";
      c.items.forEach(function (w) { if (w.status === "queued" || w.status === "running") P.watchWork(w.id, module); });
    } catch (e) {
      c.error = e.message || "加载失败";
    } finally {
      c.loading = false;
    }
    if (S.view !== module) return;
    if (module === "avatar") {
      if (PM.UI.avatar.view === "works") PM.refreshAvatarWorks();
      else if (PM.refreshAvatarDynamic) PM.refreshAvatarDynamic();
      return;
    }
    var body = document.querySelector("#" + module + "Panel .mx-ex-body");
    if (body && (PM.UI[module].panelTab || "ex") === "works") {
      var grid = document.getElementById(module + "WorksGrid");
      if (grid) grid.outerHTML = PM.worksTabHtml(module);
      else body.innerHTML = PM.worksTabHtml(module);
    }
  };
  PM.onWorksDirty = function (module) {
    if (module === "video" || module === "store") {
      if ((PM.UI[module].panelTab || "ex") === "works") PM.loadModuleWorks(module, true);
      return;
    }
    if (module === "avatar") {
      if (PM.UI.avatar.view === "works") PM.loadModuleWorks("avatar", true);
      else if (PM.refreshAvatarDynamic) PM.refreshAvatarDynamic();
    }
  };

  /* ---------------- 作品示例 / 我的作品 / 教学示例 右栏 ---------------- */
  PM.panelHtml = function (module) {
    var tab = PM.UI[module].panelTab || "ex";
    var tabs = [["ex", "作品示例"], ["works", "我的作品"], ["edu", "教学示例"]];
    var head = '<div class="mx-ex-tabs">' + tabs.map(function (x) {
      return '<button type="button" data-panel-mod="' + module + '" data-panel-tab="' + x[0] + '" class="' + (tab === x[0] ? "on" : "") + '">' + x[1] + '</button>';
    }).join("") + '</div>';
    var body;
    if (tab === "ex") body = (PM[module + "ExHtml"] || function () { return ""; })();
    else if (tab === "edu") body = (PM[module + "EduHtml"] || function () { return ""; })();
    else body = PM.worksTabHtml(module);
    return '<div class="mx-ex" id="' + module + 'Panel">' + head + '<div class="mx-ex-body">' + body + '</div></div>';
  };
  PM.repaintPanel = function (module) {
    var old = document.getElementById(module + "Panel");
    if (!old) return;
    old.outerHTML = PM.panelHtml(module);
    syncVideoDurations(viewEl);
  };
  PM.sampleCardHtml = function (sample, idx, attr) {
    return '<div class="ex-card" style="background:' + sample.bg + '" ' + attr + '="' + idx + '" title="点击套用示例脚本">' +
      '<span class="badge-tl">' + esc(sample.title) + '</span>' +
      '<div class="poster"><span class="big">' + sample.emoji + '</span><span class="sub">' + esc(sample.sub) + '</span></div>' +
      '<div class="ctrl"><span class="play">▶</span><span>0:00</span><span class="sp"></span><span class="ico">🔊</span><span class="ico">⛶</span></div></div>';
  };
  /* 真实视频示例卡：封面用抽帧图，点卡片套用示例脚本，点底部播放键预览（静音） */
  PM.sampleVideoCard = function (sample, idx, attr) {
    return '<div class="ex-card has-media" ' + attr + '="' + idx + '" title="' + esc(sample.tip || "点击套用示例脚本") + '">' +
      '<span class="badge-tl">' + esc(sample.title) + '</span>' +
      '<video src="' + esc(sample.src) + '" poster="' + esc(sample.poster) + '" muted loop playsinline preload="metadata"></video>' +
      '<div class="ctrl"><button type="button" class="play" data-vplay title="播放 / 暂停">▶</button><span class="dur" data-dur>0:00</span>' +
      '<span class="sub-t">' + esc(sample.sub || "") + '</span><span class="sp"></span>' +
      '<button type="button" class="ico" data-vmute title="静音 / 取消静音">🔊</button>' +
      '<button type="button" class="ico" data-vfull title="全屏播放">⛶</button></div></div>';
  };
  function syncVideoDurations(root) {
    var scope = root || document;
    Array.prototype.forEach.call(scope.querySelectorAll(".ex-card.has-media video"), function (v) {
      var card = v.closest(".ex-card"); if (!card) return;
      var el = card.querySelector("[data-dur]"); if (!el) return;
      function paint() {
        var d = v.duration;
        if (!isFinite(d) || d <= 0) return;
        var s = Math.round(d);
        el.textContent = Math.floor(s / 60) + ":" + ("0" + (s % 60)).slice(-2);
      }
      if (v.readyState >= 1) paint();
      else v.addEventListener("loadedmetadata", paint, { once: true });
    });
  }
  PM.syncVideoDurations = syncVideoDurations;

  /* ---------------- 弹层 ---------------- */
  PM.modalOpen = function (html) {
    if (!modalRoot) return;
    modalRoot.innerHTML = '<div class="mask" data-mx-mask>' + html + '</div>';
  };
  PM.closeModal = function () {
    if (modalRoot) modalRoot.innerHTML = "";
  };
  PM.openInputModal = function (opts) {
    PM.modalOpen('<div class="modal" style="width:min(430px,100%)">' +
      '<div class="row"><h3>' + esc(opts.title || "输入") + '</h3><span class="sp"></span><button type="button" class="x" data-mx-close>×</button></div>' +
      '<div class="field"><input class="input" id="mxPromptInput" value="' + esc(opts.value || "") + '" placeholder="' + esc(opts.placeholder || "") + '" maxlength="40"></div>' +
      '<div class="row"><span class="sp"></span><button type="button" class="btn ghost sm" data-mx-close>取消</button><button type="button" class="btn sm" id="mxPromptOk">' + esc(opts.ok || "确定") + '</button></div>' +
      '</div>');
    var inp = document.getElementById("mxPromptInput");
    var okBtn = document.getElementById("mxPromptOk");
    function submit() {
      var v = (inp && inp.value || "").trim();
      if (!v) { toast("请输入内容", true); return; }
      PM.closeModal();
      if (opts.onOk) opts.onOk(v);
    }
    if (okBtn) okBtn.addEventListener("click", submit);
    if (inp) {
      inp.focus();
      try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch (e) { /* ignore */ }
      inp.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); submit(); } });
    }
  };
  PM.openTextModal = function (opts) {
    PM.modalOpen('<div class="modal" style="width:min(680px,100%)">' +
      '<div class="row"><h3>' + esc(opts.title || "编辑") + '</h3><span class="sp"></span><button type="button" class="x" data-mx-close>×</button></div>' +
      '<textarea class="input" id="mxTextArea" style="min-height:240px;line-height:1.75" placeholder="' + esc(opts.placeholder || "") + '"' + (opts.maxlength ? ' maxlength="' + opts.maxlength + '"' : '') + '>' + esc(opts.value || "") + '</textarea>' +
      '<div class="row"><span class="tiny muted" id="mxTextCount"></span><span class="sp"></span><button type="button" class="btn ghost sm" data-mx-close>取消</button><button type="button" class="btn sm" id="mxTextOk">' + esc(opts.ok || "保存") + '</button></div>' +
      '</div>');
    var ta = document.getElementById("mxTextArea");
    var cnt = document.getElementById("mxTextCount");
    function upd() { if (cnt && ta) cnt.textContent = String((ta.value || "").length) + (opts.maxlength ? " / " + opts.maxlength : " 字"); }
    upd();
    if (ta) { ta.focus(); ta.addEventListener("input", upd); }
    var okBtn = document.getElementById("mxTextOk");
    if (okBtn) okBtn.addEventListener("click", function () {
      var v = ta ? ta.value : "";
      PM.closeModal();
      if (opts.onSave) opts.onSave(v);
    });
  };

  /* ---------------- 桌面壳调用（本机配音等，仅桌面客户端可用） ---------------- */
  PM.desktopShell = function () {
    try {
      var w = window;
      for (var i = 0; i < 4 && w; i++) {
        if (w.__desktopShell && typeof w.__desktopShell.viewInvoke === "function") return w.__desktopShell;
        if (w.parent === w) break;
        w = w.parent;
      }
    } catch (e) { /* 跨域或不可访问 */ }
    return null;
  };
  PM.dhInvoke = function (channel, args) {
    return new Promise(function (resolve, reject) {
      var sh = PM.desktopShell();
      if (!sh) { reject(new Error("当前页面不在桌面客户端内，本机功能不可用")); return; }
      var p;
      try { p = sh.viewInvoke(channel, JSON.stringify(args || {})); } catch (e) { reject(e); return; }
      Promise.resolve(p).then(function (raw) {
        var d = raw;
        if (typeof d === "string") { try { d = JSON.parse(d); } catch (e) { /* keep */ } }
        if (d && d.success === false) { reject(new Error(d.error || "本机服务暂不可用")); return; }
        if (d && d.data && typeof d.data === "object" && d.success !== true) d = d.data;
        resolve(d);
      }, function (err) { reject(new Error((err && err.message) || "本机服务调用失败")); });
    });
  };

  /* 全屏状态同步：进入时保证视频 contain（完整显示不裁切），退出时还原卡片样式 */
  function syncFsVideoFit() {
    var fs = document.fullscreenElement || document.webkitFullscreenElement || null;
    Array.prototype.forEach.call(document.querySelectorAll("video[data-fs-fit]"), function (v) {
      if (v === fs) { v.style.objectFit = "contain"; v.style.background = "#000"; }
      else { delete v.dataset.fsFit; v.style.objectFit = ""; v.style.background = ""; }
    });
  }
  document.addEventListener("fullscreenchange", syncFsVideoFit);
  document.addEventListener("webkitfullscreenchange", syncFsVideoFit);

  /* ---------------- 事件总线（核心委托，模块处理器返回 true 表示已消费） ---------------- */
  viewEl.addEventListener("click", function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    var ctl = t.closest("[data-set-ctl]");
    if (ctl) {
      if (t.closest("[data-set-toggle]") || t.closest("[data-set-v]")) {
        var was = ctl.classList.contains("open");
        PM.closePops();
        if (!was) ctl.classList.add("open");
        return;
      }
      return;
    }
    if (t.closest(".vd-ctl")) { PM.closePops(); return; }
    PM.closePops();

    var zimg = t.closest("[data-img-zoom]");
    if (zimg) {
      ev.preventDefault();
      var zurl = zimg.getAttribute("data-img-zoom");
      var zt = zimg.getAttribute("data-img-zoom-title") || "";
      if (P.openImageZoom) P.openImageZoom(zurl, zt);
      return;
    }

    var reBtn = t.closest("[data-native-reenter]");
    if (reBtn) { PM.reloadNative(reBtn.getAttribute("data-native-reenter")); return; }

    var vplay = t.closest("[data-vplay]");
    if (vplay) {
      var card = vplay.closest(".ex-card"); var vid = card && card.querySelector("video");
      if (vid) {
        if (vid.paused) {
          Array.prototype.forEach.call(document.querySelectorAll(".ex-card.has-media video"), function (o) {
            if (o !== vid && !o.paused) { o.pause(); var op = o.closest(".ex-card").querySelector("[data-vplay]"); if (op) op.textContent = "▶"; }
          });
          vid.muted = vid.dataset.userUnmuted !== "1";
          vid.play().catch(function () {});
          vplay.textContent = "❚❚";
          vid.onended = function () { vplay.textContent = "▶"; };
        } else { vid.pause(); vplay.textContent = "▶"; }
      }
      return;
    }
    var vmute = t.closest("[data-vmute]");
    if (vmute) {
      var c2 = vmute.closest(".ex-card"); var v2 = c2 && c2.querySelector("video");
      if (v2) {
        v2.muted = !v2.muted;
        if (!v2.muted) v2.dataset.userUnmuted = "1";
        var m2 = c2.querySelector("[data-vplay]");
        vmute.textContent = v2.muted ? "🔇" : "🔊";
        if (v2.paused && !v2.muted) { v2.play().catch(function () {}); if (m2) m2.textContent = "❚❚"; }
      }
      return;
    }
    var vfull = t.closest("[data-vfull]");
    if (vfull) {
      var c3 = vfull.closest(".ex-card"); var v3 = c3 && c3.querySelector("video");
      if (v3) {
        /* 先标记再全屏：JS 同步改 inline object-fit，双保险避免竖屏视频被裁成中间一条 */
        v3.dataset.fsFit = "1";
        v3.style.objectFit = "contain";
        v3.style.background = "#000";
        try {
          var pr = v3.requestFullscreen ? v3.requestFullscreen() : (v3.webkitEnterFullscreen ? v3.webkitEnterFullscreen() : null);
          if (pr && pr.catch) pr.catch(function () {});
        } catch (e) { /* ignore */ }
        /* 全屏打开即播放，避免停在 0:00 静音首帧 */
        if (v3.paused) {
          var m3 = c3.querySelector("[data-vplay]");
          v3.muted = v3.dataset.userUnmuted !== "1";
          var p3 = v3.play(); if (p3 && p3.catch) p3.catch(function () {});
          if (m3) m3.textContent = "❚❚";
          v3.onended = function () { if (m3) m3.textContent = "▶"; };
        }
      }
      return;
    }

    var retry = t.closest("[data-mx-retry]");
    if (retry) { var rm = retry.getAttribute("data-mx-retry"); delete S.models[rm]; PM.renderStudio(viewEl, rm); return; }
    var del = t.closest("[data-mx-delwork]");
    if (del) { PM.deleteWork(del.getAttribute("data-mx-delwork"), del.getAttribute("data-mx-mod")); return; }
    var tabBtn = t.closest("[data-panel-tab]");
    if (tabBtn) {
      var mod = tabBtn.getAttribute("data-panel-mod");
      var tab = tabBtn.getAttribute("data-panel-tab");
      PM.UI[mod].panelTab = tab;
      PM.repaintPanel(mod);
      if (tab === "works") { var c = PM.worksCache[mod]; if (!c || !c.loaded) PM.loadModuleWorks(mod, false); }
      return;
    }
    var genBtn = t.closest("[data-mgen]");
    if (genBtn) { PM.generate(genBtn.getAttribute("data-mgen")); return; }

    for (var i = 0; i < PM.clickHandlers.length; i++) {
      try { if (PM.clickHandlers[i](ev, t) === true) return; } catch (e) { /* ignore */ }
    }
  });

  viewEl.addEventListener("change", function (ev) {
    var el = ev.target;
    if (!el || !el.getAttribute) return;
    if (el.hasAttribute("data-vd-model")) {
      P.selectModel("video", el.value); PM.sync("video"); PM.paint("video"); PM.onQuote("video"); return;
    }
    if (el.hasAttribute("data-st-model")) {
      P.selectModel("store", el.value); PM.sync("store"); PM.paint("store"); PM.onQuote("store"); return;
    }
    if (el.getAttribute("data-p")) {
      var pm = el.getAttribute("data-p").split(":")[0];
      PM.updateSettingsSummary(pm);
      return;
    }
    for (var i = 0; i < PM.changeHandlers.length; i++) {
      try { if (PM.changeHandlers[i](ev, el) === true) return; } catch (e) { /* ignore */ }
    }
  });

  viewEl.addEventListener("input", function (ev) {
    var el = ev.target;
    if (!el || !el.getAttribute) return;
    var x = el.getAttribute("data-x");
    if (x === "video:prompt" || el.getAttribute("data-p") === "video:prompt") {
      var box = el.closest(".vd-script-box");
      var c = box && box.querySelector("[data-vd-count]");
      if (c) c.textContent = String((el.value || "").length) + " / 10000";
    }
    for (var i = 0; i < PM.inputHandlers.length; i++) {
      try { if (PM.inputHandlers[i](ev, el) === true) return; } catch (e) { /* ignore */ }
    }
  });

  viewEl.addEventListener("dragover", function (ev) {
    var dz = ev.target && ev.target.closest && ev.target.closest("[data-st-drop]");
    if (!dz) return;
    ev.preventDefault();
    dz.classList.add("dragover");
  });
  viewEl.addEventListener("dragleave", function (ev) {
    var dz = ev.target && ev.target.closest && ev.target.closest("[data-st-drop]");
    if (dz) dz.classList.remove("dragover");
  });
  viewEl.addEventListener("drop", function (ev) {
    var dz = ev.target && ev.target.closest && ev.target.closest("[data-st-drop]");
    if (!dz) return;
    ev.preventDefault();
    dz.classList.remove("dragover");
    var slot = dz.getAttribute("data-st-drop") === "model" ? "model" : "store";
    var files = ev.dataTransfer && ev.dataTransfer.files ? Array.prototype.slice.call(ev.dataTransfer.files) : [];
    if (files.length && PM.storeUpload) PM.storeUpload(slot, files);
  });

  if (modalRoot) {
    modalRoot.addEventListener("click", function (ev) {
      var t = ev.target;
      if (!t) return;
      if (t.hasAttribute && t.hasAttribute("data-mx-mask")) { PM.closeModal(); return; }
      if (t.closest && t.closest("[data-mx-close]")) { PM.closeModal(); return; }
      for (var i = 0; i < PM.modalHandlers.length; i++) {
        try { if (PM.modalHandlers[i](ev, t) === true) return; } catch (e) { /* ignore */ }
      }
    });
  }
  document.addEventListener("click", function (ev) {
    var t = ev.target;
    if (t && t.closest && t.closest("[data-set-ctl]")) return;
    PM.closePops();
  });

  PM.modalHandlers = [];

  PM.deleteWork = async function (id, module) {
    if (!confirm("确定删除这个作品吗？成片文件也会一起删除，不可恢复。")) return;
    try {
      await api("/works/" + encodeURIComponent(id) + "/delete", { method: "POST" });
      S.results[module] = (S.results[module] || []).filter(function (w) { return w.id !== id; });
      var c = PM.worksCache[module];
      if (c) c.items = (c.items || []).filter(function (w) { return w.id !== id; });
      toast("已删除");
      PM.onWorksDirty(module);
      if (module === "avatar") { if (PM.UI.avatar.view === "works") PM.refreshAvatarWorks(); else if (PM.refreshAvatarDynamic) PM.refreshAvatarDynamic(); }
      P.refreshMe();
    } catch (e) { toast(e.message || "删除失败", true); }
  };

  /* ---------------- 入口 ---------------- */
  PM.paint = function (module) {
    var fn = PM["paint_" + module];
    if (fn) fn();
  };
  PM.refreshAvatarWorks = function () {
    var grid = document.getElementById("avWorksGrid");
    if (!grid) return;
    var c = PM.worksCache.avatar;
    if (!c || !c.loaded) { grid.innerHTML = '<div class="empty" style="grid-column:1/-1"><span class="spinner"></span> 加载中…</div>'; return; }
    if (!c.items || !c.items.length) { grid.innerHTML = '<div class="empty" style="grid-column:1/-1"><b>还没有数字人作品</b>在「创作流程」填写文案、配音并选择形象后生成。</div>'; return; }
    grid.innerHTML = c.items.map(function (w) { return P.workCardHtml(w, { from: "", showModule: false }); }).join("");
  };

  /* ---------------- 原生工作台嵌入（视频创作 / 探店视频 / 数字人） ----------------
     与 coze-runner.html 同一套直达路由：iframe 直连 ggai 原生页，桌面壳会把主题注入成深海军蓝。
     优势：界面与上游平台原生完全一致；限制：原生页里的生成直接消耗上游平台账号积分，
     不经过本平台的客户余额（平台余额目前只作用于本平台自己的接口与作品数据）。 */
  /* 三个模块均由本平台自有页面承接（走本平台 API / 后台 Key 直连上游），
     不再用 iframe 嵌原生页（原生页里的生成消耗的是上游平台账号积分，不走平台余额）。
     原生嵌入代码保留但停用：把下面清空的映射恢复即可切回。 */
  var NATIVE_PAGES = {};
  PM._native = {};
  var themedBound = false;

  function nativeShell() {
    try {
      var w = window;
      for (var i = 0; i < 4 && w; i++) {
        if (w.__desktopShell && typeof w.__desktopShell.onGgaiThemed === "function") return w.__desktopShell;
        if (w.parent === w) break;
        w = w.parent;
      }
    } catch (e) { /* 跨域或不可访问 */ }
    return null;
  }
  function nativeLoadingVisible(rec, show) {
    var iframe = rec && rec.iframe;
    if (!iframe || !iframe.closest) return;
    var box = iframe.closest(".mx-native");
    var ld = box && box.querySelector("[data-native-loading]");
    if (ld) ld.style.display = show ? "" : "none";
  }
  function revealNative(rec) {
    if (!rec || !rec.iframe) return;
    rec.iframe.classList.remove("pending");
    if (rec.timer) { try { clearTimeout(rec.timer); } catch (e) { /* ignore */ } rec.timer = 0; }
    nativeLoadingVisible(rec, false);
  }
  function bindThemed() {
    if (themedBound) return;
    var sh = nativeShell();
    if (!sh) return;
    themedBound = true;
    try {
      sh.onGgaiThemed(function (payload) {
        var path = String((payload && payload.path) || "");
        try { path = decodeURIComponent(path); } catch (e) { /* ignore */ }
        Object.keys(PM._native).forEach(function (mod) {
          var rec = PM._native[mod];
          var cfg = NATIVE_PAGES[mod];
          if (!rec || !rec.iframe || !cfg) return;
          if (path === cfg.path || path.indexOf(cfg.path) === 0) revealNative(rec);
        });
      });
    } catch (e) { /* ignore */ }
  }
  PM.renderNative = function (viewEl2, module) {
    var cfg = NATIVE_PAGES[module];
    if (!cfg) return;
    viewEl2.innerHTML =
      '<div class="mx-native" data-native-mod="' + module + '">' +
        '<div class="mx-native-loading" data-native-loading><span class="spinner"></span> 正在加载原生工作台…</div>' +
        '<div class="mx-native-frames"></div>' +
        '<button type="button" class="mx-native-reenter" data-native-reenter="' + module + '" title="若页面停在上游平台首页或登录页，登录后点此重新打开当前功能页">重新进入本页</button>' +
      '</div>';
    var host = viewEl2.querySelector(".mx-native-frames");
    var rec = PM._native[module];
    if (!rec) {
      var f = document.createElement("iframe");
      f.className = "mx-native-frame pending";
      f.setAttribute("title", cfg.title + "（原生）");
      f.setAttribute("allow", "clipboard-read; clipboard-write; fullscreen; autoplay; microphone; camera; downloads");
      f.setAttribute("referrerpolicy", "no-referrer-when-downgrade");
      f.src = cfg.url;
      rec = PM._native[module] = { iframe: f, timer: 0 };
      rec.timer = setTimeout(function () { revealNative(rec); }, 4500);
      bindThemed();
    }
    host.appendChild(rec.iframe);
    nativeLoadingVisible(rec, rec.iframe.classList.contains("pending"));
  };
  PM.reloadNative = function (module) {
    var rec = PM._native[module], cfg = NATIVE_PAGES[module];
    if (!rec || !rec.iframe || !cfg) return;
    rec.iframe.classList.add("pending");
    nativeLoadingVisible(rec, true);
    if (rec.timer) { try { clearTimeout(rec.timer); } catch (e) { /* ignore */ } }
    rec.timer = setTimeout(function () { revealNative(rec); }, 4500);
    try { rec.iframe.src = cfg.url + (cfg.url.indexOf("?") > -1 ? "&" : "?") + "_r=" + Date.now(); } catch (e) { /* ignore */ }
  };

  PM.renderStudio = function (viewEl2, module) {
    PM.closeModal();
    PM.closePops();
    if (NATIVE_PAGES[module]) { PM.renderNative(viewEl2, module); return; }
    var fn = PM["render_" + module];
    if (fn) { fn(viewEl2); return; }
    viewEl2.innerHTML = '<div class="mx-page"><div class="empty" style="margin:auto">模块加载中…</div></div>';
  };

  PM.reset = function () {
    PM.UI = freshUI();
    PM.worksCache = { video: null, store: null, avatar: null };
    Object.keys(PM._native || {}).forEach(function (mod) {
      var rec = PM._native[mod];
      try { if (rec && rec.timer) clearTimeout(rec.timer); if (rec && rec.iframe && rec.iframe.parentNode) rec.iframe.parentNode.removeChild(rec.iframe); } catch (e) { /* ignore */ }
    });
    PM._native = {};
  };

  window.__PortalModules = {
    renderStudio: function (el, module) { PM.renderStudio(el, module); },
    onQuote: function (module) { PM.onQuote(module); },
    onWorksDirty: function (module) { PM.onWorksDirty(module); },
    reset: function () { PM.reset(); }
  };
})();
