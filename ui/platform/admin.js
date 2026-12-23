/* 创作平台 · 运营后台 v2（概览 / 激活码 / 用户与余额 / 充值订单 / 充值与卡密 / 价目表 / 上游账户 / 收款与门户） */
(function () {
  "use strict";
  var ADMIN_API = "/api/platform/admin";
  var TOKEN_KEY = "platform_admin_token_v1";
  var A = {
    token: "", section: "overview", data: {}, free: false,
    counts: { codes: 0, pendingOrders: 0 },
    codeSel: {}, codeFilter: "all", codeQuery: "", codePlan: "all",
    alsFilter: "all", alsQuery: "", alsPlan: "all", alsFocusSearch: false,
    userQuery: "", orderFilter: "all", billingTab: "packages",
    focusSearch: false
  };
  try { A.token = localStorage.getItem(TOKEN_KEY) || ""; } catch (e) { /* ignore */ }
  /* 免密链接：……/admin.html#token=<令牌>。hash 不会发到服务器；读到后立即存本地并抹掉地址栏，下次直接进 */
  try {
    var hm = /[#&]token=([A-Za-z0-9_\-]{20,})/.exec(window.location.hash || "");
    if (hm) {
      A.token = hm[1];
      try { localStorage.setItem(TOKEN_KEY, A.token); } catch (e2) { /* ignore */ }
      try { history.replaceState(null, "", window.location.pathname + window.location.search); } catch (e3) { window.location.hash = ""; }
    }
  } catch (e) { /* ignore */ }

  function $(s, r) { return (r || document).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function esc(v) {
    return String(v === null || v === undefined ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function money(c) {
    var n = Number(c || 0) / 100;
    return "¥" + n.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function fmtInt(n) { return Number(n || 0).toLocaleString("zh-CN"); }
  function yuanToCents(v) { var n = parseFloat(v); return isNaN(n) ? 0 : Math.round(n * 100); }
  function fmtTime(iso) {
    if (!iso) return "";
    var d = new Date(iso); if (isNaN(d.getTime())) return iso;
    function p(n) { return n < 10 ? "0" + n : "" + n; }
    return (d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  }

  var toastTimer = null;
  function toast(msg, err) {
    var el = $("#toast"); if (!el) return;
    var m = $("#toastMsg"); if (m) m.textContent = msg;
    el.className = "toast show" + (err ? " err" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.className = "toast" + (err ? " err" : ""); }, err ? 4200 : 2400);
  }

  /* ---------- icons ---------- */
  var IC = {
    grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
    key: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M16 4l3 3M18.5 6.5L21 9"/></svg>',
    shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3l8 3v6c0 5-3.4 8.3-8 9.5C7.4 20.3 4 17 4 12V6z"/><path d="M9 12l2 2 4-4"/></svg>',
    users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.7-3.6 3.2-5.5 6.5-5.5s5.8 1.9 6.5 5.5"/><path d="M16 5.2a3.5 3.5 0 010 6.6M18 14.8c2 .7 3.3 2.5 3.7 5.2"/></svg>',
    receipt: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6"/></svg>',
    box: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3.5 8L12 3.5 20.5 8v8L12 20.5 3.5 16z"/><path d="M3.5 8L12 12.5 20.5 8M12 12.5v8"/></svg>',
    tag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 12.5V4.5a1.5 1.5 0 011.5-1.5h8L21 11.5 12.5 20 3 12.5z"/><circle cx="8" cy="8" r="1.3" fill="currentColor" stroke="none"/></svg>',
    cloud: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M7 18a4.5 4.5 0 01-.6-8.96A6 6 0 0118 9.5a4.25 4.25 0 01-.5 8.5H7z"/></svg>',
    settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 00.34 1.87l.06.06-2.83 2.83-.06-.06a1.7 1.7 0 00-1.87-.34 1.7 1.7 0 00-1.03 1.56V21h-4v-.08A1.7 1.7 0 009 19.36a1.7 1.7 0 00-1.87.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 004.64 15a1.7 1.7 0 00-1.56-1.03H3v-4h.08A1.7 1.7 0 004.64 9a1.7 1.7 0 00-.34-1.87l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 009 4.64a1.7 1.7 0 001.03-1.56V3h4v.08A1.7 1.7 0 0015 4.64a1.7 1.7 0 001.87-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0019.36 9a1.7 1.7 0 001.56 1.03H21v4h-.08A1.7 1.7 0 0019.4 15z"/></svg>',
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" width="13" height="13"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 00-2-2H6a2 2 0 00-2 2v8a2 2 0 002 2h2"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="13" height="13"><path d="M12 5v14M5 12h14"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" width="13" height="13"><path d="M20 11a8 8 0 10-2.3 5.7"/><path d="M20 4v7h-7"/></svg>',
    alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" width="16" height="16"><path d="M12 3l9.5 17h-19z"/><path d="M12 9v5M12 17.2v.1"/></svg>'
  };

  /* ---------- 四档版本（内部码与发行方后台一致） ---------- */
  var PLAN_META = {
    basic: { label: "试用版", desc: "功能体验，适合短期试用" },
    standard: { label: "基础版", desc: "日常获客与内容创作" },
    pro: { label: "升级版", desc: "进阶功能，更高使用额度" },
    ultimate: { label: "旗舰版", desc: "全部功能，最高版本权益" }
  };
  function planLabel(code) { return (PLAN_META[code] && PLAN_META[code].label) || code || ""; }
  function planBadge(p) {
    var m = PLAN_META[p];
    if (!m) return '<span class="badge b-disabled"><span class="d"></span>' + esc(p || "—") + '</span>';
    return '<span class="badge b-plan-' + p + '"><span class="d"></span>' + m.label + '</span>';
  }
  function statusBadge(s) {
    if (s === "unused") return '<span class="badge b-unused"><span class="d"></span>未使用</span>';
    if (s === "used") return '<span class="badge b-used"><span class="d"></span>已激活</span>';
    return '<span class="badge b-disabled"><span class="d"></span>已停用</span>';
  }
  function alsStatusBadge(s) {
    if (s === "unused") return '<span class="badge b-unused"><span class="d"></span>未使用</span>';
    if (s === "active") return '<span class="badge b-used"><span class="d"></span>已激活</span>';
    if (s === "expired") return '<span class="badge b-disabled"><span class="d"></span>已过期</span>';
    if (s === "revoked") return '<span class="badge b-disabled"><span class="d"></span>已吊销</span>';
    if (s === "suspended") return '<span class="badge b-plan-basic"><span class="d"></span>已暂停</span>';
    return '<span class="badge b-disabled"><span class="d"></span>' + esc(s || "—") + '</span>';
  }
  function copyCode(code) {
    var done = function () { toast("已复制 " + code); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(code).then(done).catch(function () { prompt("复制", code); });
    else prompt("复制", code);
  }
  function copyMany(list) {
    var text = list.join("\n");
    var done = function () { toast("已复制 " + list.length + " 个激活码"); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done).catch(function () { prompt("复制激活码", text); });
    else prompt("复制激活码", text);
  }

  /* ---------- 本机免密登录：后端仅放行本机回环直连（或 ADMIN_FREE_LOGIN=1），失败则回退口令登录 ---------- */
  /* 本地后端刚启动时可能还没就绪：对网络错误/网关错误重试约 12 秒，避免直接掉到口令登录页 */
  async function autoLogin() {
    A.autoDenied = false;
    for (var i = 0; i < 12; i++) {
      try {
        var res = await fetch("/admin/api/auto-login", { method: "POST", headers: { "X-Admin-Auto": "1" } });
        if (res.ok) {
          var d = await res.json();
          if (!d || !d.token) return "";
          A.token = d.token; A.free = true;
          try { localStorage.setItem(TOKEN_KEY, A.token); } catch (e) { /* ignore */ }
          return A.token;
        }
        if (res.status === 403) { A.autoDenied = true; return ""; }
        if (res.status !== 502 && res.status !== 503 && res.status !== 504) return "";
      } catch (e) { /* 本地服务尚未就绪，稍后重试 */ }
      await new Promise(function (r) { setTimeout(r, 1000); });
    }
    return "";
  }

  async function rawFetch(url, opts, retried) {
    var res;
    try { res = await fetch(url, opts); } catch (e) { throw new Error("网络错误，请稍后重试"); }
    var data = null; try { data = await res.json(); } catch (e) { data = null; }
    if (res.status === 401 && url.indexOf("/admin/api/login") < 0) {
      if (!retried) {
        clearToken();
        var nt = await autoLogin();
        if (nt) {
          opts = opts || {};
          opts.headers = Object.assign({}, opts.headers, { "X-Admin-Token": nt });
          return rawFetch(url, opts, true);
        }
      }
      clearToken(); A.free = false; renderLogin("登录已过期，请重新登录");
      throw new Error("登录已过期");
    }
    if (!res.ok) throw new Error((data && (data.detail || data.message)) || ("请求失败 HTTP " + res.status));
    return data;
  }
  function adm(path, opts) {
    opts = opts || {};
    var init = { method: opts.method || "GET", headers: { "X-Admin-Token": A.token } };
    if (opts.body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(opts.body); }
    return rawFetch(ADMIN_API + path, init);
  }
  function clearToken() { A.token = ""; try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* ignore */ } }

  /* ---------------- 登录 ---------------- */
  function waitingCard(text) {
    return '<div class="adm-login"><div class="card" style="text-align:center;padding:30px 22px"><div class="tiny muted">' + esc(text) + '</div></div></div>';
  }
  function renderLogin(msg) {
    closeDrawerDom(); closeConfirm();
    $("#admRoot").innerHTML =
      '<div class="adm-login"><form class="card" id="admLoginForm">' +
        '<div class="brand"><span class="logo">运</span><div><div class="bt">创作平台</div><div class="bs">运营后台</div></div></div>' +
        '<div class="tiny muted">使用管理后台口令登录（与主系统管理后台同一口令）。</div>' +
        '<div class="field"><label for="admPw">管理口令</label><input class="input" id="admPw" type="password" placeholder="输入管理口令" autocomplete="current-password" required></div>' +
        (msg ? '<div class="work-err">' + esc(msg) + '</div>' : "") +
        '<button class="btn block" type="submit">登录</button>' +
        '<div class="foot"><a href="./index.html">← 返回客户门户</a></div>' +
      '</form></div>';
    $("#admLoginForm").addEventListener("submit", async function (ev) {
      ev.preventDefault();
      var pw = $("#admPw").value || "";
      try {
        var res = await rawFetch("/admin/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: pw }) });
        A.token = res.token;
        try { localStorage.setItem(TOKEN_KEY, A.token); } catch (e) { /* ignore */ }
        renderShell();
        loadSection();
      } catch (e) { toast(e.message || "登录失败", true); }
    });
  }

  /* ---------------- 外壳 ---------------- */
  var NAV = [
    { group: "工作台", items: [["overview", "概览", "grid"]] },
    { group: "客户运营", items: [["codes", "激活码", "key"], ["als", "ALS 授权码", "shield"], ["users", "用户与余额", "users"], ["orders", "充值订单", "receipt"]] },
    { group: "商品与计费", items: [["billing", "充值与卡密", "box"], ["prices", "价目表", "tag"]] },
    { group: "系统设置", items: [["upstream", "上游账户", "cloud"], ["settings", "收款与门户", "settings"]] }
  ];
  function navTitle(key) {
    for (var i = 0; i < NAV.length; i++) {
      for (var j = 0; j < NAV[i].items.length; j++) if (NAV[i].items[j][0] === key) return NAV[i].items[j][1];
    }
    return "";
  }
  function renderNav() {
    var nav = $("#nav"); if (!nav) return;
    nav.innerHTML = NAV.map(function (g) {
      return '<div class="group-title">' + esc(g.group) + '</div>' + g.items.map(function (it) {
        var badge = "";
        if (it[0] === "codes" && A.counts.codes) badge = '<span class="cnt">' + A.counts.codes + '</span>';
        if (it[0] === "orders" && A.counts.pendingOrders) badge = '<span class="cnt amber">' + A.counts.pendingOrders + '</span>';
        return '<button type="button" class="nav-item' + (A.section === it[0] ? " on" : "") + '" data-sec="' + it[0] + '" title="' + esc(it[1]) + '">' +
          IC[it[2]] + '<span class="nm">' + esc(it[1]) + '</span>' + badge + '</button>';
      }).join("");
    }).join("");
    var crumb = $("#crumb");
    if (crumb) crumb.innerHTML = '运营后台 <i>/</i> <b>' + esc(navTitle(A.section) || "概览") + '</b>';
  }
  function renderShell() {
    $("#admRoot").innerHTML =
      '<div class="app">' +
        '<aside class="sidebar">' +
          '<div class="brand"><div class="logo">运</div><div><div class="bt">创作平台</div><div class="bs">运营后台</div></div></div>' +
          '<nav class="nav" id="nav"></nav>' +
          '<div class="side-foot">' +
            '<div class="st"><span class="dot"></span> 平台服务运行正常</div>' +
            '<a class="lk" href="./index.html" target="_blank" rel="noopener">打开客户门户 <span>↗</span></a>' +
            (A.free ? "" : '<button type="button" class="lk" data-aa="logout" style="width:100%;text-align:left"><span>退出登录</span><span>⇥</span></button>') +
          '</div>' +
        '</aside>' +
        '<div class="main">' +
          '<header class="topbar">' +
            '<div class="crumb" id="crumb">运营后台 <i>/</i> <b>概览</b></div>' +
            '<div class="top-actions">' +
              '<button type="button" class="gsearch" id="gsearchBtn" title="搜索激活码（Ctrl/⌘ + K）">' +
                '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>' +
                '<span>搜索激活码、用户…</span><kbd>⌘K</kbd>' +
              '</button>' +
              '<a class="btn ghost sm" href="./index.html" target="_blank" rel="noopener">打开客户门户 ↗</a>' +
              '<div class="avatar" title="' + (A.free ? "本机免密登录" : "管理员") + '">运</div>' +
            '</div>' +
          '</header>' +
          '<main class="view" id="view"></main>' +
        '</div>' +
      '</div>';
    renderNav();
  }
  function loadSection() {
    renderNav();
    var view = $("#view"); if (!view) return;
    view.innerHTML = '<div class="empty">加载中…</div>';
    var fn = {
      overview: loadOverview, codes: loadCodes, als: loadAls, users: loadUsers, orders: loadOrders,
      billing: loadBilling, prices: loadPrices, upstream: loadUpstream, settings: loadSettings
    }[A.section];
    window.scrollTo(0, 0);
    if (!fn) return;
    try {
      Promise.resolve(fn()).catch(function (e) {
        var msg = (e && e.message) || "加载失败";
        if (msg !== "登录已过期") { toast(msg, true); view.innerHTML = '<div class="empty">' + esc(msg) + '</div>'; }
      });
    } catch (e) {
      toast((e && e.message) || "加载失败", true);
    }
  }

  /* ---------------- 通用抽屉 ---------------- */
  var drawerCfg = null;
  function closeDrawerDom() { var el = $("#drawerMask"); if (el) el.remove(); drawerCfg = null; }
  function openDrawer(cfg) {
    closeDrawerDom();
    drawerCfg = cfg;
    var wrap = document.createElement("div");
    wrap.className = "mask"; wrap.id = "drawerMask";
    wrap.innerHTML =
      '<div class="drawer" role="dialog" aria-modal="true">' +
        '<div class="drawer-head"><div><h3>' + esc(cfg.title) + '</h3>' + (cfg.sub ? '<p>' + esc(cfg.sub) + '</p>' : "") + '</div>' +
          '<button type="button" class="x-btn" data-x="drawer" aria-label="关闭">✕</button></div>' +
        '<div class="drawer-body">' + (cfg.html || "") + '</div>' +
        '<div class="drawer-foot"><button type="button" class="btn ghost" data-x="drawer-cancel">取消</button>' +
          '<button type="button" class="btn" id="drawerSave">' + esc(cfg.saveText || "保存") + '</button></div>' +
      '</div>';
    $("#overlayRoot").appendChild(wrap);
    wrap.addEventListener("click", function (e) {
      if (e.target === wrap || e.target.closest("[data-x]")) closeDrawerDom();
    });
    $("#drawerSave", wrap).onclick = async function () {
      var btnEl = $("#drawerSave", wrap); if (btnEl.disabled) return;
      btnEl.disabled = true;
      try {
        var keep = await cfg.onSave();
        if (keep !== true) closeDrawerDom();
      } catch (e) { toast((e && e.message) || "操作失败", true); }
      finally { var b = $("#drawerSave", wrap); if (b) b.disabled = false; }
    };
    if (cfg.bind) cfg.bind(wrap);
  }
  function fieldHtml(f) {
    var id = f.id, ctrl;
    if (f.type === "select") {
      ctrl = '<select class="input" id="' + id + '"' + (f.disabled ? " disabled" : "") + '>' +
        (f.options || []).map(function (o) {
          return '<option value="' + esc(o[0]) + '"' + (String(f.value) === String(o[0]) ? " selected" : "") + '>' + esc(o[1]) + '</option>';
        }).join("") + '</select>';
    } else if (f.type === "textarea") {
      ctrl = '<textarea class="input" id="' + id + '"' + (f.placeholder ? ' placeholder="' + esc(f.placeholder) + '"' : "") + '>' + esc(f.value === undefined ? "" : f.value) + '</textarea>';
    } else {
      ctrl = '<input class="input" id="' + id + '" type="' + (f.type || "text") + '"' +
        (f.value !== undefined && f.value !== null ? ' value="' + esc(f.value) + '"' : "") +
        (f.placeholder ? ' placeholder="' + esc(f.placeholder) + '"' : "") +
        (f.min !== undefined ? ' min="' + f.min + '"' : "") +
        (f.max !== undefined ? ' max="' + f.max + '"' : "") +
        (f.step !== undefined ? ' step="' + f.step + '"' : "") +
        (f.maxlength ? ' maxlength="' + f.maxlength + '"' : "") +
        (f.disabled ? " disabled" : "") +
        (f.autocomplete === "off" ? ' autocomplete="off"' : "") + '>';
    }
    return '<div class="field"><label for="' + id + '">' + esc(f.label) + '</label>' + ctrl + (f.hint ? '<span class="hint">' + esc(f.hint) + '</span>' : "") + '</div>';
  }

  /* ---------------- 通用确认弹窗 ---------------- */
  var confirmCfg = null;
  function closeConfirm() { var el = $("#confirmMask"); if (el) el.remove(); confirmCfg = null; }
  function openConfirm(cfg) {
    closeConfirm();
    confirmCfg = cfg;
    var el = document.createElement("div");
    el.className = "mask center"; el.id = "confirmMask";
    el.innerHTML =
      '<div class="confirm" role="alertdialog" aria-modal="true">' +
        '<div class="confirm-head"><div class="warn-ic">' + IC.alert + '</div>' +
          '<div><h3>' + esc(cfg.title) + '</h3><p>' + esc(cfg.desc || "") + '</p></div></div>' +
        (cfg.codes && cfg.codes.length ? '<div class="confirm-codes">' + cfg.codes.slice(0, 8).map(function (c) { return '<span class="code-chip">' + esc(c) + '</span>'; }).join("") +
          (cfg.codes.length > 8 ? '<span class="code-chip more">+' + (cfg.codes.length - 8) + '</span>' : "") + '</div>' : "") +
        (cfg.hint ? '<span class="hint">' + esc(cfg.hint) + '</span>' : "") +
        '<div class="confirm-foot"><button type="button" class="btn ghost" id="confirmCancel">取消</button>' +
          '<button type="button" class="btn ' + (cfg.danger ? "danger-solid" : "") + '" id="confirmOk">' + esc(cfg.okText || "确认") + '</button></div>' +
      '</div>';
    $("#overlayRoot").appendChild(el);
    el.addEventListener("click", function (e) { if (e.target === el) closeConfirm(); });
    $("#confirmCancel", el).onclick = closeConfirm;
    $("#confirmOk", el).onclick = async function () {
      var okBtn = $("#confirmOk", el); if (okBtn.disabled) return;
      okBtn.disabled = true;
      try { await cfg.onOk(); closeConfirm(); }
      catch (e) { toast((e && e.message) || "操作失败", true); okBtn.disabled = false; }
    };
  }

  /* ======================= 概览 ======================= */
  async function loadOverview() {
    var o = await adm("/overview");
    var codes = [];
    try { codes = await adm("/codes"); } catch (e) { codes = []; }
    A.data.codes = codes;
    A.counts.codes = codes.length;
    A.counts.pendingOrders = o.pendingOrders || 0;
    renderNav();

    var bal = o.upstreamBalance || {};
    var profit = Number(o.grossProfitCents || 0);
    var profitColor = profit < 0 ? "#ff8f8f" : "#7fe3b4";
    var marginTxt = o.totalConsumedCents > 0 ? ("毛利率 " + (profit / o.totalConsumedCents * 100).toFixed(1) + "%") : "暂无消费记录";

    var banners = "";
    if (o.pendingOrders > 0) {
      banners += '<div class="banner warn"><span class="ic">' + IC.alert + '</span><span>有 <b>' + o.pendingOrders + ' 笔</b>充值订单等待确认到账' +
        (o.pendingAmountCents ? '，涉及金额 <b>' + money(o.pendingAmountCents) + '</b>' : "") +
        '；确认后将自动为客户入账余额。</span><button type="button" class="btn ghost sm" data-go="orders">去处理 →</button></div>';
    }
    if (o.lowBalance) {
      banners += '<div class="banner warn"><span class="ic">' + IC.alert + '</span><span>上游平台积分余额偏低：当前 <b>' + Math.round(bal.points || 0) + ' 积分</b>，低于预警阈值 ' +
        fmtInt(o.lowBalancePoints) + ' 积分，请尽快充值。</span><button type="button" class="btn ghost sm" data-go="upstream">去处理 →</button></div>';
    }
    if ((o.succeededWorks || 0) > (o.costedWorks || 0)) {
      banners += '<div class="banner info"><span class="ic">' + IC.alert + '</span><span>有 <b>' + ((o.succeededWorks || 0) - (o.costedWorks || 0)) + ' 个</b>成功作品无上游扣分记录，成本按 0 计。</span>' +
        '<button type="button" class="btn ghost sm" data-go="upstream">查看上游 →</button></div>';
    }

    /* 待处理事项 */
    var todos = [];
    if (o.pendingOrders > 0) {
      todos.push('<div class="todo"><div class="ti" style="background:var(--amber-soft);color:var(--amber)">' + IC.receipt + '</div>' +
        '<div><div class="t1">充值订单待确认</div><div class="t2">有 ' + o.pendingOrders + ' 笔订单等待确认到账' + (o.pendingAmountCents ? ' · 涉及 ' + money(o.pendingAmountCents) : "") + '</div></div>' +
        '<button type="button" class="btn ghost sm" data-go="orders">去确认</button></div>');
    } else {
      todos.push('<div class="todo"><div class="ti" style="background:var(--green-soft);color:var(--green)">' + IC.receipt + '</div>' +
        '<div><div class="t1">充值订单</div><div class="t2">暂无待确认订单</div></div><span class="ok-tag">已处理</span></div>');
    }
    todos.push('<div class="todo"><div class="ti" style="background:' + (o.unusedActivationCodes ? "var(--accent-soft)" : "rgba(143,169,201,.1)") + ';color:' + (o.unusedActivationCodes ? "var(--accent-2)" : "var(--ink-3)") + '">' + IC.key + '</div>' +
      '<div><div class="t1">未使用激活码 ' + fmtInt(o.unusedActivationCodes) + ' 个</div><div class="t2">' + (o.unusedActivationCodes ? "可发给新客户激活使用" : "暂无，需要时可生成") + '</div></div>' +
      '<button type="button" class="btn ghost sm" data-go="codes">查看激活码</button></div>');
    todos.push('<div class="todo"><div class="ti" style="background:' + (o.unusedRedeemCodes ? "var(--violet-soft)" : "rgba(143,169,201,.1)") + ';color:' + (o.unusedRedeemCodes ? "var(--violet)" : "var(--ink-3)") + '">' + IC.box + '</div>' +
      '<div><div class="t1">未使用卡密 ' + fmtInt(o.unusedRedeemCodes) + ' 张</div><div class="t2">' + (o.unusedRedeemCodes ? "可在「充值与卡密」发放" : "当前没有未使用卡密") + '</div></div>' +
      '<button type="button" class="btn ghost sm" data-go="billing" data-tab="redeem">查看卡密</button></div>');
    if (bal.ok) {
      todos.push('<div class="todo"><div class="ti" style="background:' + (o.lowBalance ? "var(--red-soft)" : "var(--green-soft)") + ';color:' + (o.lowBalance ? "#ff9d9d" : "var(--green)") + '">' + IC.cloud + '</div>' +
        '<div><div class="t1">上游积分余额 ' + fmtInt(Math.round(bal.points || 0)) + ' 积分</div><div class="t2">预警阈值 ' + fmtInt(o.lowBalancePoints) + ' 积分，当前' + (o.lowBalance ? "低于阈值，请尽快充值" : "充足") + '</div></div>' +
        '<button type="button" class="btn ghost sm" data-go="upstream">查看上游</button></div>');
    } else {
      todos.push('<div class="todo"><div class="ti" style="background:var(--amber-soft);color:var(--amber)">' + IC.cloud + '</div>' +
        '<div><div class="t1">上游积分余额未获取</div><div class="t2">' + (bal.code === "wrong_token" ? "令牌格式不对（存的是 API Key）" : (bal.error ? "余额查询失败" : "尚未查询")) + '</div></div>' +
        '<button type="button" class="btn ghost sm" data-go="upstream">去配置</button></div>');
    }
    var needCount = (o.pendingOrders || 0) + (o.lowBalance ? 1 : 0);
    var todoBadge = needCount
      ? '<span class="badge b-warn"><span class="d"></span>' + needCount + ' 项待处理</span>'
      : '<span class="badge b-unused"><span class="d"></span>运行正常</span>';

    /* 收入构成 */
    var totalIn = Number(o.totalRechargedCents || 0);
    var orderIn = Number(o.rechargeOrderCents || 0);
    var redeemIn = Number(o.rechargeRedeemCents || 0);
    if (orderIn + redeemIn <= 0 && totalIn > 0) orderIn = totalIn; // 旧后端兜底
    var barsHtml;
    if (totalIn > 0) {
      var pct = function (v) { return Math.max(0, Math.min(100, Math.round(v / totalIn * 1000) / 10)); };
      var po = pct(orderIn), pr = pct(redeemIn);
      barsHtml = '<div class="bars">' +
        '<div class="bar-row"><div class="bl"><span>充值订单（在线下单）</span><span>' + money(orderIn) + ' · ' + po + '%</span></div><div class="bar-track"><div class="bar-fill" style="width:' + po + '%"></div></div></div>' +
        '<div class="bar-row"><div class="bl"><span>充值卡密（线下兑换）</span><span>' + money(redeemIn) + ' · ' + pr + '%</span></div><div class="bar-track"><div class="bar-fill v" style="width:' + pr + '%"></div></div></div>' +
        '<div class="bar-row"><div class="bl"><span>累计消费（客户消耗）</span><span>' + money(o.totalConsumedCents) + '</span></div><div class="bar-track"><div class="bar-fill g" style="width:' + (totalIn > 0 ? Math.min(100, Math.round(Number(o.totalConsumedCents || 0) / totalIn * 1000) / 10) : 0) + '%"></div></div></div>' +
        '</div>';
    } else {
      barsHtml = '<div class="empty" style="padding:26px 0">暂无充值记录</div>';
    }

    /* 最近激活码 */
    var recent = codes.slice(0, 4);
    var recentHtml = recent.length ? recent.map(function (c) {
      return '<tr>' +
        '<td><span class="code">' + esc(c.code) + '</span></td>' +
        '<td>' + planBadge(c.plan) + '</td>' +
        '<td>' + statusBadge(c.status) + '</td>' +
        '<td>' + (c.note ? esc(c.note) : '<span class="muted">—</span>') + '</td>' +
        '<td>' + (c.userName ? esc(c.userName) : '<span class="muted">—</span>') + '</td>' +
        '<td class="muted">' + esc(fmtTime(c.createdAt)) + '</td>' +
      '</tr>';
    }).join("") : '<tr><td colspan="6"><div class="empty">还没有激活码，去「激活码」页生成第一批</div></td></tr>';

    $("#view").innerHTML =
      '<div class="page-head">' +
        '<div><h1>概览</h1><div class="desc">平台经营数据与待办事项。</div></div>' +
        '<div class="actions"><button type="button" class="btn ghost sm" data-aa="reload">' + IC.refresh + ' 刷新</button></div>' +
      '</div>' +
      banners +
      '<div class="kpi-grid">' +
        '<div class="kpi"><div class="lab"><span class="ic">¥</span>累计充值</div>' +
          '<div class="val">' + money(o.totalRechargedCents) + '</div>' +
          '<div class="foot"><span>充值订单 + 卡密合计到账</span></div></div>' +
        '<div class="kpi"><div class="lab"><span class="ic">◈</span>用户余额合计</div>' +
          '<div class="val">' + money(o.totalBalanceCents) + '</div>' +
          '<div class="foot"><span>共 ' + fmtInt(o.users) + ' 个注册账号，' + fmtInt(o.activeUsers) + ' 个启用</span></div></div>' +
        '<div class="kpi"><div class="lab"><span class="ic">▤</span>累计消费（净）</div>' +
          '<div class="val">' + money(o.totalConsumedCents) + '</div>' +
          '<div class="foot"><span>作品 ' + fmtInt(o.works) + ' 个 · 上游成本 ' + money(o.upstreamCostCents) + '</span></div></div>' +
        '<div class="kpi"><div class="lab"><span class="ic">↗</span>毛利（消费 − 成本）</div>' +
          '<div class="val" style="color:' + profitColor + '">' + money(o.grossProfitCents) + '</div>' +
          '<div class="foot"><span>' + esc(marginTxt) + '</span></div></div>' +
      '</div>' +
      '<div class="ov-grid">' +
        '<div class="card card-pad">' +
          '<div class="card-head"><div><h3>待处理事项</h3><div class="sub">需要你确认或尽快处理的事项</div></div><span class="sp"></span>' + todoBadge + '</div>' +
          '<div class="todo-list">' + todos.join("") + '</div>' +
        '</div>' +
        '<div class="card card-pad">' +
          '<div class="card-head"><div><h3>收入构成</h3><div class="sub">累计充值来源占比</div></div></div>' +
          barsHtml +
          '<div class="hint" style="margin-top:16px;padding-top:13px;border-top:1px solid rgba(125,175,255,.08)">毛利 = 消费 − 上游成本' +
            (o.pointPrice > 0 ? '（¥' + o.pointPrice + '/百积分 · 已扣 ' + Number(o.upstreamCostPoints || 0).toFixed(2) + ' 积分）' : '（未设置积分成本单价，按 0 计）') + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="card card-pad">' +
        '<div class="card-head"><div><h3>最近激活码</h3><div class="sub">最新生成的 ' + recent.length + ' 个客户激活码</div></div>' +
          '<span class="sp"></span><button type="button" class="link-btn" data-go="codes">查看全部 →</button></div>' +
        '<div class="table-wrap"><table class="tbl"><thead><tr><th>激活码</th><th>版本</th><th>状态</th><th>备注</th><th>使用账号</th><th>生成时间</th></tr></thead>' +
        '<tbody>' + recentHtml + '</tbody></table></div>' +
      '</div>';
  }

  /* ======================= 激活码 ======================= */
  function codeCounts() {
    var rows = A.data.codes || [];
    return {
      all: rows.length,
      unused: rows.filter(function (c) { return c.status === "unused"; }).length,
      used: rows.filter(function (c) { return c.status === "used"; }).length,
      disabled: rows.filter(function (c) { return c.status === "disabled"; }).length
    };
  }
  function filteredCodes() {
    var q = (A.codeQuery || "").trim().toLowerCase();
    return (A.data.codes || []).filter(function (c) {
      if (A.codeFilter !== "all" && c.status !== A.codeFilter) return false;
      if (A.codePlan !== "all" && c.plan !== A.codePlan) return false;
      if (q && (String(c.code || "") + " " + String(c.note || "") + " " + String(c.userName || "") + " " + planLabel(c.plan)).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
  }
  function pruneSelection() {
    var visible = {};
    filteredCodes().forEach(function (c) { visible[c.code] = 1; });
    Object.keys(A.codeSel).forEach(function (code) { if (!visible[code]) delete A.codeSel[code]; });
  }
  function selectedCodeList() {
    var out = [];
    (A.data.codes || []).forEach(function (r) { if (A.codeSel[r.code]) out.push(r.code); });
    return out;
  }
  /* ======================= ALS 授权码（发行方密钥） =======================
     与「激活码」(HS- 平台账号码) 是两套体系：ALS 授权码填在软件「授权中心」框，
     走 admin_console.db，离线/在线校验。这里复用运营后台统一管理签发。 */
  function alsCounts() {
    var rows = A.data.als || [];
    return {
      all: rows.length,
      unused: rows.filter(function (r) { return r.status === "unused"; }).length,
      active: rows.filter(function (r) { return r.status === "active"; }).length,
      other: rows.filter(function (r) { return ["unused", "active"].indexOf(r.status) < 0; }).length
    };
  }
  function filteredAls() {
    var rows = A.data.als || [];
    var f = A.alsFilter || "all";
    var q = (A.alsQuery || "").toLowerCase();
    var p = A.alsPlan || "all";
    return rows.filter(function (r) {
      if (f === "unused" && r.status !== "unused") return false;
      if (f === "active" && r.status !== "active") return false;
      if (f === "other" && ["unused", "active"].indexOf(r.status) >= 0) return false;
      if (p !== "all" && r.plan !== p) return false;
      if (q && [r.code, r.note, r.customerName, r.customerContact, r.boundMachine].join(" ").toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
  }
  async function loadAls() {
    var d = await adm("/als-licenses");
    A.data.als = d.items || [];
    renderAlsView();
    if (A.alsFocusSearch) {
      A.alsFocusSearch = false;
      var si = $("#alsSearch"); if (si) si.focus();
    }
  }
  function renderAlsView() {
    var c = alsCounts();
    $("#view").innerHTML =
      '<div class="page-head">' +
        '<div><h1>ALS 授权码</h1><div class="desc">发行方密钥，填入软件「授权中心」框即可激活。与「激活码」不同：激活码是平台账号（HS-），ALS 是软件授权码。</div></div>' +
        '<div class="actions">' +
          '<button type="button" class="btn ghost sm" data-aa="reload">' + IC.refresh + ' 刷新</button>' +
          '<button type="button" class="btn" data-aa="open-create-als">' + IC.plus + ' 生成授权码</button>' +
        '</div>' +
      '</div>' +
      '<div class="stat-strip" id="alsStats"></div>' +
      '<div class="card card-pad">' +
        '<div class="toolbar" style="margin-bottom:14px">' +
          '<div class="seg" id="alsSeg">' +
            '<button type="button" data-af="all" class="' + (A.alsFilter === "all" ? "on" : "") + '">全部 <span class="c">' + c.all + '</span></button>' +
            '<button type="button" data-af="unused" class="' + (A.alsFilter === "unused" ? "on" : "") + '">未使用 <span class="c">' + c.unused + '</span></button>' +
            '<button type="button" data-af="active" class="' + (A.alsFilter === "active" ? "on" : "") + '">已激活 <span class="c">' + c.active + '</span></button>' +
            '<button type="button" data-af="other" class="' + (A.alsFilter === "other" ? "on" : "") + '">其他 <span class="c">' + c.other + '</span></button>' +
          '</div>' +
          '<span class="sp"></span>' +
          '<div class="search-in">' + IC.search + '<input class="input" id="alsSearch" placeholder="搜索授权码 / 备注 / 客户 / 机器" value="' + esc(A.alsQuery || "") + '"></div>' +
          '<select class="input" id="alsPlanFilter" style="width:118px;height:36px">' +
            '<option value="all"' + (A.alsPlan === "all" ? " selected" : "") + '>全部版本</option>' +
            Object.keys(PLAN_META).map(function (k) {
              return '<option value="' + k + '"' + (A.alsPlan === k ? " selected" : "") + '>' + PLAN_META[k].label + '</option>';
            }).join("") +
          '</select>' +
        '</div>' +
        '<div class="table-wrap">' +
          '<table class="tbl">' +
            '<thead><tr><th style="width:210px">授权码</th><th>版本</th><th>状态</th><th>客户</th><th>绑定机器</th><th>到期</th><th>备注</th><th class="right">操作</th></tr></thead>' +
            '<tbody id="alsRows"></tbody>' +
          '</table>' +
        '</div>' +
      '</div>';
    renderAlsRows();
  }
  function renderAlsRows() {
    var rows = filteredAls();
    var c = alsCounts();
    var stats = $("#alsStats");
    if (stats) {
      stats.innerHTML =
        '<div class="mini-stat"><div class="ic" style="background:var(--accent-soft);color:var(--accent-2)">' + IC.shield + '</div><div><div class="n">' + c.all + '</div><div class="l">全部授权码</div></div></div>' +
        '<div class="mini-stat"><div class="ic" style="background:var(--green-soft);color:var(--green)"><span class="plan-item-dot" style="width:9px;height:9px;background:var(--green)"></span></div><div><div class="n">' + c.unused + '</div><div class="l">未使用</div></div></div>' +
        '<div class="mini-stat"><div class="ic" style="background:var(--accent-soft);color:#a9c9ff"><span class="plan-item-dot" style="width:9px;height:9px;background:#5d9bff"></span></div><div><div class="n">' + c.active + '</div><div class="l">已激活</div></div></div>' +
        '<div class="mini-stat"><div class="ic" style="background:rgba(143,169,201,.1);color:var(--ink-3)"><span class="plan-item-dot" style="width:9px;height:9px;background:#7488a3"></span></div><div><div class="n">' + c.other + '</div><div class="l">其他</div></div></div>';
    }
    var seg = $("#alsSeg");
    if (seg) {
      $$("button[data-af]", seg).forEach(function (b) {
        b.classList.toggle("on", b.getAttribute("data-af") === (A.alsFilter || "all"));
      });
    }
    var tb = $("#alsRows");
    if (!tb) return;
    if (!rows.length) {
      tb.innerHTML = '<tr><td colspan="8"><div class="empty">' + ((A.data.als || []).length ? "没有符合条件的授权码" : "还没有授权码，点击右上角「生成授权码」") + '</div></td></tr>';
      return;
    }
    tb.innerHTML = rows.map(function (r) {
      var exp = r.expiresAt ? fmtTime(r.expiresAt).split(" ")[0] : '<span class="muted">永久</span>';
      if (r.daysLeft !== null && r.daysLeft !== undefined && r.daysLeft < 30) exp += '<div class="tiny" style="color:var(--amber,#e0a536)">剩 ' + r.daysLeft + ' 天</div>';
      return '<tr>' +
        '<td><span class="code">' + esc(r.code) + '<button type="button" class="copy-ic" data-copy="' + esc(r.code) + '" title="复制">' + IC.copy + '</button></span></td>' +
        '<td>' + planBadge(r.plan) + '</td>' +
        '<td>' + alsStatusBadge(r.status) + '</td>' +
        '<td>' + (r.customerName ? esc(r.customerName) : '<span class="muted">—</span>') + '</td>' +
        '<td>' + (r.boundMachine ? '<span class="code" style="font-size:11px">' + esc(r.boundMachine) + '</span>' : '<span class="muted">—</span>') + '</td>' +
        '<td>' + exp + '</td>' +
        '<td>' + (r.note ? esc(r.note) : '<span class="muted">—</span>') + '</td>' +
        '<td class="right"><div class="row-acts">' +
          '<button type="button" class="link-btn" data-aa="edit-als" data-code="' + esc(r.code) + '">编辑</button>' +
          (r.boundMachine ? '<button type="button" class="link-btn" data-aa="unbind-als" data-code="' + esc(r.code) + '">解绑</button>' : '') +
          (["unused", "active", "suspended"].indexOf(r.status) >= 0 ? '<button type="button" class="link-btn danger" data-aa="disable-als" data-code="' + esc(r.code) + '">停用</button>' : '') +
        '</div></td>' +
      '</tr>';
    }).join("");
  }
  function openAlsDrawer(mode, code) {
    var row = null;
    if (mode === "edit") {
      row = (A.data.als || []).filter(function (r) { return r.code === code; })[0];
      if (!row) return;
    }
    var fields = [];
    if (mode === "create") {
      fields.push({ id: "alsPlan", label: "版本", type: "select", value: "ultimate",
        options: Object.keys(PLAN_META).map(function (k) { return [k, PLAN_META[k].label]; }) });
      fields.push({ id: "alsCount", label: "生成数量", type: "number", value: 1, min: 1, max: 200, hint: "最多 200 把/次" });
      fields.push({ id: "alsDays", label: "有效天数", type: "number", value: "", placeholder: "留空 = 永久有效", hint: "填天数则到期后失效；留空永久" });
    }
    fields.push({ id: "alsCustomer", label: "客户名称", type: "text", value: row ? row.customerName : "", placeholder: "选填，仅后台识别" });
    fields.push({ id: "alsContact", label: "联系方式", type: "text", value: row ? row.customerContact : "", placeholder: "选填" });
    if (mode === "create") {
      fields.push({ id: "alsSeats", label: "席位数", type: "number", value: 30, min: 1, hint: "旗舰版默认 30，其他以后台登记为准" });
      fields.push({ id: "alsQuota", label: "每日配额", type: "number", value: 0, min: 0, hint: "0 = 不限" });
    }
    if (mode === "edit") {
      fields.push({ id: "alsExtend", label: "延期天数", type: "number", value: "", placeholder: "留空不延期", hint: "在现有到期日基础上顺延" });
    }
    fields.push({ id: "alsNote", label: "备注", type: "textarea", value: row ? row.note : "", placeholder: "仅后台识别，客户看不到" });
    openDrawer({
      title: mode === "create" ? "生成 ALS 授权码" : "编辑授权码",
      sub: mode === "create" ? "生成后可复制发给客户，填入软件「授权中心」框激活。" : code,
      saveText: mode === "create" ? "生成" : "保存修改",
      html: fields.map(fieldHtml).join(""),
      onSave: async function () {
        var body = {
          customerName: ($("#alsCustomer") || {}).value || "",
          customerContact: ($("#alsContact") || {}).value || "",
          note: ($("#alsNote") || {}).value || ""
        };
        if (mode === "create") {
          body.plan = ($("#alsPlan") || {}).value || "ultimate";
          body.count = parseInt(($("#alsCount") || {}).value, 10) || 1;
          var days = ($("#alsDays") || {}).value;
          body.validDays = days === "" ? null : parseInt(days, 10);
          body.seats = parseInt(($("#alsSeats") || {}).value, 10) || 30;
          body.dailyQuota = parseInt(($("#alsQuota") || {}).value, 10) || 0;
          var res = await adm("/als-licenses", { method: "POST", body: body });
          toast("已生成 " + res.codes.length + " 把授权码（" + planLabel(res.plan) + "）");
          if (res.codes.length === 1) copyCode(res.codes[0]);
        } else {
          var ext = ($("#alsExtend") || {}).value;
          if (ext !== "" && ext !== undefined) body.extendDays = parseInt(ext, 10) || 0;
          await adm("/als-licenses/" + encodeURIComponent(code), { method: "PATCH", body: body });
          toast("已保存修改");
        }
        loadAls();
      }
    });
  }

  async function loadCodes() {
    var rows = await adm("/codes");
    A.data.codes = rows;
    A.codeSel = {};
    A.counts.codes = rows.length;
    renderNav();
    renderCodesView();
    if (A.focusSearch) {
      A.focusSearch = false;
      var si = $("#codeSearch"); if (si) si.focus();
    }
  }
  function renderCodesView() {
    var c = codeCounts();
    $("#view").innerHTML =
      '<div class="page-head">' +
        '<div><h1>激活码</h1><div class="desc">生成并管理客户授权。每个激活码绑定一台电脑，生成后可随时编辑版本与备注。</div></div>' +
        '<div class="actions">' +
          '<button type="button" class="btn ghost sm" data-aa="reload">' + IC.refresh + ' 刷新</button>' +
          '<button type="button" class="btn" data-aa="open-create-code">' + IC.plus + ' 生成激活码</button>' +
        '</div>' +
      '</div>' +
      '<div class="stat-strip" id="codeStats"></div>' +
      '<div class="card card-pad">' +
        '<div class="toolbar" style="margin-bottom:14px">' +
          '<div class="seg" id="codeSeg">' +
            '<button type="button" data-f="all" class="' + (A.codeFilter === "all" ? "on" : "") + '">全部 <span class="c">' + c.all + '</span></button>' +
            '<button type="button" data-f="unused" class="' + (A.codeFilter === "unused" ? "on" : "") + '">未使用 <span class="c">' + c.unused + '</span></button>' +
            '<button type="button" data-f="used" class="' + (A.codeFilter === "used" ? "on" : "") + '">已激活 <span class="c">' + c.used + '</span></button>' +
            '<button type="button" data-f="disabled" class="' + (A.codeFilter === "disabled" ? "on" : "") + '">已停用 <span class="c">' + c.disabled + '</span></button>' +
          '</div>' +
          '<span class="sp"></span>' +
          '<div class="search-in">' + IC.search + '<input class="input" id="codeSearch" placeholder="搜索激活码 / 备注 / 账号" value="' + esc(A.codeQuery) + '"></div>' +
          '<select class="input" id="codePlanFilter" style="width:118px;height:36px">' +
            '<option value="all"' + (A.codePlan === "all" ? " selected" : "") + '>全部版本</option>' +
            Object.keys(PLAN_META).map(function (k) {
              return '<option value="' + k + '"' + (A.codePlan === k ? " selected" : "") + '>' + PLAN_META[k].label + '</option>';
            }).join("") +
          '</select>' +
        '</div>' +
        '<div class="batch-bar" id="codeBatchBar" hidden>' +
          '<span class="cnt" id="codeBatchCount"></span>' +
          '<button type="button" class="link-btn" data-aa="clear-code-sel">取消选择</button>' +
          '<span class="sp"></span>' +
          '<button type="button" class="btn ghost sm" data-aa="batch-copy-codes">' + IC.copy + ' 复制激活码</button>' +
          '<span class="sep"></span>' +
          '<button type="button" class="btn ghost sm" data-aa="batch-edit-codes">批量改版本 / 备注</button>' +
          '<button type="button" class="btn danger-ghost sm" id="codeBatchDisable" data-aa="batch-disable-codes"><span id="codeBatchDisableTxt">批量停用</span></button>' +
        '</div>' +
        '<div class="table-wrap">' +
          '<table class="tbl">' +
            '<thead><tr><th class="col-ck"><input type="checkbox" class="ck" id="codeCheckAll" aria-label="全选当前列表"></th>' +
            '<th style="width:220px">激活码</th><th>版本</th><th>状态</th><th>备注</th><th>使用账号</th><th>生成时间</th><th class="right">操作</th></tr></thead>' +
            '<tbody id="codeRows"></tbody>' +
          '</table>' +
        '</div>' +
      '</div>';
    renderCodeRows();
  }
  function renderCodeRows() {
    var rows = filteredCodes();
    var c = codeCounts();
    var stats = $("#codeStats");
    if (stats) {
      stats.innerHTML =
        '<div class="mini-stat"><div class="ic" style="background:var(--accent-soft);color:var(--accent-2)">' + IC.key + '</div><div><div class="n">' + c.all + '</div><div class="l">全部激活码</div></div></div>' +
        '<div class="mini-stat"><div class="ic" style="background:var(--green-soft);color:var(--green)"><span class="plan-item-dot" style="width:9px;height:9px;background:var(--green)"></span></div><div><div class="n">' + c.unused + '</div><div class="l">未使用</div></div></div>' +
        '<div class="mini-stat"><div class="ic" style="background:var(--accent-soft);color:#a9c9ff"><span class="plan-item-dot" style="width:9px;height:9px;background:#5d9bff"></span></div><div><div class="n">' + c.used + '</div><div class="l">已绑定客户</div></div></div>' +
        '<div class="mini-stat"><div class="ic" style="background:rgba(143,169,201,.1);color:var(--ink-3)"><span class="plan-item-dot" style="width:9px;height:9px;background:#7488a3"></span></div><div><div class="n">' + c.disabled + '</div><div class="l">已停用</div></div></div>';
    }
    var seg = $("#codeSeg");
    if (seg) {
      $$("button[data-f]", seg).forEach(function (b) {
        var f = b.getAttribute("data-f");
        b.classList.toggle("on", f === A.codeFilter);
        var cc = b.querySelector(".c"); if (cc) cc.textContent = c[f];
      });
    }
    var tb = $("#codeRows"); if (!tb) return;
    // 清理已不存在的选中项，避免筛选/删除后残留
    var codeSet = {};
    (A.data.codes || []).forEach(function (x) { codeSet[x.code] = 1; });
    Object.keys(A.codeSel).forEach(function (k) { if (!codeSet[k]) delete A.codeSel[k]; });

    var selRows = rows.filter(function (r) { return !!A.codeSel[r.code]; });
    var allCk = $("#codeCheckAll");
    if (allCk) {
      allCk.checked = rows.length > 0 && selRows.length === rows.length;
      allCk.indeterminate = selRows.length > 0 && selRows.length < rows.length;
      allCk.disabled = rows.length === 0;
    }
    var bar = $("#codeBatchBar");
    if (bar) {
      bar.hidden = selRows.length === 0;
      if (selRows.length) {
        var cntEl = $("#codeBatchCount");
        if (cntEl) cntEl.innerHTML = "已选 <b>" + selRows.length + "</b> 项";
        var usable = selRows.filter(function (r) { return r.status === "unused"; }).length;
        var btn = $("#codeBatchDisable");
        if (btn) {
          btn.disabled = usable === 0;
          btn.title = usable === 0 ? "仅未使用的激活码可以停用" : "停用其中 " + usable + " 个未使用的激活码，已激活的码会自动跳过";
        }
        var txt = $("#codeBatchDisableTxt");
        if (txt) txt.textContent = usable ? "批量停用（" + usable + "）" : "批量停用";
      }
    }
    if (!rows.length) {
      tb.innerHTML = '<tr><td colspan="8"><div class="empty">' + ((A.data.codes || []).length ? "没有符合条件的激活码" : "还没有激活码，点击右上角「生成激活码」") + '</div></td></tr>';
      return;
    }
    tb.innerHTML = rows.map(function (r) {
      return '<tr' + (A.codeSel[r.code] ? ' class="sel"' : '') + '>' +
        '<td class="col-ck"><input type="checkbox" class="ck code-row-ck" data-code="' + esc(r.code) + '"' + (A.codeSel[r.code] ? " checked" : "") + ' aria-label="选择 ' + esc(r.code) + '"></td>' +
        '<td><span class="code">' + esc(r.code) + '<button type="button" class="copy-ic" data-copy="' + esc(r.code) + '" title="复制">' + IC.copy + '</button></span></td>' +
        '<td>' + planBadge(r.plan) + '</td>' +
        '<td>' + statusBadge(r.status) + '</td>' +
        '<td>' + (r.note ? esc(r.note) : '<span class="muted">—</span>') + '</td>' +
        '<td>' + (r.userName ? esc(r.userName) : '<span class="muted">—</span>') + '</td>' +
        '<td class="muted">' + esc(fmtTime(r.createdAt)) + '</td>' +
        '<td class="right">' +
          '<button type="button" class="link-btn" data-aa="edit-code" data-code="' + esc(r.code) + '">编辑</button>' +
          (r.status === "unused" ? '<button type="button" class="link-btn danger" data-aa="disable-code" data-code="' + esc(r.code) + '">停用</button>' : "") +
        '</td></tr>';
    }).join("");
  }

  /* 生成 / 编辑 / 批量编辑 抽屉 */
  var codeDrawer = null;
  function openCodeDrawer(mode, code) {
    if (mode === "batch") {
      var chosen = (A.data.codes || []).filter(function (r) { return !!A.codeSel[r.code]; });
      if (!chosen.length) { toast("请先勾选要批量编辑的激活码", true); return; }
      var plans = [];
      chosen.forEach(function (r) { if (plans.indexOf(r.plan) < 0) plans.push(r.plan); });
      var mixed = plans.length > 1;
      codeDrawer = {
        mode: "batch", codes: chosen.map(function (r) { return r.code; }),
        plan: mixed ? "" : (plans[0] || ""), mixed: mixed, updatePlan: true, note: "", count: 1
      };
    } else if (mode === "edit") {
      var row = (A.data.codes || []).filter(function (c) { return c.code === code; })[0];
      if (!row) return;
      codeDrawer = { mode: "edit", code: row.code, plan: row.plan || "standard", note: row.note || "", count: 1 };
    } else {
      codeDrawer = { mode: "create", plan: "standard", note: "", count: 1 };
    }
    renderCodeDrawer();
  }
  function updateCodePlanHint(rootEl) {
    var d = codeDrawer; var el = $("#codePlanHint", rootEl); if (!d || !el) return;
    el.className = "hint";
    if (d.mode === "batch") {
      if (!d.updatePlan) el.textContent = "将只修改备注，所有选中激活码的版本保持不变。";
      else if (d.plan) el.textContent = "保存后所选激活码的版本统一为「" + PLAN_META[d.plan].label + "」。";
      else if (d.mixed) { el.textContent = "所选激活码版本不一致，请选择要统一设置的版本。"; el.className = "hint warn"; }
      else el.textContent = "请选择要设置的版本。";
    } else if (d.mode === "edit") {
      el.textContent = "修改版本只影响客户看到的套餐权益，不改变激活码本身。";
    } else {
      el.textContent = "版本决定客户激活后获得的套餐与席位权益，生成后仍可编辑。";
    }
  }
  function renderCodeDrawer() {
    var d = codeDrawer; if (!d) return;
    var isEdit = d.mode === "edit", isBatch = d.mode === "batch";
    var title = isBatch ? "批量编辑激活码" : isEdit ? "编辑激活码" : "生成激活码";
    var sub = isBatch ? ("已选 " + d.codes.length + " 个激活码，修改后统一生效。")
      : isEdit ? "修改版本与备注，立即生效。" : "选择客户版本，一次可批量生成最多 200 个。";
    var planGridCls = "plan-grid" + (isBatch && !d.updatePlan ? " off" : "");
    var notePlaceholder = isBatch ? "留空则保留各自原备注" : "例如：张三 / 抖音引流";
    var noteHint = isBatch ? "填写后将统一覆盖所选激活码的原备注；留空则不修改备注。" : "仅用于后台识别，客户看不到备注内容。";
    var html = "";
    if (isEdit) {
      html += '<div class="code-preview"><span class="mono">' + esc(d.code) + '</span><button type="button" class="copy-ic" data-copy="' + esc(d.code) + '" style="margin-left:auto" title="复制">' + IC.copy + '</button></div>';
    }
    if (isBatch) {
      html += '<div><div class="tiny muted" style="margin-bottom:7px">已选激活码</div><div class="confirm-codes" style="margin-top:0">' +
        d.codes.slice(0, 12).map(function (c) { return '<span class="code-chip">' + esc(c) + '</span>'; }).join("") +
        (d.codes.length > 12 ? '<span class="code-chip more">+' + (d.codes.length - 12) + '</span>' : "") +
        '</div></div>';
    }
    html += '<div class="field"><div class="field-row"><label>版本类型</label>' +
      (isBatch ? '<label class="sw"><input type="checkbox" id="batchPlanOn"' + (d.updatePlan ? " checked" : "") + '><span class="sw-track"></span><span>同时修改版本</span></label>' : "") +
      '</div><div class="' + planGridCls + '" id="codePlanGrid">' +
      Object.keys(PLAN_META).map(function (k) {
        return '<label class="pcard"><input type="radio" name="codePlanRadio" value="' + k + '"' + (d.plan === k ? " checked" : "") + (isBatch && !d.updatePlan ? " disabled" : "") + '>' +
          '<div class="inner"><div class="ttl"><span class="plan-item-dot p-' + k + '"></span>' + PLAN_META[k].label + '<span class="tick">✓</span></div>' +
          '<div class="ds">' + PLAN_META[k].desc + '</div></div></label>';
      }).join("") +
      '</div><span class="hint" id="codePlanHint"></span></div>';
    if (!isEdit && !isBatch) {
      html += '<div class="field"><label>数量</label><div class="row">' +
        '<div class="stepper"><button type="button" id="cntMinus">−</button><input type="text" id="cntInput" value="' + d.count + '" inputmode="numeric"><button type="button" id="cntPlus">+</button></div>' +
        '<span class="hint">每个激活码绑定一台电脑，最多 200 个/次</span></div></div>';
    }
    html += '<div class="field"><label>备注（客户名 / 渠道）</label><input class="input" id="drawerNote" maxlength="100" placeholder="' + esc(notePlaceholder) + '" value="' + esc(d.note) + '">' +
      '<span class="hint">' + esc(noteHint) + '</span></div>';
    if (!isEdit && !isBatch) {
      html += '<div class="banner info" style="padding:10px 12px;font-size:12px">激活后该电脑再次打开软件将自动进入，不再显示登录页。客户换电脑时，在「用户与余额」里点「解绑设备」。</div>';
    }
    openDrawer({
      title: title, sub: sub, html: html,
      saveText: isBatch ? ("保存（" + d.codes.length + "）") : isEdit ? "保存修改" : "生成激活码",
      onSave: saveCodeDrawer,
      bind: function (rootEl) {
        $$('input[name="codePlanRadio"]', rootEl).forEach(function (inp) {
          inp.addEventListener("change", function () {
            if (!inp.checked) return;
            codeDrawer.plan = inp.value;
            updateCodePlanHint(rootEl);
          });
        });
        var bpo = $("#batchPlanOn", rootEl);
        if (bpo) bpo.addEventListener("change", function () {
          codeDrawer.updatePlan = bpo.checked;
          var grid = $("#codePlanGrid", rootEl);
          if (grid) grid.classList.toggle("off", !bpo.checked);
          $$('input[name="codePlanRadio"]', rootEl).forEach(function (i) { i.disabled = !bpo.checked; });
          updateCodePlanHint(rootEl);
        });
        var noteEl = $("#drawerNote", rootEl);
        if (noteEl) noteEl.addEventListener("input", function () { codeDrawer.note = noteEl.value; });
        if (!isEdit && !isBatch) {
          var inp = $("#cntInput", rootEl);
          var set = function (v) { codeDrawer.count = Math.max(1, Math.min(200, v || 1)); inp.value = codeDrawer.count; };
          $("#cntMinus", rootEl).onclick = function () { set(codeDrawer.count - 1); };
          $("#cntPlus", rootEl).onclick = function () { set(codeDrawer.count + 1); };
          inp.addEventListener("input", function () {
            var v = parseInt(inp.value, 10);
            if (!isNaN(v)) codeDrawer.count = Math.max(1, Math.min(200, v));
          });
          inp.addEventListener("blur", function () { set(parseInt(inp.value, 10)); });
        }
        updateCodePlanHint(rootEl);
      }
    });
  }
  async function saveCodeDrawer() {
    var d = codeDrawer; if (!d) return;
    var note = (d.note || "").trim();
    if (d.mode === "batch") {
      if (!d.updatePlan && !note) { toast("请至少修改版本或填写备注", true); return true; }
      if (d.updatePlan && !d.plan) { toast("请选择要统一设置的版本", true); return true; }
      var body = { action: "update", codes: d.codes };
      if (d.updatePlan) body.plan = d.plan;
      if (note) body.note = note;
      var res = await adm("/codes/batch", { method: "POST", body: body });
      toast("已更新 " + res.updated + " 个激活码" + (d.updatePlan ? "（版本 → " + PLAN_META[d.plan].label + "）" : ""));
      loadCodes();
      return;
    }
    if (d.mode === "edit") {
      await adm("/codes/" + encodeURIComponent(d.code), { method: "PATCH", body: { plan: d.plan, note: note } });
      toast("已保存 · " + PLAN_META[d.plan].label);
      loadCodes();
      return;
    }
    var n = Math.max(1, Math.min(200, parseInt(d.count, 10) || 1));
    var res2 = await adm("/codes", { method: "POST", body: { count: n, plan: d.plan, note: note } });
    toast("已生成 " + res2.items.length + " 个激活码（" + PLAN_META[d.plan].label + "）");
    loadCodes();
  }

  /* ======================= 用户与余额 ======================= */
  async function loadUsers(q) {
    if (q !== undefined) A.userQuery = String(q || "").trim();
    var rows = await adm("/users" + (A.userQuery ? "?q=" + encodeURIComponent(A.userQuery) : ""));
    A.data.users = rows;
    renderUsers();
  }
  function renderUsers() {
    var rows = A.data.users || [];
    $("#view").innerHTML =
      '<div class="page-head">' +
        '<div><h1>用户与余额</h1><div class="desc">查看客户设备、余额与充值记录。</div></div>' +
        '<div class="actions"><button type="button" class="btn ghost sm" data-aa="reload">' + IC.refresh + ' 刷新</button></div>' +
      '</div>' +
      '<div class="card card-pad">' +
        '<div class="toolbar" style="margin-bottom:14px">' +
          '<div class="search-in">' + IC.search + '<input class="input" id="userQ" placeholder="搜索昵称 / 激活码" value="' + esc(A.userQuery) + '"></div>' +
          '<button type="button" class="btn ghost sm" data-aa="search-users">搜索</button>' +
          '<span class="sp"></span><span class="hint">共 ' + rows.length + ' 位客户</span>' +
        '</div>' +
        '<div class="table-wrap"><table class="tbl"><thead><tr>' +
          '<th>客户</th><th>激活码</th><th>绑定设备</th><th class="num">余额</th><th class="num">累计充值</th><th class="num">累计消费</th><th class="num">作品</th><th>状态</th><th class="right">操作</th>' +
        '</tr></thead><tbody>' +
        (rows.length ? rows.map(function (u) {
          var low = Number(u.balanceCents || 0) < 1000;
          return '<tr>' +
            '<td><div class="u-cell"><span class="avatar-s">' + esc(String(u.name || "?").slice(-2)) + '</span>' +
              '<div><div class="cell-strong">' + esc(u.name) + '</div><div class="cell-sub">注册于 ' + esc(fmtTime(u.createdAt)) + '</div></div></div></td>' +
            '<td><span class="code">' + esc(u.code) + '<button type="button" class="copy-ic" data-copy="' + esc(u.code) + '" title="复制激活码">' + IC.copy + '</button></span></td>' +
            '<td>' + (u.machineCode ? '<span class="mono tiny muted">' + esc(u.machineCode) + '</span>' : '<span class="muted">未绑定</span>') + '</td>' +
            '<td class="num"><span class="bal' + (low ? " low" : "") + '">' + money(u.balanceCents) + '</span></td>' +
            '<td class="num muted">' + money(u.totalRechargeCents) + '</td>' +
            '<td class="num muted">' + money(u.totalConsumedCents) + '</td>' +
            '<td class="num">' + fmtInt(u.worksCount) + '</td>' +
            '<td>' + (u.status === "active" ? '<span class="badge b-unused"><span class="d"></span>正常</span>' : '<span class="badge b-disabled"><span class="d"></span>已停用</span>') + '</td>' +
            '<td class="right"><div class="row" style="gap:0;flex-wrap:nowrap;justify-content:flex-end">' +
              '<button type="button" class="link-btn" data-aa="adjust" data-id="' + esc(u.id) + '" data-name="' + esc(u.name) + '">调余额</button>' +
              '<button type="button" class="link-btn' + (u.status === "active" ? " danger" : "") + '" data-aa="toggle-user" data-id="' + esc(u.id) + '" data-status="' + esc(u.status) + '" data-name="' + esc(u.name) + '">' + (u.status === "active" ? "停用" : "启用") + '</button>' +
              '<button type="button" class="link-btn" data-aa="reset-pw" data-id="' + esc(u.id) + '" data-name="' + esc(u.name) + '">重置密码</button>' +
              (u.machineCode ? '<button type="button" class="link-btn" data-aa="unbind" data-id="' + esc(u.id) + '" data-name="' + esc(u.name) + '">解绑设备</button>' : "") +
            '</div></td></tr>';
        }).join("") : '<tr><td colspan="9"><div class="empty">' + (A.userQuery ? "没有匹配的客户" : "暂无用户") + '</div></td></tr>') +
        '</tbody></table></div>' +
      '</div>';
  }
  function openAdjustDrawer(btn) {
    var id = btn.getAttribute("data-id"), name = btn.getAttribute("data-name") || "";
    openDrawer({
      title: "调整余额", sub: "客户「" + name + "」· 调整会记入余额流水，可正可负。", saveText: "确认调整",
      html:
        fieldHtml({ id: "adjAmt", label: "调整金额（元）", type: "number", step: "0.01", placeholder: "正数=加余额，负数=扣余额", hint: "例如 100 表示加 100 元余额；-50 表示扣 50 元。" }) +
        fieldHtml({ id: "adjMemo", label: "调整原因（记入流水）", value: "运营调整", maxlength: 100 }),
      onSave: async function () {
        var raw = ($("#adjAmt").value || "").trim();
        var cents = yuanToCents(raw);
        if (!cents) { toast("请输入非 0 的调整金额", true); return true; }
        var memo = ($("#adjMemo").value || "").trim() || "运营调整";
        await adm("/users/" + encodeURIComponent(id) + "/adjust", { method: "POST", body: { amountCents: cents, memo: memo } });
        toast("余额已调整");
        loadUsers();
      }
    });
  }
  function openResetPwDrawer(btn) {
    var id = btn.getAttribute("data-id"), name = btn.getAttribute("data-name") || "";
    openDrawer({
      title: "重置登录密码", sub: "给客户「" + name + "」设置新的登录密码（6 位以上）。", saveText: "重置密码",
      html: fieldHtml({ id: "newPw", label: "新密码", type: "password", placeholder: "至少 6 位", hint: "重置后请把新密码发给客户；原密码立即失效。" }),
      onSave: async function () {
        var pw = $("#newPw").value || "";
        if (pw.length < 6) { toast("密码至少 6 位", true); return true; }
        await adm("/users/" + encodeURIComponent(id) + "/reset-password", { method: "POST", body: { password: pw } });
        toast("密码已重置，请把新密码发给客户");
      }
    });
  }

  /* ======================= 充值订单 ======================= */
  var ORDER_STATUS = {
    pending: ["待支付", "b-warn"],
    submitted: ["已提交凭证", "b-plan-pro"],
    paid: ["已到账", "b-unused"],
    cancelled: ["已取消", "b-disabled"]
  };
  async function loadOrders() {
    var rows = await adm("/orders");
    A.data.orders = rows;
    A.counts.pendingOrders = rows.filter(function (o) { return o.status === "pending" || o.status === "submitted"; }).length;
    renderNav();
    renderOrders();
  }
  function renderOrders() {
    var all = A.data.orders || [];
    var f = A.orderFilter || "all";
    var rows = f === "all" ? all : all.filter(function (o) { return o.status === f; });
    function cnt(st) { return all.filter(function (o) { return o.status === st; }).length; }
    var pendingCnt = 0, pendingAmt = 0;
    all.forEach(function (o) {
      if (o.status === "pending" || o.status === "submitted") { pendingCnt++; pendingAmt += Number(o.totalCents || 0); }
    });
    var segBtn = function (key, label, n) {
      return '<button type="button" data-of="' + key + '" class="' + (f === key ? "on" : "") + '">' + label + ' <span class="c">' + n + '</span></button>';
    };
    $("#view").innerHTML =
      '<div class="page-head">' +
        '<div><h1>充值订单</h1><div class="desc">客户提交转账凭证后，核对到账并点击确认入账；确认后不可撤销。</div></div>' +
        '<div class="actions"><button type="button" class="btn ghost sm" data-aa="reload">' + IC.refresh + ' 刷新</button></div>' +
      '</div>' +
      '<div class="card card-pad">' +
        '<div class="toolbar" style="margin-bottom:14px">' +
          '<div class="seg" id="orderSeg">' +
            segBtn("all", "全部", all.length) +
            segBtn("pending", "待支付", cnt("pending")) +
            segBtn("submitted", "已提交凭证", cnt("submitted")) +
            segBtn("paid", "已到账", cnt("paid")) +
            segBtn("cancelled", "已取消", cnt("cancelled")) +
          '</div>' +
          '<span class="sp"></span><span class="hint">待确认 ' + pendingCnt + ' 笔' + (pendingCnt ? ' · 涉及金额 ' + money(pendingAmt) : '') + '</span>' +
        '</div>' +
        '<div class="table-wrap"><table class="tbl"><thead><tr>' +
          '<th>订单号</th><th>客户</th><th>套餐</th><th class="num">到账金额</th><th>凭证备注</th><th>提交时间</th><th>状态</th><th class="right">操作</th>' +
        '</tr></thead><tbody>' +
        (rows.length ? rows.map(function (o) {
          var st = ORDER_STATUS[o.status] || [o.status, "b-disabled"];
          var amt = '<b>' + money(o.totalCents) + '</b>' + (o.bonusCents ? '<div class="cell-sub">应付 ' + money(o.amountCents) + ' + 赠送 ' + money(o.bonusCents) + '</div>' : "");
          return '<tr>' +
            '<td><span class="mono tiny muted">' + esc(o.id) + '</span></td>' +
            '<td><div class="cell-strong">' + esc(o.userName || "—") + '</div>' + (o.userCode ? '<div class="cell-sub mono">' + esc(o.userCode) + '</div>' : "") + '</td>' +
            '<td>' + esc(o.title || "—") + '</td>' +
            '<td class="num">' + amt + '</td>' +
            '<td>' + (o.memo ? '<span class="muted">' + esc(o.memo) + '</span>' : '<span class="muted">—</span>') + '</td>' +
            '<td class="muted">' + esc(fmtTime(o.createdAt)) + '</td>' +
            '<td><span class="badge ' + st[1] + '"><span class="d"></span>' + esc(st[0]) + '</span></td>' +
            '<td class="right">' +
              ((o.status === "pending" || o.status === "submitted")
                ? '<button type="button" class="link-btn" data-aa="confirm-order" data-id="' + esc(o.id) + '" data-amt="' + Number(o.totalCents || 0) + '" data-user="' + esc(o.userName || "") + '">确认到账</button>' +
                  (o.status === "submitted" ? '<button type="button" class="link-btn danger" data-aa="reject-order" data-id="' + esc(o.id) + '">退回待支付</button>' : "")
                : '<span class="tiny muted">' + (o.paidAt ? "确认于 " + esc(fmtTime(o.paidAt)) : "订单已关闭") + '</span>') +
            '</td></tr>';
        }).join("") : '<tr><td colspan="8"><div class="empty">' + (f === "all" ? "暂无订单" : "该状态下没有订单") + '</div></td></tr>') +
        '</tbody></table></div>' +
      '</div>';
  }

  /* ======================= 充值与卡密（套餐 / 卡密 双 Tab） ======================= */
  async function loadBilling() {
    if (A.billingTab === "redeem") {
      A.data.redeem = await adm("/redeem-codes");
    } else {
      A.data.packages = await adm("/packages");
    }
    renderBilling();
  }
  function renderBilling() {
    var tab = A.billingTab;
    var head =
      '<div class="page-head">' +
        '<div><h1>充值与卡密</h1><div class="desc">管理客户可购买的充值套餐，以及线下发放的充值卡密。</div></div>' +
        '<div class="actions">' +
          '<button type="button" class="btn ghost sm" data-aa="reload">' + IC.refresh + ' 刷新</button>' +
          '<button type="button" class="btn" data-aa="' + (tab === "redeem" ? "new-redeem" : "new-pkg") + '">' + IC.plus + ' ' + (tab === "redeem" ? "生成卡密" : "新建套餐") + '</button>' +
        '</div>' +
      '</div>';
    var seg = '<div class="seg" id="billingSeg" style="width:max-content">' +
      '<button type="button" data-bt="packages" class="' + (tab === "packages" ? "on" : "") + '">充值套餐</button>' +
      '<button type="button" data-bt="redeem" class="' + (tab === "redeem" ? "on" : "") + '">充值卡密</button>' +
      '</div>';
    var body;
    if (tab === "packages") {
      var pkgs = A.data.packages || [];
      if (!pkgs.length) {
        body = '<div class="card card-pad"><div class="empty">还没有充值套餐，点击右上角「新建套餐」添加第一个套餐</div></div>';
      } else {
        body = '<div class="pkg-grid">' + pkgs.map(function (p) {
          return '<div class="pkg">' +
            '<div class="pt">' + esc(p.title) + (p.enabled
              ? '<span class="badge b-unused"><span class="d"></span>上架中</span>'
              : '<span class="badge b-disabled"><span class="d"></span>已下架</span>') + '</div>' +
            '<div class="pa">' + money(p.amountCents) + '</div>' +
            '<div class="pb">到账 ' + money(Number(p.amountCents || 0) + Number(p.bonusCents || 0)) + ' · ' + (p.bonusCents ? "赠送 " + money(p.bonusCents) : "无赠送") + '</div>' +
            '<div class="pf"><span class="mono">' + esc(p.id) + '</span><span class="sp"></span>' +
              '<button type="button" class="link-btn" data-aa="edit-pkg" data-id="' + esc(p.id) + '">编辑</button>' +
              '<button type="button" class="link-btn danger" data-aa="del-pkg" data-id="' + esc(p.id) + '">删除</button>' +
            '</div></div>';
        }).join("") + '</div>';
      }
    } else {
      var rcs = A.data.redeem || [];
      body = '<div class="card card-pad">' +
        '<div class="hint" style="margin-bottom:12px">卡密可发给客户，在客户门户「账户与充值」里兑换直接到账；作废仅对未使用的卡密生效，已使用的不受影响。</div>' +
        '<div class="table-wrap"><table class="tbl"><thead><tr>' +
          '<th>卡密</th><th class="num">面额</th><th class="num">赠送</th><th class="num">到账</th><th>状态</th><th>批次</th><th>备注</th><th>使用人</th><th class="right">操作</th>' +
        '</tr></thead><tbody>' +
        (rcs.length ? rcs.map(function (r) {
          var st = r.status === "unused" ? '<span class="badge b-unused"><span class="d"></span>未使用</span>'
            : r.status === "used" ? '<span class="badge b-used"><span class="d"></span>已使用</span>'
            : '<span class="badge b-disabled"><span class="d"></span>已作废</span>';
          return '<tr>' +
            '<td><span class="code">' + esc(r.code) + '<button type="button" class="copy-ic" data-copy="' + esc(r.code) + '" title="复制">' + IC.copy + '</button></span></td>' +
            '<td class="num">' + money(r.amountCents) + '</td>' +
            '<td class="num">' + money(r.bonusCents) + '</td>' +
            '<td class="num"><span class="num big">' + money(Number(r.amountCents || 0) + Number(r.bonusCents || 0)) + '</span></td>' +
            '<td>' + st + '</td>' +
            '<td class="muted tiny">' + esc(r.batch || "") + '</td>' +
            '<td>' + (r.note ? esc(r.note) : '<span class="muted">—</span>') + '</td>' +
            '<td>' + (r.usedByName ? esc(r.usedByName) : '<span class="muted">—</span>') + '</td>' +
            '<td class="right">' + (r.status === "unused" ? '<button type="button" class="link-btn danger" data-aa="disable-redeem" data-code="' + esc(r.code) + '">作废</button>' : '<span class="muted">—</span>') + '</td>' +
          '</tr>';
        }).join("") : '<tr><td colspan="9"><div class="empty">还没有卡密，点击右上角「生成卡密」批量生成</div></td></tr>') +
        '</tbody></table></div></div>';
    }
    $("#view").innerHTML = head + seg + body;
  }
  function openPkgDrawer(pkg) {
    var isEdit = !!pkg;
    openDrawer({
      title: isEdit ? "编辑充值套餐" : "新建充值套餐",
      sub: isEdit ? "修改后立即对客户门户生效。" : "套餐会展示在客户门户的充值页，供客户下单。", saveText: isEdit ? "保存修改" : "创建套餐",
      html:
        fieldHtml({ id: "pkgId", label: "套餐编号（可留空自动生成）", value: isEdit ? pkg.id : "", placeholder: "如 pkg_300", hint: isEdit ? "编号创建后不可修改" : "由字母、数字、下划线和短横线组成", disabled: isEdit }) +
        fieldHtml({ id: "pkgTitle", label: "套餐名称", value: isEdit ? pkg.title : "", placeholder: "如 300 元套餐" }) +
        '<div class="form-grid">' +
          fieldHtml({ id: "pkgAmt", label: "充值金额（元）", type: "number", min: "1", step: "1", value: isEdit ? (pkg.amountCents / 100) : "", placeholder: "300" }) +
          fieldHtml({ id: "pkgBonus", label: "赠送金额（元）", type: "number", min: "0", step: "1", value: isEdit ? (pkg.bonusCents / 100) : 0, hint: "到账 = 充值金额 + 赠送" }) +
        '</div>' +
        '<div class="form-grid">' +
          fieldHtml({ id: "pkgSort", label: "排序（小在前）", type: "number", value: isEdit ? pkg.sort : 100 }) +
          fieldHtml({ id: "pkgEnabled", label: "上架状态", type: "select", value: isEdit ? (pkg.enabled ? "1" : "0") : "1", options: [["1", "上架（客户可购买）"], ["0", "下架（客户不可见）"]] }) +
        '</div>',
      onSave: async function () {
        var id = ($("#pkgId").value || "").trim();
        var title = ($("#pkgTitle").value || "").trim();
        var amt = yuanToCents($("#pkgAmt").value), bonus = yuanToCents($("#pkgBonus").value);
        if (!title) { toast("请填写套餐名称", true); return true; }
        if (amt <= 0) { toast("充值金额需大于 0", true); return true; }
        if (bonus < 0) { toast("赠送金额不能为负", true); return true; }
        await adm("/packages", { method: "POST", body: {
          id: id, title: title, amountCents: amt, bonusCents: bonus,
          sort: parseInt($("#pkgSort").value || "100", 10) || 100, enabled: $("#pkgEnabled").value === "1"
        }});
        toast("套餐已保存");
        A.billingTab = "packages";
        loadBilling();
      }
    });
  }
  function openRedeemDrawer() {
    openDrawer({
      title: "生成充值卡密", sub: "批量生成可发给客户的充值卡密，面额与赠送可自定义。", saveText: "生成卡密",
      html:
        '<div class="form-grid">' +
          fieldHtml({ id: "rcCount", label: "数量", type: "number", min: "1", max: "200", value: 5, hint: "单次最多 200 张" }) +
          fieldHtml({ id: "rcAmt", label: "面额（元）", type: "number", min: "1", step: "1", placeholder: "100" }) +
        '</div>' +
        fieldHtml({ id: "rcBonus", label: "赠送（元）", type: "number", min: "0", step: "1", value: 0, hint: "到账 = 面额 + 赠送" }) +
        fieldHtml({ id: "rcNote", label: "备注（渠道 / 活动）", placeholder: "例如：双12 活动 / 渠道张三", maxlength: 100, hint: "仅后台可见，客户看不到" }) +
        '<div class="banner info" style="padding:10px 12px;font-size:12px">卡密在客户门户「账户与充值」里兑换后直接入账；未使用的卡密可随时作废。</div>',
      onSave: async function () {
        var cnt = parseInt($("#rcCount").value || "1", 10);
        var amt = yuanToCents($("#rcAmt").value), bonus = yuanToCents($("#rcBonus").value);
        if (!(cnt >= 1)) { toast("数量至少为 1", true); return true; }
        if (cnt > 200) { toast("单次最多生成 200 张", true); return true; }
        if (amt <= 0) { toast("面额需大于 0", true); return true; }
        if (bonus < 0) { toast("赠送不能为负", true); return true; }
        var res = await adm("/redeem-codes", { method: "POST", body: {
          count: cnt, amountCents: amt, bonusCents: bonus, note: ($("#rcNote").value || "").trim()
        }});
        toast("已生成 " + res.items.length + " 张卡密");
        A.billingTab = "redeem";
        loadBilling();
      }
    });
  }

  /* ======================= 价目表 ======================= */
  async function loadPrices() {
    A.data.rules = await adm("/price-rules");
    renderPrices();
  }
  function renderPrices() {
    var rows = A.data.rules || [];
    $("#view").innerHTML =
      '<div class="page-head">' +
        '<div><h1>价目表</h1><div class="desc">按功能设置对客户售价。</div></div>' +
        '<div class="actions">' +
          '<button type="button" class="btn ghost sm" data-aa="reload">' + IC.refresh + ' 刷新</button>' +
          '<button type="button" class="btn" data-aa="new-rule">' + IC.plus + ' 新增计费规则</button>' +
        '</div>' +
      '</div>' +
      '<div class="card card-pad"><div class="table-wrap"><table class="tbl"><thead><tr>' +
        '<th>规则键</th><th>名称</th><th>单位</th><th>计量字段</th><th class="num">售价（元）</th><th>启用</th><th class="num">排序</th><th class="right">操作</th>' +
      '</tr></thead><tbody>' +
      (rows.length ? rows.map(function (r) {
        return '<tr data-rule-row="' + esc(r.key) + '">' +
          '<td><span class="mono tiny" style="color:#b6d2ff">' + esc(r.key) + '</span>' + (r.module ? '<div class="cell-sub">' + esc(r.module) + '</div>' : "") + '</td>' +
          '<td><input class="input" data-rl="label" value="' + esc(r.label) + '" style="min-width:140px"></td>' +
          '<td><input class="input" data-rl="unit" value="' + esc(r.unit) + '" style="width:66px"></td>' +
          '<td><input class="input" data-rl="unitField" value="' + esc(r.unitField || "") + '" placeholder="—" style="width:86px"></td>' +
          '<td class="num"><input class="input" data-rl="price" type="number" step="0.01" min="0" value="' + (Number(r.priceCents || 0) / 100) + '" style="width:88px;text-align:right"></td>' +
          '<td><input type="checkbox" class="ck" data-rl="enabled"' + (r.enabled ? " checked" : "") + '></td>' +
          '<td class="num"><input class="input" data-rl="sort" type="number" value="' + r.sort + '" style="width:64px;text-align:right"></td>' +
          '<td class="right"><div class="row" style="gap:2px;flex-wrap:nowrap;justify-content:flex-end">' +
            '<button type="button" class="link-btn" data-aa="save-rule-row" data-key="' + esc(r.key) + '">保存</button>' +
            '<button type="button" class="link-btn danger" data-aa="del-rule" data-key="' + esc(r.key) + '">删除</button>' +
          '</div></td></tr>';
      }).join("") : '<tr><td colspan="8"><div class="empty">还没有计费规则，点击右上角「新增计费规则」添加</div></td></tr>') +
      '</tbody></table></div></div>';
  }
  function openRuleDrawer() {
    openDrawer({
      title: "新增计费规则", sub: "设置某个模块或模型的对客售价。", saveText: "保存规则",
      html:
        fieldHtml({ id: "prKey", label: "规则键", placeholder: "model:xxxx 或 video:video", hint: "例如 video:video 或 model:<模型ID>" }) +
        fieldHtml({ id: "prLabel", label: "名称", placeholder: "例如：演示视频活动价" }) +
        '<div class="form-grid">' +
          fieldHtml({ id: "prUnit", label: "单位", value: "条" }) +
          fieldHtml({ id: "prUnitField", label: "计量字段", placeholder: "如 duration", hint: "按次计费留空；按分钟填 duration" }) +
        '</div>' +
        '<div class="form-grid">' +
          fieldHtml({ id: "prPrice", label: "单价（元）", type: "number", step: "0.01", min: "0.01", placeholder: "1.00" }) +
          fieldHtml({ id: "prSort", label: "排序（小在前）", type: "number", value: 100 }) +
        '</div>' +
        '<div class="field"><label>启用状态</label><label class="sw"><input type="checkbox" id="prEnabled" checked><span class="sw-track"></span><span>立即启用</span></label></div>',
      onSave: async function () {
        var key = ($("#prKey").value || "").trim();
        if (!key) { toast("请填写规则键", true); return true; }
        var price = yuanToCents($("#prPrice").value);
        if (price <= 0) { toast("单价需大于 0", true); return true; }
        await adm("/price-rules", { method: "POST", body: {
          key: key, label: ($("#prLabel").value || "").trim(), unit: ($("#prUnit").value || "条").trim(),
          unitField: ($("#prUnitField").value || "").trim(), priceCents: price,
          enabled: $("#prEnabled").checked, sort: parseInt($("#prSort").value || "100", 10) || 100
        }});
        toast("规则已保存");
        loadPrices();
      }
    });
  }

  /* ======================= 上游账户（积分余额 / 成本 / Key） ======================= */
  async function loadUpstream() {
    var results = await Promise.all([adm("/upstream-account"), adm("/upstream-keys")]);
    A.data.account = results[0];
    A.data.keys = results[1];
    renderUpstream();
  }
  function renderUpstream() {
    var a = A.data.account || {};
    var keys = A.data.keys || [];
    var bal = a.balance || {};
    var low = !!a.lowBalance;
    var tokBad = !!(a.hasToken && bal.code === "wrong_token");

    var banner = low
      ? '<div class="banner warn"><span class="ic">' + IC.alert + '</span><span>余额偏低：当前 <b>' + Math.round(bal.points || 0) + ' 积分</b>，低于预警阈值 ' +
        fmtInt(a.lowBalancePoints) + ' 积分，请尽快充值。</span><a href="https://ggai.quantv.com/" target="_blank" rel="noopener">打开上游平台 ↗</a></div>'
      : "";

    var balVal = bal.ok
      ? fmtInt(Math.round(bal.points || 0)) + ' <small>积分</small>'
      : '<span class="val txt ' + (tokBad ? "bad" : "warn") + '">未获取</span>';
    var balFoot = bal.ok
      ? ("更新于 " + fmtTime(bal.fetchedAt) + " · 缓存 2 分钟")
      : (tokBad ? "令牌格式不对，无法查询余额" : "尚未查询，保存令牌后自动查询");

    var tokenBadge = a.hasToken
      ? '<span class="badge ' + (tokBad ? "b-warn" : "b-unused") + '"><span class="d"></span>' + (tokBad ? "格式不对（存的是 API Key）" : "已配置 " + esc(a.tokenMasked || "")) + '</span>'
      : '<span class="badge b-disabled"><span class="d"></span>未配置</span>';

    $("#view").innerHTML =
      '<div class="page-head">' +
        '<div><h1>上游账户</h1><div class="desc">管理上游积分余额、成本单价与 API Key。</div></div>' +
        '<div class="actions"><button type="button" class="btn ghost sm" data-aa="refresh-upstream">' + IC.refresh + ' 刷新余额</button></div>' +
      '</div>' +
      banner +
      '<div class="kpi-grid up-kpi">' +
        '<div class="kpi"><div class="lab"><span class="ic">' + IC.cloud + '</span>上游积分余额</div>' +
          '<div class="val" style="color:' + (bal.ok ? (low ? "#ff9d9d" : "#7fe3b4") : "#f3d79b") + '">' + balVal + '</div>' +
          '<div class="foot"><span>' + esc(balFoot) + '</span></div></div>' +
        '<div class="kpi"><div class="lab"><span class="ic">!</span>低余额预警阈值</div>' +
          '<div class="val">' + fmtInt(a.lowBalancePoints || 0) + ' <small>积分</small></div>' +
          '<div class="foot"><span>低于此值时在概览提醒充值</span></div></div>' +
        '<div class="kpi"><div class="lab"><span class="ic">¥</span>积分成本单价</div>' +
          '<div class="val">' + (a.pointPrice > 0 ? ('¥' + a.pointPrice + ' <small>/ 100 积分</small>') : '<span class="val txt warn">未设置</span>') + '</div>' +
          '<div class="foot"><span>改价后自动重算历史作品成本</span></div></div>' +
      '</div>' +
      '<div class="card card-pad">' +
        '<div class="card-head"><div><h3>上游账户设置</h3><div class="sub">上游成本 = 上游平台实际扣的积分 × 积分单价</div></div>' +
          '<span class="sp"></span><a class="btn ghost sm" href="https://ggai.quantv.com/" target="_blank" rel="noopener">打开上游平台登录 ↗</a></div>' +
        '<div class="form-grid">' +
          '<div class="field"><label for="uaPrice">每 100 积分成本（元）</label>' +
            '<input class="input" id="uaPrice" type="number" step="0.01" min="0" value="' + (a.pointPrice > 0 ? a.pointPrice : "") + '" placeholder="例如 8.33">' +
            '<span class="hint">例：100 元买 1200 积分 → 100 × 100 ÷ 1200 ≈ 8.33</span></div>' +
          '<div class="field"><label for="uaLow">低余额预警阈值（积分）</label>' +
            '<input class="input" id="uaLow" type="number" step="1" min="0" value="' + Number(a.lowBalancePoints || 0) + '">' +
            '<span class="hint">当前余额低于该值时提醒充值</span></div>' +
        '</div>' +
        '<div class="sub-sep"></div>' +
        '<div class="sub-head"><span class="st">余额查询令牌</span>' + tokenBadge + '<span class="sp"></span>' +
          '<button type="button" class="link-btn' + (a.hasToken ? " danger" : "") + '" data-aa="clear-upstream-token"' + (a.hasToken ? "" : " disabled") + '>清除令牌</button></div>' +
        (tokBad ? '<div class="tok-bad">现在存的是 API Key（sk_ 开头），只能提交生成、不能查余额；请改填网页登录后的 token（eyJ 开头）。</div>' : "") +
        '<div class="tok-row">' +
          '<input class="input" id="uaToken" type="password" autocomplete="off" placeholder="' + (a.hasToken ? "留空则不改，粘贴新 token 可覆盖" : "粘贴网页登录后的 token（eyJ 开头）") + '">' +
        '</div>' +
        '<div class="row" style="margin-top:16px"><span class="hint">保存时会顺带查询一次最新余额。</span><span class="sp"></span>' +
          '<button type="button" class="btn" data-aa="save-upstream">保存并查询余额</button></div>' +
      '</div>' +
      '<div class="card card-pad">' +
        '<div class="card-head"><div><h3>上游 API Key（上游平台 AI）</h3><div class="sub">用于提交生成请求；Key 只存服务端库，列表仅显示脱敏串，客户永远拿不到上游 Key</div></div>' +
          '<span class="sp"></span><button type="button" class="btn ghost sm" data-aa="new-key">' + IC.plus + ' 添加 Key</button></div>' +
        '<div class="table-wrap"><table class="tbl"><thead><tr>' +
          '<th>备注</th><th>Key</th><th>状态</th><th class="num">优先级</th><th>最近使用</th><th>最近错误</th><th class="right">操作</th>' +
        '</tr></thead><tbody>' +
        (keys.length ? keys.map(function (k) {
          return '<tr>' +
            '<td><span class="cell-strong">' + esc(k.label || "-") + '</span></td>' +
            '<td><code class="mono tiny" style="color:#b6d2ff">' + esc(k.masked) + '</code></td>' +
            '<td>' + (k.status === "active" ? '<span class="badge b-unused"><span class="d"></span>启用中</span>' : '<span class="badge b-disabled"><span class="d"></span>已停用</span>') + '</td>' +
            '<td class="num">' + k.priority + '</td>' +
            '<td class="muted tiny">' + (k.lastUsedAt ? esc(fmtTime(k.lastUsedAt)) : "—") + '</td>' +
            '<td class="muted tiny">' + (k.lastError ? esc(k.lastError) : "—") + '</td>' +
            '<td class="right"><div class="row" style="gap:0;flex-wrap:nowrap;justify-content:flex-end">' +
              '<button type="button" class="link-btn' + (k.status === "active" ? " danger" : "") + '" data-aa="toggle-key" data-id="' + k.id + '" data-status="' + esc(k.status) + '">' + (k.status === "active" ? "停用" : "启用") + '</button>' +
              '<button type="button" class="link-btn danger" data-aa="del-key" data-id="' + k.id + '" data-label="' + esc(k.label || k.masked || "") + '">删除</button>' +
            '</div></td></tr>';
        }).join("") : '<tr><td colspan="7"><div class="empty">还没有配置上游 Key，点击右上角「添加 Key」</div></td></tr>') +
        '</tbody></table></div>' +
      '</div>';
  }
  function openKeyDrawer() {
    openDrawer({
      title: "添加上游 Key", sub: "粘贴上游平台（ggai.quantv.com）的 API Key，列表只显示脱敏串。", saveText: "添加 Key",
      html:
        '<div class="field"><label for="ukKey">上游平台 API Key</label>' +
          '<input class="input" id="ukKey" autocomplete="off" placeholder="ggai.quantv.com → 设置 → API Key（整串粘贴）">' +
          '<span class="hint">Key 只存服务端库，客户永远拿不到，由平台统一调用并按价目表扣客户余额。</span></div>' +
        '<div class="form-grid">' +
          fieldHtml({ id: "ukLabel", label: "备注", placeholder: "例如：主账号" }) +
          fieldHtml({ id: "ukPrio", label: "优先级（小优先）", type: "number", value: 100 }) +
        '</div>',
      onSave: async function () {
        var apiKey = ($("#ukKey").value || "").trim();
        if (!apiKey) { toast("请粘贴上游平台 Key", true); return true; }
        await adm("/upstream-keys", { method: "POST", body: {
          apiKey: apiKey, label: ($("#ukLabel").value || "").trim(), priority: parseInt($("#ukPrio").value || "100", 10) || 100
        }});
        toast("已添加上游 Key");
        loadUpstream();
      }
    });
  }

  /* ======================= 收款与门户 ======================= */
  async function loadSettings() {
    A.data.settings = await adm("/settings");
    renderSettings();
  }
  function renderSettings() {
    var s = A.data.settings || {};
    var qrs = s.qrs || [];
    var maxQrs = s.maxQrs || 9;
    var qrHtml = qrs.length ? qrs.map(function (q) {
      return '<div class="qr-card">' +
        '<img src="' + esc(q.url) + '" alt="' + esc(q.title || "收款码") + '">' +
        '<div class="qr-ops"><input class="input" data-qtitle="' + esc(q.id) + '" maxlength="20" placeholder="标题，如：微信" value="' + esc(q.title || "") + '">' +
        '<button type="button" class="btn ghost sm" data-aa="save-qr-title" data-qid="' + esc(q.id) + '">保存</button></div>' +
        '<button type="button" class="link-btn danger del-qr" data-aa="del-qr" data-qid="' + esc(q.id) + '">删除这张</button>' +
      '</div>';
    }).join("") : '<div class="qr-card empty">未上传收款码</div>';

    $("#view").innerHTML =
      '<div class="page-head">' +
        '<div><h1>收款与门户</h1><div class="desc">配置客户门户的平台信息、收款方式与收款码。</div></div>' +
        '<div class="actions">' +
          '<button type="button" class="btn ghost sm" data-aa="reload">' + IC.refresh + ' 刷新</button>' +
          '<button type="button" class="btn" data-aa="save-settings">保存设置</button>' +
        '</div>' +
      '</div>' +
      '<div class="two-col">' +
        '<div class="card card-pad">' +
          '<div class="card-head"><div><h3>平台信息</h3><div class="sub">展示在客户门户的顶部与充值页</div></div></div>' +
          '<div class="field"><label for="stName">平台名称</label><input class="input" id="stName" value="' + esc(s.platformName || "") + '"></div>' +
          '<div class="field" style="margin-top:14px"><label for="stInfo">充值说明</label><textarea class="input" id="stInfo" style="min-height:110px">' + esc(s.rechargeInfo || "") + '</textarea></div>' +
        '</div>' +
        '<div class="card card-pad">' +
          '<div class="card-head"><div><h3>收款方式与收款码</h3><div class="sub">客户下单时可见</div></div></div>' +
          '<div class="field"><label for="stAccounts">收款方式 / 账号</label><textarea class="input" id="stAccounts" style="min-height:80px" placeholder="例如：微信转账：wx_xxx（备注激活码后四位）&#10;支付宝：xxx@qq.com">' + esc(s.paymentAccounts || "") + '</textarea></div>' +
          '<div style="margin-top:14px">' +
            '<div class="field-row" style="margin-bottom:8px"><label style="font-size:11.5px;color:var(--ink-3);font-weight:550">收款码图片</label>' +
              '<span class="hint">' + ((s.hasQr || qrs.length) ? ("已上传 " + qrs.length + " / " + maxQrs + " 张") : ("未上传，最多 " + maxQrs + " 张")) + '</span></div>' +
            '<div class="qr-grid">' + qrHtml +
              '<label class="upload-tile">＋ 添加收款码<input type="file" id="stQr" accept="image/*" multiple></label>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>';
  }

  /* ======================= 全局事件委托 ======================= */
  document.addEventListener("click", async function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    var copyEl = t.closest("[data-copy]");
    if (copyEl) { copyCode(copyEl.getAttribute("data-copy") || ""); return; }
    if (t.closest("#gsearchBtn")) { A.focusSearch = true; A.section = "codes"; loadSection(); return; }
    var sec = t.closest("[data-sec]");
    if (sec) { A.section = sec.getAttribute("data-sec") || "overview"; loadSection(); return; }
    var go = t.closest("[data-go]");
    if (go) {
      var target = go.getAttribute("data-go") || "overview";
      var tab = go.getAttribute("data-tab");
      if (target === "billing" && tab) A.billingTab = tab;
      A.section = target; loadSection(); return;
    }
    var of = t.closest("[data-of]");
    if (of) { A.orderFilter = of.getAttribute("data-of") || "all"; renderOrders(); return; }
    var af = t.closest("[data-af]");
    if (af) { A.alsFilter = af.getAttribute("data-af") || "all"; renderAlsRows(); return; }
    var bt = t.closest("[data-bt]");
    if (bt) { A.billingTab = bt.getAttribute("data-bt") || "packages"; loadBilling(); return; }
    var btn = t.closest("[data-aa]");
    if (!btn) return;
    var aa = btn.getAttribute("data-aa");
    try {
      if (aa === "reload") { loadSection(); return; }
      if (aa === "logout") {
        try { await rawFetch("/admin/api/logout", { method: "POST", headers: { "X-Admin-Token": A.token } }); } catch (e) { /* ignore */ }
        clearToken(); A.free = false; renderLogin(""); return;
      }

      /* ----- 激活码 ----- */
      if (aa === "open-create-code") { openCodeDrawer("create"); return; }
      if (aa === "clear-code-sel") { A.codeSel = {}; renderCodeRows(); return; }
      if (aa === "batch-copy-codes") { var cpy = selectedCodeList(); if (cpy.length) copyMany(cpy); return; }
      if (aa === "batch-edit-codes") { openCodeDrawer("batch"); return; }
      if (aa === "batch-disable-codes") {
        var selRows = (A.data.codes || []).filter(function (r) { return !!A.codeSel[r.code]; });
        var targets = selRows.filter(function (r) { return r.status === "unused"; }).map(function (r) { return r.code; });
        if (!targets.length) { toast("所选激活码中没有可停用的未使用码", true); return; }
        var skipped = selRows.length - targets.length;
        openConfirm({
          title: "停用 " + targets.length + " 个激活码？",
          desc: "停用后这些激活码将无法再激活新设备，列表状态会变为「已停用」；已绑定的客户与已激活的码不受影响。",
          codes: targets, okText: "确认停用", danger: true,
          hint: skipped ? ("所选中有 " + skipped + " 个已激活 / 已停用的激活码，将自动跳过。") : "",
          onOk: async function () {
            var res = await adm("/codes/batch", { method: "POST", body: { action: "disable", codes: targets } });
            toast("已停用 " + res.disabled + " 个激活码" + (res.skipped ? "，跳过 " + res.skipped + " 个" : ""));
            loadCodes();
          }
        });
        return;
      }
      if (aa === "edit-code") { openCodeDrawer("edit", btn.getAttribute("data-code") || ""); return; }
      if (aa === "disable-code") {
        var dc = btn.getAttribute("data-code") || "";
        openConfirm({
          title: "停用激活码？", desc: "停用后该激活码将无法再激活新设备，列表状态会变为「已停用」；已绑定的客户不受影响。",
          codes: [dc], okText: "确认停用", danger: true,
          onOk: async function () {
            await adm("/codes/" + encodeURIComponent(dc), { method: "DELETE" });
            toast("已停用 " + dc);
            loadCodes();
          }
        });
        return;
      }

      /* ----- ALS 授权码 ----- */
      if (aa === "open-create-als") { openAlsDrawer("create"); return; }
      if (aa === "edit-als") { openAlsDrawer("edit", btn.getAttribute("data-code") || ""); return; }
      if (aa === "unbind-als") {
        var uc = btn.getAttribute("data-code") || "";
        openConfirm({
          title: "解绑授权码设备？", desc: "解绑后原电脑立即失效，客户需在新电脑用「" + uc + "」重新激活。",
          codes: [uc], okText: "确认解绑", danger: true,
          onOk: async function () {
            await adm("/als-licenses/" + encodeURIComponent(uc), { method: "PATCH", body: { unbind: true } });
            toast("已解绑 " + uc);
            loadAls();
          }
        });
        return;
      }
      if (aa === "disable-als") {
        var dc2 = btn.getAttribute("data-code") || "";
        openConfirm({
          title: "停用授权码？", desc: "停用后该授权码无法再激活或续期，后台可随时恢复。",
          codes: [dc2], okText: "确认停用", danger: true,
          onOk: async function () {
            await adm("/als-licenses/" + encodeURIComponent(dc2), { method: "PATCH", body: { status: "revoked" } });
            toast("已停用 " + dc2);
            loadAls();
          }
        });
        return;
      }

      /* ----- 用户与余额 ----- */
      if (aa === "search-users") { loadUsers($("#userQ") ? $("#userQ").value : ""); return; }
      if (aa === "adjust") { openAdjustDrawer(btn); return; }
      if (aa === "toggle-user") {
        var uid = btn.getAttribute("data-id"), uname = btn.getAttribute("data-name") || "";
        var curSt = btn.getAttribute("data-status");
        if (curSt === "active") {
          openConfirm({
            title: "停用账号「" + uname + "」？", desc: "停用后该客户将无法登录客户端，余额与数据保留，可随时重新启用。",
            okText: "确认停用", danger: true,
            onOk: async function () {
              await adm("/users/" + encodeURIComponent(uid) + "/status", { method: "POST", body: { status: "disabled" } });
              toast("已停用「" + uname + "」");
              loadUsers();
            }
          });
        } else {
          await adm("/users/" + encodeURIComponent(uid) + "/status", { method: "POST", body: { status: "active" } });
          toast("已启用「" + uname + "」");
          loadUsers();
        }
        return;
      }
      if (aa === "unbind") {
        var uid2 = btn.getAttribute("data-id"), uname2 = btn.getAttribute("data-name") || "";
        openConfirm({
          title: "解绑「" + uname2 + "」绑定的电脑？", desc: "解绑后原电脑立即失效，客户需在新电脑用激活码 + 密码重新激活绑定。",
          okText: "确认解绑", danger: true,
          onOk: async function () {
            await adm("/users/" + encodeURIComponent(uid2) + "/unbind", { method: "POST" });
            toast("已解绑设备");
            loadUsers();
          }
        });
        return;
      }
      if (aa === "reset-pw") { openResetPwDrawer(btn); return; }

      /* ----- 充值订单 ----- */
      if (aa === "confirm-order") {
        var oid = btn.getAttribute("data-id"), oamt = parseInt(btn.getAttribute("data-amt") || "0", 10), ouser = btn.getAttribute("data-user") || "";
        openConfirm({
          title: "确认已收到客户转账？",
          desc: "确认后将立即给客户「" + ouser + "」入账 " + money(oamt) + "，该操作不可撤销。",
          okText: "确认到账",
          onOk: async function () {
            await adm("/orders/" + encodeURIComponent(oid) + "/confirm", { method: "POST" });
            toast("已确认到账");
            loadOrders();
          }
        });
        return;
      }
      if (aa === "reject-order") {
        var rid = btn.getAttribute("data-id");
        openConfirm({
          title: "退回待支付？", desc: "退回后订单回到「待支付」状态，客户可重新提交转账凭证。", okText: "退回待支付", danger: true,
          onOk: async function () {
            await adm("/orders/" + encodeURIComponent(rid) + "/reject", { method: "POST" });
            toast("已退回待支付");
            loadOrders();
          }
        });
        return;
      }

      /* ----- 充值与卡密 ----- */
      if (aa === "new-pkg") { openPkgDrawer(null); return; }
      if (aa === "edit-pkg") {
        var pid = btn.getAttribute("data-id");
        var pkg = (A.data.packages || []).filter(function (p) { return p.id === pid; })[0];
        if (pkg) openPkgDrawer(pkg);
        return;
      }
      if (aa === "del-pkg") {
        var dpid = btn.getAttribute("data-id") || "";
        openConfirm({
          title: "删除套餐 " + dpid + "？", desc: "删除后客户门户不再展示该套餐；已生成的订单不受影响。", okText: "确认删除", danger: true,
          onOk: async function () {
            await adm("/packages/" + encodeURIComponent(dpid), { method: "DELETE" });
            toast("已删除套餐 " + dpid);
            loadBilling();
          }
        });
        return;
      }
      if (aa === "new-redeem") { openRedeemDrawer(); return; }
      if (aa === "disable-redeem") {
        var rcode = btn.getAttribute("data-code") || "";
        openConfirm({
          title: "作废卡密？", desc: "作废后该卡密无法再兑换；已使用的卡密不受影响。", codes: [rcode], okText: "确认作废", danger: true,
          onOk: async function () {
            await adm("/redeem-codes/" + encodeURIComponent(rcode), { method: "DELETE" });
            toast("已作废 " + rcode);
            loadBilling();
          }
        });
        return;
      }

      /* ----- 价目表 ----- */
      if (aa === "new-rule") { openRuleDrawer(); return; }
      if (aa === "save-rule-row") {
        var key = btn.getAttribute("data-key") || "";
        var row = document.querySelector('[data-rule-row="' + key.replace(/"/g, '\\"') + '"]');
        if (!row) return;
        var g = function (n) { return row.querySelector('[data-rl="' + n + '"]'); };
        await adm("/price-rules", { method: "POST", body: {
          key: key, label: (g("label").value || "").trim(), unit: (g("unit").value || "").trim(), unitField: (g("unitField").value || "").trim(),
          priceCents: yuanToCents(g("price").value), enabled: g("enabled").checked, sort: parseInt(g("sort").value || "100", 10) || 100
        }});
        toast("已保存 " + key);
        loadPrices();
        return;
      }
      if (aa === "del-rule") {
        var dkey = btn.getAttribute("data-key") || "";
        openConfirm({
          title: "删除规则 " + dkey + "？", desc: "删除后该功能将按默认规则计费，请确认已不再需要此规则。", okText: "确认删除", danger: true,
          onOk: async function () {
            await adm("/price-rules/" + encodeURIComponent(dkey), { method: "DELETE" });
            toast("已删除 " + dkey);
            loadPrices();
          }
        });
        return;
      }

      /* ----- 上游账户 ----- */
      if (aa === "refresh-upstream") {
        var rs = await adm("/upstream-account/refresh", { method: "POST" });
        var rb = rs.balance || {};
        toast(rb.ok ? "余额已刷新：" + Math.round(rb.points) + " 积分" : (rb.error || "查询失败"), !rb.ok);
        loadUpstream(); return;
      }
      if (aa === "save-upstream") {
        var ub = {
          pointPrice: parseFloat($("#uaPrice").value || "0") || 0,
          lowBalancePoints: parseFloat($("#uaLow").value || "0") || 0
        };
        var tk = ($("#uaToken").value || "").trim();
        if (tk) ub.sessionToken = tk;
        var ru = await adm("/upstream-account", { method: "PUT", body: ub });
        var rub = ru.balance || {};
        toast(rub.ok ? "已保存，当前余额 " + Math.round(rub.points) + " 积分" : "已保存" + (rub.error ? "（余额：" + rub.error + "）" : ""), !rub.ok && !!tk);
        loadUpstream(); return;
      }
      if (aa === "clear-upstream-token") {
        openConfirm({
          title: "清除已保存的上游登录令牌？", desc: "清除后将无法查询上游积分余额（不影响已有 API Key 提交生成）。", okText: "确认清除", danger: true,
          onOk: async function () {
            await adm("/upstream-account", { method: "PUT", body: {
              clearToken: true,
              pointPrice: parseFloat(($("#uaPrice") || {}).value || "0") || 0,
              lowBalancePoints: parseFloat(($("#uaLow") || {}).value || "0") || 0
            }});
            toast("已清除令牌");
            loadUpstream();
          }
        });
        return;
      }
      if (aa === "new-key") { openKeyDrawer(); return; }
      if (aa === "toggle-key") {
        var kid = btn.getAttribute("data-id");
        var nextSt = btn.getAttribute("data-status") === "active" ? "disabled" : "active";
        await adm("/upstream-keys/" + kid + "/status", { method: "POST", body: { status: nextSt } });
        toast(nextSt === "active" ? "已启用该 Key" : "已停用该 Key");
        loadUpstream(); return;
      }
      if (aa === "del-key") {
        var dkid = btn.getAttribute("data-id");
        var dklabel = btn.getAttribute("data-label") || "";
        openConfirm({
          title: "删除上游 Key？", desc: "删除「" + dklabel + "」后不再用它提交生成，请求会自动切换到其他可用 Key。", okText: "确认删除", danger: true,
          onOk: async function () {
            await adm("/upstream-keys/" + dkid, { method: "DELETE" });
            toast("已删除");
            loadUpstream();
          }
        });
        return;
      }

      /* ----- 收款与门户 ----- */
      if (aa === "save-qr-title") {
        var qid = btn.getAttribute("data-qid") || "";
        var tin = document.querySelector('[data-qtitle="' + qid.replace(/"/g, '\\"') + '"]');
        await adm("/settings/qr/" + encodeURIComponent(qid), { method: "PATCH", body: { title: tin ? (tin.value || "").trim() : "" } });
        toast("标题已保存");
        loadSettings(); return;
      }
      if (aa === "del-qr") {
        var dqid = btn.getAttribute("data-qid") || "";
        openConfirm({
          title: "删除这张收款码？", desc: "删除后客户下单时将看不到这张收款码。", okText: "确认删除", danger: true,
          onOk: async function () {
            await adm("/settings/qr/" + encodeURIComponent(dqid), { method: "DELETE" });
            toast("已删除收款码");
            loadSettings();
          }
        });
        return;
      }
      if (aa === "save-settings") {
        await adm("/settings", { method: "PUT", body: {
          platformName: ($("#stName").value || "").trim(),
          rechargeInfo: ($("#stInfo").value || "").trim(),
          paymentAccounts: ($("#stAccounts").value || "").trim()
        }});
        toast("设置已保存");
        loadSettings(); return;
      }
    } catch (e) {
      if ((e && e.message) !== "登录已过期") toast((e && e.message) || "操作失败", true);
    }
  });

  document.addEventListener("change", async function (ev) {
    var t = ev.target;
    if (!t || !t.getAttribute) return;
    try {
      if (t.id === "codeCheckAll") {
        var rows = filteredCodes();
        if (t.checked) rows.forEach(function (r) { A.codeSel[r.code] = 1; });
        else A.codeSel = {};
        renderCodeRows();
        return;
      }
      if (t.classList && t.classList.contains("code-row-ck")) {
        var c = t.getAttribute("data-code") || "";
        if (t.checked) A.codeSel[c] = 1; else delete A.codeSel[c];
        renderCodeRows();
        return;
      }
      if (t.id === "codePlanFilter") {
        A.codePlan = t.value || "all";
        pruneSelection();
        renderCodeRows();
        return;
      }
      if (t.id === "alsPlanFilter") {
        A.alsPlan = t.value || "all";
        renderAlsRows();
        return;
      }
      if (t.id === "stQr" && t.files && t.files.length) {
        var files = Array.prototype.slice.call(t.files);
        t.value = "";
        var ok = 0, fail = "";
        for (var i = 0; i < files.length; i++) {
          try {
            await rawFetch(ADMIN_API + "/settings/qr", { method: "POST", headers: { "X-Admin-Token": A.token, "Content-Type": files[i].type || "image/png" }, body: files[i] });
            ok++;
          } catch (e) { fail = (e && e.message) || "上传失败"; break; }
        }
        if (ok && !fail) toast(files.length > 1 ? "已上传 " + ok + " 张收款码" : "收款码已上传");
        else if (ok && fail) toast("已上传 " + ok + " 张，" + fail, true);
        else toast(fail || "上传失败", true);
        loadSettings();
      }
    } catch (e) {
      if ((e && e.message) !== "登录已过期") toast((e && e.message) || "操作失败", true);
    }
  });

  document.addEventListener("input", function (ev) {
    var t = ev.target;
    if (!t || !t.id) return;
    if (t.id === "codeSearch") {
      A.codeQuery = t.value || "";
      pruneSelection();
      renderCodeRows();
    }
    if (t.id === "alsSearch") {
      A.alsQuery = t.value || "";
      renderAlsRows();
    }
  });

  document.addEventListener("keydown", function (ev) {
    var t = ev.target;
    if (ev.key === "Escape") {
      if ($("#drawerMask")) { closeDrawerDom(); return; }
      if ($("#confirmMask")) { closeConfirm(); return; }
      return;
    }
    if ((ev.metaKey || ev.ctrlKey) && String(ev.key || "").toLowerCase() === "k") {
      ev.preventDefault();
      A.focusSearch = true; A.section = "codes"; loadSection(); return;
    }
    if (ev.key === "Enter" && t && t.id === "userQ") {
      ev.preventDefault();
      loadUsers(t.value);
    }
  });

  /* ---------------- 启动 ---------------- */
  async function boot() {
    var DOWN = "本地服务未响应，请确认软件已启动后刷新本页";
    var REMOTE = "当前不是从本机地址打开，无法免密登录，请输入管理口令（本机浏览器打开 http://127.0.0.1:8899/ui/platform/admin.html 可免口令）";
    if (!A.token) {
      $("#admRoot").innerHTML = waitingCard("正在连接本地服务…");
      if (!(await autoLogin())) { renderLogin(A.autoDenied ? REMOTE : DOWN); return; }
    }
    try {
      await rawFetch("/admin/api/me", { headers: { "X-Admin-Token": A.token } });
      renderShell();
      loadSection();
    } catch (e) {
      /* rawFetch 401 已切到登录；这里只兜底本地服务暂时连不上的情况（旧令牌 + 网络错误） */
      if (e && e.message === "网络错误，请稍后重试") {
        clearToken();
        $("#admRoot").innerHTML = waitingCard("正在连接本地服务…");
        if (!(await autoLogin())) { renderLogin(DOWN); return; }
        try {
          await rawFetch("/admin/api/me", { headers: { "X-Admin-Token": A.token } });
          renderShell();
          loadSection();
        } catch (e2) {
          if (e2 && e2.message === "网络错误，请稍后重试") renderLogin(DOWN);
        }
      }
    }
  }
  boot();
})();
