// 数据优先从系统后端 /ipc 读取；独立打开（file://）或后端未启动时回退静态 data.js。
// 2026-12-08：话术库已接进系统数据层，不再只是前端静态展示。
let DATA = window.PLAYBOOK_DATA || {};
let INDUSTRIES = DATA.industries || [];
let KEYWORDS = DATA.keywords || [];
let COMMENTS = DATA.comments || [];
let DELIVERY = DATA.delivery || [];
let COMPLIANCE = DATA.compliance || [];
let SOURCES = DATA.sources || [];
let DATA_SOURCE = "本地静态数据";
let SYS_STATUS = null;
const CAN_IPC = /^https?:$/.test(location.protocol);

const VIEW_TITLES = {
  overview: "总览",
  industries: "行业方案库",
  keywords: "关键词工作台",
  comments: "评论话术库",
  delivery: "产品化交付",
  compliance: "合规与来源",
  search: "全局搜索",
  export: "导出与复用"
};

const state = {
  view: "overview",
  keywordPage: 1,
  commentPage: 1,
  searchType: "all"
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[char]));
const includes = (value, query) => String(value ?? "").toLowerCase().includes(String(query ?? "").toLowerCase());
const unique = (items) => Array.from(new Set(items.filter(Boolean)));

// ── 系统数据桥接 ──────────────────────────────────────────────────────────
// POST /ipc/{channel}，外层 packet.data 是通道返回值。
async function ipc(channel, args = {}) {
  const resp = await fetch(`/ipc/${channel}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ args: [args] })
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const packet = await resp.json();
  if (!packet || packet.success === false) throw new Error((packet && packet.error) || "通道未接通");
  const data = packet.data;
  if (data && data.success === false) throw new Error(data.error || data.msg || "系统返回失败");
  return data;
}

function applyData(lib, source) {
  if (!lib || !Array.isArray(lib.industries) || !Array.isArray(lib.comments)) return false;
  DATA = lib;
  INDUSTRIES = lib.industries || [];
  KEYWORDS = lib.keywords || [];
  COMMENTS = lib.comments || [];
  DELIVERY = lib.delivery || [];
  COMPLIANCE = lib.compliance || [];
  SOURCES = lib.sources || [];
  DATA_SOURCE = source;
  return true;
}

function installedInfo() {
  return (SYS_STATUS && SYS_STATUS.installed) ? SYS_STATUS.installed : {};
}

function updateSourceBadge() {
  const el = $("#sys-source");
  if (!el) return;
  const dot = $("#sys-dot");
  const info = installedInfo();
  const online = DATA_SOURCE === "系统数据库";
  if (dot) dot.classList.toggle("off", !online);
  el.textContent = online
    ? `系统数据库 · 已接入 ${info.industryCount || 0} 个行业 / ${info.variants || 0} 条话术 · ${INDUSTRIES.length} 行业 / ${COMMENTS.length} 评论可读`
    : `${DATA_SOURCE} · ${INDUSTRIES.length} 行业 / ${COMMENTS.length} 评论`;
}

async function refreshStatus() {
  try { SYS_STATUS = await ipc("get-playbook-status", {}); } catch (e) { /* 状态刷新失败不阻断展示 */ }
  updateSourceBadge();
}

async function syncPlaybook(force = false) {
  if (!CAN_IPC) { toast("当前为独立演示模式，请在系统内打开方案库"); return; }
  const btn = $("#sync-playbook");
  if (btn) { btn.disabled = true; btn.textContent = "接入中…"; }
  try {
    const data = await ipc("sync-playbook-library", { force: !!force });
    await refreshStatus();
    const info = installedInfo();
    toast(data && data.skipped
      ? `话术库已是最新：${info.industryCount || 0} 个行业已接入`
      : `已接入 ${(data && data.industries) || info.industryCount || 0} 个行业 / ${(data && data.variants) || info.variants || 0} 条话术`);
  } catch (err) {
    toast(`接入失败：${err.message || err}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "全量接入系统话术库"; }
  }
}

async function installIndustry(name) {
  if (!CAN_IPC) { toast("请在系统内打开方案库后再接入"); return; }
  const btn = document.querySelector('[data-drawer-action="install"]');
  if (btn) { btn.disabled = true; btn.textContent = "正在接入…"; }
  try {
    const data = await ipc("install-playbook-industry", { industry: name });
    toast(`已接入系统话术库：${name}（${(data && data.variants) || 0} 条评论）`);
    if (btn) btn.textContent = "✓ 已接入系统话术库";
    await refreshStatus();
  } catch (err) {
    toast(`接入失败：${err.message || err}`);
    if (btn) { btn.disabled = false; btn.textContent = "接入系统话术库"; }
  }
}

function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove("show"), 1800);
}

async function copyText(text, message = "已复制到剪贴板") {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    document.execCommand("copy");
    area.remove();
    toast(message);
  }
}

function downloadFile(filename, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  toast("文件已生成");
}

function setView(view) {
  state.view = view;
  $$(".nav-item").forEach((btn) => btn.classList.toggle("active", btn.dataset.view === view));
  $$(".view").forEach((section) => section.classList.toggle("active", section.dataset.view === view));
  $("#view-title").textContent = VIEW_TITLES[view] || view;
  window.scrollTo({ top: 0, behavior: "smooth" });
  observeReveals();
}

function observeReveals() {
  const items = $$(".view.active .reveal:not(.in)");
  if (!("IntersectionObserver" in window)) {
    items.forEach((item) => item.classList.add("in"));
    return;
  }
  const observer = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) {
        entry.target.classList.add("in");
        observer.unobserve(entry.target);
      }
    });
  }, { threshold: 0.08 });
  items.forEach((item) => observer.observe(item));
}

function badge(value) {
  const key = String(value || "").slice(0, 1).toLowerCase();
  const cls = ["a", "b", "c", "l1", "l2", "l3"].includes(key) ? key : "";
  return `<span class="tag ${cls}">${esc(value)}</span>`;
}

function fillSelect(selector, values, allLabel = "全部") {
  const select = $(selector);
  if (!select) return;
  select.innerHTML = `<option value="">${esc(allLabel)}</option>${values.map((v) => `<option>${esc(v)}</option>`).join("")}`;
}

function renderOverview() {
  const stats = [
    { label: "覆盖行业", value: INDUSTRIES.length, note: "按赛道与优先级分层" },
    { label: "高意向关键词", value: KEYWORDS.length, note: "5 类关键词意图" },
    { label: "评论话术", value: COMMENTS.length, note: "6 类话术均匀分布" },
    { label: "交付方案", value: DELIVERY.length, note: "可售卖行业包模板" }
  ];
  $("#stat-row").innerHTML = stats.map((s) => `
    <article class="stat-card reveal">
      <div class="stat-label">${esc(s.label)}</div>
      <div class="stat-value">${s.value}</div>
      <div class="stat-note">${esc(s.note)}</div>
    </article>
  `).join("");

  const priority = INDUSTRIES.filter((item) => item["优先级"] === "A").slice(0, 9);
  $("#priority-list").innerHTML = priority.map((item) => `
    <button class="priority-row" data-open-industry="${esc(item["行业"])}" type="button">
      <span class="priority-badge">A</span>
      <span><strong>${esc(item["行业"])}</strong><small>${esc(item["赛道"])} · ${esc(item["核心需求"])}</small></span>
      <span class="arrow">→</span>
    </button>
  `).join("");
}

function getIndustryFilters() {
  return {
    q: $('[data-filter="industry-search"]').value.trim(),
    priority: $('[data-filter="industry-priority"]').value,
    segment: $('[data-filter="industry-segment"]').value
  };
}

function filteredIndustries() {
  const f = getIndustryFilters();
  return INDUSTRIES.filter((item) =>
    (!f.q || [item["行业"], item["赛道"], item["核心需求"], item["主要痛点"], item["目标客户"]].some((v) => includes(v, f.q))) &&
    (!f.priority || item["优先级"] === f.priority) &&
    (!f.segment || item["赛道"] === f.segment)
  );
}

function renderIndustries() {
  const rows = filteredIndustries();
  $("#industry-count").textContent = `${rows.length} 个行业`;
  $("#industry-table").innerHTML = `
    <thead><tr><th>优先级</th><th>行业</th><th>赛道</th><th>核心需求</th><th>主要痛点</th><th>操作</th></tr></thead>
    <tbody>${rows.map((item) => `
      <tr>
        <td>${badge(item["优先级"])}</td>
        <td><strong>${esc(item["行业"])}</strong><br><span class="comment-meta">${esc(item["目标客户"])}</span></td>
        <td>${esc(item["赛道"])}</td>
        <td class="clamp">${esc(item["核心需求"])}</td>
        <td class="clamp">${esc(item["主要痛点"])}</td>
        <td><button class="mini-btn" data-open-industry="${esc(item["行业"])}" type="button">详情</button></td>
      </tr>`).join("")}</tbody>
  `;
}

function getKeywordFilters() {
  return {
    q: $('[data-filter="keyword-search"]').value.trim(),
    industry: $('[data-filter="keyword-industry"]').value,
    type: $('[data-filter="keyword-type"]').value,
    level: $('[data-filter="keyword-level"]').value
  };
}

function filteredKeywords() {
  const f = getKeywordFilters();
  return KEYWORDS.filter((item) =>
    (!f.q || [item["关键词"], item["行业"], item["配套评论钩子"]].some((v) => includes(v, f.q))) &&
    (!f.industry || item["行业"] === f.industry) &&
    (!f.type || item["关键词类型"] === f.type) &&
    (!f.level || item["意向层级"] === f.level)
  );
}

function renderPager(container, total, page, pageSize, onChange) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const current = Math.min(page, pages);
  $(container).innerHTML = `
    <button type="button" data-page="prev" ${current <= 1 ? "disabled" : ""}>←</button>
    <span>${current} / ${pages}</span>
    <button type="button" data-page="next" ${current >= pages ? "disabled" : ""}>→</button>
  `;
  $(container).onclick = (event) => {
    const btn = event.target.closest("button[data-page]");
    if (!btn || btn.disabled) return;
    onChange(btn.dataset.page === "next" ? current + 1 : current - 1);
  };
}

function renderKeywords() {
  const rows = filteredKeywords();
  const pageSize = 40;
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  state.keywordPage = Math.min(state.keywordPage, pages);
  const start = (state.keywordPage - 1) * pageSize;
  const current = rows.slice(start, start + pageSize);
  $("#keyword-count").textContent = `${rows.length} 条关键词`;
  $("#keyword-table").innerHTML = `
    <thead><tr><th>序号</th><th>行业</th><th>关键词</th><th>类型</th><th>意向</th><th>建议布局</th></tr></thead>
    <tbody>${current.map((item) => `
      <tr>
        <td>${esc(item["序号"])}</td>
        <td>${esc(item["行业"])}</td>
        <td><strong>${esc(item["关键词"])}</strong></td>
        <td>${esc(item["关键词类型"])}</td>
        <td>${badge(String(item["意向层级"]).slice(0, 2))}</td>
        <td class="clamp">${esc(item["建议布局位置"])}</td>
      </tr>`).join("")}</tbody>
  `;
  renderPager("#keyword-pager", rows.length, state.keywordPage, pageSize, (page) => {
    state.keywordPage = page;
    renderKeywords();
  });
}

function getCommentFilters() {
  return {
    q: $('[data-filter="comment-search"]').value.trim(),
    industry: $('[data-filter="comment-industry"]').value,
    type: $('[data-filter="comment-type"]').value
  };
}

function filteredComments() {
  const f = getCommentFilters();
  return COMMENTS.filter((item) =>
    (!f.q || [item["评论内容"], item["对应关键词"], item["行业"]].some((v) => includes(v, f.q))) &&
    (!f.industry || item["行业"] === f.industry) &&
    (!f.type || item["话术类型"] === f.type)
  );
}

function renderComments() {
  const rows = filteredComments();
  const pageSize = 40;
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  state.commentPage = Math.min(state.commentPage, pages);
  const start = (state.commentPage - 1) * pageSize;
  const current = rows.slice(start, start + pageSize);
  $("#comment-count").textContent = `${rows.length} 条评论`;
  $("#comment-list").innerHTML = current.map((item, index) => `
    <article class="comment-card">
      <div class="comment-card-head">
        <span class="tag">${esc(item["话术类型"])}</span>
        <span class="comment-meta">#${esc(item["序号"])}</span>
      </div>
      <p>${esc(item["评论内容"])}</p>
      <div class="comment-meta">${esc(item["行业"])} · ${esc(item["对应关键词"])}</div>
      <div class="comment-actions">
        <button class="mini-btn" data-copy-comment="${esc(item["序号"])}" type="button">复制</button>
        <button class="mini-btn" data-open-comment="${esc(item["序号"])}" type="button">详情</button>
      </div>
    </article>
  `).join("");
  renderPager("#comment-pager", rows.length, state.commentPage, pageSize, (page) => {
    state.commentPage = page;
    renderComments();
  });
}

function getDeliveryFilters() {
  return {
    q: $('[data-filter="delivery-search"]').value.trim(),
    industry: $('[data-filter="delivery-industry"]').value
  };
}

function filteredDelivery() {
  const f = getDeliveryFilters();
  return DELIVERY.filter((item) =>
    (!f.q || [item["行业"], item["买家画像"], item["核心卖点"], item["30秒介绍话术"], item["建议套餐"]].some((v) => includes(v, f.q))) &&
    (!f.industry || item["行业"] === f.industry)
  );
}

function renderDelivery() {
  const rows = filteredDelivery();
  $("#delivery-grid").innerHTML = rows.map((item) => `
    <button class="delivery-card" data-open-delivery="${esc(item["行业"])}" type="button">
      <div class="delivery-card-top">${badge(item["优先级"])}<span class="tag">${esc(item["赛道"])}</span></div>
      <h3>${esc(item["行业"])}</h3>
      <p>${esc(item["买家画像"])}</p>
      <div class="delivery-card-footer">点击查看介绍话术 / 演示流程 / 套餐</div>
    </button>
  `).join("");
}

function renderCompliance() {
  $("#compliance-table").innerHTML = `
    <thead><tr><th>风险类型</th><th>高风险示例</th><th>合规替代做法</th></tr></thead>
    <tbody>${COMPLIANCE.map((item) => `
      <tr>
        <td><strong>${esc(item["风险类型"])}</strong></td>
        <td class="clamp">${esc(item["高风险示例"])}</td>
        <td class="clamp">${esc(item["合规替代做法"])}</td>
      </tr>`).join("")}</tbody>
  `;
  $("#source-list").innerHTML = SOURCES.map((item) => `
    <div class="source-item">
      <strong>${esc(item["编号"])} · ${esc(item["来源标题"])}</strong>
      <a href="${esc(item["链接"])}" target="_blank" rel="noopener noreferrer">${esc(item["链接"])}</a>
    </div>
  `).join("");
}

function collectResults(query, type) {
  const q = query.trim();
  if (!q) return [];
  const result = [];
  if (type === "all" || type === "industry") {
    INDUSTRIES.filter((i) => [i["行业"], i["核心需求"], i["主要痛点"], i["目标客户"]].some((v) => includes(v, q)))
      .forEach((i) => result.push({ kind: "行业", title: i["行业"], desc: i["核心需求"], data: { type: "industry", value: i["行业"] } }));
  }
  if (type === "all" || type === "keyword") {
    KEYWORDS.filter((i) => includes(i["关键词"], q) || includes(i["行业"], q))
      .forEach((i) => result.push({ kind: "关键词", title: i["关键词"], desc: `${i["行业"]} · ${i["关键词类型"]} · ${i["意向层级"]}`, data: null }));
  }
  if (type === "all" || type === "comment") {
    COMMENTS.filter((i) => includes(i["评论内容"], q) || includes(i["对应关键词"], q))
      .slice(0, 80)
      .forEach((i) => result.push({ kind: "评论", title: i["评论内容"], desc: `${i["行业"]} · ${i["话术类型"]}`, data: { type: "comment", value: i["序号"] } }));
  }
  if (type === "all" || type === "delivery") {
    DELIVERY.filter((i) => [i["行业"], i["买家画像"], i["30秒介绍话术"]].some((v) => includes(v, q)))
      .forEach((i) => result.push({ kind: "交付", title: i["行业"], desc: i["买家画像"], data: { type: "delivery", value: i["行业"] } }));
  }
  return result.slice(0, 120);
}

function renderSearch() {
  const query = $("#cross-search").value;
  const results = collectResults(query, state.searchType);
  $("#search-results").innerHTML = results.length
    ? results.map((r) => `
        <button class="result-item" ${r.data ? `data-result-type="${esc(r.data.type)}" data-result-value="${esc(r.data.value)}"` : ""} type="button">
          <span class="result-kind">${esc(r.kind)}</span>
          <strong>${esc(r.title)}</strong>
          <p>${esc(r.desc)}</p>
        </button>`).join("")
    : `<div class="empty-state">${query ? "没有找到匹配内容，换个说法试试。" : "输入关键词开始跨行业、关键词、评论和交付方案搜索。"}</div>`;
  $$("#search-tabs .chip").forEach((chip) => chip.classList.toggle("active", chip.dataset.type === state.searchType));
}

function openDrawer(title, kicker, blocks, actions = []) {
  $("#drawer-title").textContent = title;
  $("#drawer-kicker").textContent = kicker;
  $("#drawer-body").innerHTML = blocks.map((block) => `
    <div class="detail-block">
      <div class="detail-label">${esc(block.label)}</div>
      <div class="detail-value">${esc(block.value)}</div>
    </div>
  `).join("") + `
    ${actions.length ? `<div class="detail-actions">${actions.map((a) => `<button class="${a.primary ? "primary-btn" : "ghost-btn"}" data-drawer-action="${esc(a.action)}" data-drawer-value="${esc(a.value)}" type="button">${esc(a.label)}</button>`).join("")}</div>` : ""}
  `;
  $("#drawer").classList.add("open");
  $("#drawer").setAttribute("aria-hidden", "false");
  $("#drawer-backdrop").classList.add("open");
}

function closeDrawer() {
  $("#drawer").classList.remove("open");
  $("#drawer").setAttribute("aria-hidden", "true");
  $("#drawer-backdrop").classList.remove("open");
}

// 把「行业方案」映射为系统 IP 人设卡字段。id 用行业名做稳定键，
// 重复点击走后端 upsert（同 id 覆盖），不会产生重复人设。
function industryToPersona(item) {
  const industry = item["行业"] || "";
  const track = item["赛道"] || "";
  const target = item["目标客户"] || "";
  const need = item["核心需求"] || "";
  const pain = item["主要痛点"] || "";
  const opener = item["私信/评论开场"] || "";
  const qualify = item["资格摸底问题"] || "";
  const avoid = item["禁用表述"] || "";
  const goal = [target, need].filter(Boolean).join("；");
  const prompt = [
    need ? `核心需求：${need}。` : "",
    pain ? `客户痛点：${pain}。` : "",
    opener ? `开场参考：${opener}` : "",
    qualify ? `资格摸底：${qualify}` : "",
    avoid ? `严禁表述：${avoid}。` : "",
    "评论要像真实同行交流，先共鸣再引导，不硬推、不留联系方式。"
  ].filter(Boolean).join("\n");
  return {
    id: `persona_playbook_${industry}`,
    category: "custom",
    name: industry,
    subtitle: track,
    role: `${industry}行业获客顾问`,
    goal: goal,
    style: "",
    prompt: prompt,
    firstPostGoal: "",
    firstPostStyle: ""
  };
}

async function setIndustryAsPersona(name) {
  const item = INDUSTRIES.find((i) => i["行业"] === name);
  if (!item) return;
  const persona = industryToPersona(item);
  const btn = document.querySelector('[data-drawer-action="set-persona"]');
  if (btn) { btn.disabled = true; btn.textContent = "正在写入…"; }
  try {
    const resp = await fetch("/ipc/upsert-playbook-persona", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ args: [persona] })
    });
    const packet = await resp.json();
    const data = packet && packet.data;
    if (!resp.ok || packet.success === false || !data || data.success !== true) {
      throw new Error((data && data.msg) || (packet && packet.error) || "写入失败");
    }
    toast(`已设为IP人设：${persona.name}（到 IP定位 查看）`);
    if (btn) { btn.textContent = "✓ 已设为IP人设"; }
  } catch (err) {
    toast(`写入失败：${err.message || err}`);
    if (btn) { btn.disabled = false; btn.textContent = "设为IP人设 →"; }
  }
}

function openIndustry(name) {
  const item = INDUSTRIES.find((i) => i["行业"] === name);
  if (!item) return;
  const kwCount = KEYWORDS.filter((k) => k["行业"] === name).length;
  const cmCount = COMMENTS.filter((c) => c["行业"] === name).length;
  openDrawer(name, "INDUSTRY PROFILE", [
    { label: "优先级 / 赛道", value: `${item["优先级"]} · ${item["赛道"]}` },
    { label: "目标客户", value: item["目标客户"] },
    { label: "核心需求", value: item["核心需求"] },
    { label: "主要痛点", value: item["主要痛点"] },
    { label: "高意向关键词", value: item["高意向关键词"] },
    { label: "评论截流话术", value: item["评论截流话术"] },
    { label: "私信 / 评论开场", value: item["私信/评论开场"] },
    { label: "资格摸底问题", value: item["资格摸底问题"] },
    { label: "禁用表述", value: item["禁用表述"] },
    { label: "关联数据", value: `${kwCount} 条关键词 · ${cmCount} 条评论` }
  ], [
    { label: "设为IP人设 →", action: "set-persona", value: name, primary: true },
    { label: "接入系统话术库", action: "install", value: name },
    { label: "查看关键词", action: "keywords", value: name },
    { label: "查看评论", action: "comments", value: name },
    { label: "查看交付方案", action: "delivery", value: name }
  ]);
}

function openComment(seq) {
  const item = COMMENTS.find((c) => String(c["序号"]) === String(seq));
  if (!item) return;
  openDrawer(`评论 #${item["序号"]}`, "COMMENT SCRIPT", [
    { label: "行业 / 赛道", value: `${item["行业"]} · ${item["赛道"]}` },
    { label: "话术类型", value: item["话术类型"] },
    { label: "对应关键词", value: item["对应关键词"] },
    { label: "评论内容", value: item["评论内容"] },
    { label: "适用场景", value: item["适用场景"] },
    { label: "使用提醒", value: item["使用提醒"] }
  ], [{ label: "复制评论", action: "copy-comment", value: item["评论内容"] }]);
}

function openDelivery(name) {
  const item = DELIVERY.find((d) => d["行业"] === name);
  if (!item) return;
  openDrawer(name, "DELIVERY PLAN", Object.keys(item).filter((k) => k !== "行业").map((key) => ({ label: key, value: item[key] })), [
    { label: "导出该行业包", action: "export-industry", value: name }
  ]);
}

function buildPackage(industryName, modules) {
  const industry = INDUSTRIES.find((i) => i["行业"] === industryName);
  if (!industry) return "";
  const lines = [`# ${industryName} · 行业获客包`, "", "> 数据来源：抖音获客系统行业话术关键词汇总表。实际发布前请结合具体视频改写，并核对平台规则与客户资质。", ""];
  if (modules.industry) {
    lines.push("## 行业痛点与目标客户", "", `目标客户：${industry["目标客户"]}`, `核心需求：${industry["核心需求"]}`, `主要痛点：${industry["主要痛点"]}`, `资格摸底：${industry["资格摸底问题"]}`, "");
  }
  if (modules.keywords) {
    lines.push("## 高意向关键词", "");
    KEYWORDS.filter((k) => k["行业"] === industryName).forEach((k) => lines.push(`- ${k["关键词"]}（${k["关键词类型"]} / ${k["意向层级"]}）`));
    lines.push("");
  }
  if (modules.comments) {
    lines.push("## 评论话术（前30条）", "");
    COMMENTS.filter((c) => c["行业"] === industryName).slice(0, 30).forEach((c) => lines.push(`- [${c["话术类型"]}] ${c["评论内容"]}`));
    lines.push("");
  }
  if (modules.delivery) {
    const d = DELIVERY.find((x) => x["行业"] === industryName);
    if (d) {
      lines.push("## 产品化交付", "", `买家画像：${d["买家画像"]}`, `核心卖点：${d["核心卖点"]}`, `介绍话术：${d["30秒介绍话术"]}`, `演示流程：${d["演示流程"]}`, `建议套餐：${d["建议套餐"]}`, `交付清单：${d["交付清单"]}`, `成功指标：${d["客户成功指标"]}`, "");
    }
  }
  if (modules.compliance) {
    lines.push("## 合规红线", "");
    COMPLIANCE.forEach((c) => lines.push(`- ${c["风险类型"]}：${c["合规替代做法"]}`));
  }
  return lines.join("\n");
}

function currentModules() {
  const modules = {};
  $$("[data-module]").forEach((input) => { modules[input.dataset.module] = input.checked; });
  return modules;
}

function updateExportPreview() {
  const name = $("#export-industry").value;
  const text = buildPackage(name, currentModules());
  $("#export-preview").textContent = text ? text.slice(0, 2600) + (text.length > 2600 ? "\n\n… 预览已截断，导出文件包含完整内容。" : "") : "选择一个行业后，这里会显示将要导出的内容结构。";
}

function initFilters() {
  const industryNames = INDUSTRIES.map((i) => i["行业"]);
  const segments = unique(INDUSTRIES.map((i) => i["赛道"]));
  const keywordTypes = unique(KEYWORDS.map((k) => k["关键词类型"]));
  const keywordLevels = unique(KEYWORDS.map((k) => k["意向层级"]));
  const commentTypes = unique(COMMENTS.map((c) => c["话术类型"]));

  fillSelect('[data-filter="industry-segment"]', segments);
  fillSelect('[data-filter="keyword-industry"]', industryNames);
  fillSelect('[data-filter="keyword-type"]', keywordTypes);
  fillSelect('[data-filter="keyword-level"]', keywordLevels);
  fillSelect('[data-filter="comment-industry"]', industryNames);
  fillSelect('[data-filter="comment-type"]', commentTypes);
  fillSelect('[data-filter="delivery-industry"]', industryNames);
  fillSelect("#export-industry", industryNames, "请选择行业");

  const mapping = {
    "industry-search": renderIndustries,
    "industry-priority": renderIndustries,
    "industry-segment": renderIndustries,
    "keyword-search": () => { state.keywordPage = 1; renderKeywords(); },
    "keyword-industry": () => { state.keywordPage = 1; renderKeywords(); },
    "keyword-type": () => { state.keywordPage = 1; renderKeywords(); },
    "keyword-level": () => { state.keywordPage = 1; renderKeywords(); },
    "comment-search": () => { state.commentPage = 1; renderComments(); },
    "comment-industry": () => { state.commentPage = 1; renderComments(); },
    "comment-type": () => { state.commentPage = 1; renderComments(); },
    "delivery-search": renderDelivery,
    "delivery-industry": renderDelivery
  };
  Object.entries(mapping).forEach(([key, fn]) => {
    const el = $(`[data-filter="${key}"]`);
    if (el) el.addEventListener(el.tagName === "INPUT" ? "input" : "change", fn);
  });

  $$("[data-clear]").forEach((btn) => btn.addEventListener("click", () => {
    const scope = btn.dataset.clear;
    const prefixes = scope === "industries" ? ["industry"] : ["comment"];
    prefixes.forEach((prefix) => {
      $$(`[data-filter^="${prefix}-"]`).forEach((el) => { el.value = ""; });
    });
    if (scope === "industries") renderIndustries();
    if (scope === "comments") { state.commentPage = 1; renderComments(); }
    if (scope === "delivery") renderDelivery();
  }));
}

function initEvents() {
  $("#nav").addEventListener("click", (event) => {
    const btn = event.target.closest(".nav-item");
    if (btn) setView(btn.dataset.view);
  });

  document.addEventListener("click", (event) => {
    const go = event.target.closest("[data-go]");
    if (go) setView(go.dataset.go);

    const industry = event.target.closest("[data-open-industry]");
    if (industry) openIndustry(industry.dataset.openIndustry);

    const comment = event.target.closest("[data-open-comment]");
    if (comment) openComment(comment.dataset.openComment);

    const delivery = event.target.closest("[data-open-delivery]");
    if (delivery) openDelivery(delivery.dataset.openDelivery);

    const copy = event.target.closest("[data-copy-comment]");
    if (copy) {
      const item = COMMENTS.find((c) => String(c["序号"]) === String(copy.dataset.copyComment));
      if (item) copyText(item["评论内容"], "评论已复制");
    }

    const result = event.target.closest("[data-result-type]");
    if (result) {
      if (result.dataset.resultType === "industry") openIndustry(result.dataset.resultValue);
      if (result.dataset.resultType === "comment") openComment(result.dataset.resultValue);
      if (result.dataset.resultType === "delivery") openDelivery(result.dataset.resultValue);
    }

    const drawerAction = event.target.closest("[data-drawer-action]");
    if (drawerAction) handleDrawerAction(drawerAction.dataset.drawerAction, drawerAction.dataset.drawerValue);
  });

  $("#drawer-close").addEventListener("click", closeDrawer);
  $("#drawer-backdrop").addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeDrawer(); });

  $("#theme-toggle").addEventListener("click", () => {
    const root = document.documentElement;
    root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
  });

  $("#global-search").addEventListener("input", (event) => {
    $("#cross-search").value = event.target.value;
    if (state.view === "search") renderSearch();
  });
  $("#global-search").addEventListener("keydown", (event) => {
    if (event.key === "Enter") { setView("search"); renderSearch(); }
  });

  $("#cross-search").addEventListener("input", renderSearch);
  $("#search-tabs").addEventListener("click", (event) => {
    const chip = event.target.closest(".chip");
    if (!chip) return;
    state.searchType = chip.dataset.type;
    renderSearch();
  });

  $("#copy-keywords").addEventListener("click", () => {
    const text = filteredKeywords().map((k) => `${k["行业"]}｜${k["关键词"]}｜${k["关键词类型"]}`).join("\n");
    copyText(text, `已复制 ${filteredKeywords().length} 条关键词`);
  });
  $("#copy-comments").addEventListener("click", () => {
    const start = (state.commentPage - 1) * 40;
    const text = filteredComments().slice(start, start + 40).map((c) => c["评论内容"]).join("\n");
    copyText(text, "当前页评论已复制");
  });

  $("#export-industry").addEventListener("change", updateExportPreview);
  $$("[data-module]").forEach((input) => input.addEventListener("change", updateExportPreview));
  $("#export-md").addEventListener("click", () => {
    const name = $("#export-industry").value;
    if (!name) return toast("请先选择行业");
    downloadFile(`${name}_获客包.md`, buildPackage(name, currentModules()), "text/markdown;charset=utf-8");
  });
  $("#export-json").addEventListener("click", () => {
    const name = $("#export-industry").value;
    if (!name) return toast("请先选择行业");
    const payload = {
      industry: INDUSTRIES.find((i) => i["行业"] === name),
      keywords: KEYWORDS.filter((k) => k["行业"] === name),
      comments: COMMENTS.filter((c) => c["行业"] === name),
      delivery: DELIVERY.find((d) => d["行业"] === name),
      compliance: COMPLIANCE
    };
    downloadFile(`${name}_获客包.json`, JSON.stringify(payload, null, 2), "application/json;charset=utf-8");
  });
}

function handleDrawerAction(action, value) {
  if (action === "set-persona") { setIndustryAsPersona(value); return; }
  if (action === "install") { installIndustry(value); return; }
  if (action === "keywords") {
    closeDrawer();
    $('[data-filter="keyword-industry"]').value = value;
    state.keywordPage = 1;
    renderKeywords();
    setView("keywords");
  }
  if (action === "comments") {
    closeDrawer();
    $('[data-filter="comment-industry"]').value = value;
    state.commentPage = 1;
    renderComments();
    setView("comments");
  }
  if (action === "delivery") {
    closeDrawer();
    $('[data-filter="delivery-industry"]').value = value;
    renderDelivery();
    setView("delivery");
  }
  if (action === "copy-comment") copyText(value, "评论已复制");
  if (action === "export-industry") {
    closeDrawer();
    $("#export-industry").value = value;
    updateExportPreview();
    setView("export");
  }
}

function init() {
  $("#data-status").textContent = `${INDUSTRIES.length} 行业 / ${COMMENTS.length} 评论`;
  initFilters();
  initEvents();
  const syncBtn = $("#sync-playbook");
  if (syncBtn) syncBtn.addEventListener("click", () => syncPlaybook(true));
  renderOverview();
  renderIndustries();
  renderKeywords();
  renderComments();
  renderDelivery();
  renderCompliance();
  renderSearch();
  updateExportPreview();
  observeReveals();
  updateSourceBadge();
}

// 先连系统后端取数并幂等接入话术库，再一次性初始化，避免重复绑定事件。
// 后端未启动 / 独立演示（file://）时自动回退到静态 data.js，页面仍完整可用。
async function bootstrap() {
  if (CAN_IPC) {
    try {
      const lib = await ipc("get-playbook-library", {});
      if (!applyData(lib, "系统数据库")) DATA_SOURCE = "本地静态数据";
      await refreshStatus();
      // 首次打开自动接入（后端带版本标记，已是最新则跳过写库）
      try { await ipc("sync-playbook-library", {}); } catch (e) { /* 只读展示仍可用 */ }
      await refreshStatus();
    } catch (e) {
      DATA_SOURCE = "本地静态数据（未连接系统）";
    }
  }
  init();
}

bootstrap();
