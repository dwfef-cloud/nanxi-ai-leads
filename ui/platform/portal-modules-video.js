/* 平台门户 · 模块二：视频创作（左场景列表 + 中场景头/脚本编辑器/底部模型与视频设置/立即生成 + 右示例面板） */
(function () {
  "use strict";
  var PM = window.__PM, P = window.__Portal;
  if (!PM || !P) return;
  var S = P.S, esc = PM.esc, toast = PM.toast, viewEl = document.getElementById("view");

  var TOPICS = [
    { cat: "电商带货", id: "koubo", thumb: "./assets/native/video-topics/cmx4ec9p90ejsp8rto2mfullx.jpg", title: "口播带货", desc: "真人推荐，建立购买信任", emoji: "🧑‍💼", bg: "linear-gradient(135deg,#6b4a2f,#2d1c12)", sub: "真人口播 · 高转化开场",
      script: "家人们，今天给你们推荐一款我最近一直在用的好物。\n它最大的特点就是实用、省心，用过一次就回不去了。\n现在下单还有专属优惠，喜欢的赶紧点下方链接。" },
    { cat: "电商带货", id: "changjing", thumb: "./assets/native/video-topics/cmx4ed0vw0favp8rtvan8xjy8.jpg", title: "场景种草", desc: "植入场景，激发购买需求", emoji: "🛋️", bg: "linear-gradient(135deg,#3d6c8c,#122436)", sub: "生活场景 · 自然种草",
      script: "周末在家收拾房间的时候，我发现这个小东西真的太提升幸福感了。\n放在桌面不占地，用起来顺手，朋友来家里都问我在哪买的。\n如果你也喜欢干净又有质感的生活，可以试试看。" },
    { cat: "电商带货", id: "cuxiao", thumb: "./assets/native/video-topics/cmx4eeah70gkep8rtvh5rhnsf.jpg", title: "促销转化", desc: "放大优惠，促进开单", emoji: "🏷️", bg: "linear-gradient(135deg,#8a4a2c,#2e1408)", sub: "限时优惠 · 逼单转化",
      script: "先别划走！今天这个价格真的很难得。\n原价买一件，今天直播间下单直接到手价，还送同款小样。\n数量有限，想要的抓紧下单，错过就要等下次活动了。" },
    { cat: "电商带货", id: "tongdian", thumb: "./assets/native/video-topics/cmx4ef2xk0hctp8rt0yiiz11z.jpg", title: "痛点解决", desc: "直击痛点，给出解决方案", emoji: "💡", bg: "linear-gradient(135deg,#3e6b7a,#0f242c)", sub: "痛点开场 · 方案收尾",
      script: "你是不是也遇到过这种情况：买的时候觉得挺好，用两次就闲置了？\n其实不是你不会选，而是没选对真正解决需求的产品。\n这一款从设计到细节都围绕这个痛点来做，用过就知道差别。" },
    { cat: "同城到店", id: "mendian", thumb: "./assets/native/video-topics/cmx4egtpt0j10p8rthazkau3r.jpg", title: "门店发现", desc: "展示特色，引导到店", emoji: "🏪", bg: "linear-gradient(135deg,#7a5a2c,#2a1c0a)", sub: "门店实拍 · 到店引导",
      script: "今天带大家发现一家藏在街角的小店。\n门头不大，但一进门就被这里的氛围吸引住了。\n招牌产品一定要点，人均不高，地址放在左下角，路过可以来坐坐。" },
    { cat: "同城到店", id: "tuangou", thumb: "./assets/native/video-topics/cmx4eihc20klfp8rti7w72s7u.jpg", title: "同城团购", desc: "突出优惠，吸引客群入店", emoji: "🍜", bg: "linear-gradient(135deg,#8a3a3a,#2e1010)", sub: "团购套餐 · 性价比",
      script: "同城的朋友看过来！这家店的团购套餐真的太划算了。\n一大桌招牌菜，算下来人均只要几十块，分量和味道都在线。\n点击下方团购券，到店出示核销就行。" },
    { cat: "同城到店", id: "zhaopai", thumb: "./assets/native/video-topics/cmx4ejdvf0llbp8rt0borzzlg.jpg", title: "招牌体验", desc: "沉浸体验，以氛围促单", emoji: "🔥", bg: "linear-gradient(135deg,#9a4a1c,#2e1306)", sub: "沉浸体验 · 烟火氛围",
      script: "晚上十点，这条街的烟火气才刚开始。\n师傅现做现出，热气腾腾端上桌，第一口就被香味拿捏了。\n喜欢这种烟火气的朋友，记得收藏这家店。" },
    { cat: "品牌营销", id: "chanpin", thumb: "./assets/native/video-topics/cmx4ek8dl0mxfp8rt087bfyd4.jpg", title: "产品展示", desc: "刻画细节，突出商品质感", emoji: "👟", bg: "linear-gradient(135deg,#5a5a6a,#18181f)", sub: "细节特写 · 质感呈现",
      script: "今天带大家近距离看一款细节很能打的产品。\n从材质到做工，每一处都能看出用心，上手质感也很高级。\n日常通勤或者送礼，都很拿得出手。" },
    { cat: "品牌营销", id: "chuangyi", thumb: "./assets/native/video-topics/cmx4el8o00oq0p8rt5zoyhmob.jpg", title: "创意广告", desc: "奇巧构思，诠释产品魅力", emoji: "🎨", bg: "linear-gradient(135deg,#4a3a8a,#161030)", sub: "创意脑洞 · 品牌表达",
      script: "如果一件产品会说话，它大概会这样介绍自己。\n（创意画面）它安静地出现在生活里的每一个瞬间。\n有些好用，不需要多解释，用过的人都懂。" },
    { cat: "短剧演绎", id: "fanzhuan", thumb: "./assets/native/video-topics/cmx4elz7w0q50p8rtoxpe80y2.jpg", title: "反转打脸", desc: "反转打脸，尽显产品本真", emoji: "🎭", bg: "linear-gradient(135deg,#6a3a5a,#22101c)", sub: "剧情冲突 · 反转收尾",
      script: "（开场）我本来是想吐槽它的，结果……\n（冲突）身边人都在用，我偏不信这个邪。\n（反转）真正上手之后，是我格局小了，这东西确实有点东西。" },
    { cat: "短剧演绎", id: "duihua", thumb: "./assets/native/video-topics/cmx4emome0rdyp8rt3fvxbrd6.jpg", title: "对话短剧", desc: "剧情冲突，品牌无感植入", emoji: "💬", bg: "linear-gradient(135deg,#3a4a7a,#101826)", sub: "双人对话 · 自然植入",
      script: "（A）你最近怎么天天心情这么好？\n（B）秘密就在这，用了它以后每天省心不少。\n（A）真的假的？给我也来一个！" }
  ];

  var TEMPLATES = [
    { name: "黄金3秒开场", desc: "钩子 + 卖点 + 行动指令", text: "【黄金3秒】……\n【痛点共鸣】……\n【产品/方案】……\n【信任背书】……\n【行动指令】……" },
    { name: "痛点 + 方案", desc: "先戳痛点，再给解法", text: "你是不是也……？\n其实问题出在……\n试试……\n现在……" },
    { name: "测评对比", desc: "前后对比 + 真实体验", text: "入手前我以为……\n用了之后发现……\n对比之前用的……\n总结：……" },
    { name: "剧情反转", desc: "冲突开场 + 反转收尾", text: "（冲突）……\n（转折）……\n（反转揭晓）……\n（收尾）……" }
  ];

  function topicsAll() {
    var e = PM.ext("video");
    var custom = (e.customTopics || []).map(function (t) { return t; });
    return custom.concat(TOPICS);
  }
  function currentTopic() {
    var all = topicsAll();
    var id = PM.UI.video.topicId || (S.extra.video && S.extra.video.topic) || "koubo";
    for (var i = 0; i < all.length; i++) if (all[i].id === id) return all[i];
    return TOPICS[0];
  }
  function syncVideoAssets() {
    var model = P.currentModel("video"); if (!model) return;
    var rp = PM.paramOfType(model, "referenceImages");
    var refs = PM.ext("video").refs || [];
    var out = {};
    if (rp && refs.length) out[rp.key] = refs.slice(0, PM.paramMax(rp, 9));
    S.assets.video = out;
  }

  function sideHtml() {
    var all = topicsAll();
    var cur = currentTopic();
    var groups = [], map = {};
    all.forEach(function (t) {
      if (!map[t.cat]) { map[t.cat] = { cat: t.cat, items: [] }; groups.push(map[t.cat]); }
      map[t.cat].items.push(t);
    });
    return '<div class="vd-side-head"><span class="ic">🎬</span><span>视频创作</span><span class="sp"></span><span style="color:var(--ink-3);font-size:12px">‹</span></div>' +
      groups.map(function (g) {
        return '<div class="vd-cat-title">' + esc(g.cat) + '</div>' + g.items.map(function (t) {
          return '<button type="button" class="vd-topic' + (t.id === cur.id ? " on" : "") + '" data-vd-topic="' + esc(t.id) + '">' +
            (t.thumb ? '<span class="vd-thumb img"><img src="' + esc(t.thumb) + '" alt="" draggable="false"></span>' : '<span class="vd-thumb" style="background:' + t.bg + '">' + t.emoji + '</span>') +
            '<span class="meta"><b>' + esc(t.title) + '</b><span class="d">' + esc(t.desc) + '</span></span></button>';
        }).join("");
      }).join("");
  }

  function mainHtml() {
    var model = P.currentModel("video");
    var topic = currentTopic();
    var pv = S.params.video || {};
    var refs = PM.ext("video").refs || [];
    var rp = PM.paramOfType(model, "referenceImages");
    var maxRefs = rp ? Math.min(rp.maxSize || 6, 6) : 0;
    var prompt = pv.prompt || "";
    var open = PM.UI.video.setOpen === true;
    var isImg = !!(model && model.type === "image");
    var genLbl = isImg ? "🖼 立即生成图片" : "✨ 立即生成视频";
    var setLbl = isImg ? "图片设置" : "视频设置";
    var ph = isImg ? "描述你想生成的画面，使用 @ 指定参考素材" : "输入视频脚本，使用 @ 指定参考素材";

    var thumbs = refs.map(function (a) {
      return '<span class="vd-thumb-sm"><img src="' + esc(a.previewUrl + P.tokenQuery()) + '" alt=""><button type="button" class="x" data-vd-rm="' + esc(a.id) + '" title="移除">×</button></span>';
    }).join("");
    var addImg = (maxRefs > 0 && refs.length < maxRefs)
      ? '<label class="vd-add-img"><span class="plus">＋</span>选择图片<input type="file" accept="image/*" multiple data-vd-up></label>'
      : "";

    var setCtrls = (model.schema || []).filter(function (p) { return p.type === "select"; });
    var pop = setCtrls.length ? setCtrls.map(function (p) {
      var v = pv[p.key] !== undefined ? pv[p.key] : (p.options && p.options[0] && p.options[0].value);
      return '<label>' + esc(p.label || p.key) + '<select data-p="video:' + esc(p.key) + '">' +
        (p.options || []).map(function (o) {
          return '<option value="' + esc(String(o.value)) + '"' + (String(o.value) === String(v) ? " selected" : "") + '>' + esc(o.label) + '</option>';
        }).join("") + '</select></label>';
    }).join("") : '<div class="tiny muted">当前模型无可选参数</div>';

    var sd = sdState();
    return '<div class="vd-main">' +
      '<div class="vd-topic-head">' +
        (topic.thumb ? '<span class="vd-thumb lg img"><img src="' + esc(topic.thumb) + '" alt="" draggable="false"></span>' : '<span class="vd-thumb lg" style="background:' + topic.bg + '">' + topic.emoji + '</span>') +
        '<div class="tt"><b>' + esc(topic.title) + '</b><span>' + esc(topic.desc) + '</span></div>' +
        '<span class="chev">›</span><span class="sp"></span>' +
        '<button type="button" class="btn ghost sm" data-vd-newtopic>＋ 新建</button>' +
      '</div>' +
      (sd.sdOn ? superHtml(maxRefs) : '<div class="vd-editor">' +
        '<div class="vd-script-box">' +
          '<div class="vd-script-top"><span>' + refs.length + ' / ' + maxRefs + ' 参考图</span><button type="button" class="exp" title="放大编辑" data-vd-expand>⛶</button></div>' +
          '<div class="vd-media-row">' + thumbs + addImg + '</div>' +
          '<textarea class="vd-script" data-p="video:prompt" maxlength="10000" placeholder="' + ph + '">' + esc(prompt) + '</textarea>' +
          '<div class="vd-script-bottom"><span data-vd-count>' + prompt.length + ' / 10000</span><span class="sp"></span>' +
            '<button type="button" class="vd-super" data-vd-super>✨ 超级编导</button></div>' +
        '</div>' +
        '<div class="vd-bottom-row">' +
          '<div class="vd-ctl" style="flex:1.15">' +
            '<span class="ic">🎬</span>' +
            '<div class="meta"><span class="k">模型</span>' +
              '<select data-vd-model aria-label="模型">' + PM.modelOptionsHtml("video", model.id) + '</select>' +
            '</div>' +
          '</div>' +
          '<div class="vd-ctl' + (open ? " open" : "") + '" data-set-ctl>' +
            '<span class="ic">⚙</span>' +
              '<div class="meta"><span class="k">' + setLbl + '</span><span class="v" data-set-v data-set-summary="video">' + esc(PM.settingsSummary("video")) + '</span></div>' +
            '<button type="button" class="caret" data-set-toggle title="展开设置">▾</button>' +
            '<div class="pop">' + pop + '</div>' +
          '</div>' +
        '</div>' +
        '<button type="button" class="mx-gen" data-mgen="video">' +
          '<span class="mx-gen-lbl">' + genLbl + '</span><span class="q" data-mq="video">计算价格中…</span>' +
          '<span class="help" title="生成失败自动退回">?</span>' +
        '</button>' +
      '</div>') +
    '</div>';
  }

  var VIDEO_EXAMPLES = [
    { topic: "koubo", title: "口播带货", sub: "真人口播 · 好物推荐", src: "./assets/native/video-examples/ex1.mp4", poster: "./assets/native/video-examples/ex1.jpg" },
    { topic: "tuangou", title: "同城团购", sub: "同城到店 · 团购引流", src: "./assets/native/video-examples/ex2.mp4", poster: "./assets/native/video-examples/ex2.jpg" },
    { topic: "chanpin", title: "产品展示", sub: "细节特写 · 质感呈现", src: "./assets/native/video-examples/ex3.mp4", poster: "./assets/native/video-examples/ex3.jpg" },
    { topic: "fanzhuan", title: "反转短剧", sub: "剧情反转 · 记忆点", src: "./assets/native/video-examples/ex4.mp4", poster: "./assets/native/video-examples/ex4.jpg" }
  ];
  function videoExHtml() {
    var cards = VIDEO_EXAMPLES.map(function (ex, i) { return PM.sampleVideoCard(ex, String(i), "data-vd-sample"); }).join("");
    return '<div class="mx-ex-grid">' + cards + '</div>' +
      '<div class="tiny muted" style="margin-top:12px">点击卡片套用对应场景的参考脚本到左侧脚本框；点底部 ▶ 可预览示例视频（示例仅作结构参考，请替换成自己的真实内容）。</div>';
  }
  function videoEduHtml() {
    return '<div style="display:flex;flex-direction:column;gap:10px">' +
      '<div class="edu-video"><div class="cap">教学示例 · 视频创作怎么用</div>' +
        '<video src="./assets/native/video-examples/tut1.mp4" poster="./assets/native/video-examples/tut1.jpg" controls playsinline preload="metadata"></video></div>' +
      '<div class="ex-tip"><div class="ti">📝</div><h4>三步写好口播脚本</h4><ul>' +
        '<li>黄金 3 秒：先说结果或抛问题，让人愿意停下来</li>' +
        '<li>讲人话：用具体场景和数字代替形容词</li>' +
        '<li>给指令：结尾明确告诉观众下一步做什么</li>' +
      '</ul></div>' +
      '<div class="ex-tip"><div class="ti">🖼️</div><h4>用 @ 指定参考素材</h4>' +
        '<p>先在脚本框上方点击「＋ 选择图片」上传参考图，再在脚本里用 @图片1 引用，模型会把对应素材带入画面。</p>' +
        '<p style="margin-top:6px">参考图最多 6 张，超出后需先移除再上传。</p></div>' +
      '<div class="ex-tip"><div class="ti">💡</div><h4>选模型与视频设置</h4>' +
        '<p>底部左侧切换模型；右侧「视频设置」可改画面比例、视频时长、分辨率等参数。</p>' +
        '<p style="margin-top:6px">折扣与余额变动可在右上角「账户与充值」查看。</p></div>' +
    '</div>';
  }
  function eduText() { return videoEduHtml(); }

  function html() {
    return '<div class="mx-page vd-page" id="mxRoot-video">' +
      '<div class="vd-side">' + sideHtml() + '</div>' +
      mainHtml() +
      PM.panelHtml("video") +
    '</div>';
  }

  function paintVideo() {
    if (S.view !== "video") return;
    var sc = document.querySelector(".vd-main");
    var top = sc ? sc.scrollTop : 0;
    viewEl.innerHTML = html();
    PM.syncVideoDurations(viewEl);
    var nm = document.querySelector(".vd-main");
    if (nm) nm.scrollTop = top;
    PM.onQuote("video");
    if ((PM.UI.video.panelTab || "ex") === "works") PM.loadModuleWorks("video", false);
  }

  async function uploadRefs(files) {
    var model = P.currentModel("video"); if (!model) return;
    var rp = PM.paramOfType(model, "referenceImages");
    if (!rp) { toast("当前模型不支持参考图", true); return; }
    var e = PM.ext("video");
    e.refs = e.refs || [];
    var max = Math.min(rp.maxSize || 6, 6);
    for (var i = 0; i < files.length; i++) {
      if (e.refs.length >= max) { toast("参考图最多上传 " + max + " 张", true); break; }
      try {
        var a = await P.uploadFile("image", files[i]);
        e.refs.push(a);
      } catch (err) { toast((files[i].name || "图片") + "：" + (err.message || "上传失败"), true); }
    }
    syncVideoAssets();
    paintVideo();
    P.scheduleQuote("video");
  }

  function selectTopic(id) {
    PM.UI.video.topicId = id;
    PM.ext("video").topic = id;
    paintVideo();
  }
  function newTopic() {
    PM.openInputModal({
      title: "新建场景", placeholder: "输入场景名称，例如：门店周年庆口播", ok: "创建",
      onOk: function (name) {
        var e = PM.ext("video");
        e.customTopics = e.customTopics || [];
        var id = "c" + Date.now();
        e.customTopics.unshift({ id: id, cat: "我的场景", title: name, desc: "自定义脚本场景", emoji: "✍️", bg: "linear-gradient(135deg,#3a5f9e,#152a4a)", sub: "自定义场景", script: "" });
        selectTopic(id);
        toast("已创建场景「" + name + "」");
      }
    });
  }
  function applySample(idxStr) {
    var ex = VIDEO_EXAMPLES[parseInt(idxStr, 10)];
    if (!ex) return;
    var t = null;
    topicsAll().forEach(function (x) { if (x.id === ex.topic) t = x; });
    if (!t || !t.script) { toast("该示例暂无脚本", true); return; }
    S.params.video = S.params.video || {};
    S.params.video.prompt = t.script;
    paintVideo();
    toast("已套用示例脚本「" + t.title + "」，可在脚本框继续修改");
  }
  function topicPresetId(topic) {
    if (!topic) return "";
    if (topic.presetId) return topic.presetId;
    var m = /video-topics\/([A-Za-z0-9]+)\.(?:jpg|jpeg|png|webp)$/i.exec(String(topic.thumb || ""));
    return m ? m[1] : "";
  }
  function selectedDurationSeconds() {
    var model = P.currentModel("video"); if (!model) return 0;
    var pv = S.params.video || {};
    var ps = (model.schema || []).filter(function (p) { return p.type === "select" && /duration/i.test(String(p.key || "")); });
    if (!ps.length) return 0;
    var p = ps[0];
    var v = pv[p.key] !== undefined ? pv[p.key] : (p.options && p.options[0] && p.options[0].value);
    var n = parseInt(String(v), 10);
    if (isFinite(n) && n > 0) return n;
    var opt = (p.options || []).filter(function (o) { return String(o.value) === String(v); })[0];
    var m = opt && /(\d+(?:\.\d+)?)/.exec(String(opt.label || ""));
    return m ? Math.round(parseFloat(m[1])) : 0;
  }
  /* ---------------- 超级编导（对话式 AI 编导：分析素材并生成脚本） ---------------- */
  var SD_CHIPS = ["直击产品核心痛点", "利用新奇场景开场", "制造强烈情绪反转", "用反常识观点开场", "真实痛点引出需求", "强烈对比突出差异"];
  var SD_LANGS = ["中文", "英文"];
  var SD_DUR_MIN = 4, SD_DUR_MAX = 45, SD_DUR_DEFAULT = 15;
  function sdState() {
    var e = PM.ext("video");
    if (e.sdOn === undefined) e.sdOn = false;
    if (e.sdPrompt === undefined) e.sdPrompt = "";
    if (e.sdUser === undefined) e.sdUser = "";
    if (e.sdResult === undefined) e.sdResult = "";
    if (e.sdBusy === undefined) e.sdBusy = false;
    if (e.sdCost === undefined) e.sdCost = null;
    if (e.sdSet === undefined) e.sdSet = false;
    if (!e.sdLang) e.sdLang = "中文";
    if (!e.sdDur) e.sdDur = SD_DUR_DEFAULT;
    if (!e.sdSeq) e.sdSeq = 0;
    return e;
  }
  function sdClampDur(v) {
    var n = Math.round(Number(v));
    if (!isFinite(n)) return SD_DUR_DEFAULT;
    return Math.min(SD_DUR_MAX, Math.max(SD_DUR_MIN, n));
  }
  function superHtml(maxRefs) {
    var e = sdState();
    var refs = e.refs || [];
    var thumbs = refs.map(function (a) {
      return '<span class="vd-thumb-sm"><img src="' + esc(a.previewUrl + P.tokenQuery()) + '" alt=""><button type="button" class="x" data-vd-rm="' + esc(a.id) + '" title="移除">×</button></span>';
    }).join("");
    var addImg = (maxRefs > 0 && refs.length < maxRefs)
      ? '<label class="vd-add-img sd-add"><span class="plus">＋</span>选择图片<input type="file" accept="image/png,image/jpeg" multiple data-vd-up></label>'
      : "";
    var body = (e.sdBusy || e.sdResult)
      ? '<div class="vd-sd-user">' + esc(e.sdUser || "") + '</div>' +
        (e.sdBusy
          ? '<div class="vd-sd-think">正在思考...<span class="vd-sd-caret"></span></div>'
          : '<div class="vd-sd-result">' + esc(e.sdResult) + '</div>' +
            '<button type="button" class="vd-sd-apply" data-vd-sd-apply><span class="ic">⤵</span>应用脚本</button>')
      : '<div class="vd-sd-empty"><div class="ico">🎬</div><h2>你想创作一条什么视频？</h2>' +
        '<div class="vd-sd-chips">' + SD_CHIPS.map(function (c) {
          return '<button type="button" class="vd-sd-chip" data-vd-sd-chip="' + esc(c) + '">' + esc(c) + '</button>';
        }).join("") + '</div></div>';
    var langs = SD_LANGS.map(function (l) {
      return '<button type="button" class="vd-sd-lang' + (e.sdLang === l ? " on" : "") + '" data-vd-sd-lang="' + esc(l) + '" aria-pressed="' + (e.sdLang === l) + '">' + esc(l) + '</button>';
    }).join("");
    var dur = sdClampDur(e.sdDur);
    var prog = Math.round((dur - SD_DUR_MIN) / (SD_DUR_MAX - SD_DUR_MIN) * 100);
    var presets = [SD_DUR_MIN, SD_DUR_DEFAULT, SD_DUR_MAX].map(function (d) {
      return '<button type="button" class="vd-sd-preset' + (dur === d ? " on" : "") + '" data-vd-sd-dur="' + d + '" aria-pressed="' + (dur === d) + '">' + d + 's</button>';
    }).join("");
    var pop = e.sdSet
      ? '<button type="button" class="vd-sd-mask" data-vd-sd-set aria-label="关闭设置"></button>' +
        '<div class="vd-sd-pop">' +
          '<div class="lab">语言</div><div class="langs">' + langs + '</div>' +
          '<div class="divider"></div>' +
          '<div class="lab">视频时长</div>' +
          '<div class="range-wrap"><input type="range" class="vd-sd-range" data-vd-sd-range min="' + SD_DUR_MIN + '" max="' + SD_DUR_MAX + '" step="1" value="' + dur + '" aria-label="视频时长"><span class="vd-sd-dv" style="left:' + prog + '%">' + dur + 's</span></div>' +
          '<div class="presets">' + presets + '</div>' +
        '</div>'
      : "";
    var costTxt = "";
    return '<div class="vd-sd" data-vd-sd>' +
      '<div class="vd-sd-scroll">' + body + '</div>' +
      '<button type="button" class="vd-sd-exit" data-vd-sd-exit>退出编导</button>' +
      '<div class="vd-sd-composer">' +
        '<div class="vd-sd-up">' +
          '<div class="vd-sd-uphint">' + refs.length + ' / ' + maxRefs + ' 目前仅支持上传 png/jpg/jpeg 格式</div>' +
          '<div class="vd-sd-uprow">' + thumbs + addImg + '</div>' +
        '</div>' +
        '<textarea class="vd-sd-input" data-x="video:sdPrompt" maxlength="4000" placeholder="分析素材，并生成脚本">' + esc(e.sdPrompt || "") + '</textarea>' +
        '<div class="vd-sd-foot">' +
          '<div class="vd-sd-set">' +
            '<button type="button" class="vd-sd-setbtn" data-vd-sd-set aria-label="设置语言和视频时长" aria-expanded="' + (!!e.sdSet) + '">' +
              '<span class="lang">' + esc(e.sdLang) + '</span><span class="dot">·</span><span class="dur">' + dur + 's</span>' +
              '<span class="car">' + (e.sdSet ? "⌃" : "⌄") + '</span></button>' +
            pop +
          '</div>' +
          '<div class="vd-sd-sendwrap">' +
            '<span class="vd-sd-cost">✦ ' + esc(costTxt) + '</span>' +
            '<button type="button" class="vd-sd-send" data-vd-sd-send aria-label="开始超级编导"' + (e.sdBusy ? " disabled" : "") + '>' +
              (e.sdBusy ? '<span class="spin"></span>' : '↑') + '</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
    '</div>';
  }
  function openSuper() {
    var e = sdState();
    e.sdOn = true; e.sdBusy = false; e.sdSet = false; e.sdResult = ""; e.sdUser = ""; e.sdCost = null; e.sdPrompt = "";
    e.sdSeq = (e.sdSeq || 0) + 1;
    paintVideo();
    setTimeout(function () { var ta = document.querySelector(".vd-sd-input"); if (ta) ta.focus(); }, 0);
  }
  function exitSuper() {
    var e = sdState();
    e.sdOn = false; e.sdSet = false;
    paintVideo();
  }
  function sdApply() {
    var e = sdState();
    var script = String(e.sdResult || "").trim();
    if (!script) return;
    S.params.video = S.params.video || {};
    S.params.video.prompt = script;
    e.sdOn = false; e.sdSet = false; e.sdResult = ""; e.sdUser = ""; e.sdCost = null; e.sdPrompt = "";
    paintVideo();
    P.scheduleQuote("video");
    toast("已应用脚本，可继续修改后生成视频");
  }
  async function sdSend() {
    var e = sdState();
    if (e.sdBusy) return;
    var prompt = String(e.sdPrompt || "").trim();
    var refs = e.refs || [];
    var topic = currentTopic();
    var preset = topicPresetId(topic);
    if (!prompt && !refs.length && !preset) { toast("请先上传参考素材或输入视频创作要求。", true); return; }
    var userMsg = prompt || ("请根据“" + (topic.title || "当前") + "”创作方向生成视频脚本。");
    var seq = (e.sdSeq || 0) + 1;
    e.sdSeq = seq;
    e.sdUser = userMsg; e.sdBusy = true; e.sdSet = false; e.sdResult = ""; e.sdCost = null;
    paintVideo();
    var body = {
      prompt: userMsg,
      assetIds: refs.map(function (a) { return a.id; }),
      language: e.sdLang === "英文" ? "英文" : "中文",
      durationSeconds: sdClampDur(e.sdDur)
    };
    if (preset) body.writePresetId = preset;
    try {
      var res = await P.api("/ai/video-script", { method: "POST", body: body });
      if (e.sdSeq !== seq) return;
      var script = String((res && res.script) || "").trim();
      if (!script) throw new Error("AI 未返回脚本内容，请重试");
      e.sdBusy = false;
      e.sdResult = script;
      e.sdCost = res && res.chargedCents ? res.chargedCents : 0;
      P.refreshMe();
      if (e.sdOn && S.view === "video") paintVideo();
    } catch (err) {
      if (e.sdSeq !== seq) return;
      e.sdBusy = false;
      if (e.sdOn && S.view === "video") paintVideo();
      toast((err && err.message) || "脚本生成失败，请重试", true);
    }
  }

  function openTemplates() {
    PM.modalOpen('<div class="modal" style="width:min(560px,100%)">' +
      '<div class="row"><h3>超级编辑 · 脚本结构模板</h3><span class="sp"></span><button type="button" class="x" data-mx-close>×</button></div>' +
      '<div class="tiny muted">选择一个结构模板插入到脚本框（不会删除已有内容，可继续手动改写）。</div>' +
      TEMPLATES.map(function (t, i) {
        return '<button type="button" class="model-item" data-vd-tpl="' + i + '" style="text-align:left"><b>' + esc(t.name) + '</b><span>' + esc(t.desc) + '</span></button>';
      }).join("") +
      '</div>');
    Array.prototype.forEach.call(document.querySelectorAll("[data-vd-tpl]"), function (btn) {
      btn.addEventListener("click", function () {
        var t = TEMPLATES[parseInt(btn.getAttribute("data-vd-tpl"), 10)];
        PM.closeModal();
        S.params.video = S.params.video || {};
        var cur = S.params.video.prompt || "";
        S.params.video.prompt = cur.trim() ? (cur.replace(/\s+$/, "") + "\n\n" + t.text) : t.text;
        paintVideo();
        toast("已插入模板「" + t.name + "」");
      });
    });
  }

  PM.sync_video = syncVideoAssets;
  PM.paint_video = paintVideo;
  PM.videoExHtml = videoExHtml;
  PM.videoEduHtml = videoEduHtml;
  PM.validate.video = function () {
    var model = P.currentModel("video"); if (!model) return "请选择模型";
    PM.sync("video");
    var pv = S.params.video || {};
    var refs = PM.ext("video").refs || [];
    if (!String(pv.prompt || "").trim() && !refs.length) return "请输入视频脚本或上传参考图";
    return "";
  };

  PM.render_video = function (el) {
    el.innerHTML = '<div class="mx-page vd-page"><div class="vd-side"><div class="muted tiny" style="padding:12px">加载场景…</div></div><div class="vd-main"><div class="muted tiny" style="padding:24px">加载模型中…</div></div><div class="mx-ex"></div></div>';
    PM.ensureModels("video").then(function () {
      if (S.view !== "video") return;
      syncVideoAssets();
      paintVideo();
    }).catch(function (e) {
      if (S.view !== "video") return;
      el.innerHTML = PM.retryHtml("video", e.message || "加载失败");
    });
  };

  PM.clickHandlers.push(function (ev, t) {
    var tp = t.closest("[data-vd-topic]");
    if (tp) { selectTopic(tp.getAttribute("data-vd-topic")); return true; }
    if (t.closest("[data-vd-newtopic]")) { newTopic(); return true; }
    var sm = t.closest("[data-vd-sample]");
    if (sm) { applySample(sm.getAttribute("data-vd-sample")); return true; }
    var rm = t.closest("[data-vd-rm]");
    if (rm) {
      var id = rm.getAttribute("data-vd-rm");
      var e = PM.ext("video");
      e.refs = (e.refs || []).filter(function (a) { return a.id !== id; });
      syncVideoAssets(); paintVideo(); P.scheduleQuote("video");
      return true;
    }
    if (t.closest("[data-vd-expand]")) {
      PM.openTextModal({
        title: "视频脚本", value: (S.params.video || {}).prompt || "", maxlength: 10000,
        placeholder: "输入视频脚本，使用 @ 指定参考素材", ok: "保存脚本",
        onSave: function (v) { S.params.video = S.params.video || {}; S.params.video.prompt = v; paintVideo(); P.scheduleQuote("video"); }
      });
      return true;
    }
    if (t.closest("[data-vd-sd-exit]")) { exitSuper(); return true; }
    if (t.closest("[data-vd-sd-send]")) { sdSend(); return true; }
    if (t.closest("[data-vd-sd-apply]")) { sdApply(); return true; }
    var sdChip = t.closest("[data-vd-sd-chip]");
    if (sdChip) {
      var se = sdState();
      se.sdPrompt = sdChip.getAttribute("data-vd-sd-chip") || "";
      se.sdResult = ""; se.sdUser = ""; se.sdCost = null; se.sdSet = false;
      paintVideo();
      setTimeout(function () { var ta = document.querySelector(".vd-sd-input"); if (ta) { ta.focus(); ta.selectionStart = ta.value.length; } }, 0);
      return true;
    }
    var sdLangBtn = t.closest("[data-vd-sd-lang]");
    if (sdLangBtn) { sdState().sdLang = sdLangBtn.getAttribute("data-vd-sd-lang") || "中文"; paintVideo(); return true; }
    var sdDurBtn = t.closest("[data-vd-sd-dur]");
    if (sdDurBtn) { sdState().sdDur = sdClampDur(sdDurBtn.getAttribute("data-vd-sd-dur")); paintVideo(); return true; }
    if (t.closest("[data-vd-sd-set]")) { var st = sdState(); st.sdSet = !st.sdSet; paintVideo(); return true; }
    if (t.closest("[data-vd-super]")) { openSuper(); return true; }
    return false;
  });

  PM.inputHandlers.push(function (ev, el) {
    if (!el.hasAttribute || !el.hasAttribute("data-vd-sd-range")) return false;
    var sd = sdState();
    sd.sdDur = sdClampDur(el.value);
    var wrap = el.closest(".range-wrap");
    if (wrap) {
      var dv = wrap.querySelector(".vd-sd-dv");
      if (dv) { dv.textContent = sd.sdDur + "s"; dv.style.left = Math.round((sd.sdDur - SD_DUR_MIN) / (SD_DUR_MAX - SD_DUR_MIN) * 100) + "%"; }
    }
    var sb = document.querySelector(".vd-sd-setbtn .dur");
    if (sb) sb.textContent = sd.sdDur + "s";
    Array.prototype.forEach.call(document.querySelectorAll(".vd-sd-preset"), function (b) {
      var on = String(sd.sdDur) === b.getAttribute("data-vd-sd-dur");
      b.classList.toggle("on", on); b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    return true;
  });

  PM.changeHandlers.push(function (ev, el) {
    if (!el.hasAttribute || !el.hasAttribute("data-vd-up")) return false;
    var files = el.files ? Array.prototype.slice.call(el.files) : [];
    el.value = "";
    if (files.length) uploadRefs(files);
    return true;
  });
})();
