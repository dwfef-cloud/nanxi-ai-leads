/* 平台客户门户（单页应用）：激活/登录 → 余额充值 → 四大创作模块 → 我的作品。 */
(function () {
  "use strict";

  var API = "/api/platform";
  var TOKEN_KEY = "platform_token_v1";
  /* 软件启动门禁：?gate=1 时本页作为软件的激活/登录入口，认证通过后跳回软件主界面 */
  var GATE = false;
  var EMBEDDED = false;
  try {
    var _qs = new URLSearchParams(location.search);
    GATE = _qs.get("gate") === "1";
    EMBEDDED = _qs.get("embedded") === "1";
  } catch (e) { /* ignore */ }
  /* 内嵌在软件主界面里时隐藏「退出」：本机激活后免密自动进入，不需要退出再登录 */
  function nextAfterGate() {
    try {
      var n = new URLSearchParams(location.search).get("next") || "";
      if (/^\/ui\/(?!platform(\/|$))/.test(n)) return n;
    } catch (e) { /* ignore */ }
    return "/ui/";
  }
  function machineCode() {
    try {
      return (window.__platformMachine && window.__platformMachine()) || "";
    } catch (e) { return ""; }
  }

  var MODULE_META = {
    bokuan: { label: "爆款复刻", desc: "上传爆款参考视频 + 新人物/新场景/新品图 + 口播文案，按段复刻并拼接成完整成片" },
    video: { label: "视频创作", desc: "图片 / 视频模型，选参考图、比例、时长等参数直接生成" },
    store: { label: "探店视频", desc: "上传门店/菜品参考图，填写门店信息与口播文案，生成探店成片" },
    avatar: { label: "数字人", desc: "上传数字人形象视频与口播音频，生成数字人口播成片（按分钟计费）" }
  };
  var MODULE_ORDER = ["bokuan", "video", "store", "avatar"];

  var S = {
    token: "",
    me: null,
    config: { platformName: "AI 创作平台", modules: [] },
    view: "video",
    authMode: GATE ? "activate" : "login",
    models: {}, modelErr: {}, selModel: {}, params: {}, assets: {}, extra: {}, quote: {}, quoteErr: {},
    results: {}, busy: {},
    works: { module: "", items: [], total: 0, loading: false },
    account: { packages: [], orders: [], ledger: [], info: null, loading: false }
  };
  try { S.token = localStorage.getItem(TOKEN_KEY) || ""; } catch (e) { /* ignore */ }

  /* ---------------- 基础工具 ---------------- */
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function esc(v) {
    return String(v === null || v === undefined ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  /* 收款码画廊：支持多张 + 每张可选标题（兼容旧接口只有 qrUrl 一张的情况） */
  function qrGalleryHtml(info) {
    var list = (info && info.qrs && info.qrs.length) ? info.qrs : ((info && info.hasQr && info.qrUrl) ? [{ url: info.qrUrl }] : []);
    if (!list.length) return "";
    return '<div class="qr-grid">' + list.map(function (q) {
      var t = (q.title || "").trim();
      return '<div class="qr-item"><div class="qr-box"><img src="' + esc(q.url) + '" alt="' + esc(t || "收款码") + '"></div>' +
        (t ? '<div class="qr-title">' + esc(t) + '</div>' : '') + '</div>';
    }).join("") + '</div>';
  }
  function money(cents) {
    var n = Number(cents || 0) / 100;
    return "¥" + n.toFixed(2);
  }
  function fmtTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    function p(n) { return n < 10 ? "0" + n : "" + n; }
    return (d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  }
  var toastTimer = null;
  function toast(msg, isErr) {
    var el = $("#toast");
    el.textContent = msg;
    el.className = "toast" + (isErr ? " err" : "");
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, isErr ? 4200 : 2600);
  }
  function tokenQuery() {
    var mc = machineCode();
    return "?t=" + encodeURIComponent(S.token) + (mc ? "&m=" + encodeURIComponent(mc) : "");
  }

  async function api(path, opts) {
    opts = opts || {};
    var headers = {};
    if (S.token) headers.Authorization = "Bearer " + S.token;
    var mc = machineCode();
    if (mc) headers["X-Platform-Machine"] = mc;
    var init = { method: opts.method || "GET", headers: headers };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    var res;
    try {
      res = await fetch(API + path, init);
    } catch (e) {
      throw new Error("网络错误，请检查网络后重试");
    }
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (res.status === 401) {
      if (S.me) { clearSession(); renderAuth("login"); }
      var d401 = (data && (data.detail || data.message)) || "登录已过期，请重新登录";
      throw new Error(typeof d401 === "string" ? d401 : "登录已过期");
    }
    if (!res.ok) {
      var d = data && (data.detail || data.message);
      throw new Error(typeof d === "string" && d ? d : "请求失败（HTTP " + res.status + "）");
    }
    return data;
  }

  async function uploadFile(kind, file) {
    var res;
    try {
      res = await fetch(API + "/upload", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + S.token,
          "X-Platform-Machine": machineCode(),
          "X-File-Kind": kind,
          "X-File-Name": encodeURIComponent(file.name || "file"),
          "Content-Type": file.type || "application/octet-stream"
        },
        body: file
      });
    } catch (e) {
      throw new Error("上传失败：网络错误");
    }
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) {
      var d = data && (data.detail || data.message);
      throw new Error(typeof d === "string" && d ? d : "上传失败（HTTP " + res.status + "）");
    }
    return data;
  }

  /* ---------------- 会话 ---------------- */
  function setSession(token, user) {
    S.token = token;
    S.me = user;
    try { localStorage.setItem(TOKEN_KEY, token); } catch (e) { /* ignore */ }
    resetUserState();
  }
  function clearSession() {
    S.token = "";
    S.me = null;
    try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* ignore */ }
    resetUserState();
  }
  function resetUserState() {
    S.models = {}; S.modelErr = {}; S.selModel = {}; S.params = {}; S.assets = {}; S.extra = {}; S.quote = {}; S.quoteErr = {};
    S.results = {}; S.busy = {};
    S.works = { module: "", items: [], total: 0, loading: false };
    S.account = { packages: [], orders: [], ledger: [], info: null, loading: false };
    Object.keys(watchers).forEach(function (k) { delete watchers[k]; });
    dirtyModules = {};
    if (window.__PortalModules && typeof window.__PortalModules.reset === "function") {
      try { window.__PortalModules.reset(); } catch (e) { /* ignore */ }
    }
  }

  async function refreshMe() {
    try {
      S.me = await api("/me");
      renderHeader();
    } catch (e) { /* 401 已处理 */ }
  }

  /* ---------------- 顶栏 / 路由 ---------------- */
  function renderHeader() {
    var bar = $("#topbar");
    if (!S.me) { bar.hidden = true; return; }
    bar.hidden = false;
    $("#brandName").textContent = S.config.platformName || "AI 创作平台";
    $("#userName").textContent = S.me.name || S.me.code;
    $("#balChip").textContent = money(S.me.balanceCents);
    var lo = $("#logoutBtn");
    if (lo) lo.style.display = EMBEDDED ? "none" : "";
    $$("#tabs [data-nav]").forEach(function (b) {
      b.classList.toggle("on", b.getAttribute("data-nav") === S.view);
    });
  }

  function go(view) {
    if (!S.me) return;
    var valid = ["works", "account"].concat(MODULE_ORDER);
    if (valid.indexOf(view) < 0) view = "video";
    S.view = view;
    try { history.replaceState(null, "", "#" + view); } catch (e) { /* ignore */ }
    renderHeader();
    renderView();
  }

  function renderView() {
    var viewEl = $("#view");
    window.scrollTo(0, 0);
    /* 2026-12-21 用户定：「爆款复刻」改为嵌入本地原生工作台（bokuan-workbench.html），
       与「视频创作」里那套是同一个页面。工作台是完整独立 HTML（自带登录/样式/脚本），
       只能 iframe 嵌入；这里用 ../bokuan-workbench.html 相对本目录(ui/platform/)加载。 */
    if (S.view === "bokuan") renderBokuanWorkbench(viewEl);
    else if (S.view === "works") renderWorks(viewEl);
    else if (S.view === "account") renderAccount(viewEl);
    else renderStudio(viewEl, S.view);
  }

  /* 爆款复刻：内嵌原生工作台独立页 */
  function renderBokuanWorkbench(viewEl) {
    viewEl.innerHTML =
      '<div class="bokuan-frame-wrap">' +
        '<iframe src="../bokuan-workbench.html" title="爆款复刻工作台" ' +
          'allow="clipboard-read; clipboard-write" frameborder="0"></iframe>' +
      '</div>';
  }

  /* ---------------- 登录 / 激活 ---------------- */
  function renderAuth(mode) {
    if (mode) S.authMode = mode;
    $("#topbar").hidden = true;
    var isAct = S.authMode === "activate";
    var name = esc(S.config.platformName || "AI 创作平台");
    $("#view").innerHTML =
      '<div class="auth-wrap"><div class="auth-card">' +
        '<div class="auth-side">' +
          '<div>' +
            '<div class="brand" style="font-size:16px"><span class="logo">创</span><span>' + name + '</span></div>' +
            '<h1>一个激活码，<br>一个独立创作账号</h1>' +
            '<p>平台内充值 · 按次计费 · 账号数据互不可见</p>' +
            '<div class="auth-feats">' +
              '<div><i>1</i><span>充多少用多少，无需第三方充值</span></div>' +
              '<div><i>2</i><span>爆款复刻 / 视频创作 / 探店视频 / 数字人</span></div>' +
              '<div><i>3</i><span>作品与素材仅本人可见</span></div>' +
            '</div>' +
          '</div>' +
          '<div class="tiny muted">充值未到账或忘记密码，请联系平台运营。</div>' +
        '</div>' +
        '<form class="auth-form" id="authForm" autocomplete="off">' +
          '<h2>' + (isAct ? "激活账号" : "登录创作平台") + '</h2>' +
          '<div class="auth-switch">' +
            '<button type="button" data-auth="login" class="' + (!isAct ? "on" : "") + '">账号登录</button>' +
            '<button type="button" data-auth="activate" class="' + (isAct ? "on" : "") + '">首次激活</button>' +
          '</div>' +
          '<div class="field"><label>激活码</label><input class="input" id="fCode" placeholder="HS-XXXX-XXXX-XXXX" autocomplete="off" required></div>' +
          (isAct ? '<div class="field"><label>昵称 <span class="hint">可选</span></label><input class="input" id="fName" maxlength="24" placeholder="怎么称呼你"></div>' : '') +
          '<div class="field"><label>密码</label><input class="input" id="fPass" type="password" placeholder="' + (isAct ? "至少 6 位" : "登录密码") + '" autocomplete="' + (isAct ? "new-password" : "current-password") + '" required></div>' +
          (isAct ? '<div class="field"><label>确认密码</label><input class="input" id="fPass2" type="password" placeholder="再次输入密码" autocomplete="new-password" required></div>' : '') +
          '<div id="authErr" class="work-err" hidden></div>' +
          '<button class="btn block" id="authGo" type="submit">' + (isAct ? "激活并进入" : "登录") + '</button>' +
          '<div class="auth-tip">' + (isAct
            ? (GATE
              ? '一个激活码绑定一台电脑，激活后下次打开自动进入。'
              : '一个激活码绑定一台电脑，请妥善保管密码。')
            : (GATE
              ? '首次打开软件请点「首次激活」，本机激活后无需再次登录。'
              : '首次使用请点「首次激活」。')) + '</div>' +
          '<div class="auth-mc"><span>本机机器码</span><code>' + esc(machineCode()) + '</code></div>' +
        '</form>' +
      '</div></div>';
    var form = $("#authForm");
    form.addEventListener("submit", async function (ev) {
      ev.preventDefault();
      var errEl = $("#authErr");
      errEl.hidden = true;
      var code = ($("#fCode").value || "").trim();
      var pass = $("#fPass").value || "";
      var goBtn = $("#authGo");
      if (!code) { errEl.textContent = "请输入激活码"; errEl.hidden = false; return; }
      if (pass.length < 6) { errEl.textContent = "密码至少 6 位"; errEl.hidden = false; return; }
      var payload;
      if (S.authMode === "activate") {
        var pass2 = $("#fPass2").value || "";
        if (pass !== pass2) { errEl.textContent = "两次输入的密码不一致"; errEl.hidden = false; return; }
        payload = { code: code, name: ($("#fName").value || "").trim(), password: pass, machineCode: machineCode() };
      } else {
        payload = { code: code, password: pass, machineCode: machineCode() };
      }
      goBtn.disabled = true;
      goBtn.textContent = "请稍候…";
      try {
        var res = await api(S.authMode === "activate" ? "/activate" : "/login", { method: "POST", body: payload });
        setSession(res.token, res.user);
        toast(S.authMode === "activate" ? "激活成功，欢迎使用" : "登录成功");
        if (GATE) { location.replace(nextAfterGate()); return; }
        var hash = (location.hash || "").replace(/^#/, "");
        go(hash && ["works", "account"].concat(MODULE_ORDER).indexOf(hash) >= 0 ? hash : "video");
      } catch (e) {
        errEl.textContent = e.message || "操作失败";
        errEl.hidden = false;
        goBtn.disabled = false;
        goBtn.textContent = S.authMode === "activate" ? "激活并进入" : "登录";
      }
    });
  }

  /* ---------------- 模型与参数状态 ---------------- */
  function currentModel(module) {
    var list = S.models[module] || [];
    var id = S.selModel[module];
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }
  function defaultParams(model) {
    var out = {};
    (model.schema || []).forEach(function (p) {
      if (p.type === "select" && p.options && p.options.length) out[p.key] = p.options[0].value;
      else if (p.type === "prompt" || p.type === "custom") out[p.key] = "";
    });
    return out;
  }
  function selectModel(module, id) {
    var list = S.models[module] || [];
    var model = null;
    for (var i = 0; i < list.length; i++) if (list[i].id === id) model = list[i];
    if (!model) return;
    S.selModel[module] = id;
    S.params[module] = defaultParams(model);
    S.assets[module] = {};
    if (!S.extra[module]) S.extra[module] = {};
    if (module === "bokuan" && !S.extra[module].segments) S.extra[module].segments = 1;
    S.quote[module] = null;
    S.quoteErr[module] = "";
    scheduleQuote(module);
  }
  function segOf(module) {
    var n = parseInt((S.extra[module] || {}).segments || 1, 10);
    return n >= 1 && n <= 4 ? n : 1;
  }

  function composeStorePrompt(module) {
    var e = S.extra[module] || {};
    var parts = [];
    if ((e.brand || "").trim()) parts.push("门店/品牌：" + e.brand.trim());
    if ((e.city || "").trim()) parts.push("城市/位置：" + e.city.trim());
    if ((e.category || "").trim()) parts.push("品类：" + e.category.trim());
    if ((e.info || "").trim()) parts.push("门店信息：\n" + e.info.trim());
    if ((e.selling || "").trim()) parts.push("核心卖点：" + e.selling.trim());
    if ((e.script || "").trim()) parts.push("口播文案：" + e.script.trim());
    if ((e.note || "").trim()) parts.push("补充说明：" + e.note.trim());
    if ((e.style || "").trim()) parts.push("画面要求：" + e.style.trim());
    return parts.join("\n");
  }

  function buildParams(module) {
    var model = currentModel(module);
    if (!model) return null;
    var out = {};
    var pv = S.params[module] || {};
    (model.schema || []).forEach(function (p) {
      if (p.type === "prompt") {
        var v = module === "store" ? composeStorePrompt(module) : (pv[p.key] || "").trim();
        if (v || module !== "store") out[p.key] = v;
        if (module === "store" && v) out[p.key] = v;
      } else if (p.type === "select") {
        var sv = pv[p.key] !== undefined ? pv[p.key] : (p.options && p.options[0] && p.options[0].value);
        if (sv !== undefined) out[p.key] = sv;
      } else if (p.type === "custom") {
        var cv = (pv[p.key] || "").trim();
        if (cv) out[p.key] = cv;
      } else if (p.type === "referenceImages" || p.type === "referenceVideo" || p.type === "referenceAudio") {
        var arr = ((S.assets[module] || {})[p.key] || []).map(function (a) { return "asset:" + a.id; });
        if (arr.length) out[p.key] = p.multiple === false ? arr[0] : arr;
      }
    });
    return out;
  }

  var quoteTimers = {};
  function scheduleQuote(module) {
    clearTimeout(quoteTimers[module]);
    quoteTimers[module] = setTimeout(function () { runQuote(module); }, 320);
  }
  async function runQuote(module) {
    var model = currentModel(module);
    if (!model) return;
    var params = buildParams(module);
    try {
      var q = await api("/quote", { method: "POST", body: { module: module, modelId: model.id, params: params || {}, segments: module === "bokuan" ? segOf(module) : 1 } });
      if (S.selModel[module] !== model.id) return;
      S.quote[module] = q;
      S.quoteErr[module] = "";
    } catch (e) {
      if (S.selModel[module] !== model.id) return;
      S.quote[module] = null;
      S.quoteErr[module] = e.message || "报价失败";
    }
    renderQuoteBar(module);
  }

  /* ---------------- 创作台（四模块共用） ---------------- */
  /* 爆款复刻保留原版创作台；只有以下三个模块由 portal-modules-*.js 接管布局 */
  var DELEGATED_MODULES = { video: 1, store: 1, avatar: 1 };
  function renderStudio(viewEl, module) {
    if (DELEGATED_MODULES[module] && window.__PortalModules && typeof window.__PortalModules.renderStudio === "function") {
      window.__PortalModules.renderStudio(viewEl, module);
      return;
    }
    var meta = MODULE_META[module];
    viewEl.innerHTML =
      '<div class="page">' +
        '<div class="row" style="margin-bottom:14px">' +
          '<div><div class="h1">' + meta.label + '</div><div class="sub">' + meta.desc + '</div></div>' +
          '<span class="sp"></span>' +
          '<button class="btn ghost sm" data-act="go-account">余额 ' + (S.me ? money(S.me.balanceCents) : "¥0.00") + ' · 去充值</button>' +
        '</div>' +
        '<div class="studio-grid">' +
          '<div><div class="muted tiny" style="margin:0 0 7px 2px">选择模型</div><div class="model-list" id="modelList"><div class="muted tiny" style="padding:10px">加载模型中…</div></div></div>' +
          '<div class="card card-pad" id="editorPanel"></div>' +
          '<div class="result-panel" id="resultPanel"></div>' +
        '</div>' +
      '</div>';
    bindStudioOnce();
    loadStudioModels(module);
  }

  async function loadStudioModels(module) {
    var box = $("#modelList");
    if (!box) return;
    try {
      var list = S.models[module];
      if (!list) {
        list = await api("/models?module=" + encodeURIComponent(module));
        S.models[module] = list;
      }
      S.modelErr[module] = "";
      if (!S.selModel[module]) {
        if (list.length) selectModel(module, list[0].id);
      } else if (!currentModel(module) && list.length) {
        selectModel(module, list[0].id);
      }
      renderModelList(module);
      renderEditor(module);
      renderResults(module);
    } catch (e) {
      S.modelErr[module] = e.message || "模型加载失败";
      if ($("#modelList")) $("#modelList").innerHTML = '<div class="empty"><b>模型加载失败</b>' + esc(S.modelErr[module]) + '</div>';
      if ($("#editorPanel")) $("#editorPanel").innerHTML = '<div class="empty"><b>暂时无法创作</b>' + esc(S.modelErr[module]) + '<div style="margin-top:10px"><button class="btn ghost sm" data-act="reload-models" data-module="' + module + '">重新加载</button></div></div>';
    }
  }

  function renderModelList(module) {
    var box = $("#modelList");
    if (!box) return;
    var list = S.models[module] || [];
    if (!list.length) { box.innerHTML = '<div class="empty"><b>暂无可用模型</b>请联系平台运营</div>'; return; }
    var html = list.map(function (m) {
      var on = m.id === S.selModel[module];
      return '<button type="button" class="model-item' + (on ? " on" : "") + '" data-model="' + esc(m.id) + '" data-module="' + module + '">' +
        '<b>' + esc(m.title) + '</b><span>' + esc(m.description || "") + '</span>' +
        '<div class="mt"><span class="badge">' + (m.type === "image" ? "图片" : "视频") + '</span>' +
        (m.priceUnit ? '<span class="badge">按' + esc(m.priceUnit) + '计价</span>' : "") + '</div></button>';
    }).join("");
    box.innerHTML = html;
  }

  function uploadAccept(kind) {
    if (kind === "image") return "image/*";
    if (kind === "video") return "video/*";
    return "audio/*";
  }
  function refKind(type) {
    return type === "referenceImages" ? "image" : type === "referenceVideo" ? "video" : "audio";
  }
  function refLabel(type) {
    return type === "referenceImages" ? "图片" : type === "referenceVideo" ? "视频" : "音频";
  }

  function renderSchemaField(module, p) {
    var val = (S.params[module] || {})[p.key];
    if (p.type === "prompt") {
      return '<div class="field"><label>' + esc(p.label || "提示词") + '</label>' +
        '<textarea class="input" data-p="' + module + ':' + esc(p.key) + '" placeholder="' + esc(p.placeholder || "") + '">' + esc(val || "") + '</textarea></div>';
    }
    if (p.type === "select") {
      var opts = (p.options || []).map(function (o) {
        var on = String(o.value) === String(val);
        return '<option value="' + esc(String(o.value)) + '"' + (on ? " selected" : "") + '>' + esc(o.label) + '</option>';
      }).join("");
      return '<div class="field"><label>' + esc(p.label || p.key) + (p.description ? ' <span class="hint">' + esc(p.description) + '</span>' : "") + '</label>' +
        '<select class="input" data-p="' + module + ':' + esc(p.key) + '">' + opts + '</select></div>';
    }
    if (p.type === "custom") {
      return '<div class="field"><label>' + esc(p.label || p.key) + '</label>' +
        '<input class="input" data-p="' + module + ':' + esc(p.key) + '" value="' + esc(val || "") + '" placeholder="' + esc(p.placeholder || "") + '"></div>';
    }
    if (p.type === "referenceImages" || p.type === "referenceVideo" || p.type === "referenceAudio") {
      var kind = refKind(p.type);
      var lst = ((S.assets[module] || {})[p.key]) || [];
      var hint = "支持" + refLabel(p.type) + (p.maxSize ? "，最多 " + p.maxSize + " 个" : "") + (p.multiple === false ? "，只能 1 个" : "");
      var thumbs = lst.map(function (a) {
        if (kind === "image") {
          return '<div class="thumb"><img src="' + esc(a.previewUrl + tokenQuery()) + '" alt=""><button type="button" class="x" data-rm="' + module + ':' + esc(p.key) + ':' + esc(a.id) + '">×</button>' +
            '<div class="tag">' + esc(a.name || "图片") + '</div></div>';
        }
        if (kind === "video") {
          return '<div class="thumb"><video src="' + esc(a.previewUrl + tokenQuery()) + '" muted preload="metadata"></video><button type="button" class="x" data-rm="' + module + ':' + esc(p.key) + ':' + esc(a.id) + '">×</button>' +
            '<div class="tag">' + esc(a.name || "视频") + '</div></div>';
        }
        return '<span class="file-chip"><b>' + esc(a.name || "音频") + '</b><button type="button" class="x" style="position:static;width:16px;height:16px;border-radius:50%;border:0;background:rgba(4,16,31,.8);color:#fff" data-rm="' + module + ':' + esc(p.key) + ':' + esc(a.id) + '">×</button></span>';
      }).join("");
      return '<div class="field"><label>' + esc(p.label || p.key) + ' <span class="hint">' + hint + '</span></label>' +
        '<div class="upload-row">' +
          '<label class="btn ghost sm upload-btn">＋ 上传' + refLabel(p.type) + '<input type="file" accept="' + uploadAccept(kind) + '" data-up="' + module + ':' + esc(p.key) + '"' + (p.multiple === false ? "" : " multiple") + '></label>' +
          '<span class="muted tiny" data-up-status="' + module + ':' + esc(p.key) + '"></span>' +
        '</div>' +
        (thumbs ? '<div class="thumbs" data-thumbs="' + module + ':' + esc(p.key) + '">' + thumbs + '</div>' : "") +
      '</div>';
    }
    return "";
  }

  function renderEditor(module) {
    var panel = $("#editorPanel");
    if (!panel) return;
    var model = currentModel(module);
    if (!model) { panel.innerHTML = '<div class="empty"><b>请选择左侧模型</b></div>'; return; }
    var storeInputs = (S.params[module] || {});
    var html = '<div class="panel-head"><div><h3>' + esc(model.title) + '</h3><p>' + esc(model.description || "") + '</p></div>' +
      '<div class="row"><span class="badge">' + (model.type === "image" ? "图片" : "视频") + '</span>' + (model.priceUnit ? '<span class="badge">按' + esc(model.priceUnit) + '计价</span>' : "") + '</div></div>';

    if (S.modelErr[module]) html += '<div class="work-err" style="margin-bottom:10px">' + esc(S.modelErr[module]) + '</div>';

    var schema = model.schema || [];
    html += '<div class="schema-fields">';

    if (module === "store") {
      var e = S.extra[module] || {};
      html += '<div class="notice">填写门店信息与口播文案，系统会自动整理成探店脚本，结合下方门店/菜品参考图生成探店成片。</div>' +
        '<div class="split-row">' +
          '<div class="field"><label>门店 / 品牌名称</label><input class="input" data-x="' + module + ':brand" value="' + esc(e.brand || "") + '" placeholder="例如：阿婆牛杂（天河店）"></div>' +
          '<div class="field"><label>城市 / 位置</label><input class="input" data-x="' + module + ':city" value="' + esc(e.city || "") + '" placeholder="例如：广州·天河区体育西"></div>' +
        '</div>' +
        '<div class="split-row">' +
          '<div class="field"><label>品类</label><input class="input" data-x="' + module + ':category" value="' + esc(e.category || "") + '" placeholder="例如：广式牛杂 / 火锅 / 咖啡"></div>' +
          '<div class="field"><label>核心卖点</label><input class="input" data-x="' + module + ':selling" value="' + esc(e.selling || "") + '" placeholder="例如：现熬汤底、人均30、开到凌晨"></div>' +
        '</div>' +
        '<div class="field"><label>口播文案 <span class="hint">必填：探店旁白 / 推荐语</span></label><textarea class="input" data-x="' + module + ':script" placeholder="例如：今天来打卡一家藏在巷子里的老字号牛杂店，人均30吃到扶墙出…">' + esc(e.script || "") + '</textarea></div>' +
        '<div class="field"><label>画面要求 <span class="hint">可选</span></label><input class="input" data-x="' + module + ':style" value="' + esc(e.style || "") + '" placeholder="例如：手持探店视角、暖色灯光、先拍门头再拍菜品"></div>';
    } else if (module === "bokuan") {
      html += '<div class="notice">先上传要复刻的<b>参考视频</b>，再用参考图表指定新人物 / 新场景 / 新品，填写口播文案；可一次生成 1~4 段，全部完成后在右侧点「拼接成片」。</div>';
    } else if (module === "avatar") {
      html += '<div class="notice">数字人按分钟计费：请上传<b>数字人形象视频</b>和<b>口播音频</b>，并选择成片时长。</div>';
    }

    schema.forEach(function (p) {
      if (module === "store" && p.type === "prompt") return; // 探店用上方口播文案
      html += renderSchemaField(module, p);
    });

    if (module === "bokuan") {
      var seg = segOf(module);
      html += '<div class="field"><label>生成段数 <span class="hint">每段独立计费，全部完成后可一键拼接</span></label>' +
        '<select class="input" data-x="' + module + ':segments">' +
          [1, 2, 3, 4].map(function (n) { return '<option value="' + n + '"' + (n === seg ? " selected" : "") + '>' + n + ' 段</option>'; }).join("") +
        '</select></div>';
    }

    html += '</div><div data-quote-bar="' + module + '"></div>';
    panel.innerHTML = html;
    renderQuoteBar(module);
  }

  function renderQuoteBar(module) {
    if (DELEGATED_MODULES[module] && window.__PortalModules && typeof window.__PortalModules.onQuote === "function") {
      window.__PortalModules.onQuote(module);
      return;
    }
    var bar = $('[data-quote-bar="' + module + '"]');
    if (!bar) return;
    var model = currentModel(module);
    if (!model) { bar.innerHTML = ""; return; }
    var q = S.quote[module];
    var err = S.quoteErr[module];
    var busy = !!S.busy[module];
    var bal = S.me ? S.me.balanceCents : 0;
    var priceHtml;
    if (err) {
      priceHtml = '<span class="err">' + esc(err) + '</span>';
    } else if (!q) {
      priceHtml = '<span class="muted"><span class="spinner"></span> 正在计算价格…</span>';
    } else {
      var detail = q.label + " · " + q.units + q.unit + " × " + money(q.unitPriceCents) + (q.segments > 1 ? " × " + q.segments + " 段" : "");
      priceHtml = '<div><div class="tiny muted">' + esc(detail) + '</div><div class="price">' + money(q.amountCents) + '</div></div>';
    }
    bar.innerHTML =
      '<div class="quote-bar" style="margin-top:13px">' +
        priceHtml +
        '<span class="sp"></span>' +
        '<div class="tiny muted" style="text-align:right">当前余额<br><b style="color:#d6e7fa;font-size:13px">' + money(bal) + '</b></div>' +
        '<button type="button" class="btn" data-gen="' + module + '"' + (busy || err || !q ? " disabled" : "") + '>' +
          (busy ? '<span class="spinner"></span> 提交中…' : "开始生成") + '</button>' +
      '</div>' +
      (bal < (q ? q.amountCents : 0) ? '<div class="tiny" style="color:#fca5a5;margin-top:6px">余额不足，<a href="#account" data-act="go-account">去充值</a></div>' : "");
  }

  async function doGenerate(module) {
    if (S.busy[module]) return;
    var model = currentModel(module);
    if (!model) return;
    var params = buildParams(module);
    if (module === "store" && !((S.extra[module] || {}).script || "").trim()) { toast("请填写口播文案", true); return; }
    S.busy[module] = true;
    renderQuoteBar(module);
    try {
      var res = await api("/generate", { method: "POST", body: { module: module, modelId: model.id, params: params || {}, segments: module === "bokuan" ? segOf(module) : 1 } });
      var works = res.works || [];
      S.results[module] = works.concat(S.results[module] || []).slice(0, 15);
      works.forEach(function (w) { watchWork(w.id, module); });
      toast("已提交生成，扣费 " + money(res.quote.amountCents));
      refreshMe();
    } catch (e) {
      toast(e.message || "提交失败", true);
    } finally {
      S.busy[module] = false;
      renderQuoteBar(module);
      if (S.view === module) renderResults(module);
    }
  }

  /* ---------------- 结果与作品卡片 ---------------- */
  var watchers = {};
  var dirtyModules = {};
  function watchWork(id, module) {
    watchers[id] = { module: module };
  }
  function findWork(id) {
    var keys = Object.keys(S.results);
    for (var i = 0; i < keys.length; i++) {
      var arr = S.results[keys[i]] || [];
      for (var j = 0; j < arr.length; j++) if (arr[j].id === id) return arr[j];
    }
    for (var k = 0; k < (S.works.items || []).length; k++) if (S.works.items[k].id === id) return S.works.items[k];
    return null;
  }
  function replaceWork(w) {
    var keys = Object.keys(S.results);
    keys.forEach(function (m) {
      (S.results[m] || []).forEach(function (x, i) { if (x.id === w.id) { S.results[m][i] = w; dirtyModules[m] = true; } });
    });
    (S.works.items || []).forEach(function (x, i) { if (x.id === w.id) { S.works.items[i] = w; dirtyModules.__works = true; } });
  }
  setInterval(async function () {
    if (!S.token || !S.me) return;
    var ids = Object.keys(watchers);
    if (!ids.length) return;
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      try {
        var w = await api("/works/" + id);
        replaceWork(w);
        if (w.status === "succeeded" || w.status === "failed") {
          delete watchers[id];
          if (w.status === "succeeded") refreshMe();
        }
      } catch (e) {
        if (/不存在/.test(e.message || "")) delete watchers[id];
      }
    }
    if (S.view === "works" && dirtyModules.__works) { dirtyModules.__works = false; renderWorksList(); }
    else if (MODULE_ORDER.indexOf(S.view) >= 0 && dirtyModules[S.view]) {
      dirtyModules[S.view] = false;
      if (DELEGATED_MODULES[S.view] && window.__PortalModules && typeof window.__PortalModules.onWorksDirty === "function") window.__PortalModules.onWorksDirty(S.view);
      else renderResults(S.view);
    }
  }, 2500);

  function statusBadge(status) {
    if (status === "succeeded") return '<span class="badge ok">已完成</span>';
    if (status === "failed") return '<span class="badge err">失败</span>';
    if (status === "running") return '<span class="badge run"><span class="spinner" style="width:10px;height:10px;border-width:1.5px"></span> 生成中</span>';
    return '<span class="badge run">排队中</span>';
  }
  function fileUrl(w, i) { return w.files[i].url + tokenQuery(); }

  function workCardHtml(w, opts) {
    opts = opts || {};
    var media = "";
    if (w.status === "succeeded" && w.files && w.files.length) {
      var f = w.files[0];
      if (f.pending) {
        media = '<div class="tiny muted"><span class="spinner"></span> 成片正在转存到你的空间，稍后自动刷新…</div>';
      } else if (w.kind === "image") {
        media = '<div class="work-media"><img src="' + esc(fileUrl(w, 0)) + '" alt="' + esc(w.title) + '" loading="lazy"></div>';
      } else {
        media = '<div class="work-media"><video src="' + esc(fileUrl(w, 0)) + '" controls playsinline preload="metadata"></video></div>';
      }
    }
    var acts = "";
    if (w.status === "succeeded" && w.files && w.files.length) {
      w.files.forEach(function (f, i) {
        if (f.pending) return;
        acts += '<a class="btn ghost sm" href="' + esc(fileUrl(w, i)) + '" download="' + esc(f.name) + '">下载' + esc(f.name) + '</a>';
      });
    }
    if (w.status === "failed") acts += '<button type="button" class="btn ghost sm" data-del="' + esc(w.id) + '" data-from="' + esc(opts.from || "") + '">删除</button>';
    if (opts.showModule) {
      acts += '<span class="badge">' + esc((MODULE_META[w.module] || {}).label || w.module) + '</span>';
    }
    return '<div class="work-card" data-work="' + esc(w.id) + '">' +
      '<div class="wc-head"><div class="wc-title">' + esc(w.title || "未命名作品") + '</div>' + statusBadge(w.status) + '</div>' +
      '<div class="wc-meta"><span>' + esc(fmtTime(w.createdAt)) + '</span><span>消耗 ' + money(w.amountCents) + '</span>' + (w.modelTitle ? '<span>' + esc(w.modelTitle) + '</span>' : "") + '</div>' +
      (w.status === "failed" && w.error ? '<div class="work-err">' + esc(w.error) + '（已自动退回费用）</div>' : "") +
      media +
      (acts ? '<div class="work-actions">' + acts + '</div>' : "") +
    '</div>';
  }

  function renderResults(module) {
    var panel = $("#resultPanel");
    if (!panel) return;
    var items = S.results[module] || [];
    var html = '<div class="row"><div class="h1" style="font-size:15px">本次生成</div><span class="sp"></span><a class="tiny" href="#works" data-nav="works">查看全部作品 →</a></div>';
    // 爆款复刻：可拼接分段
    if (module === "bokuan") {
      var batches = {};
      items.forEach(function (w) {
        if (w.kind !== "video" || !w.batchId) return;
        (batches[w.batchId] = batches[w.batchId] || []).push(w);
      });
      var stitchable = [];
      Object.keys(batches).forEach(function (bid) {
        var done = batches[bid].filter(function (w) { return w.status === "succeeded"; }).sort(function (a, b) { return a.seq - b.seq; });
        if (batches[bid].length >= 2 && done.length >= 2) stitchable.push({ batchId: bid, done: done });
      });
      if (stitchable.length) {
        var st = stitchable[0];
        html += '<div class="work-card" style="border-color:rgba(46,125,255,.45)">' +
          '<div class="wc-head"><div class="wc-title">拼接成片</div><span class="badge run">' + st.done.length + ' 段已就绪</span></div>' +
          '<div class="tiny muted">把本批 ' + st.done.length + ' 个分段按顺序拼成一条完整成片（按次计费，拼接失败自动退回）。</div>' +
          '<div class="work-actions"><button type="button" class="btn sm" data-stitch="' + esc(st.done.map(function (w) { return w.id; }).join(",")) + '">拼接成片</button></div></div>';
      }
    }
    if (!items.length) {
      html += '<div class="empty"><b>还没有生成作品</b>填好左侧参数后点「开始生成」，成品会出现在这里。</div>';
    } else {
      html += items.map(function (w) {
        var extra = "";
        if (module === "bokuan" && w.batchId && w.kind === "video") extra = workCardHtml(w, {});
        else extra = workCardHtml(w, {});
        return extra;
      }).join("");
    }
    panel.innerHTML = html;
  }

  async function doStitch(idsCsv) {
    var ids = String(idsCsv || "").split(",").filter(Boolean);
    if (ids.length < 2) return;
    try {
      toast("正在拼接成片，请稍候…");
      var w = await api("/stitch", { method: "POST", body: { workIds: ids } });
      S.results.bokuan = [w].concat(S.results.bokuan || []);
      if (w.status === "failed") toast(w.error || "拼接失败，费用已退回", true);
      else toast("拼接完成");
      refreshMe();
      renderResults("bokuan");
    } catch (e) {
      toast(e.message || "拼接失败", true);
    }
  }

  /* ---------------- 我的作品 ---------------- */
  async function renderWorks(viewEl) {
    viewEl.innerHTML =
      '<div class="page">' +
        '<div class="row" style="margin-bottom:14px">' +
          '<div><div class="h1">我的作品</div><div class="sub">只显示当前账号生成的作品；不同账号之间完全隔离。</div></div>' +
          '<span class="sp"></span>' +
          '<button class="btn ghost sm" data-act="refresh-works">刷新</button>' +
        '</div>' +
        '<div class="filter-row" id="workFilters" style="margin-bottom:12px">' +
          '<button type="button" data-wf="" class="' + (!S.works.module ? "on" : "") + '">全部</button>' +
          MODULE_ORDER.map(function (m) { return '<button type="button" data-wf="' + m + '" class="' + (S.works.module === m ? "on" : "") + '">' + MODULE_META[m].label + '</button>'; }).join("") +
        '</div>' +
        '<div id="worksGrid" class="works-grid"><div class="empty" style="grid-column:1/-1">加载中…</div></div>' +
      '</div>';
    loadWorks();
  }
  async function loadWorks() {
    var grid = $("#worksGrid");
    if (!grid) return;
    try {
      var res = await api("/works?limit=60" + (S.works.module ? "&module=" + encodeURIComponent(S.works.module) : ""));
      S.works.items = res.items || [];
      S.works.total = res.total || 0;
      S.works.items.forEach(function (w) { if (w.status === "queued" || w.status === "running") watchWork(w.id, w.module); });
      renderWorksList();
    } catch (e) {
      if (grid) grid.innerHTML = '<div class="empty" style="grid-column:1/-1"><b>加载失败</b>' + esc(e.message || "") + '</div>';
    }
  }
  function renderWorksList() {
    var grid = $("#worksGrid");
    if (!grid) return;
    if (!S.works.items.length) {
      grid.innerHTML = '<div class="empty" style="grid-column:1/-1"><b>还没有作品</b>去「爆款复刻 / 视频创作 / 探店视频 / 数字人」生成你的第一个作品吧。</div>';
      return;
    }
    grid.innerHTML = S.works.items.map(function (w) { return workCardHtml(w, { from: "works", showModule: true }); }).join("");
  }
  async function deleteWork(id, from) {
    if (!confirm("确定删除这个作品吗？成片文件也会一起删除，不可恢复。")) return;
    try {
      await api("/works/" + encodeURIComponent(id) + "/delete", { method: "POST" });
      S.works.items = S.works.items.filter(function (w) { return w.id !== id; });
      Object.keys(S.results).forEach(function (m) { S.results[m] = (S.results[m] || []).filter(function (w) { return w.id !== id; }); });
      toast("已删除");
      if (from === "works" || S.view === "works") renderWorksList();
      else if (MODULE_ORDER.indexOf(S.view) >= 0) renderResults(S.view);
      refreshMe();
    } catch (e) { toast(e.message || "删除失败", true); }
  }

  /* ---------------- 账户与充值 ---------------- */
  async function renderAccount(viewEl) {
    viewEl.innerHTML =
      '<div class="page">' +
        '<div class="row" style="margin-bottom:14px">' +
          '<div><div class="h1">账户与充值</div><div class="sub">充值到平台余额，四个模块按次扣费，失败自动退回；无需去第三方平台充值。</div></div>' +
          '<span class="sp"></span>' +
          '<div class="badge">账号：' + esc((S.me && S.me.code) || "") + '</div>' +
        '</div>' +
        '<div id="acctBody"><div class="empty">加载中…</div></div>' +
      '</div>';
    await loadAccount();
  }
  async function loadAccount() {
    try {
      var results = await Promise.all([
        api("/me"), api("/packages"), api("/recharge/orders"), api("/ledger?limit=40"), api("/recharge/info")
      ]);
      S.me = results[0];
      S.account.packages = results[1] || [];
      S.account.orders = results[2] || [];
      S.account.ledger = results[3] || [];
      S.account.info = results[4] || {};
      renderHeader();
      renderAccountBody();
    } catch (e) {
      if ($("#acctBody")) $("#acctBody").innerHTML = '<div class="empty"><b>加载失败</b>' + esc(e.message || "") + '</div>';
    }
  }
  var KIND_LABEL = { recharge: "充值到账", bonus: "赠送", redeem: "卡密兑换", consume: "消费扣费", refund: "失败退回", adjust: "运营调整" };
  var ORDER_STATUS = { pending: ["待支付", "warn"], submitted: ["已提交凭证 · 待确认", "run"], paid: ["已到账", "ok"], cancelled: ["已取消", ""] };

  function renderAccountBody() {
    var box = $("#acctBody");
    if (!box) return;
    var me = S.me || {};
    var info = S.account.info || {};
    var pkgs = S.account.packages || [];
    var orders = S.account.orders || [];
    var ledger = S.account.ledger || [];

    var pkgHtml = pkgs.length ? pkgs.map(function (p, i) {
      return '<div class="pkg' + (p.bonusCents > 0 ? " hot" : "") + '">' +
        '<div class="amt">' + money(p.amountCents) + '</div>' +
        '<div class="bonus">' + (p.bonusCents > 0 ? "赠送 " + money(p.bonusCents) : "无赠送") + '</div>' +
        '<div class="get">到账 ' + money(p.amountCents + p.bonusCents) + '</div>' +
        '<button type="button" class="btn sm" data-buy="' + esc(p.id) + '">立即充值</button></div>';
    }).join("") : '<div class="empty" style="grid-column:1/-1">运营尚未配置充值套餐</div>';

    var payHtml = '<div class="card card-pad" style="display:flex;flex-direction:column;gap:10px">' +
      '<div class="h1" style="font-size:14px">收款方式</div>' +
      '<div class="tiny muted" style="white-space:pre-wrap">' + esc(info.rechargeInfo || "") + '</div>' +
      (info.paymentAccounts ? '<div class="card-pad" style="background:rgba(4,16,31,.45);border:1px solid var(--line);border-radius:8px;white-space:pre-wrap;font-size:12.5px">' + esc(info.paymentAccounts) + '</div>' : "") +
      qrGalleryHtml(info) +
      '</div>';

    var orderHtml = orders.length ? orders.map(function (o) {
      var st = ORDER_STATUS[o.status] || [o.status, ""];
      var actions = "";
      if (o.status === "pending") {
        actions = '<div class="row" style="margin-top:2px"><input class="input" style="flex:1;min-width:160px" placeholder="转账备注 / 凭证号（选填）" data-memo="' + esc(o.id) + '"><button type="button" class="btn sm" data-submit-order="' + esc(o.id) + '">我已完成转账</button></div>';
      } else if (o.status === "submitted") {
        actions = '<div class="tiny muted">已提交凭证，等待运营确认到账（一般几分钟内到账）。备注：' + esc(o.memo || "无") + '</div>';
      }
      var cancel = (o.status === "pending" || o.status === "submitted") ? '<button type="button" class="btn ghost sm" data-cancel-order="' + esc(o.id) + '">取消订单</button>' : "";
      return '<div class="order-item">' +
        '<div class="row"><b>' + esc(o.title) + ' · 应付 ' + money(o.amountCents) + '</b>' +
          (o.bonusCents ? '<span class="badge warn">含赠送 ' + money(o.bonusCents) + '</span>' : "") +
          '<span class="sp"></span><span class="badge ' + st[1] + '">' + esc(st[0]) + '</span></div>' +
        '<div class="wc-meta"><span>订单号 ' + esc(o.id) + '</span><span>' + esc(fmtTime(o.createdAt)) + '</span></div>' +
        actions + (cancel ? '<div class="row">' + cancel + '</div>' : "") +
      '</div>';
    }).join("") : '<div class="empty">还没有充值订单，选择上方套餐即可下单。</div>';

    var ledgerHtml = ledger.length ? ledger.map(function (x) {
      var inflow = x.amountCents >= 0;
      return '<tr>' +
        '<td>' + esc(fmtTime(x.createdAt)) + '</td>' +
        '<td>' + esc(KIND_LABEL[x.kind] || x.kind) + '</td>' +
        '<td class="num ' + (inflow ? "amt-in" : "amt-out") + '">' + (inflow ? "+" : "-") + money(Math.abs(x.amountCents)) + '</td>' +
        '<td class="num">' + money(x.balanceAfterCents) + '</td>' +
        '<td class="muted">' + esc(x.memo || "") + '</td></tr>';
    }).join("") : '<tr><td colspan="5" class="muted" style="text-align:center;padding:18px">暂无流水</td></tr>';

    box.innerHTML =
      '<div class="acct-grid">' +
        '<div style="display:flex;flex-direction:column;gap:14px">' +
          '<div class="balance-hero">' +
            '<div class="tiny muted">当前可用余额</div>' +
            '<div class="num">' + money(me.balanceCents) + '</div>' +
            '<div class="balance-stats">' +
              '<div>累计充值<b>' + money(me.totalRechargeCents) + '</b></div>' +
              '<div>累计消费<b>' + money(me.totalConsumedCents) + '</b></div>' +
              '<div>作品数量<b>' + (me.worksCount || 0) + ' 个</b></div>' +
            '</div>' +
          '</div>' +
          '<div class="card card-pad" style="display:flex;flex-direction:column;gap:11px">' +
            '<div class="h1" style="font-size:14px">充值套餐</div>' +
            '<div class="pkg-grid">' + pkgHtml + '</div>' +
            '<div class="row"><input class="input" id="redeemInput" style="flex:1;min-width:170px" placeholder="有充值卡密？粘贴卡密直接到账"><button type="button" class="btn ghost" data-act="redeem">兑换到账</button></div>' +
          '</div>' +
          payHtml +
        '</div>' +
        '<div style="display:flex;flex-direction:column;gap:14px">' +
          '<div class="card card-pad" style="display:flex;flex-direction:column;gap:10px">' +
            '<div class="h1" style="font-size:14px">我的充值订单</div>' +
            '<div id="orderList" style="display:flex;flex-direction:column;gap:9px">' + orderHtml + '</div>' +
          '</div>' +
          '<div class="card card-pad" style="display:flex;flex-direction:column;gap:10px">' +
            '<div class="row"><div class="h1" style="font-size:14px">账单明细</div><span class="sp"></span><button type="button" class="btn ghost sm" data-act="ledger-refresh">刷新</button></div>' +
            '<div style="overflow-x:auto"><table class="table"><thead><tr><th>时间</th><th>类型</th><th class="num">金额</th><th class="num">余额</th><th>说明</th></tr></thead>' +
            '<tbody id="ledgerBody">' + ledgerHtml + '</tbody></table></div>' +
          '</div>' +
        '</div>' +
      '</div>';
  }

  async function buyPackage(pkgId) {
    try {
      var order = await api("/recharge/orders", { method: "POST", body: { packageId: pkgId } });
      openPayModal(order);
    } catch (e) { toast(e.message || "下单失败", true); }
  }

  function openPayModal(order) {
    var info = S.account.info || {};
    var root = $("#modalRoot");
    root.innerHTML =
      '<div class="mask" data-mask><div class="modal">' +
        '<div class="row"><h3>订单支付</h3><span class="sp"></span><button type="button" class="x" data-close>×</button></div>' +
        '<div class="card-pad" style="background:rgba(4,16,31,.45);border:1px solid var(--line);border-radius:10px;display:flex;flex-direction:column;gap:5px">' +
          '<div class="row"><span class="muted tiny">应付金额</span><span class="sp"></span><b style="font-size:20px">' + money(order.amountCents) + '</b></div>' +
          (order.bonusCents ? '<div class="row"><span class="muted tiny">赠送金额</span><span class="sp"></span><span style="color:#fbbf24">+' + money(order.bonusCents) + '</span></div>' : "") +
          '<div class="row"><span class="muted tiny">到账合计</span><span class="sp"></span><b style="color:#6ee7b7">' + money(order.totalCents) + '</b></div>' +
          '<div class="row"><span class="muted tiny">订单号</span><span class="sp"></span><code style="font-size:11.5px">' + esc(order.id) + '</code></div>' +
        '</div>' +
        '<div class="tiny muted" style="white-space:pre-wrap">' + esc(info.rechargeInfo || "") + '</div>' +
        (info.paymentAccounts ? '<div class="card-pad" style="background:rgba(4,16,31,.45);border:1px solid var(--line);border-radius:8px;white-space:pre-wrap;font-size:12.5px">' + esc(info.paymentAccounts) + '</div>' : "") +
        qrGalleryHtml(info) +
        '<div class="field"><label>转账备注 / 凭证号 <span class="hint">例如：微信昵称或转账单号后 4 位，便于运营核对</span></label>' +
        '<input class="input" id="payMemo" placeholder="填写转账备注后点下方按钮"></div>' +
        '<div class="row"><button type="button" class="btn ghost sm" data-cancel-order="' + esc(order.id) + '">取消订单</button><span class="sp"></span>' +
        '<button type="button" class="btn" id="paySubmit">我已完成转账</button></div>' +
        '<div class="tiny muted">提交后由平台运营核对到账，确认后余额自动入账（页面可随时刷新查看）。</div>' +
      '</div></div>';
    var sub = $("#paySubmit");
    sub.addEventListener("click", async function () {
      sub.disabled = true; sub.textContent = "提交中…";
      try {
        await api("/recharge/orders/" + encodeURIComponent(order.id) + "/submit", { method: "POST", body: { memo: ($("#payMemo").value || "").trim() } });
        closeModal();
        toast("已提交凭证，等待运营确认到账");
        await loadAccount();
      } catch (e) {
        sub.disabled = false; sub.textContent = "我已完成转账";
        toast(e.message || "提交失败", true);
      }
    });
  }
  function closeModal() { $("#modalRoot").innerHTML = ""; }

  async function submitOrder(orderId) {
    var memoEl = document.querySelector('[data-memo="' + orderId + '"]');
    var memo = memoEl ? (memoEl.value || "").trim() : "";
    try {
      await api("/recharge/orders/" + encodeURIComponent(orderId) + "/submit", { method: "POST", body: { memo: memo } });
      toast("已提交，等待运营确认到账");
      await loadAccount();
    } catch (e) { toast(e.message || "提交失败", true); }
  }
  async function cancelOrder(orderId, fromModal) {
    try {
      await api("/recharge/orders/" + encodeURIComponent(orderId) + "/cancel", { method: "POST" });
      if (fromModal) closeModal();
      toast("订单已取消");
      await loadAccount();
    } catch (e) { toast(e.message || "取消失败", true); }
  }
  async function redeemCode() {
    var el = $("#redeemInput");
    var code = el ? (el.value || "").trim() : "";
    if (!code) { toast("请输入充值卡密", true); return; }
    try {
      var res = await api("/recharge/redeem", { method: "POST", body: { code: code } });
      toast("兑换成功，到账 " + money(res.amountCents));
      await loadAccount();
    } catch (e) { toast(e.message || "兑换失败", true); }
  }

  /* ---------------- 事件绑定（一次性委托） ---------------- */
  var studioBound = false;
  function bindStudioOnce() {
    if (studioBound) return;
    // 模型点击在 view 级委托处理；这里仅占位
    studioBound = true;
  }

  var viewEl = $("#view");

  viewEl.addEventListener("click", function (ev) {
    var t = ev.target;
    var authBtn = t.closest ? t.closest("[data-auth]") : null;
    if (authBtn) { renderAuth(authBtn.getAttribute("data-auth")); return; }

    var modelBtn = t.closest ? t.closest("[data-model]") : null;
    if (modelBtn) {
      var m = modelBtn.getAttribute("data-module");
      selectModel(m, modelBtn.getAttribute("data-model"));
      renderModelList(m);
      renderEditor(m);
      return;
    }
    var rmBtn = t.closest ? t.closest("[data-rm]") : null;
    if (rmBtn) {
      var parts = rmBtn.getAttribute("data-rm").split(":");
      var mod = parts[0], key = parts[1], aid = parts[2];
      var arr = (S.assets[mod] || {})[key] || [];
      S.assets[mod][key] = arr.filter(function (a) { return a.id !== aid; });
      renderEditor(mod);
      scheduleQuote(mod);
      return;
    }
    var genBtn = t.closest ? t.closest("[data-gen]") : null;
    if (genBtn) { doGenerate(genBtn.getAttribute("data-gen")); return; }

    var stitchBtn = t.closest ? t.closest("[data-stitch]") : null;
    if (stitchBtn) { doStitch(stitchBtn.getAttribute("data-stitch")); return; }

    var delBtn = t.closest ? t.closest("[data-del]") : null;
    if (delBtn) { deleteWork(delBtn.getAttribute("data-del"), delBtn.getAttribute("data-from")); return; }

    var wf = t.closest ? t.closest("[data-wf]") : null;
    if (wf) {
      S.works.module = wf.getAttribute("data-wf") || "";
      $$("#workFilters button").forEach(function (b) { b.classList.toggle("on", b === wf); });
      loadWorks();
      return;
    }
    var buy = t.closest ? t.closest("[data-buy]") : null;
    if (buy) { buyPackage(buy.getAttribute("data-buy")); return; }
    var subBtn = t.closest ? t.closest("[data-submit-order]") : null;
    if (subBtn) { submitOrder(subBtn.getAttribute("data-submit-order")); return; }
    var cancelBtn = t.closest ? t.closest("[data-cancel-order]") : null;
    if (cancelBtn) {
      var inModal = !!(cancelBtn.closest && cancelBtn.closest(".modal"));
      cancelOrder(cancelBtn.getAttribute("data-cancel-order"), inModal);
      return;
    }
    if (t.closest && t.closest("[data-close]")) { closeModal(); return; }

    var actEl = t.closest ? t.closest("[data-act]") : null;
    if (actEl) {
      var act = actEl.getAttribute("data-act");
      if (act === "go-account") { if (S.me) { ev.preventDefault(); go("account"); } return; }
      if (act === "refresh-works") { loadWorks(); return; }
      if (act === "reload-models") { var mm = actEl.getAttribute("data-module"); delete S.models[mm]; loadStudioModels(mm); return; }
      if (act === "redeem") { redeemCode(); return; }
      if (act === "ledger-refresh") { loadAccount(); return; }
      return;
    }
    var navEl = t.closest ? t.closest("[data-nav]") : null;
    if (navEl && S.me) {
      ev.preventDefault();
      go(navEl.getAttribute("data-nav"));
    }
  });

  viewEl.addEventListener("input", function (ev) {
    var el = ev.target;
    var p = el.getAttribute && el.getAttribute("data-p");
    if (p) {
      var mod = p.split(":")[0], key = p.split(":")[1];
      if (el.tagName === "SELECT") return; // change 处理
      S.params[mod][key] = el.value;
      scheduleQuote(mod);
      return;
    }
    var x = el.getAttribute && el.getAttribute("data-x");
    if (x && el.tagName !== "SELECT") {
      var xm = x.split(":")[0], xk = x.split(":")[1];
      S.extra[xm] = S.extra[xm] || {};
      S.extra[xm][xk] = el.value;
      scheduleQuote(xm);
    }
  });

  viewEl.addEventListener("change", async function (ev) {
    var el = ev.target;
    var p = el.getAttribute && el.getAttribute("data-p");
    if (p && el.tagName === "SELECT") {
      var mod = p.split(":")[0], key = p.split(":")[1];
      var model = currentModel(mod);
      var schema = (model && model.schema) || [];
      var def = null;
      for (var i = 0; i < schema.length; i++) if (schema[i].key === key) def = schema[i];
      var typed = el.value;
      if (def && def.options) {
        for (var j = 0; j < def.options.length; j++) {
          if (String(def.options[j].value) === String(el.value)) { typed = def.options[j].value; break; }
        }
      }
      S.params[mod][key] = typed;
      scheduleQuote(mod);
      return;
    }
    var x = el.getAttribute && el.getAttribute("data-x");
    if (x && el.tagName === "SELECT") {
      var xm = x.split(":")[0], xk = x.split(":")[1];
      S.extra[xm] = S.extra[xm] || {};
      S.extra[xm][xk] = xk === "segments" ? parseInt(el.value, 10) : el.value;
      scheduleQuote(xm);
      return;
    }
    var up = el.getAttribute && el.getAttribute("data-up");
    if (up && el.files && el.files.length) {
      var parts = up.split(":");
      var module = parts[0], key = parts[1];
      var model = currentModel(module);
      var pdef = null;
      ((model && model.schema) || []).forEach(function (sp) { if (sp.key === key) pdef = sp; });
      if (!pdef) return;
      var kind = refKind(pdef.type);
      var maxSize = pdef.maxSize || (pdef.multiple === false ? 1 : 9);
      var cur = (S.assets[module][key] = S.assets[module][key] || []);
      var files = Array.prototype.slice.call(el.files);
      if (cur.length + files.length > maxSize) {
        toast((pdef.label || key) + " 最多上传 " + maxSize + " 个", true);
        el.value = "";
        return;
      }
      var statusEl = document.querySelector('[data-up-status="' + up + '"]');
      for (var k = 0; k < files.length; k++) {
        if (statusEl) statusEl.textContent = "上传中 " + (k + 1) + "/" + files.length + "…";
        try {
          var asset = await uploadFile(kind, files[k]);
          cur.push(asset);
        } catch (e) {
          toast((files[k].name || "文件") + "：" + (e.message || "上传失败"), true);
        }
      }
      el.value = "";
      if (statusEl) statusEl.textContent = "";
      renderEditor(module);
      scheduleQuote(module);
    }
  });

  $("#modalRoot").addEventListener("click", function (ev) {
    if (ev.target && ev.target.hasAttribute && ev.target.hasAttribute("data-mask")) { closeModal(); return; }
    var t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest("[data-close]")) { closeModal(); return; }
    var cancelBtn = t.closest("[data-cancel-order]");
    if (cancelBtn) { cancelOrder(cancelBtn.getAttribute("data-cancel-order"), true); return; }
  });

  // 顶栏
  $$("#tabs [data-nav]").forEach(function (b) {
    b.addEventListener("click", function () { go(b.getAttribute("data-nav")); });
  });
  $("#logoutBtn").addEventListener("click", async function () {
    try { await api("/logout", { method: "POST" }); } catch (e) { /* ignore */ }
    clearSession();
    S.view = "video";
    renderAuth("login");
  });

  /* ---------------- 启动 ---------------- */
  async function tryDeviceAuth() {
    try {
      var body = { machineCode: machineCode() };
      var res = await api("/device-auth", { method: "POST", body: body });
      if (res && res.token && res.user) {
        setSession(res.token, res.user);
        return true;
      }
    } catch (e) { /* 本机未激活 → 显示激活/登录页 */ }
    return false;
  }

  async function boot() {
    try {
      S.config = await api("/config");
    } catch (e) { /* 用默认配置 */ }
    document.title = (S.config.platformName || "AI 创作平台");
    if (S.token) {
      try {
        S.me = await api("/me");
        if (GATE) { location.replace(nextAfterGate()); return; }
        var hash = (location.hash || "").replace(/^#/, "");
        S.view = ["works", "account"].concat(MODULE_ORDER).indexOf(hash) >= 0 ? hash : "video";
        renderHeader();
        renderView();
        return;
      } catch (e) {
        clearSession();
      }
    }
    // 本机已激活过：机器码直接换会话（不再显示登录页）
    if (await tryDeviceAuth()) {
      if (GATE) { location.replace(nextAfterGate()); return; }
      S.view = "video";
      renderHeader();
      renderView();
      return;
    }
    renderAuth(GATE ? "activate" : "login");
  }

  /* 供 portal-modules.js（四大模块专用工作台）复用的状态与工具 */
  window.__Portal = {
    S: S, MODULE_META: MODULE_META, MODULE_ORDER: MODULE_ORDER,
    api: api, uploadFile: uploadFile, toast: toast, esc: esc, money: money, fmtTime: fmtTime, tokenQuery: tokenQuery,
    currentModel: currentModel, defaultParams: defaultParams, selectModel: selectModel, segOf: segOf,
    buildParams: buildParams, scheduleQuote: scheduleQuote, runQuote: runQuote,
    watchWork: watchWork, replaceWork: replaceWork, refreshMe: refreshMe, go: go, renderHeader: renderHeader,
    statusBadge: statusBadge, fileUrl: fileUrl, workCardHtml: workCardHtml
  };

  boot();
})();
