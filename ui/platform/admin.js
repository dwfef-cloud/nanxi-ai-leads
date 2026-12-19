/* 创作平台 · 运营后台（激活码 / 充值确认 / 套餐 / 卡密 / 价目表 / 上游 Key / 收款设置） */
(function () {
  "use strict";
  var ADMIN_API = "/api/platform/admin";
  var TOKEN_KEY = "platform_admin_token_v1";
  var A = { token: "", section: "overview", data: {} };
  try { A.token = localStorage.getItem(TOKEN_KEY) || ""; } catch (e) { /* ignore */ }

  function $(s, r) { return (r || document).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function esc(v) {
    return String(v === null || v === undefined ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function money(c) { return "¥" + (Number(c || 0) / 100).toFixed(2); }
  function yuanToCents(v) { var n = parseFloat(v); return isNaN(n) ? 0 : Math.round(n * 100); }
  function fmtTime(iso) { if (!iso) return ""; var d = new Date(iso); if (isNaN(d.getTime())) return iso; function p(n) { return n < 10 ? "0" + n : "" + n; } return (d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes()); }
  var toastTimer = null;
  function toast(msg, err) {
    var el = $("#toast"); el.textContent = msg; el.className = "toast" + (err ? " err" : ""); el.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { el.hidden = true; }, err ? 4200 : 2400);
  }

  async function rawFetch(url, opts) {
    var res;
    try { res = await fetch(url, opts); } catch (e) { throw new Error("网络错误，请稍后重试"); }
    var data = null; try { data = await res.json(); } catch (e) { data = null; }
    if (res.status === 401 && url.indexOf("/admin/api/login") < 0) {
      clearToken(); renderLogin("登录已过期，请重新登录");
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
  function renderLogin(msg) {
    $("#admRoot").innerHTML =
      '<div class="adm-login"><form class="card" id="admLoginForm">' +
        '<div class="brand"><span class="logo">运</span><span>运营后台</span></div>' +
        '<div class="tiny muted">使用管理后台口令登录（与主系统管理后台同一口令）。</div>' +
        '<div class="field"><label>管理口令</label><input class="input" id="admPw" type="password" placeholder="输入管理口令" autocomplete="current-password" required></div>' +
        (msg ? '<div class="work-err">' + esc(msg) + '</div>' : "") +
        '<button class="btn block" type="submit">登录</button>' +
        '<div class="tiny muted" style="text-align:center"><a href="./index.html">← 返回客户门户</a></div>' +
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
  var SECTIONS = [
    ["overview", "概览"], ["codes", "激活码"], ["users", "用户与余额"], ["orders", "充值订单"],
    ["packages", "充值套餐"], ["redeem", "充值卡密"], ["prices", "价目表"], ["keys", "上游 Key"], ["settings", "收款设置"]
  ];
  function renderShell() {
    $("#admRoot").innerHTML =
      '<header class="topbar">' +
        '<div class="brand"><span class="logo">运</span><span>创作平台 · 运营后台</span></div>' +
        '<span class="sp"></span>' +
        '<a class="btn ghost sm" href="./index.html" target="_blank">打开客户门户 ↗</a>' +
        '<button type="button" class="btn ghost sm" id="admLogout">退出</button>' +
      '</header>' +
      '<div class="adm-layout">' +
        '<nav class="adm-nav" id="admNav">' + SECTIONS.map(function (s) {
          return '<button type="button" data-sec="' + s[0] + '" class="' + (s[0] === A.section ? "on" : "") + '">' + s[1] + '</button>';
        }).join("") + '</nav>' +
        '<div class="adm-main" id="admMain"></div>' +
      '</div>';
    $("#admLogout").addEventListener("click", async function () {
      try { await rawFetch("/admin/api/logout", { method: "POST", headers: { "X-Admin-Token": A.token } }); } catch (e) { /* ignore */ }
      clearToken(); renderLogin("");
    });
  }
  function loadSection() {
    $$("#admNav [data-sec]").forEach(function (b) { b.classList.toggle("on", b.getAttribute("data-sec") === A.section); });
    var main = $("#admMain");
    main.innerHTML = '<div class="empty">加载中…</div>';
    var fn = { overview: loadOverview, codes: loadCodes, users: loadUsers, orders: loadOrders, packages: loadPackages, redeem: loadRedeem, prices: loadPrices, keys: loadKeys, settings: loadSettings }[A.section];
    if (fn) fn();
  }

  /* ---------------- 概览 ---------------- */
  async function loadOverview() {
    var o = await adm("/overview");
    $("#admMain").innerHTML =
      '<div class="row"><h2>平台概览</h2><span class="sp"></span><button type="button" class="btn ghost sm" data-aa="reload">刷新</button></div>' +
      '<div class="stat-grid">' +
        '<div class="stat"><div class="k">注册账号</div><div class="v">' + o.users + ' <span class="tiny muted">（启用 ' + o.activeUsers + '）</span></div></div>' +
        '<div class="stat"><div class="k">用户余额合计</div><div class="v">' + money(o.totalBalanceCents) + '</div></div>' +
        '<div class="stat"><div class="k">累计充值（订单+卡密）</div><div class="v">' + money(o.totalRechargedCents) + '</div></div>' +
        '<div class="stat"><div class="k">累计消费（净）</div><div class="v">' + money(o.totalConsumedCents) + '</div></div>' +
        '<div class="stat"><div class="k">待确认充值订单</div><div class="v" style="color:' + (o.pendingOrders ? "#fcd34d" : "#fff") + '">' + o.pendingOrders + '</div></div>' +
        '<div class="stat"><div class="k">作品总数</div><div class="v">' + o.works + '</div></div>' +
        '<div class="stat"><div class="k">未使用激活码</div><div class="v">' + o.unusedActivationCodes + '</div></div>' +
        '<div class="stat"><div class="k">未使用卡密</div><div class="v">' + o.unusedRedeemCodes + '</div></div>' +
      '</div>' +
      '<div class="notice">差价模式：客户在平台按价目表付费充值 → 平台用统一上游 Key（熊猫 AI）批量充值/消耗 → 后台「价目表」控制每个功能的售价，即为毛利空间。待确认订单请到「充值订单」里核对到账后点确认。</div>';
  }

  /* ---------------- 激活码 ---------------- */
  async function loadCodes() {
    var rows = await adm("/codes");
    A.data.codes = rows;
    $("#admMain").innerHTML =
      '<div class="row"><h2>激活码</h2><span class="sp"></span><button type="button" class="btn ghost sm" data-aa="reload">刷新</button></div>' +
      '<div class="card card-pad">' +
        '<div class="form-row">' +
          '<div class="field narrow"><label>数量</label><input class="input" id="codeCount" type="number" min="1" max="200" value="1"></div>' +
          '<div class="field"><label>备注（客户名 / 渠道）</label><input class="input" id="codeNote" placeholder="例如：张三 / 抖音引流"></div>' +
          '<button type="button" class="btn" data-aa="gen-codes">生成激活码</button>' +
        '</div>' +
        '<div class="tiny muted">一个激活码只能激活一个账号（账号登录名就是激活码）；把激活码发给客户，客户在门户「首次激活」里自己设密码。</div>' +
      '</div>' +
      '<div class="card card-pad"><div class="tbl-wrap"><table class="table"><thead><tr><th>激活码</th><th>状态</th><th>备注</th><th>使用账号</th><th>生成时间</th><th>操作</th></tr></thead><tbody>' +
      (rows.length ? rows.map(function (r) {
        var st = r.status === "unused" ? '<span class="badge ok">未使用</span>' : r.status === "used" ? '<span class="badge">已激活</span>' : '<span class="badge err">已停用</span>';
        return '<tr><td><span class="code-cell" data-copy="' + esc(r.code) + '" title="点击复制">' + esc(r.code) + '</span></td><td>' + st + '</td><td>' + esc(r.note || "") + '</td><td>' + esc(r.userName || "") + '</td><td>' + esc(fmtTime(r.createdAt)) + '</td>' +
          '<td>' + (r.status === "unused" ? '<button type="button" class="btn ghost sm" data-aa="disable-code" data-code="' + esc(r.code) + '">停用</button>' : "") + '</td></tr>';
      }).join("") : '<tr><td colspan="6" class="muted" style="text-align:center;padding:16px">还没有激活码</td></tr>') +
      '</tbody></table></div></div>';
  }

  /* ---------------- 用户 ---------------- */
  async function loadUsers(q) {
    var rows = await adm("/users" + (q ? "?q=" + encodeURIComponent(q) : ""));
    A.data.users = rows;
    $("#admMain").innerHTML =
      '<div class="row"><h2>用户与余额</h2><span class="sp"></span>' +
        '<input class="input" id="userQ" style="width:200px" placeholder="搜索激活码 / 昵称" value="' + esc(q || "") + '">' +
        '<button type="button" class="btn ghost sm" data-aa="search-users">搜索</button></div>' +
      '<div class="card card-pad"><div class="tbl-wrap"><table class="table"><thead><tr><th>昵称</th><th>激活码</th><th class="num">余额</th><th class="num">累计充值</th><th class="num">累计消费</th><th class="num">作品</th><th>状态</th><th>注册时间</th><th>操作</th></tr></thead><tbody>' +
      (rows.length ? rows.map(function (u) {
        return '<tr><td>' + esc(u.name) + '</td><td><span class="code-cell" data-copy="' + esc(u.code) + '">' + esc(u.code) + '</span></td>' +
          '<td class="num"><b>' + money(u.balanceCents) + '</b></td><td class="num">' + money(u.totalRechargeCents) + '</td><td class="num">' + money(u.totalConsumedCents) + '</td><td class="num">' + u.worksCount + '</td>' +
          '<td>' + (u.status === "active" ? '<span class="badge ok">正常</span>' : '<span class="badge err">已停用</span>') + '</td><td>' + esc(fmtTime(u.createdAt)) + '</td>' +
          '<td><div class="row" style="gap:5px">' +
            '<button type="button" class="btn ghost sm" data-aa="adjust" data-id="' + esc(u.id) + '" data-name="' + esc(u.name) + '">调余额</button>' +
            '<button type="button" class="btn ghost sm" data-aa="toggle-user" data-id="' + esc(u.id) + '" data-status="' + esc(u.status) + '">' + (u.status === "active" ? "停用" : "启用") + '</button>' +
            '<button type="button" class="btn ghost sm" data-aa="reset-pw" data-id="' + esc(u.id) + '" data-name="' + esc(u.name) + '">重置密码</button>' +
          '</div></td></tr>';
      }).join("") : '<tr><td colspan="9" class="muted" style="text-align:center;padding:16px">暂无用户</td></tr>') +
      '</tbody></table></div></div>';
  }

  /* ---------------- 充值订单 ---------------- */
  var ORDER_STATUS = { pending: ["待支付", "warn"], submitted: ["已提交凭证", "run"], paid: ["已到账", "ok"], cancelled: ["已取消", ""] };
  async function loadOrders(status) {
    var rows = await adm("/orders" + (status ? "?status=" + encodeURIComponent(status) : ""));
    $("#admMain").innerHTML =
      '<div class="row"><h2>充值订单</h2><span class="sp"></span>' +
        '<select class="input" id="orderStatus" style="width:150px">' +
          ['', 'submitted', 'pending', 'paid', 'cancelled'].map(function (s) {
            return '<option value="' + s + '"' + ((status || "") === s ? " selected" : "") + '>' + (s ? ORDER_STATUS[s][0] : "全部状态") + '</option>';
          }).join("") +
        '</select><button type="button" class="btn ghost sm" data-aa="filter-orders">筛选</button></div>' +
      '<div class="card card-pad" style="gap:9px">' +
      (rows.length ? rows.map(function (o) {
        var st = ORDER_STATUS[o.status] || [o.status, ""];
        return '<div class="order-item"><div class="row"><b>' + esc(o.userName || "") + ' <span class="tiny muted">' + esc(o.userCode || "") + '</span></b>' +
          '<span class="badge">' + esc(o.title) + '</span><span class="sp"></span><span class="badge ' + st[1] + '">' + st[0] + '</span></div>' +
          '<div class="row"><span>应付 <b>' + money(o.amountCents) + '</b></span>' + (o.bonusCents ? '<span class="muted">赠送 ' + money(o.bonusCents) + '</span>' : "") + '<span class="muted">到账 ' + money(o.totalCents) + '</span>' +
          '<span class="muted tiny">' + esc(o.id) + '</span><span class="muted tiny">' + esc(fmtTime(o.createdAt)) + '</span></div>' +
          (o.memo ? '<div class="tiny" style="color:#fcd34d">客户凭证备注：' + esc(o.memo) + '</div>' : "") +
          '<div class="row">' + (o.status === "pending" || o.status === "submitted"
            ? '<button type="button" class="btn sm" data-aa="confirm-order" data-id="' + esc(o.id) + '" data-amt="' + o.totalCents + '">确认到账</button>' +
              (o.status === "submitted" ? '<button type="button" class="btn ghost sm" data-aa="reject-order" data-id="' + esc(o.id) + '">退回待支付</button>' : "")
            : '<span class="tiny muted">' + (o.paidAt ? "确认时间 " + esc(fmtTime(o.paidAt)) : "订单已关闭") + '</span>') +
          '</div></div>';
      }).join("") : '<div class="empty">暂无订单</div>') + '</div>';
  }

  /* ---------------- 套餐 ---------------- */
  async function loadPackages() {
    var rows = await adm("/packages");
    A.data.packages = rows;
    $("#admMain").innerHTML =
      '<div class="row"><h2>充值套餐</h2><span class="sp"></span><button type="button" class="btn ghost sm" data-aa="reload">刷新</button></div>' +
      '<div class="card card-pad">' +
        '<div class="form-row">' +
          '<div class="field narrow"><label>编号（可留空自动生成）</label><input class="input" id="pkgId" placeholder="pkg_200"></div>' +
          '<div class="field narrow"><label>名称</label><input class="input" id="pkgTitle" placeholder="200 元"></div>' +
          '<div class="field narrow"><label>金额（元）</label><input class="input" id="pkgAmt" type="number" min="1" step="1"></div>' +
          '<div class="field narrow"><label>赠送（元）</label><input class="input" id="pkgBonus" type="number" min="0" step="1" value="0"></div>' +
          '<div class="field narrow"><label>排序</label><input class="input" id="pkgSort" type="number" value="100"></div>' +
          '<button type="button" class="btn" data-aa="save-pkg">保存套餐</button>' +
        '</div>' +
      '</div>' +
      '<div class="card card-pad"><div class="tbl-wrap"><table class="table"><thead><tr><th>编号</th><th>名称</th><th class="num">充值金额</th><th class="num">赠送</th><th class="num">到账</th><th>状态</th><th class="num">排序</th><th>操作</th></tr></thead><tbody>' +
      rows.map(function (p) {
        return '<tr><td>' + esc(p.id) + '</td><td>' + esc(p.title) + '</td><td class="num">' + money(p.amountCents) + '</td><td class="num">' + money(p.bonusCents) + '</td><td class="num"><b>' + money(p.amountCents + p.bonusCents) + '</b></td>' +
          '<td>' + (p.enabled ? '<span class="badge ok">上架</span>' : '<span class="badge">下架</span>') + '</td><td class="num">' + p.sort + '</td>' +
          '<td><div class="row" style="gap:5px"><button type="button" class="btn ghost sm" data-aa="edit-pkg" data-id="' + esc(p.id) + '">编辑</button>' +
          '<button type="button" class="btn ghost sm" data-aa="del-pkg" data-id="' + esc(p.id) + '">删除</button></div></td></tr>';
      }).join("") + '</tbody></table></div></div>';
  }

  /* ---------------- 卡密 ---------------- */
  async function loadRedeem() {
    var rows = await adm("/redeem-codes");
    $("#admMain").innerHTML =
      '<div class="row"><h2>充值卡密</h2><span class="sp"></span><button type="button" class="btn ghost sm" data-aa="reload">刷新</button></div>' +
      '<div class="card card-pad"><div class="form-row">' +
        '<div class="field narrow"><label>数量</label><input class="input" id="rcCount" type="number" value="5" min="1" max="200"></div>' +
        '<div class="field narrow"><label>面额（元）</label><input class="input" id="rcAmt" type="number" min="1" step="1" placeholder="100"></div>' +
        '<div class="field narrow"><label>赠送（元）</label><input class="input" id="rcBonus" type="number" min="0" step="1" value="0"></div>' +
        '<div class="field"><label>备注</label><input class="input" id="rcNote" placeholder="例如：双12 活动 / 渠道张三"></div>' +
        '<button type="button" class="btn" data-aa="gen-redeem">生成卡密</button></div>' +
        '<div class="tiny muted">卡密可发给客户，在门户「账户与充值」里兑换直接到账；同事可在「激活码」之外作为充值渠道。</div></div>' +
      '<div class="card card-pad"><div class="tbl-wrap"><table class="table"><thead><tr><th>卡密</th><th class="num">面额</th><th class="num">赠送</th><th>状态</th><th>批次</th><th>备注</th><th>使用人</th><th>操作</th></tr></thead><tbody>' +
      (rows.length ? rows.map(function (r) {
        var st = r.status === "unused" ? '<span class="badge ok">未使用</span>' : r.status === "used" ? '<span class="badge">已使用</span>' : '<span class="badge err">已作废</span>';
        return '<tr><td><span class="code-cell" data-copy="' + esc(r.code) + '">' + esc(r.code) + '</span></td><td class="num">' + money(r.amountCents) + '</td><td class="num">' + money(r.bonusCents) + '</td><td>' + st + '</td><td class="muted tiny">' + esc(r.batch) + '</td><td>' + esc(r.note || "") + '</td><td>' + esc(r.usedByName || "") + '</td>' +
          '<td>' + (r.status === "unused" ? '<button type="button" class="btn ghost sm" data-aa="disable-redeem" data-code="' + esc(r.code) + '">作废</button>' : "") + '</td></tr>';
      }).join("") : '<tr><td colspan="8" class="muted" style="text-align:center;padding:16px">还没有卡密</td></tr>') +
      '</tbody></table></div></div>';
  }

  /* ---------------- 价目表 ---------------- */
  async function loadPrices() {
    var rows = await adm("/price-rules");
    $("#admMain").innerHTML =
      '<div class="row"><h2>价目表（按次定价）</h2><span class="sp"></span><button type="button" class="btn ghost sm" data-aa="reload">刷新</button></div>' +
      '<div class="notice">规则键：<code>模块:类型</code>（如 <code>video:video</code>、<code>store:video</code>、<code>avatar:video</code>、<code>bokuan:video</code>、<code>bokuan:stitch</code>），或 <code>model:&lt;模型ID&gt;</code> 给单个模型单独定价（优先于模块价）。按分钟计费的规则在「计量字段」填 <code>duration</code>，扣费 = 单价 × 时长。</div>' +
      '<div class="card card-pad"><div class="form-row">' +
        '<div class="field"><label>规则键</label><input class="input" id="prKey" placeholder="model:xxxx 或 video:video"></div>' +
        '<div class="field"><label>名称</label><input class="input" id="prLabel" placeholder="例如：演示视频活动价"></div>' +
        '<div class="field narrow"><label>单位</label><input class="input" id="prUnit" value="条"></div>' +
        '<div class="field narrow"><label>计量字段</label><input class="input" id="prUnitField" placeholder="如 duration"></div>' +
        '<div class="field narrow"><label>单价（元）</label><input class="input" id="prPrice" type="number" step="0.01" min="0.01"></div>' +
        '<div class="field narrow"><label>排序</label><input class="input" id="prSort" type="number" value="100"></div>' +
        '<button type="button" class="btn" data-aa="save-rule">保存规则</button></div></div>' +
      '<div class="card card-pad"><div class="tbl-wrap"><table class="table"><thead><tr><th>规则键</th><th>名称</th><th>单位</th><th>计量字段</th><th class="num">单价（元）</th><th>启用</th><th class="num">排序</th><th>操作</th></tr></thead><tbody>' +
      rows.map(function (r) {
        return '<tr data-rule-row="' + esc(r.key) + '">' +
          '<td><code>' + esc(r.key) + '</code></td>' +
          '<td><input class="input" data-rl="label" value="' + esc(r.label) + '" style="min-width:150px"></td>' +
          '<td><input class="input" data-rl="unit" value="' + esc(r.unit) + '" style="width:70px"></td>' +
          '<td><input class="input" data-rl="unitField" value="' + esc(r.unitField || "") + '" style="width:90px"></td>' +
          '<td><input class="input" data-rl="price" type="number" step="0.01" value="' + (r.priceCents / 100) + '" style="width:95px"></td>' +
          '<td><input type="checkbox" data-rl="enabled"' + (r.enabled ? " checked" : "") + '></td>' +
          '<td><input class="input" data-rl="sort" type="number" value="' + r.sort + '" style="width:70px"></td>' +
          '<td><div class="row" style="gap:5px"><button type="button" class="btn sm" data-aa="save-rule-row" data-key="' + esc(r.key) + '">保存</button>' +
          '<button type="button" class="btn ghost sm" data-aa="del-rule" data-key="' + esc(r.key) + '">删除</button></div></td></tr>';
      }).join("") + '</tbody></table></div></div>';
  }

  /* ---------------- 上游 Key ---------------- */
  async function loadKeys() {
    var rows = await adm("/upstream-keys");
    $("#admMain").innerHTML =
      '<div class="row"><h2>上游 Key（熊猫 AI）</h2><span class="sp"></span><button type="button" class="btn ghost sm" data-aa="reload">刷新</button></div>' +
      '<div class="card card-pad"><div class="form-row">' +
        '<div class="field"><label>熊猫平台 Key</label><input class="input" id="ukKey" placeholder="ggai.quantv.com → 设置 → API Key（整串粘贴）" autocomplete="off"></div>' +
        '<div class="field narrow"><label>备注</label><input class="input" id="ukLabel" placeholder="主账号"></div>' +
        '<div class="field narrow"><label>优先级（小优先）</label><input class="input" id="ukPrio" type="number" value="100"></div>' +
        '<button type="button" class="btn" data-aa="add-key">添加 Key</button></div>' +
        '<div class="tiny muted">Key 只存服务端库，列表仅显示脱敏串；客户永远拿不到上游 Key，由平台统一调用并按你的价目表扣客户余额（你赚差价）。</div></div>' +
      '<div class="card card-pad"><div class="tbl-wrap"><table class="table"><thead><tr><th>备注</th><th>Key</th><th>状态</th><th class="num">优先级</th><th>最近使用</th><th>最近错误</th><th>操作</th></tr></thead><tbody>' +
      (rows.length ? rows.map(function (k) {
        return '<tr><td>' + esc(k.label || "-") + '</td><td><code>' + esc(k.masked) + '</code></td>' +
          '<td>' + (k.status === "active" ? '<span class="badge ok">启用</span>' : '<span class="badge">已停用</span>') + '</td>' +
          '<td class="num">' + k.priority + '</td><td>' + esc(fmtTime(k.lastUsedAt)) + '</td><td class="muted tiny">' + esc(k.lastError || "") + '</td>' +
          '<td><div class="row" style="gap:5px"><button type="button" class="btn ghost sm" data-aa="toggle-key" data-id="' + k.id + '" data-status="' + esc(k.status) + '">' + (k.status === "active" ? "停用" : "启用") + '</button>' +
          '<button type="button" class="btn ghost sm" data-aa="del-key" data-id="' + k.id + '">删除</button></div></td></tr>';
      }).join("") : '<tr><td colspan="7" class="muted" style="text-align:center;padding:16px">还没有配置上游 Key</td></tr>') +
      '</tbody></table></div></div>';
  }

  /* ---------------- 收款设置 ---------------- */
  async function loadSettings() {
    var s = await adm("/settings");
    $("#admMain").innerHTML =
      '<div class="row"><h2>收款与门户设置</h2><span class="sp"></span><button type="button" class="btn ghost sm" data-aa="reload">刷新</button></div>' +
      '<div class="card card-pad">' +
        '<div class="field"><label>平台名称</label><input class="input" id="stName" value="' + esc(s.platformName || "") + '"></div>' +
        '<div class="field"><label>充值说明</label><textarea class="input" id="stInfo" style="min-height:70px">' + esc(s.rechargeInfo || "") + '</textarea></div>' +
        '<div class="field"><label>收款方式 / 账号（展示给客户）</label><textarea class="input" id="stAccounts" style="min-height:84px" placeholder="例如：微信转账：wx_xxx（备注激活码后四位）&#10;支付宝：xxx@qq.com">' + esc(s.paymentAccounts || "") + '</textarea></div>' +
        '<div class="row"><label class="btn ghost sm upload-btn" style="position:relative;overflow:hidden">＋ 上传收款码图片<input type="file" id="stQr" accept="image/*" style="position:absolute;inset:0;opacity:0"></label>' +
          '<span class="tiny muted" id="stQrMsg">' + (s.hasQr ? "已上传收款码（客户下单时可见）" : "未上传收款码") + '</span>' +
          '<span class="sp"></span><button type="button" class="btn" data-aa="save-settings">保存设置</button></div>' +
        (s.hasQr ? '<div class="qr-box"><img src="/api/platform/recharge/qr?v=' + encodeURIComponent(s.qrVersion || "") + '" alt="收款码"></div>' : "") +
      '</div>';
  }

  /* ---------------- 事件 ---------------- */
  var root = $("#admRoot");
  root.addEventListener("click", async function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    var sec = t.closest("[data-sec]");
    if (sec) { A.section = sec.getAttribute("data-sec"); loadSection(); return; }
    var copyEl = t.closest("[data-copy]");
    if (copyEl) {
      try { await navigator.clipboard.writeText(copyEl.getAttribute("data-copy")); toast("已复制：" + copyEl.getAttribute("data-copy")); }
      catch (e) { prompt("复制", copyEl.getAttribute("data-copy")); }
      return;
    }
    var btn = t.closest("[data-aa]");
    if (!btn) return;
    var aa = btn.getAttribute("data-aa");
    try {
      if (aa === "reload") { loadSection(); return; }
      if (aa === "gen-codes") {
        var cnt = parseInt($("#codeCount").value || "1", 10);
        var note = ($("#codeNote").value || "").trim();
        var res = await adm("/codes", { method: "POST", body: { count: cnt, note: note } });
        toast("已生成 " + res.items.length + " 个激活码");
        loadCodes(); return;
      }
      if (aa === "disable-code") {
        if (!confirm("停用激活码 " + btn.getAttribute("data-code") + " ？")) return;
        await adm("/codes/" + encodeURIComponent(btn.getAttribute("data-code")), { method: "DELETE" });
        toast("已停用"); loadCodes(); return;
      }
      if (aa === "search-users") { loadUsers(($("#userQ").value || "").trim()); return; }
      if (aa === "adjust") {
        var name = btn.getAttribute("data-name");
        var y = prompt("给「" + name + "」调整余额（元）：正数=加余额，负数=扣余额", "100");
        if (y === null) return;
        var memo = prompt("调整原因（记入流水）", "运营调整") || "运营调整";
        await adm("/users/" + btn.getAttribute("data-id") + "/adjust", { method: "POST", body: { amountCents: yuanToCents(y), memo: memo } });
        toast("余额已调整"); loadUsers($("#userQ") ? ($("#userQ").value || "").trim() : ""); return;
      }
      if (aa === "toggle-user") {
        var cur = btn.getAttribute("data-status");
        var next = cur === "active" ? "disabled" : "active";
        if (next === "disabled" && !confirm("停用该账号后客户将无法登录，确定？")) return;
        await adm("/users/" + btn.getAttribute("data-id") + "/status", { method: "POST", body: { status: next } });
        toast(next === "active" ? "已启用" : "已停用"); loadUsers($("#userQ") ? ($("#userQ").value || "").trim() : ""); return;
      }
      if (aa === "reset-pw") {
        var pw = prompt("给「" + btn.getAttribute("data-name") + "」设置新密码（6 位以上）：", "");
        if (!pw) return;
        await adm("/users/" + btn.getAttribute("data-id") + "/reset-password", { method: "POST", body: { password: pw } });
        toast("密码已重置，请把新密码发给客户"); return;
      }
      if (aa === "filter-orders") { loadOrders($("#orderStatus").value || ""); return; }
      if (aa === "confirm-order") {
        if (!confirm("确认已收到客户转账？确认后将立即给客户余额入账 " + money(parseInt(btn.getAttribute("data-amt"), 10)) + "（不可撤销）")) return;
        await adm("/orders/" + btn.getAttribute("data-id") + "/confirm", { method: "POST" });
        toast("已确认到账"); loadOrders($("#orderStatus") ? $("#orderStatus").value : ""); return;
      }
      if (aa === "reject-order") {
        await adm("/orders/" + btn.getAttribute("data-id") + "/reject", { method: "POST" });
        toast("已退回待支付"); loadOrders($("#orderStatus") ? $("#orderStatus").value : ""); return;
      }
      if (aa === "save-pkg") {
        var body = {
          id: ($("#pkgId").value || "").trim(), title: ($("#pkgTitle").value || "").trim(),
          amountCents: yuanToCents($("#pkgAmt").value), bonusCents: yuanToCents($("#pkgBonus").value), sort: parseInt($("#pkgSort").value || "100", 10)
        };
        await adm("/packages", { method: "POST", body: body });
        toast("套餐已保存"); loadPackages(); return;
      }
      if (aa === "edit-pkg") {
        var pk = (A.data.packages || []).filter(function (p) { return p.id === btn.getAttribute("data-id"); })[0];
        if (pk) { $("#pkgId").value = pk.id; $("#pkgTitle").value = pk.title; $("#pkgAmt").value = pk.amountCents / 100; $("#pkgBonus").value = pk.bonusCents / 100; $("#pkgSort").value = pk.sort; }
        return;
      }
      if (aa === "del-pkg") {
        if (!confirm("删除套餐 " + btn.getAttribute("data-id") + " ？已生成的订单不受影响。")) return;
        await adm("/packages/" + encodeURIComponent(btn.getAttribute("data-id")), { method: "DELETE" });
        toast("已删除"); loadPackages(); return;
      }
      if (aa === "gen-redeem") {
        var res2 = await adm("/redeem-codes", { method: "POST", body: {
          count: parseInt($("#rcCount").value || "1", 10), amountCents: yuanToCents($("#rcAmt").value),
          bonusCents: yuanToCents($("#rcBonus").value), note: ($("#rcNote").value || "").trim()
        }});
        toast("已生成 " + res2.items.length + " 张卡密"); loadRedeem(); return;
      }
      if (aa === "disable-redeem") {
        if (!confirm("作废卡密 " + btn.getAttribute("data-code") + " ？")) return;
        await adm("/redeem-codes/" + encodeURIComponent(btn.getAttribute("data-code")), { method: "DELETE" });
        toast("已作废"); loadRedeem(); return;
      }
      if (aa === "save-rule") {
        await adm("/price-rules", { method: "POST", body: {
          key: ($("#prKey").value || "").trim(), label: ($("#prLabel").value || "").trim(), unit: ($("#prUnit").value || "条").trim(),
          unitField: ($("#prUnitField").value || "").trim(), priceCents: yuanToCents($("#prPrice").value), sort: parseInt($("#prSort").value || "100", 10)
        }});
        toast("规则已保存"); loadPrices(); return;
      }
      if (aa === "save-rule-row") {
        var key = btn.getAttribute("data-key");
        var row = document.querySelector('[data-rule-row="' + key + '"]');
        if (!row) return;
        var g = function (n) { return row.querySelector('[data-rl="' + n + '"]'); };
        await adm("/price-rules", { method: "POST", body: {
          key: key, label: g("label").value.trim(), unit: g("unit").value.trim(), unitField: g("unitField").value.trim(),
          priceCents: yuanToCents(g("price").value), enabled: g("enabled").checked, sort: parseInt(g("sort").value || "100", 10)
        }});
        toast("已保存 " + key); return;
      }
      if (aa === "del-rule") {
        if (!confirm("删除规则 " + btn.getAttribute("data-key") + " ？")) return;
        await adm("/price-rules/" + encodeURIComponent(btn.getAttribute("data-key")), { method: "DELETE" });
        toast("已删除"); loadPrices(); return;
      }
      if (aa === "add-key") {
        var apiKey = ($("#ukKey").value || "").trim();
        if (!apiKey) { toast("请粘贴熊猫平台 Key", true); return; }
        await adm("/upstream-keys", { method: "POST", body: { apiKey: apiKey, label: ($("#ukLabel").value || "").trim(), priority: parseInt($("#ukPrio").value || "100", 10) } });
        toast("已添加上游 Key"); loadKeys(); return;
      }
      if (aa === "toggle-key") {
        var stt = btn.getAttribute("data-status") === "active" ? "disabled" : "active";
        await adm("/upstream-keys/" + btn.getAttribute("data-id") + "/status", { method: "POST", body: { status: stt } });
        toast(stt === "active" ? "已启用" : "已停用"); loadKeys(); return;
      }
      if (aa === "del-key") {
        if (!confirm("删除这个上游 Key？")) return;
        await adm("/upstream-keys/" + btn.getAttribute("data-id"), { method: "DELETE" });
        toast("已删除"); loadKeys(); return;
      }
      if (aa === "save-settings") {
        await adm("/settings", { method: "PUT", body: {
          platformName: ($("#stName").value || "").trim(), rechargeInfo: ($("#stInfo").value || "").trim(), paymentAccounts: ($("#stAccounts").value || "").trim()
        }});
        toast("设置已保存"); loadSettings(); return;
      }
    } catch (e) { toast(e.message || "操作失败", true); }
  });
  root.addEventListener("change", async function (ev) {
    var t = ev.target;
    if (t && t.id === "stQr" && t.files && t.files[0]) {
      try {
        await rawFetch(ADMIN_API + "/settings/qr", { method: "POST", headers: { "X-Admin-Token": A.token, "Content-Type": t.files[0].type || "image/png" }, body: t.files[0] });
        toast("收款码已上传"); loadSettings();
      } catch (e) { toast(e.message || "上传失败", true); }
    }
  });

  /* ---------------- 启动 ---------------- */
  async function boot() {
    if (!A.token) { renderLogin(""); return; }
    try {
      await rawFetch("/admin/api/me", { headers: { "X-Admin-Token": A.token } });
      renderShell();
      loadSection();
    } catch (e) { /* rawFetch 401 已切到登录 */ }
  }
  boot();
})();
