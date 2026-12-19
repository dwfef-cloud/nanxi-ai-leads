/* 平台门户 · 模块四：数字人（顶栏：创作流程/我的作品/示例；四栏六卡，版式对齐熊猫原生数字人页：
   01 IP深度学习 / 02 音视频生成 / 03 视频编辑 + 04 标题标签关键词 / 05 字幕和音乐 + 06 自动化控制台）
   所有 AI 能力均走平台 /ai/* 接口（上游 Key → 熊猫），按平台余额扣费。 */
(function () {
  "use strict";
  var PM = window.__PM, P = window.__Portal;
  if (!PM || !P) return;
  var S = P.S, esc = PM.esc, money = PM.money, toast = PM.toast, viewEl = document.getElementById("view");

  var BGMS = ["轻快节奏", "温暖治愈", "动感卡点", "商务沉稳"];
  var KW_TABS = ["重点词/成语词", "描述词", "行动词", "情感词"];
  var SUB_STYLES = ["默认样式", "简约黑边", "圆角气泡", "彩色描边"];
  var LANGS = ["中文（普通话）", "英语", "日语", "韩语", "粤语", "四川话"];
  var AVATAR_EX = [
    { title: "示例 1 · 数字人口播", sub: "口播带货", src: "./assets/native/avatar-examples/ex1.mp4", poster: "./assets/native/avatar-examples/ex1.jpg" },
    { title: "示例 2 · 数字人讲解", sub: "知识讲解", src: "./assets/native/avatar-examples/ex2.mp4", poster: "./assets/native/avatar-examples/ex2.jpg" }
  ];

  function pc(key) { var c = PM.aiPrice(key); return c === null ? "" : "（" + money(c) + "）"; }
  function copyLabel() { return "生成爆款文案" + pc("ai:avatar_copy"); }
  function synthLabel() { return "生成语音" + pc("ai:avatar_tts"); }
  function metaLabel() { return "生成标题标签关键词" + pc("ai:avatar_meta"); }

  function av() {
    var a = PM.ext("avatar");
    if (!a.ipMode) a.ipMode = "script";
    if (["口播文案", "剧情文案"].indexOf(a.vtype) < 0) a.vtype = "口播文案";
    if (["人设型", "卖点型"].indexOf(a.ctype) < 0) a.ctype = "人设型";
    if (!a.voice) a.voice = "";
    if (a.volume === undefined || a.volume === "") a.volume = "100";
    if (a.rate === undefined || a.rate === "") a.rate = "100";
    if (LANGS.indexOf(a.lang) < 0) a.lang = "中文（普通话）";
    if (a.autoCut === undefined) a.autoCut = true;
    if (a.words === undefined || a.words === "") a.words = "300";
    if (a.subSize === undefined || a.subSize === "") a.subSize = "30";
    if (a.autoSub === undefined) a.autoSub = true;
    if (SUB_STYLES.indexOf(a.subStyle) < 0) a.subStyle = "默认样式";
    if (a.highlight === undefined) a.highlight = "";
    if (a.bgm === undefined) a.bgm = false;
    if (!a.bgmName) a.bgmName = "";
    if (a.bgmVol === undefined || a.bgmVol === "") a.bgmVol = "30";
    if (!a.kwTexts || typeof a.kwTexts !== "object") a.kwTexts = {};
    if (KW_TABS.indexOf(a.kwTab) < 0) a.kwTab = KW_TABS[0];
    if (!a.script && S.params.avatar && S.params.avatar.prompt) a.script = S.params.avatar.prompt;
    if (!a.script) a.script = "";
    if (!a.industry) a.industry = "";
    if (!a.product) a.product = "";
    if (!a.selling) a.selling = "";
    if (!a.other) a.other = "";
    return a;
  }
  function syncAvatarAssets() {
    var a = av();
    var out = {};
    if (a.fig) out.source_video_url = [a.fig];
    if (a.audio) out.source_audio_url = [a.audio];
    S.assets.avatar = out;
  }
  function opts(list, cur) {
    return list.map(function (x) { return '<option value="' + esc(x) + '"' + (String(x) === String(cur) ? " selected" : "") + '>' + esc(x) + '</option>'; }).join("");
  }
  function field(label, inner) {
    return '<label class="av-f"><span>' + label + '</span>' + inner + '</label>';
  }

  /* ---------------- 音色（熊猫官方音色库 /ai/tts-voices） ---------------- */
  function voiceList() {
    var vs = PM.UI.avatar.voices;
    if (vs && vs.length) return vs;
    return [{ key: "", label: "（音色加载中…）" }];
  }
  function voiceName(key) {
    var vs = voiceList();
    for (var i = 0; i < vs.length; i++) if (vs[i].key === key) return vs[i].label;
    return key || "未选择音色";
  }
  async function loadVoices() {
    if (PM.UI.avatar.voices && PM.UI.avatar.voices.length) {
      ensureVoicePicked();
      return;
    }
    try {
      var data = await P.api("/ai/tts-voices");
      var raw = (data && data.voices) || [];
      var list = [];
      raw.forEach(function (v) {
        if (v && (v.key || v.referenceId)) list.push({ key: String(v.key || v.referenceId), label: String(v.label || v.name || v.key || v.referenceId) });
      });
      PM.UI.avatar.voices = list;
    } catch (e) {
      PM.UI.avatar.voices = [];
      logAvatar("音色列表加载失败：" + ((e && e.message) || "网络错误"));
    }
    ensureVoicePicked();
    if (S.view === "avatar" && PM.UI.avatar.view === "flow") paintAvatar();
  }
  function ensureVoicePicked() {
    var vs = PM.UI.avatar.voices || [];
    if (!vs.length) return;
    var a = av();
    var hit = vs.some(function (v) { return v.key === a.voice; });
    if (!hit) a.voice = vs[0].key;
  }

  /* ---------------- 日志 / 进度 ---------------- */
  function logAvatar(msg) {
    var d = new Date();
    function p(n) { return n < 10 ? "0" + n : "" + n; }
    var line = p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds()) + " " + msg;
    var logs = PM.UI.avatar.logs = PM.UI.avatar.logs || [];
    logs.push(line);
    if (logs.length > 60) logs.splice(0, logs.length - 60);
    var el = document.querySelector("[data-av-log]");
    if (el) { el.style.display = "block"; el.textContent = logs.slice(-8).join("\n"); el.scrollTop = el.scrollHeight; }
  }
  function setProgress(pct, stage) {
    var u = PM.UI.avatar;
    u.progress = Math.max(0, Math.min(100, pct));
    u.stage = stage || u.stage;
    refreshAvatarDynamic();
  }

  /* ---------------- 文案 / 标题标签关键词 ---------------- */
  function parseCopyList(res) {
    var t = String(res == null ? "" : res).trim();
    if (!t) return [];
    var s = t.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    try {
      var j = JSON.parse(s);
      if (Array.isArray(j)) {
        return j.map(function (x) {
          if (typeof x === "string") return x.trim();
          if (x && typeof x === "object") return String(x.content || x.text || x.copywriting || "").trim();
          return "";
        }).filter(Boolean);
      }
      if (j && typeof j === "object") {
        var k = j.copywriting || j.content || j.text;
        if (typeof k === "string" && k.trim()) return [k.trim()];
      }
    } catch (e) { /* 非 JSON 时按纯文本处理 */ }
    return [t];
  }
  function parseMetaResult(res) {
    var t = String(res == null ? "" : res).trim();
    if (!t) return null;
    t = t.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    try {
      var j = JSON.parse(t);
      if (!j || typeof j !== "object") return null;
      var title = typeof j.title === "string" ? j.title.trim() : "";
      var tagsRaw = typeof j.tags === "string" ? j.tags.trim() : (Array.isArray(j.tags) ? j.tags.join(" ") : "");
      var tags = tagsRaw.split(/[\s,，]+/).map(function (x) { return x.trim(); }).filter(Boolean);
      var kws = {};
      if (j.keywords && typeof j.keywords === "object" && !Array.isArray(j.keywords)) {
        Object.keys(j.keywords).forEach(function (k) {
          var v = j.keywords[k];
          kws[k] = Array.isArray(v)
            ? v.map(function (x) { return String(x).trim(); }).filter(Boolean)
            : String(v || "").split(/[,，\n]/).map(function (x) { return x.trim(); }).filter(Boolean);
        });
      }
      if (!title && !tags.length && !Object.keys(kws).length) return null;
      return { title: title, tags: tags, keywords: kws };
    } catch (e) { return null; }
  }
  async function pollAiTask(taskId) {
    for (var i = 0; i < 90; i++) {
      await PM.sleep(2000);
      var st;
      try { st = await P.api("/ai/tasks/" + encodeURIComponent(taskId)); } catch (e) { continue; }
      if (!st) continue;
      if (st.status === "completed") return st;
      if (st.status === "failed") throw new Error(st.errorMsg || "AI 生成失败");
    }
    throw new Error("AI 生成超时，请重试");
  }

  var copyBusy = false;
  async function genAvatarCopy(silent) {
    if (copyBusy) return "";
    var a = av();
    var ind = String(a.industry || "").trim(), prod = String(a.product || "").trim(), sell = String(a.selling || "").trim(), other = String(a.other || "").trim();
    if (!ind && !prod && !sell && !other) { if (!silent) toast("请先填写「行业+人设」「产品/业务」或「卖点+价格」", true); return ""; }
    copyBusy = true;
    var btn = document.querySelector("[data-av-gen-copy]");
    if (btn) { btn.disabled = true; btn.textContent = "生成中…"; }
    logAvatar("正在调用熊猫 AI 生成爆款文案…");
    try {
      S.extra.avatar = a;
      var r = await P.api("/ai/avatar-copy", { method: "POST", body: {
        videoType: a.vtype, copyType: a.ctype, language: a.lang,
        industryPersona: ind, productBusiness: prod, sellingPoint: sell, otherRequirements: other,
        targetWords: parseInt(a.words, 10) || 300
      } });
      var st = await pollAiTask(r.taskId);
      var list = parseCopyList(st.result);
      var text = list[0] || "";
      if (!text) throw new Error("AI 未返回文案内容，请重试");
      a.script = text;
      S.params.avatar = S.params.avatar || {};
      S.params.avatar.prompt = text;
      var ta = document.querySelector('textarea[data-x="avatar:script"]');
      if (ta) ta.value = text;
      var cnt = document.querySelector("[data-av-count]");
      if (cnt) cnt.textContent = String(text.length);
      logAvatar("AI 爆款文案已生成（" + text.length + " 字）");
      P.refreshMe();
      copyBusy = false;
      if (!silent) {
        paintAvatar();
        toast("爆款文案已生成" + (r.chargedCents ? "（消耗 " + money(r.chargedCents) + "）" : "") + "，可直接修改后再配音");
      }
      return text;
    } catch (e) {
      copyBusy = false;
      logAvatar("文案生成失败：" + ((e && e.message) || ""));
      if (btn) { btn.disabled = false; btn.textContent = copyLabel(); }
      if (!silent) toast((e && e.message) || "文案生成失败，请重试", true);
      return "";
    }
  }

  var metaBusy = false;
  async function genAvatarMeta(silent) {
    if (metaBusy) return false;
    var a = av();
    var src = String((S.params.avatar && S.params.avatar.prompt) || a.script || "").trim();
    if (!src) { if (!silent) toast("请先填写或生成视频文案", true); return false; }
    metaBusy = true;
    var btn = document.querySelector("[data-av-genmeta]");
    if (btn) { btn.disabled = true; btn.textContent = "生成中…"; }
    logAvatar("正在调用熊猫 AI 生成标题标签关键词…");
    try {
      S.extra.avatar = a;
      var r = await P.api("/ai/avatar-meta", { method: "POST", body: {
        sourceText: src, videoType: a.vtype, copyType: a.ctype, language: a.lang,
        industryPersona: a.industry || "", productBusiness: a.product || "", sellingPoint: a.selling || "", otherRequirements: a.other || "",
        keywordCategories: KW_TABS.map(function (k) { return { label: k, value: k }; })
      } });
      var st = await pollAiTask(r.taskId);
      var parsed = parseMetaResult(st.result);
      if (!parsed) throw new Error("AI 返回格式异常，请重试");
      var kwTexts = {};
      KW_TABS.forEach(function (t) {
        var v = parsed.keywords[t];
        if (!v || !v.length) {
          Object.keys(parsed.keywords).forEach(function (k) {
            if (v && v.length) return;
            if (k.indexOf(t.slice(0, 2)) >= 0 || t.indexOf(k.slice(0, 2)) >= 0) v = parsed.keywords[k];
          });
        }
        kwTexts[t] = (v && v.length) ? v.join("，") : "";
      });
      a.kwTexts = kwTexts;
      a.kwTab = kwTexts[KW_TABS[0]] ? KW_TABS[0] : (KW_TABS.filter(function (t) { return kwTexts[t]; })[0] || KW_TABS[0]);
      a.meta = { titles: parsed.title ? [parsed.title] : [], chosen: 0, tags: parsed.tags, keywords: parsed.keywords || {} };
      logAvatar("AI 已生成标题 / 标签 / 关键词");
      P.refreshMe();
      metaBusy = false;
      paintAvatar();
      if (!silent) toast("标题、标签和关键词已生成" + (r.chargedCents ? "（消耗 " + money(r.chargedCents) + "）" : ""));
      return true;
    } catch (e) {
      metaBusy = false;
      logAvatar("标题标签关键词生成失败：" + ((e && e.message) || ""));
      if (btn) { btn.disabled = false; btn.textContent = metaLabel(); }
      if (!silent) toast((e && e.message) || "生成失败，请重试", true);
      return false;
    }
  }
  function avatarTitle() {
    var a = PM.ext("avatar");
    if (a.meta && a.meta.titles && a.meta.titles.length) return a.meta.titles[a.meta.chosen || 0] || "";
    return "";
  }
  function avatarPromptText() {
    var a = av();
    var base = String((S.params.avatar && S.params.avatar.prompt) || a.script || "").trim();
    var extras = [];
    if (a.subStyle && a.subStyle !== "默认样式") extras.push("字幕样式：" + a.subStyle);
    if (a.highlight) extras.push("高亮词：" + a.highlight);
    if (a.bgm && a.bgmName) extras.push("背景音乐：" + a.bgmName);
    if (a.autoCut === false) extras.push("保留原始停顿，不自动剪口白");
    if (a.meta && a.meta.titles && a.meta.titles.length) extras.push("标题参考：" + a.meta.titles[a.meta.chosen || 0]);
    return base + (extras.length ? "\n\n[后期要求] " + extras.join("；") : "");
  }

  /* ---------------- 预览 ---------------- */
  function avatarWorksList() {
    var list = [];
    (S.results.avatar || []).forEach(function (w) { list.push(w); });
    var c = PM.worksCache.avatar;
    if (c && c.items) c.items.forEach(function (w) { list.push(w); });
    var seen = {}, out = [];
    list.forEach(function (w) { if (w && w.id && !seen[w.id]) { seen[w.id] = 1; out.push(w); } });
    out.sort(function (x, y) { return String(y.createdAt || "").localeCompare(String(x.createdAt || "")); });
    return out;
  }
  function videoWorkUrl(w) {
    return (w && w.files && w.files.length && !w.files[0].pending) ? P.fileUrl(w, 0) : "";
  }
  function latestSucceeded() {
    var list = avatarWorksList();
    for (var i = 0; i < list.length; i++) if (list[i].kind === "video" && list[i].status === "succeeded") return list[i];
    return null;
  }
  function avatarVideoBoxInner() {
    var w = avatarWorksList()[0];
    if (w) {
      if (w.status === "queued" || w.status === "running") {
        return '<div style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;min-height:150px"><span class="spinner"></span><span>' + (w.status === "running" ? "口播视频生成中…" : "任务排队中…") + '</span></div>';
      }
      if (w.status === "succeeded") {
        var url = videoWorkUrl(w);
        if (url) return '<video controls playsinline preload="metadata" src="' + esc(url) + '"></video>';
        return '<div style="flex:1;display:flex;align-items:center;justify-content:center;min-height:150px;text-align:center">成片正在转存，稍后自动刷新…</div>';
      }
      if (w.status === "failed") {
        return '<div style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:12px;text-align:center"><span style="color:#fca5a5">最近一次生成失败</span><span class="tiny muted">' + esc(w.error || "费用已退回") + '</span></div>';
      }
    }
    if (PM.UI.avatar.importedUrl) return '<video controls playsinline src="' + esc(PM.UI.avatar.importedUrl) + '"></video>';
    return '<div style="text-align:center">暂无视频预览</div>';
  }
  function avatarProcBoxInner() {
    var w = latestSucceeded();
    var url = w ? videoWorkUrl(w) : "";
    if (url) return '<video controls playsinline preload="metadata" src="' + esc(url) + '"></video>';
    if (w && w.files && w.files[0] && w.files[0].pending) return '<div style="text-align:center">成片正在转存…</div>';
    if (PM.UI.avatar.importedUrl) return '<video controls playsinline src="' + esc(PM.UI.avatar.importedUrl) + '"></video>';
    return '<div style="text-align:center">暂无处理后视频</div>';
  }
  function subtitleOverlayHtml(a) {
    var script = String(a.script || "").trim();
    if (!script || a.autoSub === false) return "";
    var lines = script.split(/\n/).map(function (s) { return s.replace(/^[【\[（(].*?[】\]）)]\s*/, "").trim(); }).filter(Boolean);
    var line = (lines[0] || script).slice(0, 28);
    var size = Math.max(11, Math.min(26, Math.round((parseInt(a.subSize, 10) || 30) / 2.2)));
    var style;
    if (a.subStyle === "简约黑边") style = "color:#fff;font-weight:800;text-shadow:-1px -1px 0 #000,1px -1px 0 #000,-1px 1px 0 #000,1px 1px 0 #000,0 2px 4px rgba(0,0,0,.8);";
    else if (a.subStyle === "圆角气泡") style = "color:#fff;font-weight:600;background:rgba(0,0,0,.58);padding:2px 10px;border-radius:10px;";
    else if (a.subStyle === "彩色描边") style = "color:#ffe066;font-weight:800;text-shadow:-1px -1px 0 #1b1b1b,1px -1px 0 #1b1b1b,-1px 1px 0 #1b1b1b,1px 1px 0 #1b1b1b,0 2px 4px rgba(0,0,0,.8);";
    else style = "color:#fff;text-shadow:0 1px 3px rgba(0,0,0,.85);";
    return '<div style="position:absolute;left:5%;right:5%;bottom:9%;z-index:3;display:flex;justify-content:center;pointer-events:none">' +
      '<span style="' + style + 'font-size:' + size + 'px;line-height:1.4;text-align:center">' + esc(line) + '</span></div>';
  }
  function avatarFinalBoxInner() {
    var a = av();
    var w = latestSucceeded();
    var url = w ? videoWorkUrl(w) : "";
    if (!url && PM.UI.avatar.importedUrl) url = PM.UI.avatar.importedUrl;
    if (!url) return '<div style="text-align:center">暂无最终视频预览</div>';
    return '<video controls playsinline preload="metadata" src="' + esc(url) + '"></video>' + subtitleOverlayHtml(a) +
      (a.bgm && a.bgmName ? '<div style="position:absolute;top:8px;right:8px;z-index:3;background:rgba(4,16,31,.72);border-radius:5px;padding:1px 7px;font-size:10px;color:#d6e7fa">♫ ' + esc(a.bgmName) + '</div>' : "");
  }
  function refreshAvatarDynamic() {
    var vb = document.querySelector("[data-av-video-box]"); if (vb) vb.innerHTML = avatarVideoBoxInner();
    var pb = document.querySelector("[data-av-proc-box]"); if (pb) pb.innerHTML = avatarProcBoxInner();
    var fb = document.querySelector("[data-av-final-box]"); if (fb) fb.innerHTML = avatarFinalBoxInner();
    var u = PM.UI.avatar;
    var st = document.querySelector("[data-av-stage]"); if (st) st.textContent = u.stage || "空闲";
    var pt = document.querySelector("[data-av-pct]"); if (pt) pt.textContent = (u.progress || 0) + "%";
    var bar = document.querySelector("#mxRoot-avatar .av-bar i"); if (bar) bar.style.width = (u.progress || 0) + "%";
    var pr = document.querySelector("[data-av-prog]"); if (pr) pr.style.display = (u.running || (u.progress || 0) > 0) ? "block" : "none";
    refreshAvatarAuto();
    var lg = document.querySelector("[data-av-log]");
    if (lg) { lg.textContent = (u.logs || []).slice(-8).join("\n") || ""; lg.style.display = (u.logs && u.logs.length) ? "block" : "none"; lg.scrollTop = lg.scrollHeight; }
  }
  function avatarWorksGridHtml() {
    var c = PM.worksCache.avatar;
    if (!c || !c.loaded) return '<div class="empty" style="grid-column:1/-1"><span class="spinner"></span> 加载中…</div>';
    if (!c.items || !c.items.length) return '<div class="empty" style="grid-column:1/-1"><b>还没有数字人作品</b>在「创作流程」填写文案、配音并选择形象后生成。</div>';
    return c.items.map(function (w) { return P.workCardHtml(w, {}); }).join("");
  }
  function avatarExHtml() {
    return '<div class="av-ex-grid">' + AVATAR_EX.map(function (s, i) {
      return '<div class="ex-card has-media av-ex-card" data-av-ex="' + i + '">' +
        '<span class="badge-tl">' + esc(s.title) + '</span>' +
        '<video src="' + esc(s.src) + '" poster="' + esc(s.poster) + '" muted loop playsinline preload="metadata"></video>' +
        '<div class="ctrl"><button type="button" class="play" data-vplay title="播放 / 暂停">▶</button><span class="dur" data-dur>0:00</span>' +
        '<span class="sub-t">' + esc(s.sub || "") + '</span><span class="sp"></span>' +
        '<button type="button" class="ico" data-vmute title="静音 / 取消静音">🔊</button>' +
        '<button type="button" class="ico" data-vfull title="全屏播放">⛶</button></div></div>';
    }).join("") + '</div><div class="tiny muted" style="margin-top:12px">以上为数字人成片示例；在「创作流程」填写文案、生成配音并选择形象后即可生成你自己的口播视频。</div>';
  }
  PM.refreshAvatarWorks = function () {
    var g = document.getElementById("avWorksGrid");
    if (g) g.innerHTML = avatarWorksGridHtml();
  };

  /* ---------------- 模板 HTML ---------------- */
  function topHtml(model, a) {
    var u = PM.UI.avatar;
    return '<div class="av-top">' +
      '<div class="av-seg">' +
        '<button type="button" data-av-view="flow" class="' + (u.view === "flow" ? "on" : "") + '">创作流程</button>' +
        '<button type="button" data-av-view="works" class="' + (u.view === "works" ? "on" : "") + '">我的作品</button>' +
        '<button type="button" data-av-view="ex" class="' + (u.view === "ex" ? "on" : "") + '">示例</button>' +
      '</div>' +
      '<span class="av-tip">数字人生成效果出色，预计生成时间 20 分钟左右</span>' +
    '</div>';
  }

  function card01(a) {
    var pane;
    if (a.ipMode === "video") {
      pane = '<div class="av-note-box">视频学习：上传一段爆款视频，参考它的开场钩子、节奏与收尾动作。<br>当前版本暂未开放自动拆解视频；建议把爆款文案复制到「爆款文案」页签，按 IP 信息改写。</div>' +
        '<button type="button" class="av-act wide" data-av-ipmode="script">去「爆款文案」改写</button>';
    } else {
      pane = '<button type="button" class="av-act wide" data-av-gen-copy>' + esc(copyLabel()) + '</button>' +
        '<div class="av-grid2">' +
          field("视频类型", '<select data-x="avatar:vtype">' + opts(["口播文案", "剧情文案"], a.vtype) + '</select>') +
          field("文案类型", '<select data-x="avatar:ctype">' + opts(["人设型", "卖点型"], a.ctype) + '</select>') +
        '</div>' +
        field("行业+人设", '<textarea data-x="avatar:industry" placeholder="例如：餐饮店，我叫斌哥，在上海，有10年开店经验">' + esc(a.industry) + '</textarea>') +
        field("产品/业务", '<textarea data-x="avatar:product" placeholder="例如：纸巾、麻辣烫、房产、教培、财务咨询...">' + esc(a.product) + '</textarea>') +
        field("卖点+价格", '<textarea data-x="avatar:selling" placeholder="例：柔软亲肤，原价99，今天只要...">' + esc(a.selling) + '</textarea>') +
        field("其他要求", '<textarea data-x="avatar:other" placeholder="补充说明...">' + esc(a.other) + '</textarea>') +
        '<div class="av-f"><span>视频文案编辑 <span class="req">*</span></span>' +
          '<div class="av-scriptbox"><textarea data-x="avatar:script" maxlength="3000" placeholder="文章内容（口播文案）">' + esc(a.script) + '</textarea>' +
          '<span class="cnt"><span data-av-count>' + String(a.script || "").length + '</span> 字</span></div>' +
        '</div>' +
        '<div class="av-row av-wordrow">' +
          '<select data-x="avatar:lang" class="av-langsel" aria-label="语言">' + opts(LANGS, a.lang) + '</select>' +
          '<span class="av-wordlab">目标字数</span>' +
          '<input type="number" class="av-words" data-x="avatar:words" min="60" max="3000" step="10" value="' + esc(a.words) + '" aria-label="目标字数">' +
          '<span class="av-wordlab">字</span><span class="av-wordhint">最多3000字</span>' +
        '</div>';
    }
    return '<div class="av-card"><header><span class="idx">01</span><h2>IP深度学习</h2></header><div class="body">' +
      '<div class="av-segline">' +
        '<button type="button" data-av-ipmode="script" class="' + (a.ipMode === "script" ? "on" : "") + '">爆款文案</button>' +
        '<button type="button" data-av-ipmode="video" class="' + (a.ipMode === "video" ? "on" : "") + '">视频学习</button>' +
      '</div>' + pane + '</div></div>';
  }

  function card02(model, a) {
    var voiceOpts = voiceList().map(function (v) {
      return '<option value="' + esc(v.key) + '"' + (a.voice === v.key ? " selected" : "") + '>' + esc(v.label) + '</option>';
    }).join("");
    function pctOpts(list, cur) {
      return list.map(function (n) { return '<option value="' + n + '"' + (String(cur) === String(n) ? " selected" : "") + '>' + n + '%</option>'; }).join("");
    }
    var volOpts = pctOpts([50, 80, 100, 120, 150, 200], a.volume);
    var rateOpts = pctOpts([50, 70, 85, 100, 115, 130, 150], a.rate);
    var audioInner = a.audio
      ? '<div class="av-audio-row"><audio controls src="' + esc(a.audio.previewUrl + P.tokenQuery()) + '"></audio><button type="button" class="av-xbtn" data-av-rm-audio title="移除音频">×</button></div>' +
        '<div class="av-audio-name">' + esc(a.audio.name || "音频") + '</div>'
      : '<div class="av-audio-empty">暂无音频，请生成、上传或选择历史记录</div>';
    var pv = S.params.avatar || {};
    var durSel = (model.schema || []).filter(function (p) { return p.type === "select"; }).map(function (p) {
      var v = pv[p.key] !== undefined ? pv[p.key] : (p.options && p.options[0] && p.options[0].value);
      return '<div class="av-dursel"><span class="k">' + esc(p.label || "视频时长") + '</span><select data-p="avatar:' + esc(p.key) + '" aria-label="' + esc(p.label || "视频时长") + '">' +
        (p.options || []).map(function (o) {
          return '<option value="' + esc(String(o.value)) + '"' + (String(o.value) === String(v) ? " selected" : "") + '>' + esc(o.label) + '</option>';
        }).join("") + '</select></div>';
    }).join("");
    return '<div class="av-card"><header><span class="idx">02</span><h2>音视频生成</h2></header><div class="body">' +
      '<div class="av-grid3">' +
        '<label class="av-f"><span>选择音色</span><select data-x="avatar:voice" aria-label="选择音色">' + voiceOpts + '</select></label>' +
        '<label class="av-f"><span>音量</span><select data-x="avatar:volume">' + volOpts + '</select></label>' +
        '<label class="av-f"><span>语速</span><select data-x="avatar:rate">' + rateOpts + '</select></label>' +
      '</div>' +
      '<div class="av-row av-ttsrow">' +
        '<select data-x="avatar:lang" class="av-langsel" aria-label="语言">' + opts(LANGS, a.lang) + '</select>' +
        '<button type="button" class="av-act" data-av-synth>' + esc(synthLabel()) + '</button>' +
      '</div>' +
      '<div class="av-audiobox">' +
        '<div class="hd"><span>音频预览</span>' +
          '<label class="av-audiopick">' + (a.audio ? "更换音频" : "查看或上传音频") + '<input type="file" accept="audio/*" data-av-up="audio"></label>' +
        '</div>' + audioInner +
      '</div>' +
      '<div class="av-f"><span>选择形象</span></div>' +
      '<div class="av-figrow">' +
        '<button type="button" class="av-selectlike' + (a.fig ? " has" : "") + '" data-av-pick-fig title="' + esc(a.fig ? a.fig.name : "上传数字人形象视频") + '"><span class="tx' + (a.fig ? "" : " ph") + '">' + esc(a.fig ? (a.fig.name || "已选择形象") : "请选择形象") + '</span><span class="car">⌄</span></button>' +
        (a.fig ? '<button type="button" class="av-xbtn sq" data-av-clear-fig title="清除形象">×</button>' : "") +
        durSel +
        '<input type="file" accept="video/*" id="avFigInput" data-av-up="fig" hidden>' +
      '</div>' +
      '<div class="av-hintline">合成原视频不超过 100MB，合成视频时长为 2~600 秒</div>' +
      '<div class="av-row av-genrow">' +
        '<button type="button" class="av-genbtn grow" data-mgen="avatar"><span class="lbl">生成口播视频</span><span class="pc">（<span data-mq="avatar">计算中…</span>）</span></button>' +
        '<button type="button" class="av-act" data-av-import>导入数字人视频</button>' +
        '<input type="file" accept="video/*" id="avImportInput" data-av-up="import" hidden>' +
      '</div>' +
      '<div class="av-media-box video tall" data-av-video-box>' + avatarVideoBoxInner() + '</div>' +
    '</div></div>';
  }

  function card03(a) {
    return '<div class="av-card"><header><span class="idx">03</span><h2>视频编辑</h2></header><div class="body">' +
      '<div class="av-row">' +
        '<label class="av-switch"><input type="checkbox" data-av-chk="autoCut"' + (a.autoCut ? " checked" : "") + '><span>自动剪口白</span></label>' +
        '<span class="sp"></span>' +
        '<button type="button" class="av-act" data-av-autocut>自动处理</button>' +
      '</div>' +
      '<div class="av-f"><span>处理后视频</span></div>' +
      '<div class="av-media-box video" data-av-proc-box>' + avatarProcBoxInner() + '</div>' +
    '</div></div>';
  }

  function card04(a) {
    var m = a.meta;
    var title = m && m.titles && m.titles.length ? (m.titles[m.chosen || 0] || "") : "";
    var tags = m && m.tags && m.tags.length ? m.tags.join(" ") : "";
    var titlesHtml = title
      ? '<div class="av-line" data-av-metatitle="' + (m.chosen || 0) + '"' + (m.titles.length > 1 ? ' title="点击切换标题"' : '') + '>' + esc(title) + '</div>'
      : '<div class="av-line ph">生成标题将显示在这里</div>';
    var tagsHtml = tags ? '<div class="av-line" data-av-tags>' + esc(tags) + '</div>' : '<div class="av-line ph">生成的标签将显示在这里</div>';
    var kw = String(a.kwTexts[a.kwTab] || "");
    var kwCount = kw.split(/[,，、\s]+/).filter(Boolean).length;
    var tabs = KW_TABS.map(function (t) {
      return '<button type="button" data-av-bank="' + esc(t) + '" class="' + (a.kwTab === t ? "on" : "") + '">' + esc(t) + '</button>';
    }).join("");
    return '<div class="av-card"><header><span class="idx">04</span><h2>标题标签关键词</h2></header><div class="body">' +
      '<button type="button" class="av-act wide" data-av-genmeta>' + esc(metaLabel()) + '</button>' +
      '<div class="av-f"><span>生成的标题</span>' + titlesHtml + '</div>' +
      '<div class="av-f"><span>生成的标签</span>' + tagsHtml + '</div>' +
      '<div class="av-f"><span>生成的关键词</span>' +
        '<div class="av-kwtabs">' + tabs + '</div>' +
        '<textarea class="av-kwinput" data-av-kwtext maxlength="10000" placeholder="关键词内容，多个可用逗号或换行分隔">' + esc(kw) + '</textarea>' +
        '<div class="av-kwfoot"><span data-av-kwnum>已添加 ' + kwCount + ' 个关键词</span><span><span data-av-kwcnt>' + kw.length + '</span>/10000</span></div>' +
      '</div>' +
    '</div></div>';
  }

  function card05(a) {
    var styleRow = '<div class="av-stylerow" data-av-styleopen role="button" tabindex="0">' +
      '<span class="ico">▣</span><div class="meta"><b>' + esc(a.subStyle) + '</b><span>已选择字幕样式，点击更换</span></div><span class="chg">更换</span></div>';
    var hlOpen = !!a.hlOpen || !!String(a.highlight || "").trim();
    return '<div class="av-card"><header><span class="idx">05</span><h2>字幕和音乐</h2></header><div class="body">' +
      '<div class="av-row av-subrow">' +
        '<label class="av-f av-subsize"><span>字幕大小</span><input type="number" min="12" max="72" data-x="avatar:subSize" value="' + esc(a.subSize) + '"></label>' +
        '<label class="av-switch" style="margin-left:auto"><input type="checkbox" data-av-chk="autoSub"' + (a.autoSub ? " checked" : "") + '><span>自动生成字幕</span></label>' +
      '</div>' +
      '<div class="av-f"><span>字幕样式</span>' + styleRow + '</div>' +
      '<button type="button" class="av-act wide" data-av-hltoggle>设置高亮词' + (String(a.highlight || "").trim() ? ' · 已设置' : '') + '</button>' +
      (hlOpen ? '<input type="text" class="av-hlinput" data-x="avatar:highlight" value="' + esc(a.highlight || "") + '" placeholder="多个高亮词用逗号分隔，例如：成本，三天">' : '') +
      '<div class="av-row av-bgmrow">' +
        '<label class="av-switch"><input type="checkbox" data-av-chk="bgm"' + (a.bgm ? " checked" : "") + '><span>添加背景音乐</span></label>' +
        '<input type="range" class="av-bgmrange" min="0" max="100" step="5" data-x="avatar:bgmVol" value="' + esc(a.bgmVol) + '" aria-label="背景音乐音量">' +
        '<span class="av-bgmpct" data-av-bgmvol>' + esc(a.bgmVol) + '%</span>' +
        '<button type="button" class="av-act tiny" data-av-bgmpick>' + esc(a.bgm && a.bgmName ? a.bgmName : "选择音乐") + '</button>' +
      '</div>' +
      '<div class="av-f"><span>最终视频预览</span></div>' +
      '<div class="av-media-box video tall" data-av-final-box>' + avatarFinalBoxInner() + '</div>' +
    '</div></div>';
  }

  function autoEstimate() {
    var a = av();
    var c = 0;
    var hasScript = !!String((S.params.avatar && S.params.avatar.prompt) || a.script || "").trim();
    if (!hasScript) c += PM.aiPrice("ai:avatar_copy") || 0;
    if (!a.audio) c += PM.aiPrice("ai:avatar_tts") || 0;
    c += PM.aiPrice("ai:avatar_meta") || 0;
    c += (S.quote.avatar && S.quote.avatar.amountCents) || 0;
    return c;
  }
  function autoLabel() {
    var est = autoEstimate();
    return "开启一键自动模式" + (est ? "（约 " + money(est) + "）" : "");
  }
  function refreshAvatarAuto() {
    var ab = document.querySelector("[data-av-auto]");
    if (!ab) return;
    ab.textContent = autoLabel();
    ab.disabled = !!PM.UI.avatar.running;
  }
  PM.refreshAvatarAuto = refreshAvatarAuto;
  function card06(a) {
    var u = PM.UI.avatar;
    var logs = (u.logs || []).slice(-8).join("\n");
    return '<div class="av-card"><header><span class="cam">🎥</span><h2>自动化控制台</h2></header><div class="body">' +
      '<button type="button" class="av-autobtn wide" data-av-auto' + (u.running ? " disabled" : "") + '>' + esc(autoLabel()) + '</button>' +
      '<div class="av-prog" data-av-prog style="display:' + (u.running || (u.progress || 0) > 0 ? "block" : "none") + '">' +
        '<div class="av-bar"><i style="width:' + Math.max(0, Math.min(100, u.progress || 0)) + '%"></i></div>' +
        '<div class="av-kv"><span data-av-stage>' + esc(u.stage || "空闲") + '</span><span data-av-pct>' + (u.progress || 0) + '%</span></div>' +
      '</div>' +
      '<div class="av-row av-arcrow">' +
        '<button type="button" class="av-act grow" data-av-stop>停止任务</button>' +
        '<button type="button" class="av-act grow" data-av-clear>清空数据</button>' +
      '</div>' +
      '<div class="av-log" data-av-log' + (logs ? '' : ' style="display:none"') + '>' + esc(logs) + '</div>' +
    '</div></div>';
  }

  function paintAvatar() {
    if (S.view !== "avatar") return;
    var model = P.currentModel("avatar");
    if (!model) {
      viewEl.innerHTML = '<div class="mx-page"><div class="empty" style="margin:auto;max-width:420px"><b>暂无可用模型</b>请联系平台运营</div></div>';
      return;
    }
    var a = av();
    var u = PM.UI.avatar;
    var board;
    if (u.view === "works") {
      board = '<div class="av-board" style="display:block;overflow-y:auto"><div class="works-grid" id="avWorksGrid">' + avatarWorksGridHtml() + '</div></div>';
    } else if (u.view === "ex") {
      board = '<div class="av-board" style="display:block;overflow-y:auto"><div id="avExGrid">' + avatarExHtml() + '</div></div>';
    } else {
      board = '<div class="av-board">' +
        '<div class="av-col">' + card01(a) + '</div>' +
        '<div class="av-col">' + card02(model, a) + '</div>' +
        '<div class="av-col">' + card03(a) + card04(a) + '</div>' +
        '<div class="av-col">' + card05(a) + card06(a) + '</div>' +
      '</div>';
    }
    viewEl.innerHTML = '<div class="mx-page av-page" id="mxRoot-avatar">' + topHtml(model, a) + board + '</div>';
    PM.onQuote("avatar");
    if (u.view === "ex") PM.syncVideoDurations(viewEl);
  }

  /* ---------------- 动作 ---------------- */
  async function avatarSynth(btn, silent) {
    var a = av();
    var text = String((S.params.avatar && S.params.avatar.prompt) || a.script || "").trim();
    if (!text) { if (!silent) toast("先有视频文案才能配音", true); return false; }
    if (!a.voice) { if (!silent) toast("请先选择音色（若列表为空请刷新重试）", true); return false; }
    if (PM.UI.avatar.synthing) return false;
    PM.UI.avatar.synthing = true;
    if (btn) { btn.disabled = true; btn.textContent = "合成中…"; }
    try {
      S.extra.avatar = a; // 确保 data-x 绑定的字段已落库
      logAvatar("正在调用熊猫云端配音（" + voiceName(a.voice) + "）…");
      var res = await P.api("/ai/avatar-tts", { method: "POST", body: {
        text: text, voice: a.voice,
        rate: parseInt(a.rate, 10) || 100,
        volume: parseInt(a.volume, 10) || 100
      } });
      var asset = res && res.asset;
      if (!asset || !asset.id) throw new Error("未返回音频素材");
      a.audio = asset; a.audioSource = "tts";
      syncAvatarAssets();
      P.refreshMe();
      logAvatar("云端配音完成并已保存为音频素材");
      PM.UI.avatar.synthing = false;
      toast("语音已生成" + (res && res.chargedCents ? "（消耗 " + money(res.chargedCents) + "）" : ""));
      paintAvatar();
      return true;
    } catch (e) {
      PM.UI.avatar.synthing = false;
      toast((e && e.message) || "语音生成失败", true);
      logAvatar("配音失败：" + ((e && e.message) || ""));
      if (btn) { btn.disabled = false; btn.textContent = synthLabel(); }
      return false;
    }
  }

  async function uploadAudio(file) {
    if (!file) return;
    if (!/^audio\//i.test(file.type || "") && !/\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(file.name || "")) { toast("请选择音频文件", true); return; }
    try {
      var asset = await P.uploadFile("audio", file);
      var a = av(); a.audio = asset; a.audioSource = "upload";
      syncAvatarAssets();
      logAvatar("已上传口播音频：" + (file.name || ""));
      paintAvatar();
      toast("音频已上传");
    } catch (e) { toast(e.message || "音频上传失败", true); }
  }
  async function uploadFig(file) {
    if (!file) return;
    if (!/^video\//i.test(file.type || "")) { toast("形象请选择视频文件", true); return; }
    if (file.size > 100 * 1024 * 1024) { toast("形象视频不能超过 100MB", true); return; }
    try {
      var asset = await P.uploadFile("video", file);
      var a = av(); a.fig = asset;
      syncAvatarAssets();
      logAvatar("已选择数字人形象：" + (file.name || ""));
      paintAvatar();
      toast("数字人形象已上传");
    } catch (e) { toast(e.message || "形象视频上传失败", true); }
  }

  function pickBgm() {
    var a = av();
    var all = ["不使用背景音乐"].concat(BGMS);
    PM.modalOpen('<div class="modal" style="width:min(420px,100%)">' +
      '<div class="row"><h3>选择背景音乐</h3><span class="sp"></span><button type="button" class="x" data-mx-close>×</button></div>' +
      all.map(function (name) {
        return '<button type="button" class="model-item" data-av-bgmitem="' + esc(name) + '" style="text-align:left"><b>' + esc(name) + '</b><span>' + (name === "不使用背景音乐" ? "关闭背景音乐" : "选中后添加到最终视频预览") + '</span></button>';
      }).join("") +
      '</div>');
    Array.prototype.forEach.call(document.querySelectorAll("[data-av-bgmitem]"), function (btn) {
      btn.addEventListener("click", function () {
        var name = btn.getAttribute("data-av-bgmitem");
        PM.closeModal();
        if (name === "不使用背景音乐") { a.bgm = false; a.bgmName = ""; }
        else { a.bgm = true; a.bgmName = name; }
        logAvatar(name === "不使用背景音乐" ? "已关闭背景音乐" : "已选择背景音乐：" + name);
        paintAvatar();
      });
    });
  }

  function openStyleModal() {
    var a = av();
    var cur = a.subStyle;
    function pvCss(name) {
      if (name === "简约黑边") return "color:#fff;font-weight:800;text-shadow:-1px -1px 0 #000,1px -1px 0 #000,-1px 1px 0 #000,1px 1px 0 #000;";
      if (name === "圆角气泡") return "color:#fff;background:rgba(0,0,0,.6);padding:4px 12px;border-radius:12px;";
      if (name === "彩色描边") return "color:#ffe066;font-weight:800;text-shadow:-1px -1px 0 #1b1b1b,1px -1px 0 #1b1b1b,-1px 1px 0 #1b1b1b,1px 1px 0 #1b1b1b;";
      return "color:#fff;text-shadow:0 1px 3px rgba(0,0,0,.85);";
    }
    PM.modalOpen('<div class="modal av-stylemodal" style="width:min(620px,100%)">' +
      '<div class="row"><h3>选择字幕样式</h3><span class="sp"></span><button type="button" class="x" data-mx-close>×</button></div>' +
      '<div class="tiny muted" style="margin:-4px 0 10px">选择字幕样式示例预览，点击后保存即可套用到最终视频预览</div>' +
      '<div class="av-stylegrid">' +
        SUB_STYLES.map(function (s) {
          return '<button type="button" class="av-stycard' + (s === cur ? " on" : "") + '" data-av-stylepick="' + esc(s) + '">' +
            '<div class="pv"><span style="' + pvCss(s) + '">示例字幕效果</span></div>' +
            '<div class="nm">' + esc(s) + '</div></button>';
        }).join("") +
      '</div>' +
      '<div class="row" style="margin-top:14px;justify-content:flex-end;gap:8px"><button type="button" class="btn ghost sm" data-mx-close>取消</button><button type="button" class="btn sm" id="avStyleOk">确定</button></div>' +
    '</div>');
    var picked = cur;
    Array.prototype.forEach.call(document.querySelectorAll("[data-av-stylepick]"), function (b) {
      b.addEventListener("click", function () {
        picked = b.getAttribute("data-av-stylepick");
        Array.prototype.forEach.call(document.querySelectorAll("[data-av-stylepick]"), function (o) { o.classList.toggle("on", o === b); });
      });
    });
    var ok = document.getElementById("avStyleOk");
    if (ok) ok.addEventListener("click", function () {
      a.subStyle = picked;
      PM.closeModal();
      paintAvatar();
    });
  }

  function finishAuto(stage, isErr) {
    var u = PM.UI.avatar;
    u.stage = stage;
    u.running = false;
    logAvatar(isErr ? ("任务中断：" + stage) : ("任务结束：" + stage));
    refreshAvatarDynamic();
  }

  async function runAuto() {
    var u = PM.UI.avatar;
    if (u.running) return;
    u.running = true; u.canceled = false;
    u.progress = 0;
    var a = av();
    logAvatar("开启一键自动模式");
    paintAvatar();
    try {
      setProgress(6, "检查文案");
      var script = String((S.params.avatar && S.params.avatar.prompt) || a.script || "").trim();
      if (!script) {
        setProgress(16, "AI 生成爆款文案");
        var text = await genAvatarCopy(true);
        if (!text) throw new Error("爆款文案生成失败，请检查「行业+人设」「产品/业务」「卖点+价格」与余额");
        logAvatar("AI 爆款文案已生成");
      }
      if (u.canceled) { finishAuto("已停止（未提交生成）"); return; }
      if (!a.audio) {
        setProgress(26, "熊猫云端配音");
        var ok = await avatarSynth(null, true);
        if (!ok) throw new Error("配音失败，请检查音色或直接上传音频");
        logAvatar("配音完成");
      }
      if (u.canceled) { finishAuto("已停止（未提交生成）"); return; }
      if (!a.fig) throw new Error("请先选择数字人形象视频");
      setProgress(44, "提交口型同步任务");
      var res = await PM.generate("avatar", { silent: true, title: avatarTitle() });
      if (!res || !res.works || !res.works.length) throw new Error("提交生成失败（请检查余额与参数）");
      var wid = res.works[0].id;
      logAvatar("已提交生成任务，等待口型同步完成…");
      setProgress(58, "口型同步生成中");
      var done = false;
      while (!u.canceled) {
        await PM.sleep(3000);
        var w;
        try { w = await PM.api("/works/" + wid); } catch (e) { continue; }
        if (w) P.replaceWork(w);
        refreshAvatarDynamic();
        if (w && w.status === "succeeded") { done = true; break; }
        if (w && w.status === "failed") throw new Error(w.error || "生成失败");
      }
      if (!done) { finishAuto("已停止等待（已提交任务仍会继续，可在我的作品查看）"); return; }
      setProgress(84, "生成标题标签关键词");
      await genAvatarMeta(true);
      setProgress(100, "完成");
      finishAuto("完成");
      toast("一键自动模式完成，口播视频已生成");
    } catch (e) {
      finishAuto("失败：" + ((e && e.message) || "未知错误"), true);
      toast((e && e.message) || "自动任务失败", true);
    } finally {
      u.running = false;
      refreshAvatarDynamic();
    }
  }

  PM.sync_avatar = syncAvatarAssets;
  PM.paint_avatar = paintAvatar;
  PM.avatarPromptText = avatarPromptText;
  PM.refreshAvatarDynamic = refreshAvatarDynamic;
  PM.genAvatarMeta = genAvatarMeta;
  PM.validate.avatar = function () {
    var a = av();
    if (!String((S.params.avatar && S.params.avatar.prompt) || a.script || "").trim()) return "请先填写或生成视频文案";
    if (!a.audio) return "请先生成或上传口播音频";
    if (!a.fig) return "请先选择数字人形象视频";
    return "";
  };

  PM.render_avatar = function (el) {
    el.innerHTML = '<div class="mx-page av-page"><div class="muted tiny" style="padding:24px">加载数字人模型…</div></div>';
    Promise.all([PM.ensureModels("avatar"), PM.loadAiPrices()]).then(function () {
      if (S.view !== "avatar") return;
      var a = av();
      if (!a.script && S.params.avatar && S.params.avatar.prompt) a.script = S.params.avatar.prompt;
      if (!S.params.avatar.prompt && a.script) S.params.avatar.prompt = a.script;
      syncAvatarAssets();
      paintAvatar();
      PM.loadModuleWorks("avatar", true);
      loadVoices();
    }).catch(function (e) {
      if (S.view !== "avatar") return;
      el.innerHTML = PM.retryHtml("avatar", e.message || "加载失败");
    });
  };

  PM.clickHandlers.push(function (ev, t) {
    var a = av();
    var vw = t.closest("[data-av-view]");
    if (vw) {
      var v = vw.getAttribute("data-av-view");
      if (PM.UI.avatar.view === v) return true;
      PM.UI.avatar.view = v;
      paintAvatar();
      if (v === "works") { PM.loadModuleWorks("avatar", true); }
      else if (v === "ex") { PM.syncVideoDurations(viewEl); }
      else refreshAvatarDynamic();
      return true;
    }
    var ip = t.closest("[data-av-ipmode]");
    if (ip) { a.ipMode = ip.getAttribute("data-av-ipmode") === "video" ? "video" : "script"; paintAvatar(); return true; }
    if (t.closest("[data-av-gen-copy]")) { genAvatarCopy(); return true; }
    if (t.closest("[data-av-synth]")) { avatarSynth(t.closest("[data-av-synth]")); return true; }
    if (t.closest("[data-av-pick-fig]")) { var fi = document.getElementById("avFigInput"); if (fi) fi.click(); return true; }
    if (t.closest("[data-av-clear-fig]")) {
      if (!a.fig) { toast("还没有选择形象", true); return true; }
      a.fig = null; syncAvatarAssets(); logAvatar("已清除数字人形象"); paintAvatar(); return true;
    }
    if (t.closest("[data-av-rm-audio]")) {
      a.audio = null; a.audioSource = ""; syncAvatarAssets(); logAvatar("已移除口播音频"); paintAvatar(); return true;
    }
    if (t.closest("[data-av-import]")) { var im = document.getElementById("avImportInput"); if (im) im.click(); return true; }
    if (t.closest("[data-av-autocut]")) {
      logAvatar(a.autoCut ? "已应用自动剪口白设置" : "自动剪口白已关闭（保留原始停顿）");
      toast(a.autoCut ? "已按当前剪辑设置处理，成片生成时生效" : "当前未开启自动剪口白");
      refreshAvatarDynamic();
      return true;
    }
    if (t.closest("[data-av-genmeta]")) { genAvatarMeta(false); return true; }
    var mt = t.closest("[data-av-metatitle]");
    if (mt) {
      if (a.meta && a.meta.titles && a.meta.titles.length > 1) {
        a.meta.chosen = ((a.meta.chosen || 0) + 1) % a.meta.titles.length;
        logAvatar("已切换标题：" + a.meta.titles[a.meta.chosen]);
        paintAvatar();
      } else if (a.meta && a.meta.titles && a.meta.titles.length) {
        toast("当前标题已选用，生成成片时会作为标题参考");
      }
      return true;
    }
    var bk = t.closest("[data-av-bank]");
    if (bk) { a.kwTab = bk.getAttribute("data-av-bank") || KW_TABS[0]; paintAvatar(); return true; }
    if (t.closest("[data-av-styleopen]")) { openStyleModal(); return true; }
    if (t.closest("[data-av-hltoggle]")) {
      a.hlOpen = !a.hlOpen;
      paintAvatar();
      if (a.hlOpen) setTimeout(function () { var i = document.querySelector(".av-hlinput"); if (i) i.focus(); }, 0);
      return true;
    }
    if (t.closest("[data-av-bgmpick]")) { pickBgm(); return true; }
    if (t.closest("[data-av-auto]")) { runAuto(); return true; }
    if (t.closest("[data-av-stop]")) {
      if (PM.UI.avatar.running) { PM.UI.avatar.canceled = true; logAvatar("正在停止自动任务…"); toast("已停止等待：已提交的生成任务仍会继续"); }
      else toast("当前没有运行中的自动任务");
      return true;
    }
    if (t.closest("[data-av-clear]")) {
      if (!confirm("确定清空数字人工作台的数据吗？已生成的作品不会被删除。")) return true;
      var voices = PM.UI.avatar.voices;
      S.extra.avatar = {};
      S.params.avatar = P.defaultParams(P.currentModel("avatar") || { schema: [] });
      S.assets.avatar = {};
      PM.UI.avatar = { view: "flow", running: false, canceled: true, progress: 0, stage: "空闲", logs: [], importedUrl: "", voices: voices || null };
      paintAvatar();
      P.scheduleQuote("avatar");
      toast("已清空数字人工作台数据");
      return true;
    }
    return false;
  });

  PM.changeHandlers.push(function (ev, el) {
    var chk = el.getAttribute && el.getAttribute("data-av-chk");
    if (chk) {
      var a = av();
      if (chk === "autoCut") { a.autoCut = !!el.checked; return true; }
      if (chk === "autoSub") {
        a.autoSub = !!el.checked;
        var fb = document.querySelector("[data-av-final-box]"); if (fb) fb.innerHTML = avatarFinalBoxInner();
        return true;
      }
      if (chk === "bgm") {
        if (el.checked && !a.bgmName) { el.checked = false; toast("请先点「选择音乐」选择一首背景音乐", true); return true; }
        a.bgm = !!el.checked;
        var fb2 = document.querySelector("[data-av-final-box]"); if (fb2) fb2.innerHTML = avatarFinalBoxInner();
        return true;
      }
    }
    var up = el.getAttribute && el.getAttribute("data-av-up");
    if (up) {
      var f = el.files && el.files[0];
      el.value = "";
      if (up === "audio" && f) uploadAudio(f);
      else if (up === "fig" && f) uploadFig(f);
      else if (up === "import" && f) {
        try { if (PM.UI.avatar.importedUrl) URL.revokeObjectURL(PM.UI.avatar.importedUrl); } catch (e) { /* ignore */ }
        PM.UI.avatar.importedUrl = URL.createObjectURL(f);
        logAvatar("已导入本地视频预览：" + (f.name || ""));
        paintAvatar();
        toast("已导入本地视频到预览区（仅预览，不会上传到平台）");
      }
      return true;
    }
    return false;
  });

  PM.inputHandlers.push(function (ev, el) {
    if (el.hasAttribute && el.hasAttribute("data-av-kwtext")) {
      var a = av();
      var val = el.value || "";
      a.kwTexts[a.kwTab] = val;
      var cnt = document.querySelector("[data-av-kwcnt]"); if (cnt) cnt.textContent = String(val.length);
      var num = document.querySelector("[data-av-kwnum]"); if (num) num.textContent = "已添加 " + val.split(/[,，、\s]+/).filter(Boolean).length + " 个关键词";
      return true;
    }
    var x = el.getAttribute && el.getAttribute("data-x");
    if (x === "avatar:script") {
      var a2 = av();
      var v = el.value || "";
      a2.script = v;
      S.params.avatar = S.params.avatar || {};
      S.params.avatar.prompt = v;
      var cnt2 = document.querySelector("[data-av-count]");
      if (cnt2) cnt2.textContent = String(v.length);
      return true;
    }
    if (x === "avatar:bgmVol") {
      var lab = document.querySelector("[data-av-bgmvol]");
      if (lab) lab.textContent = (el.value || "0") + "%";
      return true;
    }
    if (x === "avatar:subSize" || x === "avatar:highlight") {
      var fb = document.querySelector("[data-av-final-box]");
      if (fb) fb.innerHTML = avatarFinalBoxInner();
      return true;
    }
    return false;
  });
})();
