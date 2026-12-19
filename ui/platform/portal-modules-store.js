/* 平台门户 · 模块三：探店视频（左栏：探店素材 / 门店信息 / 模特选择 / 补充说明 / 生成脚本 + 底部模型与生成；右栏：示例面板）
   版式对齐熊猫原生探店视频页；AI 分析与生成脚本走平台 /ai/store-* 接口（上游 Key → 熊猫）。 */
(function () {
  "use strict";
  var PM = window.__PM, P = window.__Portal;
  if (!PM || !P) return;
  var S = P.S, esc = PM.esc, money = PM.money, toast = PM.toast, viewEl = document.getElementById("view");
  var STORE_MAX = 6, MODEL_MAX = 3, NOTE_MAX = 5000;

  var SAMPLES = [
    {
      title: "作品示例1", sub: "街边小店 · 门头 + 试吃", emoji: "🍜", bg: "linear-gradient(160deg,#2c4a63,#0b1726)", src: "./assets/native/store-examples/ex1.mp4", poster: "./assets/native/store-examples/ex1.jpg",
      script: "今天带大家打卡一家藏在老街里的宝藏小店。\n门头不大，但一到饭点就坐满了附近的街坊。\n招牌牛杂现煮现卖，汤底浓郁，一口下去全是小时候的味道。\n人均三十左右，地址在左下角，路过一定要来试试。",
      info: "一、门店基础视觉信息\n- 门头：复古招牌、暖黄灯箱\n- 位置：老街入口第二家，临街一楼\n二、空间环境细节\n- 灯光与色调：暖光为主，木质桌椅，干净整洁\n- 座位与动线：门口明档操作台，堂食区约 8 桌\n三、可复用探店镜头提示词素材库\n- 开场：门头外景推近 + 招牌特写\n- 中段：锅里热气 + 老板翻煮动作 + 菜品特写\n- 结尾：出餐试吃 + 门头定位\n四、信息校验备注\n- 核对营业时间与人均价格是否与门店一致"
    },
    {
      title: "作品示例2", sub: "美食探店 · 烟火气氛围", emoji: "🔥", bg: "linear-gradient(160deg,#4a2c1a,#1a0f08)", src: "./assets/native/store-examples/ex2.mp4", poster: "./assets/native/store-examples/ex2.jpg",
      script: "晚上十点，这条街的烟火气才刚开始。\n大排档的灯亮起来，烤串、砂锅、炒粉一字排开。\n招牌砂锅端上桌还在咕嘟冒泡，香味隔着屏幕都能闻到。\n朋友聚餐来这里，氛围和味道都不会让你失望。",
      info: "一、门店基础视觉信息\n- 门头：夜市大排档灯箱，红黄配色\n- 位置：夜市中段，外摆区 + 室内区\n二、空间环境细节\n- 灯光与色调：暖黄串灯，烟火气浓\n三、可复用探店镜头提示词素材库\n- 开场：夜市街景横移 + 门头特写\n- 中段：砂锅沸腾特写 + 烤串翻烤\n- 结尾：举杯聚餐 + 定位卡片\n四、信息校验备注\n- 核对营业时间、招牌菜与人均"
    }
  ];

  function pc(key) { var c = PM.aiPrice(key); return c === null ? "" : "（" + money(c) + "）"; }
  function pd(key) { var c = PM.aiPrice(key); return c === null ? "" : " · " + money(c); }
  function aiLabel() { return "✨ AI 分析" + pd("ai:store_analyze"); }
  function scriptLabel() { return "✨ 生成脚本" + pd("ai:store_script"); }

  function storeExt() {
    var e = PM.ext("store");
    e.storeShots = e.storeShots || [];
    e.modelShots = e.modelShots || [];
    if (e.info === undefined) e.info = "";
    if (e.note === undefined) e.note = "";
    if (e.script === undefined) e.script = "";
    return e;
  }
  function syncStoreAssets() {
    var model = P.currentModel("store"); if (!model) return;
    var rp = PM.paramOfType(model, "referenceImages");
    var e = storeExt();
    var out = {};
    if (rp) {
      var all = e.storeShots.concat(e.modelShots).slice(0, PM.paramMax(rp, 9));
      if (all.length) out[rp.key] = all;
    }
    S.assets.store = out;
  }
  function shotsHtml(arr) {
    return arr.map(function (a) {
      return '<span class="st-thumb"><img src="' + esc(a.previewUrl + P.tokenQuery()) + '" alt="' + esc(a.name || "") + '">' +
        '<button type="button" class="x" data-st-rm="' + esc(a.id) + '" title="移除">×</button></span>';
    }).join("");
  }
  function dropHtml(slot) {
    var arr = slot === "model" ? storeExt().modelShots : storeExt().storeShots;
    var limit = slot === "model" ? MODEL_MAX : STORE_MAX;
    if (arr.length >= limit) return '<div class="tiny muted" style="padding:6px 2px">已达上限 ' + limit + ' 张，可先移除再上传</div>';
    var title = slot === "model" ? "点击或拖拽上传模特图片" : "点击或拖拽上传图片";
    var sub = slot === "model" ? "支持 JPG、JPEG、PNG，最多 3 张" : "支持 JPG、JPEG、PNG，单张不超过 10MB";
    return '<div class="st-drop" data-st-drop="' + slot + '">' +
      '<b>' + title + '</b><small>' + sub + '</small>' +
      '<div class="btns">' +
        '<label class="st-pick">选择文件<input type="file" accept="image/jpeg,image/png,image/*" multiple data-st-up="' + slot + '"></label>' +
        '<button type="button" class="st-pick" data-st-lib="' + slot + '">🗂 从资产库选择</button>' +
      '</div></div>';
  }

  function leftHtml(model) {
    var e = storeExt();
    var storeCount = e.storeShots.length, modelCount = e.modelShots.length;
    var info = e.info || "", note = e.note || "", script = e.script || "";
    var refs = storeCount + modelCount;

    var head = '<div class="st-card">' +
      '<div class="st-card-head"><b>探店素材</b><span class="sp"></span><span class="st-counter">' + storeCount + '/' + STORE_MAX + '</span></div>' +
      '<div class="st-sub">上传门店环境、商品和服务过程图片</div>' +
      dropHtml("store") +
      (storeCount ? '<div class="st-thumbs">' + shotsHtml(e.storeShots) + '</div>' : "") +
    '</div>';

    var infoCard = '<div class="st-card">' +
      '<div class="st-card-head"><b>门店信息</b><div class="tools">' +
        '<button type="button" class="st-tool" data-st-zoom title="放大编辑门店信息">⛶ 放大</button>' +
        '<button type="button" class="st-tool" data-st-ai>' + esc(aiLabel()) + '</button>' +
      '</div></div>' +
      '<textarea class="st-info" data-x="store:info" placeholder="一、门店基础视觉信息&#10;二、空间环境细节&#10;三、可复用探店镜头提示词素材库&#10;四、信息校验备注">' + esc(info) + '</textarea>' +
    '</div>';

    var modelCard = '<div class="st-card">' +
      '<div class="st-card-head"><b>模特选择</b><span class="sp"></span><span class="st-counter">' + modelCount + '/' + MODEL_MAX + '</span></div>' +
      '<div class="st-sub">上传模特图片，作为探店视频人物参考</div>' +
      dropHtml("model") +
      (modelCount ? '<div class="st-thumbs">' + shotsHtml(e.modelShots) + '</div>' : "") +
    '</div>';

    var noteCard = '<div class="st-card">' +
      '<div class="st-card-head"><b>补充说明</b><div class="tools">' +
        '<button type="button" class="st-tool" data-st-script>' + esc(scriptLabel()) + '</button>' +
      '</div></div>' +
      '<div class="st-refbar"><span>输入 @ 可引用 ' + refs + ' 个素材</span><span class="sp"></span>' +
        '<button type="button" class="exp" data-st-expand title="放大编辑补充说明">⛶</button></div>' +
      '<div class="st-notebox"><textarea class="st-info st-extra" data-x="store:note" maxlength="' + NOTE_MAX + '" placeholder="输入视频风格、口播文案、口播语气、时长或者其他创作要求，使用 @ 引用探店素材或模特图">' + esc(note) + '</textarea>' +
        '<span class="cnt"><span data-st-notecnt>' + note.length + '</span>/' + NOTE_MAX + '</span></div>' +
    '</div>';

    var scriptCard = '<div class="st-card">' +
      '<div class="st-card-head"><b>生成脚本</b></div>' +
      (script
        ? '<div class="st-notebox"><textarea class="st-info st-scriptout" data-x="store:script" maxlength="' + NOTE_MAX + '" placeholder="生成的探店脚本会显示在这里，可直接修改">' + esc(script) + '</textarea>' +
            '<span class="cnt"><span data-st-scriptcnt>' + script.length + '</span>/' + NOTE_MAX + '</span></div>'
        : '<div class="st-script-empty"><div class="ic">✨</div><b>暂未生成脚本</b><span>填写补充说明后，点击上方“生成脚本”</span></div>') +
    '</div>';

    var pv = S.params.store || {};
    var setCtrls = (model.schema || []).filter(function (p) { return p.type === "select"; });
    var pop = setCtrls.length ? setCtrls.map(function (p) {
      var v = pv[p.key] !== undefined ? pv[p.key] : (p.options && p.options[0] && p.options[0].value);
      return '<label>' + esc(p.label || p.key) + '<select data-p="store:' + esc(p.key) + '">' +
        (p.options || []).map(function (o) {
          return '<option value="' + esc(String(o.value)) + '"' + (String(o.value) === String(v) ? " selected" : "") + '>' + esc(o.label) + '</option>';
        }).join("") + '</select></label>';
    }).join("") : '<div class="tiny muted">当前模型无可选参数</div>';

    var footer = '<div class="st-footer">' +
      '<div class="vd-bottom-row">' +
        '<div class="vd-ctl" style="flex:1.15">' +
          '<span class="ic">🎬</span>' +
          '<div class="meta"><span class="k">模型</span><select data-st-model aria-label="模型">' + PM.modelOptionsHtml("store", model.id) + '</select></div>' +
        '</div>' +
        '<div class="vd-ctl" data-set-ctl>' +
          '<span class="ic">⚙</span>' +
          '<div class="meta"><span class="k">视频设置</span><span class="v" data-set-v data-set-summary="store">' + esc(PM.settingsSummary("store")) + '</span></div>' +
          '<button type="button" class="caret" data-set-toggle title="展开设置">▾</button>' +
          '<div class="pop">' + pop + '</div>' +
        '</div>' +
      '</div>' +
      '<button type="button" class="mx-gen" data-mgen="store">' +
        '<span class="mx-gen-lbl">✨ 立即生成视频</span><span class="q" data-mq="store">计算价格中…</span>' +
        '<span class="help" title="按平台计费规则扣费，生成失败自动退回">?</span>' +
      '</button>' +
    '</div>';

    return '<div class="st-left"><div class="st-scroll">' + head + infoCard + modelCard + noteCard + scriptCard + '</div>' + footer + '</div>';
  }

  function storeExHtml() {
    return '<div class="mx-ex-grid two">' +
      SAMPLES.map(function (s, i) { return PM.sampleVideoCard(s, String(i), "data-st-sample"); }).join("") +
      '</div><div class="tiny muted" style="margin-top:12px">点击卡片可套用示例口播文案与门店信息；点底部 ▶ 可预览示例视频，请替换成自己的真实门店内容。</div>';
  }
  function storeEduHtml() {
    return '<div style="display:flex;flex-direction:column;gap:10px">' +
      '<div class="edu-video"><div class="cap">教学示例 · 探店视频怎么用</div>' +
        '<video src="./assets/native/store-examples/tut1.mp4" poster="./assets/native/store-examples/tut1.jpg" controls playsinline preload="metadata"></video></div>' +
      '<div class="ex-tip"><div class="ti">🏪</div><h4>门店信息怎么填</h4><p>按「门店基础视觉 → 空间环境 → 镜头素材 → 校验备注」四段填写最省事；点「✨ AI 分析」可先生成一份结构化模板再改。</p></div>' +
      '<div class="ex-tip"><div class="ti">🖼️</div><h4>探店素材与模特图</h4><p>门店/菜品图决定画面主体（门头、环境、招牌菜），最多 6 张；模特图只作人物参考，最多 3 张，单张不超过 10MB。</p></div>' +
      '<div class="ex-tip"><div class="ti">🎙️</div><h4>补充说明与生成脚本</h4><p>在补充说明里写清口播文案或额外要求，点上方「✨ 生成脚本」自动起草，结果会出现在「生成脚本」卡片里，可继续修改。</p></div>' +
    '</div>';
  }

  function html() {
    var model = P.currentModel("store") || { schema: [] };
    return '<div class="mx-page st-page" id="mxRoot-store">' + leftHtml(model) + PM.panelHtml("store") + '</div>';
  }

  function paintStore() {
    if (S.view !== "store") return;
    var sc = document.querySelector("#mxRoot-store .st-scroll");
    if (sc) PM.UI.store.scroll = sc.scrollTop;
    viewEl.innerHTML = html();
    PM.syncVideoDurations(viewEl);
    var nm = document.querySelector("#mxRoot-store .st-scroll");
    if (nm) nm.scrollTop = PM.UI.store.scroll;
    PM.onQuote("store");
  }

  async function storeUpload(slot, files) {
    var e = storeExt();
    var arr = slot === "model" ? e.modelShots : e.storeShots;
    var limit = slot === "model" ? MODEL_MAX : STORE_MAX;
    var model = P.currentModel("store");
    var rp = PM.paramOfType(model, "referenceImages");
    var maxTotal = rp ? PM.paramMax(rp, 9) : 9;
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      if (!/^image\/(jpeg|png|jpg)$/i.test(f.type || "") && !/\.(jpe?g|png)$/i.test(f.name || "")) { toast((f.name || "文件") + "：仅支持 JPG / JPEG / PNG 图片", true); continue; }
      if (f.size > 10 * 1024 * 1024) { toast((f.name || "文件") + "：单张不能超过 10MB", true); continue; }
      if (arr.length >= limit) { toast((slot === "model" ? "模特图" : "探店素材") + "最多上传 " + limit + " 张", true); break; }
      if (e.storeShots.length + e.modelShots.length >= maxTotal) { toast("参考图最多上传 " + maxTotal + " 张", true); break; }
      try {
        var asset = await P.uploadFile("image", f);
        asset.slot = slot;
        arr.push(asset);
      } catch (err) { toast((f.name || "文件") + "：" + (err.message || "上传失败"), true); }
    }
    syncStoreAssets();
    paintStore();
    P.scheduleQuote("store");
  }

  function removeShot(id) {
    var e = storeExt();
    e.storeShots = e.storeShots.filter(function (a) { return a.id !== id; });
    e.modelShots = e.modelShots.filter(function (a) { return a.id !== id; });
    syncStoreAssets();
    paintStore();
    P.scheduleQuote("store");
  }

  function applySample(idxStr) {
    var s = SAMPLES[parseInt(idxStr, 10)]; if (!s) return;
    var e = storeExt();
    e.note = s.script;
    e.script = "";
    if (!String(e.info || "").trim()) e.info = s.info;
    paintStore();
    P.scheduleQuote("store");
    toast("已套用示例「" + s.title + "」到补充说明与门店信息，请改成自己的真实门店内容");
  }

  function openZoom() {
    var e = storeExt();
    PM.openTextModal({
      title: "门店信息 · 放大编辑", value: e.info || "", ok: "保存",
      placeholder: "一、门店基础视觉信息\n二、空间环境细节\n三、可复用探店镜头提示词素材库\n四、信息校验备注",
      onSave: function (v) {
        e.info = v;
        var ta = document.querySelector('textarea[data-x="store:info"]');
        if (ta) ta.value = v;
        P.scheduleQuote("store");
        toast("已保存门店信息");
      }
    });
  }
  function openNoteZoom() {
    var e = storeExt();
    PM.openTextModal({
      title: "补充说明", value: e.note || "", ok: "保存", maxlength: NOTE_MAX,
      placeholder: "输入视频风格、口播文案、口播语气、时长或者其他创作要求，使用 @ 引用探店素材或模特图",
      onSave: function (v) {
        e.note = v;
        var ta = document.querySelector('textarea[data-x="store:note"]');
        if (ta) ta.value = v;
        var cnt = document.querySelector("[data-st-notecnt]");
        if (cnt) cnt.textContent = String(v.length);
        P.scheduleQuote("store");
      }
    });
  }
  async function aiAnalyze(btn) {
    var e = storeExt();
    if (PM.ext("store").aiBusy) return;
    if (!e.storeShots.length) { toast("请先上传探店素材（门店 / 菜品参考图），再使用 AI 分析", true); return; }
    PM.ext("store").aiBusy = "analyze";
    if (btn) { btn.disabled = true; btn.textContent = "AI 分析中…"; }
    try {
      var res = await P.api("/ai/store-analyze", { method: "POST", body: { assetIds: e.storeShots.map(function (a) { return a.id; }) } });
      var info = String((res && res.result) || "").trim();
      if (!info) throw new Error("AI 未返回分析结果，请重试");
      e.info = info;
      var ta = document.querySelector('textarea[data-x="store:info"]');
      if (ta) ta.value = info;
      P.scheduleQuote("store");
      P.refreshMe();
      toast("AI 分析完成" + (res && res.chargedCents ? "（消耗 " + money(res.chargedCents) + "）" : "") + "，可继续点「放大」修改");
    } catch (err) {
      toast((err && err.message) || "AI 分析失败，请重试", true);
    } finally {
      PM.ext("store").aiBusy = "";
      if (btn) { btn.disabled = false; btn.textContent = aiLabel(); }
    }
  }
  async function genScript(btn) {
    var e = storeExt();
    if (PM.ext("store").aiBusy) return;
    var info = String(e.info || "").trim();
    var note = String(e.note || "").trim();
    if (!info && !note) { toast("请先完成 AI 分析或填写门店信息 / 补充说明", true); return; }
    PM.ext("store").aiBusy = "script";
    if (btn) { btn.disabled = true; btn.textContent = "脚本生成中…"; }
    try {
      var prompt = [info, note].filter(Boolean).join("\n\n");
      var all = e.storeShots.concat(e.modelShots).map(function (a) { return a.id; });
      var res = await P.api("/ai/store-script", { method: "POST", body: { prompt: prompt, assetIds: all } });
      var script = String((res && res.script) || "").trim();
      if (!script) throw new Error("AI 未返回脚本内容，请重试");
      e.script = script;
      PM.ext("store").aiBusy = "";
      paintStore();
      var sc = document.querySelector("#mxRoot-store .st-scroll");
      if (sc) { sc.scrollTop = sc.scrollHeight; PM.UI.store.scroll = sc.scrollTop; }
      P.scheduleQuote("store");
      P.refreshMe();
      toast("脚本生成完成" + (res && res.chargedCents ? "（消耗 " + money(res.chargedCents) + "）" : "") + "，可在「生成脚本」里继续修改");
    } catch (err) {
      toast((err && err.message) || "脚本生成失败，请重试", true);
    } finally {
      if (PM.ext("store").aiBusy === "script") PM.ext("store").aiBusy = "";
      var b = document.querySelector("[data-st-script]");
      if (b) { b.disabled = false; b.textContent = scriptLabel(); }
    }
  }

  function openLibrary(slot) {
    var e = storeExt();
    var all = e.storeShots.concat(e.modelShots);
    var items = all.map(function (a) {
      return '<button type="button" class="ex-card" style="aspect-ratio:1/1;min-height:0;background:#04101f;width:100%" data-st-pick-asset="' + esc(a.id) + '" title="' + esc(a.name || "") + '">' +
        '<img src="' + esc(a.previewUrl + P.tokenQuery()) + '" alt="" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:1"></button>';
    }).join("");
    PM.modalOpen('<div class="modal" style="width:min(560px,100%)">' +
      '<div class="row"><h3>从资产库选择（本次已上传）</h3><span class="sp"></span><button type="button" class="x" data-mx-close>×</button></div>' +
      (items ? '<div class="mx-ex-grid" style="grid-template-columns:repeat(auto-fill,minmax(110px,1fr))">' + items + '</div>' : '<div class="empty">本次会话还没有上传过图片，先点「选择文件」上传一张吧。</div>') +
      '</div>');
    Array.prototype.forEach.call(document.querySelectorAll("[data-st-pick-asset]"), function (btn) {
      btn.addEventListener("click", function () {
        var id = btn.getAttribute("data-st-pick-asset");
        var src = all.filter(function (a) { return a.id === id; })[0];
        PM.closeModal();
        if (!src) return;
        var arr = slot === "model" ? e.modelShots : e.storeShots;
        if (arr.indexOf(src) >= 0) { toast("已在当前列表中", true); return; }
        var limit = slot === "model" ? MODEL_MAX : STORE_MAX;
        if (arr.length >= limit) { toast((slot === "model" ? "模特图" : "探店素材") + "最多 " + limit + " 张", true); return; }
        arr.push({ id: src.id, kind: src.kind, name: src.name, size: src.size, mime: src.mime, previewUrl: src.previewUrl, slot: slot });
        syncStoreAssets();
        paintStore();
        P.scheduleQuote("store");
        toast("已从资产库添加");
      });
    });
  }

  PM.sync_store = syncStoreAssets;
  PM.paint_store = paintStore;
  PM.storeUpload = storeUpload;
  PM.storeExHtml = storeExHtml;
  PM.storeEduHtml = storeEduHtml;
  PM.validate.store = function () {
    syncStoreAssets();
    var e = storeExt();
    if (!e.storeShots.length) return "请先上传探店素材（门店 / 菜品参考图）";
    var params = P.buildParams("store") || {};
    if (!String(params.prompt || "").trim()) return "请填写补充说明 / 口播文案";
    return "";
  };

  PM.render_store = function (el) {
    el.innerHTML = '<div class="mx-page st-page"><div class="st-left"><div class="st-scroll"><div class="st-card muted tiny" style="padding:24px">加载模型中…</div></div></div><div class="mx-ex"></div></div>';
    Promise.all([PM.ensureModels("store"), PM.loadAiPrices()]).then(function () {
      if (S.view !== "store") return;
      syncStoreAssets();
      paintStore();
    }).catch(function (e) {
      if (S.view !== "store") return;
      el.innerHTML = PM.retryHtml("store", e.message || "加载失败");
    });
  };

  PM.clickHandlers.push(function (ev, t) {
    var lib = t.closest("[data-st-lib]");
    if (lib) { openLibrary(lib.getAttribute("data-st-lib")); return true; }
    var sm = t.closest("[data-st-sample]");
    if (sm) {
      if (t.closest("[data-vplay]") || t.closest("[data-vmute]") || t.closest("[data-vfull]")) return false;
      applySample(sm.getAttribute("data-st-sample")); return true;
    }
    var rm = t.closest("[data-st-rm]");
    if (rm) { removeShot(rm.getAttribute("data-st-rm")); return true; }
    if (t.closest("[data-st-zoom]")) { openZoom(); return true; }
    if (t.closest("[data-st-expand]")) { openNoteZoom(); return true; }
    if (t.closest("[data-st-ai]")) { aiAnalyze(t.closest("[data-st-ai]")); return true; }
    if (t.closest("[data-st-script]")) { genScript(t.closest("[data-st-script]")); return true; }
    var dz = t.closest("[data-st-drop]");
    if (dz) {
      if (t.closest("label") || t.closest("button") || t.closest("input")) return true;
      var inp = dz.querySelector('input[type="file"]');
      if (inp) inp.click();
      return true;
    }
    return false;
  });

  PM.changeHandlers.push(function (ev, el) {
    var up = el.getAttribute && el.getAttribute("data-st-up");
    if (!up) return false;
    var files = el.files ? Array.prototype.slice.call(el.files) : [];
    el.value = "";
    if (files.length) storeUpload(up === "model" ? "model" : "store", files);
    return true;
  });

  PM.inputHandlers.push(function (ev, el) {
    var x = el.getAttribute && el.getAttribute("data-x");
    if (x === "store:note") {
      var c = document.querySelector("[data-st-notecnt]");
      if (c) c.textContent = String((el.value || "").length);
    } else if (x === "store:script") {
      var c2 = document.querySelector("[data-st-scriptcnt]");
      if (c2) c2.textContent = String((el.value || "").length);
    } else return false;
    return true;
  });
})();
