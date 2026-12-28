/* 知识库（原「行业获客方案库」）· 生产版前端
 * 数据层：/ipc/get-knowledge-base 读取；所有增删改整库保存到 /ipc/save-knowledge-base
 * （后端落 DATA_DIR/knowledge_base.json，同时驱动评论生成参照与话术库接入）；
 * 「恢复初始数据」走 /ipc/reset-knowledge-base 删除工作副本。
 * 未连接后端（file:// 直接打开）时只显示提示，不再用浏览器本地存储兜底。
 */
const CAN_IPC = /^https?:$/.test(location.protocol);

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const low = (v) => String(v ?? '').toLowerCase();
const has = (v, q) => low(v).includes(low(q));
const uniq = (arr) => Array.from(new Set(arr.filter(Boolean)));

let DB = { industries: [], compliance: [] };
let FW = null;          // 话术结构（一捧二秀三钩 + S/A/B/C 分级），来自后端只读下发
let META = { customized: false, revision: 0, updatedAt: '' };
let STATUS = null;
let READY = false;

async function ipc(channel, args = {}) {
  const resp = await fetch(`/ipc/${channel}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ args: [args] }),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const packet = await resp.json();
  if (!packet || packet.success === false) throw new Error((packet && packet.error) || '通道未接通');
  const data = packet.data;
  if (data && data.success === false) throw new Error(data.error || data.msg || '系统返回失败');
  return data;
}

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.remove('show'), 2200);
}
function copy(text, msg = '已复制') {
  const done = () => toast(msg);
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
      return;
    }
  } catch (e) { /* fall through */ }
  fallbackCopy(text, done);
}
function fallbackCopy(text, done) {
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;opacity:0;left:-9999px';
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  } catch (e) { /* ignore */ }
  done();
}
function downloadFile(filename, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  toast('文件已生成：' + filename);
}

const findInd = (name) => DB.industries.find((x) => x.name === name);

let FLAT_KW = [], FLAT_CM = [];
function rebuildFlat() {
  FLAT_KW = []; FLAT_CM = [];
  DB.industries.forEach((i) => {
    i.keywords = i.keywords || [];
    i.comments = i.comments || [];
    i.cmTotal = i.comments.length;
    i.keywords.forEach((k, idx) => FLAT_KW.push({ ...k, industry: i.name, segment: i.segment, _ind: i, _idx: idx }));
    i.comments.forEach((c, idx) => FLAT_CM.push({ ...c, industry: i.name, _ind: i, _idx: idx }));
  });
}

const state = {
  view: 'industries',        // industries | framework | compliance
  indQuery: '', indPriority: '', indSegment: '',
  selected: '',
  dtab: 'overview',          // overview | keywords | comments | delivery | export
  dcmType: '',
  fwGrade: '',               // 话术结构页的分级筛选
  exIndustry: '',
  exMods: { industry: true, keywords: true, comments: true, delivery: true, compliance: true },
  // 采集长尾词（抖音搜索下拉联想）
  ltSel: new Set(),          // 勾选的关键词 text
  ltQuery: '',               // 关键词 / 触发词筛选
  ltAspect: '',              // 热点方向筛选（如：项目）
  ltJob: null,               // 当前采集任务（running / error 时用于渲染）
  ltDraft: {},               // 各行业输入框里的核心词草稿 { 行业名: 核心词 }
  // 评论意向词（线索库评论统计 + AI 意图研判 + 回写线索库）
  iwMeta: { industry: '', groups: [], ai: null, loaded: false, loading: false, error: '' },
  iwIp: '',                  // 当前 IP 人设分组筛选（'' = 全部 IP 概览）
  iwQuery: '',               // 意向词 / 类型 / 理由 / 来源搜索词 筛选
  iwView: '',                // '' 全部 | intent 意向词 | pending 待研判 | non 非意向
  iwLevel: '',               // 等级筛选 S / A / B / C
  iwSort: 'level',           // level | high | hits | text
  iwJob: null,               // 当前 AI 研判任务
  iwLead: null,              // 抽屉里正在看的某词关联线索
  iwScope: null,             // 统计范围草稿 {ipKeys, accounts}；null = 跟随已保存的范围
  iwScopeOpen: '',           // 展开的范围选择面板：'' | ip | acct
  iwSelG: new Set(),         // 评论意向词：勾选的分组（ipKey）
  iwSelW: new Set(),         // 评论意向词：勾选的词（ipKey\u0001text）
  iwEdit: false,             // 评论意向词明细表：逐条编辑模式（每行可直接改意图类型 / 等级 / 理由）
};

const cur = () => DB.industries.find((i) => i.name === state.selected) || DB.industries[0];

/* ---------- 保存（后端持久化） ---------- */
const snapshot = () => JSON.stringify(DB);

// 乐观更新：先按本地改动渲染，再整库提交后端；失败回滚到改动前快照。
async function commit(prevJson, okMsg) {
  renderAll();
  if (!CAN_IPC) {
    DB = JSON.parse(prevJson);
    renderAll();
    toast('未连接系统，改动未保存');
    return false;
  }
  try {
    const res = await ipc('save-knowledge-base', { db: JSON.parse(JSON.stringify(DB)) });
    if (res && res.db && Array.isArray(res.db.industries)) DB = res.db;
    if (res && res.meta) META = res.meta;
    renderAll();
    updateStatusText();
    toast(okMsg || '已保存');
    refreshStatus();
    return true;
  } catch (err) {
    DB = JSON.parse(prevJson);
    renderAll();
    toast('保存失败：' + (err.message || err));
    return false;
  }
}

/* ---------- 系统状态 / 接入 ---------- */
function updateStatusText() {
  const el = $('#sysText');
  const dot = $('#sysDot');
  if (!el) return;
  if (!READY) { el.textContent = '正在连接系统数据…'; return; }
  const inst = STATUS && STATUS.installed ? STATUS.installed : null;
  const parts = [`系统数据库 · ${DB.industries.length} 行业 / ${FLAT_KW.length} 关键词 / ${FLAT_CM.length.toLocaleString()} 话术`];
  if (inst && inst.success !== false && inst.industryCount !== undefined) {
    parts.push(`已接入 ${inst.industryCount} 行业 / ${inst.variants || 0} 条`);
  }
  if (META && META.customized) parts.push(`含自定义修改（第 ${META.revision} 版）`);
  el.textContent = parts.join(' · ');
  if (dot) {
    dot.classList.toggle('off', !CAN_IPC);
    const stale = !!(inst && inst.kbRevision !== undefined && inst.kbDataRevision !== undefined && inst.kbRevision !== inst.kbDataRevision);
    dot.classList.toggle('stale', stale);
    dot.title = stale ? '知识库有改动尚未接入系统话术库，点右侧「全量接入系统话术库」更新' : '';
  }
}

async function refreshStatus() {
  if (!CAN_IPC) { updateStatusText(); return; }
  try { STATUS = await ipc('get-playbook-status', {}); } catch (e) { /* 状态刷新失败不阻断展示 */ }
  updateStatusText();
}

async function syncPlaybook(force) {
  const btn = $('#syncPlaybook');
  if (!CAN_IPC) { toast('未连接系统，无法接入话术库'); return; }
  if (btn) { btn.disabled = true; btn.textContent = '接入中…'; }
  try {
    const data = await ipc('sync-playbook-library', { force: !!force });
    await refreshStatus();
    const info = (STATUS && STATUS.installed) || {};
    toast(data && data.skipped
      ? `话术库已是最新：${info.industryCount || 0} 个行业 / ${info.variants || 0} 条已接入`
      : `已接入 ${(data && data.industries) || info.industryCount || 0} 个行业 / ${(data && data.variants) || info.variants || 0} 条话术`);
  } catch (err) {
    toast(`接入失败：${err.message || err}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '全量接入系统话术库'; }
  }
}

async function installIndustry(name) {
  const btn = $('#indDetail [data-act="install"]');
  if (!CAN_IPC) { toast('未连接系统，无法接入话术库'); return; }
  if (btn) { btn.disabled = true; btn.textContent = '正在接入…'; }
  try {
    const data = await ipc('install-playbook-industry', { industry: name });
    toast(`已接入系统话术库：${name}（${(data && data.variants) || 0} 条评论）`);
    if (btn) { btn.disabled = false; btn.textContent = '✓ 已接入话术库'; }
    await refreshStatus();
  } catch (err) {
    toast(`接入失败：${err.message || err}`);
    if (btn) { btn.disabled = false; btn.textContent = '接入话术库'; }
  }
}

// 把「行业」映射为系统 IP 人设卡字段。id 用行业名做稳定键，
// 重复点击走后端 upsert（同 id 覆盖），不会产生重复人设。
function industryToPersona(item) {
  const industry = item.name || '';
  const track = item.segment || '';
  const target = item.target || '';
  const need = item.need || '';
  const pain = item.pain || '';
  const opener = item.opener || '';
  const qualify = item.qualify || '';
  const avoid = item.avoid || '';
  const goal = [target, need].filter(Boolean).join('；');
  const prompt = [
    need ? `核心需求：${need}。` : '',
    pain ? `客户痛点：${pain}。` : '',
    opener ? `开场参考：${opener}` : '',
    qualify ? `资格摸底：${qualify}` : '',
    avoid ? `严禁表述：${avoid}。` : '',
    '评论要像真实同行交流，先共鸣再引导，不硬推、不留联系方式。',
  ].filter(Boolean).join('\n');
  return {
    id: `persona_playbook_${industry}`,
    category: 'custom',
    name: industry,
    subtitle: track,
    role: `${industry}行业获客顾问`,
    goal,
    style: '',
    prompt,
    firstPostGoal: '',
    firstPostStyle: '',
  };
}

async function setIndustryAsPersona(name) {
  const item = findInd(name);
  if (!item) return;
  const persona = industryToPersona(item);
  const btn = $('#indDetail [data-act="persona"]');
  if (btn) { btn.disabled = true; btn.textContent = '正在写入…'; }
  try {
    if (!CAN_IPC) throw new Error('未连接系统');
    await ipc('upsert-playbook-persona', persona);
    toast(`已设为 IP 人设：${persona.name}（到「IP定位」查看）`);
    if (btn) { btn.disabled = false; btn.textContent = '✓ 已设为 IP 人设'; }
  } catch (err) {
    toast(`写入失败：${err.message || err}`);
    if (btn) { btn.disabled = false; btn.textContent = '设为 IP 人设'; }
  }
}

/* ---------- 选项填充 ---------- */
function fillSelect(el, items, allLabel) {
  el.innerHTML = `<option value="">${esc(allLabel)}</option>` + items.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
}

/* ---------- 行业列表 ---------- */
function renderStats() {
  const s = [
    [DB.industries.length, '覆盖行业'],
    [FLAT_KW.length, '高意向关键词'],
    [FLAT_CM.length.toLocaleString(), '评论话术'],
    [DB.industries.filter((i) => i.delivery).length, '交付方案'],
  ];
  $('#statStrip').innerHTML = s.map(([n, l]) => `<div class="stat"><b>${n}</b><span>${esc(l)}</span></div>`).join('');
}

function renderIndList() {
  const q = state.indQuery.trim();
  const rows = DB.industries.filter((i) =>
    (!q || [i.name, i.segment, i.need, i.pain, i.target].some((v) => has(v, q))) &&
    (!state.indPriority || i.priority === state.indPriority) &&
    (!state.indSegment || i.segment === state.indSegment)
  );
  // 置顶的行业排最前（后置顶的靠前），其余保持知识库原顺序
  const pinAt = (x) => (x && x.pinned ? (Number(x.pinnedAt) || 1) : 0);
  rows.sort((a, b) => pinAt(b) - pinAt(a));
  $('#indCount').textContent = `${rows.length} 个行业`;
  $('#indList').innerHTML = rows.map((i) => {
    const sub = [i.segment, i.need].filter(Boolean).join(' · ') || '暂未配置话术';
    const nk = (i.keywords || []).length, nc = (i.comments || []).length;
    const pinned = i.pinned === true;
    const pinSvg = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';
    return `
    <div class="ind-item${pinned ? ' pinned' : ''}">
      <button class="ind-row${i.name === state.selected ? ' active' : ''}" data-ind="${esc(i.name)}" type="button">
        <span class="pri ${esc(String(i.priority || 'C').toLowerCase())}">${esc(i.priority || 'C')}</span>
        <span class="ind-main">
          <strong>${esc(i.name)}</strong>
          <small${sub === '暂未配置话术' ? ' class="muted-dash"' : ''}>${esc(sub)}</small>
        </span>
        <span class="ind-n">${nk || nc ? `${nk} 词 · ${nc} 话` : '—'}</span>
      </button>
      <button class="ind-pin${pinned ? ' on' : ''}" data-ind-pin="${esc(i.name)}" type="button" title="${pinned ? '取消置顶' : '置顶到列表最前'}" aria-label="${pinned ? '取消置顶' : '置顶'}" aria-pressed="${pinned ? 'true' : 'false'}">${pinSvg}</button>
    </div>`;
  }).join('') || `<div class="empty">没有匹配的行业，换个词试试</div>`;
}

/* 置顶 / 取消置顶行业：只改展示顺序，存进知识库 */
async function toggleIndPin(name) {
  const ind = findInd(name);
  if (!ind) return;
  const prev = snapshot();
  const pin = !(ind.pinned === true);
  if (pin) { ind.pinned = true; ind.pinnedAt = Date.now(); }
  else { delete ind.pinned; delete ind.pinnedAt; }
  await commit(prev, pin ? `已置顶「${name}」` : `已取消置顶「${name}」`);
  const list = $('#indList'); if (list) list.scrollTop = 0;
}

const IND_DTABS = ['overview', 'keywords', 'intent', 'comments', 'delivery', 'export'];

/* ---------- 详情各子页 ---------- */
function ovRow(label, html, opts) {
  opts = opts || {};
  if (!opts.key) return `<div class="ov-row"><div class="ov-label">${esc(label)}</div><div class="ov-text">${html}</div></div>`;
  const isExtra = opts.idx !== undefined;
  const idxAttr = isExtra ? ` data-idx="${opts.idx}"` : '';
  const del = isExtra ? `<button class="copy danger" data-ovdel="${opts.idx}" type="button">删除</button>` : '';
  return `<div class="ov-row ov-editable">
    <div class="ov-label">${esc(label)}</div>
    <div class="ov-text">${html || '<span class="ov-empty">未填写</span>'}</div>
    <span class="ov-acts">
      <button class="copy" data-ovedit="${opts.key}"${idxAttr} type="button">编辑</button>${del}
    </span>
  </div>`;
}

/* 概览里可直接点「编辑」逐项修改的字段 */
const OV_FIELDS = {
  target: { label: '目标客户', rows: 2, ph: '如：婚纱摄影工作室、旅拍公司' },
  need: { label: '核心需求', rows: 2 },
  pain: { label: '主要痛点', rows: 3 },
  kwHeadline: { label: '高意向关键词', rows: 2, hint: '多个关键词用分号「；」分隔，概览里显示为标签' },
  hook: { label: '评论截流话术', rows: 3 },
  opener: { label: '私信 / 评论开场', rows: 2 },
  qualify: { label: '资格摸底问题', rows: 2 },
  avoid: { label: '禁用表述', rows: 2, hint: '多条用顿号「、」或逗号分隔' },
};

function complianceHtml() {
  return `<table class="tbl" id="cmpTable">
      <thead><tr><th>风险类型</th><th>高风险示例</th><th>合规替代做法</th><th>操作</th></tr></thead>
      <tbody>${DB.compliance.map((c, idx) => `
        <tr>
          <td class="strong">${esc(c.type)}</td>
          <td class="sub">${esc(c.bad)}</td>
          <td class="sub">${esc(c.good)}</td>
          <td><div class="row-acts">
            <button class="copy" data-edit="compliance" data-idx="${idx}" type="button">编辑</button>
            <button class="copy danger" data-del="compliance" data-idx="${idx}" type="button">删除</button>
          </div></td>
        </tr>`).join('') || `<tr><td colspan="4" class="empty">暂无合规红线，点右上角「新增红线」添加</td></tr>`}</tbody>
    </table>`;
}

function renderComplianceView() {
  const el = $('#view-compliance');
  if (!el) return;
  el.innerHTML = `<div class="cmp-page">
    <div class="cmp-head">
      <div>
        <h2>合规红线</h2>
        <p>全行业通用口径 · 共 ${DB.compliance.length} 条；评论生成与话术接入都会参照这里的替代做法。</p>
      </div>
      <button class="btn sm" data-add="compliance" type="button">＋ 新增红线</button>
    </div>
    <div class="cmp-card">${complianceHtml()}</div>
  </div>`;
}

/* ---------- 截流话术结构（只读视图） ---------- */
function gradeBadge(g) {
  const k = String(g || '').toUpperCase();
  return `<span class="g-badge g-${esc(k.toLowerCase())}">${esc(k)}</span>`;
}

function renderFramework() {
  const el = $('#view-framework');
  if (!el) return;
  if (!FW || !FW.name) {
    el.innerHTML = `<div class="fw-missing">话术结构数据未加载：请确认后端已更新并重启后再打开本页。</div>`;
    return;
  }
  const scripts = Array.isArray(FW.scripts) ? FW.scripts : [];
  const grades = ['S', 'A', 'B', 'C'];
  const counts = {};
  grades.forEach((g) => { counts[g] = scripts.filter((s) => s.grade === g).length; });
  const list = scripts.filter((s) => !state.fwGrade || s.grade === state.fwGrade);

  const steps = (FW.steps || []).map((st, idx) => `${idx ? '<span class="fw-arrow" aria-hidden="true">→</span>' : ''}
    <article class="fw-step s-${esc(st.key || idx)}">
      <div class="fw-step-head">
        <span class="fw-no">${esc(st.no || '0' + (idx + 1))}</span>
        <h3>${esc(st.name || '')}</h3>
        <span class="fw-sub">${esc(st.sub || '')}</span>
      </div>
      <p>${esc(st.desc || '')}</p>
      ${st.eg ? `<div class="fw-eg"><span>例</span>${esc(st.eg)}</div>` : ''}
    </article>`).join('');

  const gradeDesc = FW.grades || {};
  const card = (s) => {
    const chars = s.chars !== undefined && s.chars !== null ? s.chars : Array.from(String(s.text || '')).length;
    return `<article class="fw-script">
      <div class="fw-script-head">
        ${gradeBadge(s.grade)}
        <span class="fw-src">${esc(s.source || '')}</span>
        ${s.promptSample ? '<span class="fw-pin">已注入 AI 生成参照</span>' : '<span class="fw-src">仅留档</span>'}
        <span class="grow"></span>
        <span class="fw-count">${esc(chars)} 字</span>
        <button class="copy" data-copy="${esc(s.text || '')}" type="button">复制</button>
      </div>
      <p class="fw-text">${esc(s.text || '')}</p>
      ${s.reason ? `<p class="fw-reason">${esc(s.reason)}</p>` : ''}
    </article>`;
  };

  el.innerHTML = `<div class="fw-page">
    <section class="fw-hero">
      <div class="fw-hero-top">
        <div>
          <span class="fw-kicker">截流话术结构${FW.version ? ` · v${esc(FW.version)}` : ''}</span>
          <h2>${esc(FW.name)}</h2>
          ${FW.goal ? `<p class="fw-goal">${esc(FW.goal)}</p>` : ''}
        </div>
        <div class="fw-limit"><b>≤${esc(FW.charLimit || 50)}</b><span>字 / 条 · 含标点</span></div>
      </div>
      <div class="fw-flow">${steps}</div>
    </section>

    <div class="fw-cols">
      <section class="fw-card">
        <div class="fw-card-head">
          <div>
            <h3>分级话术库</h3>
            <p>共 ${scripts.length} 条 · S / A 级进 AI 生成参照，B / C 级仅留档不注入</p>
          </div>
          <div class="chip-row" id="fwGrades">
            <button class="chip${state.fwGrade === '' ? ' active' : ''}" data-grade="" type="button">全部 ${scripts.length}</button>
            ${grades.map((g) => `<button class="chip${state.fwGrade === g ? ' active' : ''}" data-grade="${g}" type="button">${g} ${counts[g]}</button>`).join('')}
          </div>
        </div>
        <div class="fw-scripts">${list.length ? list.map(card).join('') : '<div class="empty">该等级暂无话术</div>'}</div>
      </section>

      <aside class="fw-side">
        <section class="fw-card">
          <h3>写法规则</h3>
          <ol class="fw-rules">${(FW.rules || []).map((r) => `<li>${esc(r)}</li>`).join('')}</ol>
        </section>
        <section class="fw-card">
          <h3>分级标准</h3>
          <ul class="fw-grades">${grades.map((g) => `
            <li>${gradeBadge(g)}<span>${esc(gradeDesc[g] || '')}</span></li>`).join('')}</ul>
        </section>
      </aside>
    </div>
  </div>`;
}

function renderNav() {
  const set = (id, n) => { const e = $(id); if (e) e.textContent = n; };
  set('#navIndCount', DB.industries.length);
  set('#navCmpCount', DB.compliance.length);
  set('#navFwCount', FW && Array.isArray(FW.scripts) ? FW.scripts.length : '0');
  $$('#kbNav .kb-tab').forEach((b) => b.classList.toggle('active', b.dataset.kbtab === state.view));
  $$('.kb-view').forEach((v) => v.classList.toggle('active', v.dataset.view === state.view));
  const body = $('#kbBody');
  if (body) body.classList.toggle('is-industries', state.view === 'industries');
}

function switchView(view) {
  if (!['industries', 'framework', 'compliance'].includes(view)) return;
  state.view = view;
  renderNav();
  const body = $('#kbBody');
  if (body) body.scrollTop = 0;
}

function exportHtml(i) {
  const ex = state.exIndustry && findInd(state.exIndustry) ? state.exIndustry : i.name;
  const m = state.exMods;
  return `<div class="export-grid">
    <div class="export-form">
      <label class="field-label" for="exIndustry">选择行业</label>
      <select class="input" id="exIndustry">${DB.industries.map((x) => `<option value="${esc(x.name)}"${x.name === ex ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
      <span class="field-label" style="margin-top:16px">包含模块</span>
      <label class="check"><input type="checkbox" data-module="industry"${m.industry ? ' checked' : ''}><span>行业痛点与摸底问题</span></label>
      <label class="check"><input type="checkbox" data-module="keywords"${m.keywords ? ' checked' : ''}><span>高意向关键词</span></label>
      <label class="check"><input type="checkbox" data-module="comments"${m.comments ? ' checked' : ''}><span>评论话术（前 30 条）</span></label>
      <label class="check"><input type="checkbox" data-module="delivery"${m.delivery ? ' checked' : ''}><span>产品化交付方案</span></label>
      <label class="check"><input type="checkbox" data-module="compliance"${m.compliance ? ' checked' : ''}><span>合规红线</span></label>
      <div class="form-acts" style="border-top:0;position:static;margin-top:14px;padding-top:4px">
        <button class="btn primary sm" id="exMd" type="button">导出 Markdown</button>
        <button class="btn sm" id="exJson" type="button">导出 JSON</button>
      </div>
    </div>
    <div>
      <span class="field-label">导出内容预览</span>
      <pre class="export-preview" id="exPreview"></pre>
    </div>
  </div>`;
}

/* ============================================================
   采集长尾词（抖音搜索下拉联想）
   - 采集：技能引擎（Node + Playwright）逐个探针敲抖音搜索框，抓公开联想词；
     完成后后端自动写进本行业 keywords，_raw 带来源 / 触发词 / 命中次数 / 热度分。
   - 版式：按「触发词」分组的报告卡片（同 创业_长尾词报告.html），支持勾选、
     批量编辑、批量删除；顶部为「长尾词热点推荐」与热点方向。
   ============================================================ */
const LT_SOURCE = '抖音长尾词';

function ltMeta(k) {
  const r = (k && k._raw) || {};
  return {
    mined: r['来源'] === LT_SOURCE,
    core: String(r['核心词'] || ''),
    trig: String(r['触发词'] || ''),
    hits: Number(r['命中次数'] || 0) || 0,
    rank: Number(r['最高推荐排名'] || 0) || 0,
    score: Number(r['热度分'] || 0) || 0,
    time: String(r['挖掘时间'] || ''),
  };
}

function ltPruneSel(i) {
  if (!i) { state.ltSel.clear(); return; }
  const alive = new Set((i.keywords || []).map((k) => k.text));
  Array.from(state.ltSel).forEach((w) => { if (!alive.has(w)) state.ltSel.delete(w); });
}

/* 分组：抖音采集词按主触发词归组；手动添加的词单独一组放在最后 */
function ltGroups(i) {
  const groups = [];
  const byKey = {};
  const manual = { key: '__manual', name: '手动添加 / 其他', core: '', words: [], manual: true, best: -1 };
  (i.keywords || []).forEach((k, idx) => {
    const m = ltMeta(k);
    if (!m.mined) { manual.words.push({ k, idx, m, rank: 0 }); return; }
    const key = m.trig || '未分组';
    let g = byKey[key];
    if (!g) { g = byKey[key] = { key, name: key, core: m.core, words: [], manual: false, best: -1 }; groups.push(g); }
    g.words.push({ k, idx, m, rank: m.rank || 99 });
    if (m.score > g.best) g.best = m.score;
  });
  groups.forEach((g) => g.words.sort((a, b) => (a.rank - b.rank) || (b.m.score - a.m.score) || a.k.text.localeCompare(b.k.text, 'zh')));
  groups.sort((a, b) => (b.best - a.best) || (b.words.length - a.words.length) || a.name.localeCompare(b.name, 'zh'));
  if (manual.words.length) { manual.words.sort((a, b) => a.idx - b.idx); groups.push(manual); }
  return groups;
}

/* 长尾词热点推荐：按热度分取 Top 12 */
function ltHot(i) {
  const out = [];
  (i.keywords || []).forEach((k, idx) => { const m = ltMeta(k); if (m.mined) out.push({ k, idx, m }); });
  out.sort((a, b) => (b.m.score - a.m.score) || (b.m.hits - a.m.hits) || (a.m.rank - b.m.rank));
  return out.slice(0, 12);
}

/* 热点方向：把核心词去掉后做 2 字词频统计，自动冒出高频方向词（项目 / 视频 / 博主 …） */
const LT_STOP = new Set(['怎么', '哪个', '什么', '多少', '可以', '如何', '是不', '不是', '有没', '没有', '这个', '那个', '一个', '哪些', '为啥', '为什', '么样', '推荐', '排行', '榜第', '测评', '个好', '区别', '才够', '一平', '如何', '么找', '么获', '么起', '么赚', '么样']);
function ltDirections(i) {
  const cores = uniq((i.keywords || []).map((k) => ltMeta(k)).filter((m) => m.mined && m.core).map((m) => m.core));
  if (!cores.length) return [];
  const cnt = {};
  (i.keywords || []).forEach((k) => {
    const m = ltMeta(k);
    if (!m.mined) return;
    let t = String(k.text || '');
    if (m.core && t.indexOf(m.core) === 0) t = t.slice(m.core.length);
    cores.forEach((c) => { t = t.split(c).join(''); });
    t = t.replace(/[\s·\-_,，。!！?？、]/g, '');
    if (t.length < 2) return;
    const seen = {};
    for (let n = 0; n + 2 <= t.length; n++) {
      const g = t.slice(n, n + 2);
      if (!/^[\u4e00-\u9fa5]{2}$/.test(g)) continue;
      if (LT_STOP.has(g) || seen[g]) continue;
      if (cores.some((c) => g.indexOf(c) >= 0 || c.indexOf(g) >= 0)) continue;
      seen[g] = 1;
      cnt[g] = (cnt[g] || 0) + 1;
    }
  });
  return Object.keys(cnt).map((g) => ({ g, n: cnt[g] })).filter((x) => x.n >= 2).sort((a, b) => (b.n - a.n) || a.g.localeCompare(b.g, 'zh')).slice(0, 10);
}

function ltTime(v) {
  const s = String(v || '');
  if (!s) return '';
  return s.replace('T', ' ').slice(0, 16);
}

/* 顶部：核心词输入 + 开始采集 + 进度 / 错误 */
/* 已停止 / 中断 / 失败后：已找到的长尾词「存入知识库 / 不保存丢弃」按钮 */
function ltPartialBtns(j) {
  const p = (j && j.partial) || {};
  if (!p.available) return '';
  return `<div class="lt-choose"><button class="btn primary sm" id="ltSavePartial" type="button">存入知识库（${p.words} 个）</button><button class="btn sm" id="ltDiscardPartial" type="button">不保存，丢弃</button></div>`;
}

function ltHeroHtml(i, minedCount, last) {
  const job = state.ltJob && state.ltJob.industry === i.name ? state.ltJob : null;
  const running = !!(job && job.status === 'running');
  const draft = state.ltDraft[i.name] !== undefined ? state.ltDraft[i.name] : (last ? last.core : i.name);
  let prog = '';
  if (running) {
    const total = job.total || 51, done = job.done || 0, pct = Math.max(0, Math.min(100, Math.round(done * 100 / total)));
    const logs = job.logs || [];
    const phase = job.phase === 'browser' ? '正在打开抖音首页…' : job.phase === 'ready' ? '页面就绪，准备探测…' : job.phase === 'saving' ? '正在写入知识库…' : ('正在采集 ' + done + ' / ' + total + ' 个探针');
    prog = `<div class="lt-prog" id="ltProg">
      <div class="lt-prog-top"><span id="ltProgText">${esc(phase)} · 已捕获 ${job.captured || 0} 个联想词</span><b id="ltProgPct">${pct}%</b></div>
      <div class="lt-prog-bar"><i id="ltProgFill" style="width:${pct}%"></i></div>
      <div class="lt-prog-sub"><span class="lt-pulse" aria-hidden="true"></span><span id="ltProgLog">${esc(logs.length ? logs[logs.length - 1] : '正在启动采集引擎…')}</span></div>
    </div>`;
  } else if (job && job.status === 'error') {
    const p = job.partial || {};
    prog = `<div class="lt-err"><b>本次采集未完成</b><span>${esc(job.error || '采集失败，请稍后重试')}</span>${p.available ? `<span>中断前已找到 <b>${p.words}</b> 个长尾词，可以存入「${esc(i.name)}」关键词，也可以丢弃。</span>${ltPartialBtns(job)}` : ''}</div>`;
  } else if (job && (job.status === 'stopped' || job.status === 'interrupted')) {
    const p = job.partial || {};
    const title = job.status === 'stopped' ? '采集已停止' : '本次采集中断';
    const why = job.status === 'interrupted' ? `<span>${esc(job.error || '采集任务已中断')}</span>` : '';
    if (p.available) {
      prog = `<div class="lt-err lt-paused"><b>${title} · 已找到 ${p.words} 个长尾词</b>${why}<span>已找到的 ${p.words} 个长尾词（来自 ${p.probesHit || 0} 个探针）还没写入知识库，是否存入「${esc(i.name)}」？</span>${ltPartialBtns(job)}</div>`;
    } else {
      prog = `<div class="lt-err lt-paused"><b>${title}</b>${why}<span>本次没有已找到的长尾词。</span></div>`;
    }
  }
  const lastLine = last
    ? `<div class="lt-last">上次采集：核心词「${esc(last.core)}」· ${minedCount} 个长尾词 · ${esc(ltTime(last.time))}${last.probes ? ' · ' + last.probes + ' 个探针有返回' : ''}</div>`
    : '';
  const runBtns = running
    ? `<button class="btn sm danger" id="ltStop" type="button">■ 停止采集</button><button class="btn sm ghost" id="ltRestart" type="button" title="停止当前采集并用同一个核心词重新开始">↻ 重启采集</button>`
    : '';
  return `<section class="lt-hero">
    <div class="lt-hero-head">
      <div>
        <div class="lt-title"><span class="lt-flame" aria-hidden="true">🔥</span>抖音长尾词采集<span class="lt-badge">技能引擎</span></div>
        <div class="lt-sub">输入核心词，自动在抖音搜索框逐个敲 51 个探针（核心词 + a~z / 0~9 / 常用后缀），抓取下拉联想长尾词；采集完成后自动存入本行业「关键词」。</div>
      </div>
    </div>
    <div class="lt-form">
      <span class="lt-label">核心词</span>
      <input class="input lt-input" id="ltKeyword" value="${esc(draft)}" placeholder="如：${esc(i.name)}" maxlength="24" spellcheck="false" autocomplete="off"${running ? ' disabled' : ''}>
      <button class="btn primary sm lt-go" id="ltStart" type="button"${running ? ' disabled' : ''}>${running ? '采集中…' : '▶ 开始采集'}</button>
      ${runBtns}
      <span class="lt-note">${running ? '采集中请勿关闭弹出的 Chrome 窗口；停止后可选择是否把已找到的长尾词存入知识库' : '约 3–5 分钟 · 会打开 Chrome 窗口 · 只抓抖音公开联想词'}</span>
    </div>
    ${prog}${lastLine}
  </section>`;
}

/* 长尾词热点推荐 + 热点方向 */
function ltHotHtml(i) {
  const hot = ltHot(i);
  if (!hot.length) return '';
  const dirs = ltDirections(i);
  return `<section class="lt-hot">
    <div class="lt-hot-head">
      <div>
        <div class="lt-hot-title"><span aria-hidden="true">🔥</span>长尾词热点推荐</div>
        <div class="lt-hot-sub">热度 = 命中探针数 × 12 + 推荐位加权（首推 +20），按抖音真实联想数据计算，满分 100 · 点击词条可勾选</div>
      </div>
      <span class="lt-hot-n">Top ${hot.length}</span>
    </div>
    <div class="lt-hot-list">
      ${hot.map((h, n) => `<button type="button" class="lt-hot-item${state.ltSel.has(h.k.text) ? ' sel' : ''}" data-lt-hot="${esc(h.k.text)}" title="点击勾选 / 取消：${esc(h.k.text)}">
        <span class="lt-hot-no${n < 3 ? ' top' : ''}">${n + 1}</span>
        <span class="lt-hot-main">
          <span class="lt-hot-word">${esc(h.k.text)}</span>
          <span class="lt-hot-meta">命中 ${h.m.hits} 次 · 首推 #${h.m.rank} · ${esc(h.k.type || '')}</span>
        </span>
        <span class="lt-hot-score"><b>${h.m.score}</b><i><em style="width:${h.m.score}%"></em></i></span>
        <span class="lt-hot-tick" aria-hidden="true">${state.ltSel.has(h.k.text) ? '✓' : ''}</span>
      </button>`).join('')}
    </div>
    ${dirs.length ? `<div class="lt-dirs"><span class="lt-dirs-lab">热点方向</span>${dirs.map((d) => `<button type="button" class="lt-dir${state.ltAspect === d.g ? ' active' : ''}" data-lt-aspect="${esc(d.g)}">${esc(d.g)}<em>${d.n}</em></button>`).join('')}<span class="lt-dirs-tip">点方向词筛选下方长尾词</span></div>` : ''}
  </section>`;
}

/* 当前筛选下可见的词 */
function ltVisibleWords() {
  const i = cur();
  if (!i) return [];
  const q = low(state.ltQuery.trim());
  const asp = state.ltAspect;
  const out = [];
  ltGroups(i).forEach((g) => g.words.forEach(({ k }) => {
    if (q && !has(k.text, q) && !has(g.name, q)) return;
    if (asp && !has(k.text, asp)) return;
    out.push(k.text);
  }));
  return out;
}

/* 报告式网格：每个触发词一张卡，卡内按推荐位排词 */
function ltGridHtml(i) {
  const groups = ltGroups(i);
  if (!groups.length) {
    return `<div class="lt-empty">
      <span class="lt-empty-ico" aria-hidden="true">⌕</span>
      <h3>还没有长尾词</h3>
      <p>输入核心词后点「开始采集」，技能引擎会打开抖音搜索框抓取下拉联想词；采集完成后自动存进这里，并按触发词分组展示。</p>
    </div>`;
  }
  return `<div class="lt-grid" id="ltGrid">
    ${groups.map((g) => `
    <section class="lt-card${g.manual ? ' manual' : ''}" data-lt-card="${esc(g.key)}" data-lt-label="${esc(g.name)}">
      <header class="lt-card-head">
        <input type="checkbox" class="lt-ck" data-lt-group="${esc(g.key)}" aria-label="选择本组">
        <span class="lt-trig">触发词：<b>${g.manual ? '手动添加 / 其他' : esc(g.name)}</b></span>
        <span class="lt-card-n">${g.words.length} 个</span>
      </header>
      <ul class="lt-words">
        ${g.words.map(({ k, idx, m }) => {
          const sel = state.ltSel.has(k.text);
          const rc = m.rank === 1 ? ' r1' : m.rank === 2 ? ' r2' : m.rank === 3 ? ' r3' : '';
          return `<li class="lt-word${sel ? ' sel' : ''}" data-lt-row="${esc(k.text)}">
            <input type="checkbox" class="lt-ck" data-lt-word="${esc(k.text)}"${sel ? ' checked' : ''} aria-label="选择 ${esc(k.text)}">
            <span class="lt-rank${rc}${m.mined ? '' : ' none'}">${m.mined && m.rank ? m.rank : '·'}</span>
            <span class="lt-word-main">
              <span class="lt-text">${esc(k.text)}</span>
              <span class="lt-meta">${m.mined ? `<span class="lt-ty">${esc(k.type || '')}</span><span class="lt-hm">命中 ${m.hits} 次</span>` : `<span class="lt-ty">${esc(k.type || '手动')}</span>`}</span>
            </span>
            <span class="lt-acts">
              <button type="button" class="lt-act" data-edit="keyword" data-name="${esc(i.name)}" data-idx="${idx}" title="编辑">改</button>
              <button type="button" class="lt-act" data-copy="${esc(k.text)}" title="复制">复制</button>
              <button type="button" class="lt-act del" data-del="keyword" data-name="${esc(i.name)}" data-idx="${idx}" title="删除">删</button>
            </span>
          </li>`;
        }).join('')}
      </ul>
    </section>`).join('')}
  </div>`;
}

function keywordsTabHtml(i) {
  const kw = i.keywords || [];
  ltPruneSel(i);
  const groups = ltGroups(i);
  const mined = kw.map((k) => ({ k, m: ltMeta(k) })).filter((x) => x.m.mined);
  let last = null;
  mined.forEach(({ m }) => { if (!last || m.time > last.time) last = { core: m.core, time: m.time }; });
  const probes = {};
  mined.forEach(({ m }) => { if (m.core && m.trig) probes[m.core] = probes[m.core] || new Set(); if (m.trig) probes[m.core].add(m.trig); });
  if (last) last.probes = (probes[last.core] && probes[last.core].size) || 0;
  const selN = state.ltSel.size;
  return `${ltHeroHtml(i, mined.length, last)}
    ${ltHotHtml(i)}
    <div class="lt-bar">
      <span class="lt-sum" id="ltSum">共 <b>${kw.length}</b> 个关键词 · <b>${groups.length}</b> 个分组<span id="ltSumVisible"></span></span>
      <input class="input lt-search" id="ltSearch" value="${esc(state.ltQuery)}" placeholder="筛选关键词 / 触发词" autocomplete="off" spellcheck="false">
      <span class="grow"></span>
      <button class="btn sm ghost" id="ltSelAll" type="button">全选</button>
      <button class="btn sm ghost" id="ltSelNone" type="button">清空选择</button>
      <span class="lt-selinfo" id="ltSelInfo">已选 ${selN} 项</span>
      <button class="btn sm" id="ltBatchEdit" type="button"${selN ? '' : ' disabled'}>批量编辑</button>
      <button class="btn sm danger" id="ltBatchDel" type="button"${selN ? '' : ' disabled'}>批量删除</button>
      <button class="btn sm" data-add="keyword" data-name="${esc(i.name)}" type="button">＋ 添加关键词</button>
    </div>
    ${ltGridHtml(i)}`;
}

/* 勾选状态同步（不重绘，保留滚动位置） */
function ltSync() {
  const i = cur();
  if (!i) return;
  ltPruneSel(i);
  const sel = state.ltSel;
  $$('#ltGrid .lt-word').forEach((row) => {
    const on = sel.has(row.dataset.ltRow);
    row.classList.toggle('sel', on);
    const cb = row.querySelector('[data-lt-word]');
    if (cb) cb.checked = on;
  });
  $$('#ltGrid .lt-card').forEach((card) => {
    const boxes = $$('[data-lt-word]', card);
    const checked = boxes.filter((b) => sel.has(b.dataset.ltWord)).length;
    const head = card.querySelector('[data-lt-group]');
    if (head) { head.checked = boxes.length > 0 && checked === boxes.length; head.indeterminate = checked > 0 && checked < boxes.length; }
    card.classList.toggle('has-sel', checked > 0);
  });
  $$('.lt-hot-item').forEach((el) => {
    const on = sel.has(el.dataset.ltHot);
    el.classList.toggle('sel', on);
    const tick = el.querySelector('.lt-hot-tick');
    if (tick) tick.textContent = on ? '✓' : '';
  });
  const n = sel.size;
  const info = $('#ltSelInfo');
  if (info) info.textContent = '已选 ' + n + ' 项';
  const be = $('#ltBatchEdit');
  if (be) be.disabled = !n;
  const bd = $('#ltBatchDel');
  if (bd) {
    bd.disabled = !n;
    if (!n) { bd.dataset.armed = ''; bd.textContent = '批量删除'; bd.classList.remove('armed'); }
  }
}

/* 关键词 / 触发词筛选：只隐藏 DOM，不重绘（输入框不丢焦点） */
function ltApplyFilter() {
  const i = cur();
  if (!i) return;
  const q = low(String(state.ltQuery || '').trim());
  const asp = state.ltAspect || '';
  let shown = 0;
  $$('#ltGrid .lt-card').forEach((card) => {
    const label = card.dataset.ltLabel || '';
    let vis = 0, total = 0;
    $$('.lt-word', card).forEach((row) => {
      total++;
      const text = row.dataset.ltRow || '';
      const ok = (!asp || has(text, asp)) && (!q || has(text, q) || has(label, q));
      row.hidden = !ok;
      if (ok) vis++;
    });
    card.hidden = vis === 0;
    const nEl = card.querySelector('.lt-card-n');
    if (nEl) nEl.textContent = (q || asp) ? (vis + ' / ' + total + ' 个') : (total + ' 个');
    shown += vis;
  });
  const sv = $('#ltSumVisible');
  if (sv) sv.textContent = (q || asp) ? (' · 当前显示 ' + shown + ' 个') : '';
}

/* ---------- 采集任务：启动 / 轮询 / 完成后刷新知识库 ---------- */
let ltPollTimer = null;
function ltStopPoll() { if (ltPollTimer) { clearInterval(ltPollTimer); ltPollTimer = null; } }

function ltStartPoll() {
  ltStopPoll();
  ltPollTimer = setInterval(ltPollOnce, 1200);
}

function ltPaintJob(j) {
  if (!j || j.status !== 'running') return;
  const fill = $('#ltProgFill');
  if (!fill) return;
  const total = j.total || 51, done = j.done || 0;
  const pct = Math.max(0, Math.min(100, Math.round(done * 100 / total)));
  fill.style.width = pct + '%';
  const pc = $('#ltProgPct'); if (pc) pc.textContent = pct + '%';
  const txt = $('#ltProgText');
  if (txt) {
    const phase = j.phase === 'browser' ? '正在打开抖音首页…' : j.phase === 'ready' ? '页面就绪，准备探测…' : j.phase === 'saving' ? '正在写入知识库…' : ('正在采集 ' + done + ' / ' + total + ' 个探针');
    txt.textContent = phase + ' · 已捕获 ' + (j.captured || 0) + ' 个联想词';
  }
  const lg = $('#ltProgLog');
  const logs = j.logs || [];
  if (lg) lg.textContent = logs.length ? logs[logs.length - 1] : '正在启动采集引擎…';
}

async function ltReloadAfterMine(j) {
  const r = j.result || {};
  toast(`采集完成：新增 ${r.added || 0} 个、更新 ${r.updated || 0} 个长尾词，已存入「${j.industry}」关键词`);
  try {
    const res = await ipc('get-knowledge-base', {});
    if (res && res.db && Array.isArray(res.db.industries)) DB = res.db;
    if (res && res.framework) FW = res.framework;
    if (res && res.meta) META = res.meta;
  } catch (e) { /* 下次 refreshStatus 仍会刷新状态 */ }
  state.ltJob = null;
  state.ltSel.clear();
  state.ltQuery = '';
  state.ltAspect = '';
  renderAll();
  try { await refreshStatus(); } catch (e) { /* ignore */ }
}

async function ltLoadKb() {
  try {
    const res = await ipc('get-knowledge-base', {});
    if (res && res.db && Array.isArray(res.db.industries)) DB = res.db;
    if (res && res.framework) FW = res.framework;
    if (res && res.meta) META = res.meta;
  } catch (e) { /* 下次 refreshStatus 仍会刷新状态 */ }
}

async function ltPollOnce() {
  const job = state.ltJob;
  if (!job || !job.id) { ltStopPoll(); return; }
  if (job.status !== 'running') { ltStopPoll(); return; }
  try {
    const res = await ipc('longtail-mine-status', { jobId: job.id, industry: job.industry });
    const j = res && res.job;
    job._fails = 0;
    if (!j) {
      // 后台已经没有这个任务（后端重启 / 任务记录丢失）：不能继续假装运行中
      ltStopPoll();
      await ltMarkInterrupted(job);
      return;
    }
    state.ltJob = j;
    ltPaintJob(j);
    if (j.status === 'done') { ltStopPoll(); await ltReloadAfterMine(j); }
    else if (j.status === 'error' || j.status === 'stopped' || j.status === 'interrupted') {
      ltStopPoll();
      renderDetail();
      if (j.status === 'error') toast('采集失败：' + (j.error || '请稍后重试'));
      else if (j.status === 'stopped' && j.partial && j.partial.available) ltOpenSaveDialog(j);
      else if (j.status === 'interrupted') {
        if (j.partial && j.partial.available) ltOpenSaveDialog(j);
        else toast('采集已中断：' + (j.error || '请重新开始采集'));
      }
    } else if (j.status === 'cancelled') {
      ltStopPoll();
      state.ltJob = null;
      renderDetail();
    }
  } catch (err) {
    // 后端暂时连不上：连续多次失败后也提示中断，避免永久停在旧进度
    job._fails = (job._fails || 0) + 1;
    if (job._fails >= 8) { ltStopPoll(); await ltMarkInterrupted(job); }
  }
}

/* 后台任务丢失（旧版后端重启等）：按核心词到采集词库里打捞已经找到的联想词 */
async function ltMarkInterrupted(staleJob) {
  const industry = staleJob.industry;
  const keyword = staleJob.keyword || industry;
  let partial = { available: false, words: 0, probesHit: 0, rows: 0 };
  try {
    const info = await ipc('longtail-mine-salvage-status', { keyword });
    if (info && info.available) partial = { available: true, words: info.words || 0, probesHit: info.probesHit || 0, rows: info.rows || 0 };
  } catch (e) { /* ignore */ }
  if (state.selected !== industry || state.ltJob !== staleJob) return;
  state.ltJob = {
    id: '', industry, keyword, status: 'interrupted', salvage: true,
    error: '采集任务已中断（弹出的 Chrome 窗口或后台服务已关闭 / 重启）', partial,
  };
  renderDetail();
  if (partial.available) ltOpenSaveDialog(state.ltJob);
  else toast('采集已中断：本次没有已找到的长尾词');
}

async function ltResume(industry) {
  if (!CAN_IPC || !industry) return;
  if (state.ltJob && state.ltJob.industry === industry && state.ltJob.status === 'running') { ltStartPoll(); return; }
  try {
    const res = await ipc('longtail-mine-status', { industry });
    const j = res && res.job;
    if (!j) return;
    if (j.status === 'running') {
      state.ltJob = j;
      if (state.selected === industry && state.dtab === 'keywords') renderDetail();
      ltStartPoll();
    } else if ((j.status === 'stopped' || j.status === 'interrupted' || (j.status === 'error' && j.partial && j.partial.available))
      && (!state.ltJob || state.ltJob.id !== j.id) && state.selected === industry && state.dtab === 'keywords') {
      // 上次停止 / 中断后还有已找到的词没决定去留：把选择提示带回来
      state.ltJob = j;
      renderDetail();
    }
  } catch (e) { /* ignore */ }
}

async function ltStartMine(kwOverride) {
  const i = cur();
  if (!i) return;
  if (!CAN_IPC) { toast('未连接系统，无法启动采集'); return; }
  if (state.ltJob && state.ltJob.industry === i.name && state.ltJob.status === 'running') { toast('正在采集中，请等待本次完成，或先点「停止采集」'); return; }
  const input = $('#ltKeyword');
  const kw = String(kwOverride !== undefined ? kwOverride : (input ? input.value : '')).trim() || i.name;
  if (!kw) { toast('请输入核心词'); return; }
  state.ltDraft[i.name] = kw;
  const btn = $('#ltStart');
  if (btn) { btn.disabled = true; btn.textContent = '正在启动…'; }
  try {
    const res = await ipc('longtail-mine-start', { industry: i.name, keyword: kw, delay: 2000 });
    state.ltJob = (res && res.job) || null;
    renderDetail();
    ltStartPoll();
  } catch (err) {
    toast('启动失败：' + (err.message || err));
    const b = $('#ltStart');
    if (b) { b.disabled = false; b.textContent = '▶ 开始采集'; }
  }
}

/* 停止 / 重启：结束采集引擎，已找到的词保留，随后弹窗询问是否存入知识库 */
async function ltStopMine(restart) {
  const job = state.ltJob;
  if (!job || job.status !== 'running') return;
  const stopBtn = $('#ltStop');
  if (stopBtn) { stopBtn.disabled = true; stopBtn.textContent = '正在停止…'; }
  const rsBtn = $('#ltRestart');
  if (rsBtn) rsBtn.disabled = true;
  try {
    const res = await ipc('longtail-mine-stop', { jobId: job.id, industry: job.industry });
    const j = (res && res.job) || null;
    if (j && j.status === 'running') {
      toast('停止请求已发送，正在等待采集引擎退出…');
      renderDetail();
      ltStartPoll();
      return;
    }
    ltStopPoll();
    state.ltJob = j;
    if (restart) {
      // 重启：丢弃这次找到的词，直接用同一个核心词重新开始
      try { if (j && j.id) await ipc('longtail-mine-discard', { jobId: j.id }); } catch (e) { /* ignore */ }
      state.ltJob = null;
      if (state.selected === job.industry) renderDetail();
      await ltStartMine(job.keyword);
      return;
    }
    renderDetail();
    if (j && j.partial && j.partial.available) ltOpenSaveDialog(j);
    else {
      if (j && j.id) { try { await ipc('longtail-mine-discard', { jobId: j.id }); } catch (e) { /* ignore */ } }
      state.ltJob = null;
      if (state.selected === job.industry) renderDetail();
      toast('已停止采集，本次没有已找到的长尾词');
    }
  } catch (err) {
    toast('停止失败：' + (err.message || err));
    renderDetail();
  }
}

/* 停止后弹窗：是否把已找到的长尾词存入知识库 */
function ltOpenSaveDialog(j) {
  const p = (j && j.partial) || {};
  const n = p.words || 0;
  if (!n) return;
  const html = `<div class="lt-save-dlg">
    <div class="lt-save-ico" aria-hidden="true">✓</div>
    <p class="lt-save-tip">${j.status === 'interrupted' ? '本次采集已中断' : '已停止采集'}，共找到 <b>${n}</b> 个长尾词（来自 <b>${p.probesHit || 0}</b> 个探针，核心词「${esc(j.keyword || '')}」）。</p>
    <p class="lt-save-sub">要把这些已经找到的长尾词存入知识库「${esc(j.industry || '')}」的关键词吗？存入后会按触发词分组展示，并参与长尾词热点推荐；不保存则这次找到的词直接丢弃。</p>
    <div class="form-acts"><span class="grow"></span><button class="btn sm" id="ltDlgDiscard" type="button">不保存，丢弃</button><button class="btn primary sm" id="ltDlgSave" type="button">存入知识库</button></div>
  </div>`;
  openDrawer('是否存入知识库', html);
}

async function ltSavePartial() {
  const job = state.ltJob;
  if (!job) return;
  const p = job.partial || {};
  if (!p.available && !job.salvage) { toast('没有可保存的长尾词'); return; }
  ['#ltSavePartial', '#ltDlgSave'].forEach((sel) => { const b = $(sel); if (b) { b.disabled = true; b.textContent = '正在写入…'; } });
  try {
    let result = null;
    if (job.salvage) {
      const res = await ipc('longtail-mine-salvage-save', { industry: job.industry, keyword: job.keyword || job.industry });
      result = (res && res.result) || {};
    } else {
      const res = await ipc('longtail-mine-save', { jobId: job.id, industry: job.industry });
      result = ((res && res.job) || {}).result || {};
    }
    closeDrawer();
    toast(`已存入知识库：新增 ${result.added || 0} 个、更新 ${result.updated || 0} 个长尾词`);
    state.ltJob = null;
    state.ltSel.clear();
    state.ltQuery = '';
    state.ltAspect = '';
    await ltLoadKb();
    renderAll();
    try { await refreshStatus(); } catch (e) { /* ignore */ }
  } catch (err) {
    toast('保存失败：' + (err.message || err));
    ['#ltSavePartial', '#ltDlgSave'].forEach((sel) => { const b = $(sel); if (b) { b.disabled = false; b.textContent = sel === '#ltDlgSave' ? '存入知识库' : `存入知识库（${p.words || 0} 个）`; } });
  }
}

async function ltDiscardPartial() {
  const job = state.ltJob;
  if (!job) return;
  if (!job.salvage) {
    try { await ipc('longtail-mine-discard', { jobId: job.id, industry: job.industry }); } catch (e) { /* ignore */ }
  }
  closeDrawer();
  const ind = job.industry;
  state.ltJob = null;
  if (state.selected === ind) renderDetail();
  toast('已丢弃本次已找到的长尾词');
}

/* 批量编辑：只改填写的字段，留空 / 不修改的保持原值 */
function ltOpenBatchEdit() {
  const i = cur();
  if (!i) return;
  ltPruneSel(i);
  const words = Array.from(state.ltSel);
  if (!words.length) { toast('请先勾选要编辑的关键词'); return; }
  const types = uniq(FLAT_KW.map((x) => x.type).concat(['场景需求词', '项目方向词', '方法搜索词', '比较决策词', '价格成本词', '内容创作词', '赚钱诉求词', '避坑警惕词', '人群场景词']));
  const levels = ['L1 高意向', 'L2 决策期', 'L3 培育期'];
  const html = `<form id="ltBatchForm" autocomplete="off">
    <div class="lt-batch-tip">将同时修改已选的 <b>${words.length}</b> 个关键词；<b>留空</b>或选「不修改」的字段保持原值。</div>
    <div class="fld"><label>关键词类型</label><input class="input" name="type" list="ltTypeList" placeholder="留空 = 不修改，例如：项目方向词"><datalist id="ltTypeList">${types.map((t) => `<option value="${esc(t)}"></option>`).join('')}</datalist></div>
    <div class="fld"><label>意向层级</label><select class="input" name="level"><option value="">不修改</option>${levels.map((l) => `<option value="${esc(l)}">${esc(l)}</option>`).join('')}</select></div>
    <div class="fld"><label>建议布局位置</label><textarea class="input" name="place" rows="3" placeholder="留空 = 不修改。如：标题 / 口播前 3 秒 / 评论区置顶"></textarea></div>
    <div class="lt-batch-words">${words.slice(0, 40).map((w) => `<span>${esc(w)}</span>`).join('')}${words.length > 40 ? `<span class="more">等 ${words.length} 个</span>` : ''}</div>
    <div class="form-acts"><span class="grow"></span><button class="btn sm" data-cancel-edit type="button">取消</button><button class="btn primary sm" type="submit">应用到 ${words.length} 个关键词</button></div>
  </form>`;
  openDrawer('批量编辑关键词', html);
  const form = $('#ltBatchForm');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const type = String(fd.get('type') ?? '').trim();
    const level = String(fd.get('level') ?? '').trim();
    const place = String(fd.get('place') ?? '').trim();
    if (!type && !level && !place) { toast('至少填写一项要修改的内容'); return; }
    const ind = cur();
    if (!ind) return;
    const prev = snapshot();
    let changed = 0;
    (ind.keywords || []).forEach((k) => {
      if (!state.ltSel.has(k.text)) return;
      if (type) k.type = type;
      if (level) k.level = level;
      if (place) k.place = place;
      changed++;
    });
    closeDrawer();
    await commit(prev, `已批量更新 ${changed} 个关键词`);
  });
}

async function ltBatchDelete() {
  const i = cur();
  if (!i) return;
  const n = state.ltSel.size;
  if (!n) return;
  const prev = snapshot();
  i.keywords = (i.keywords || []).filter((k) => !state.ltSel.has(k.text));
  state.ltSel.clear();
  await commit(prev, `已删除 ${n} 个关键词`);
}

/* ============================================================
   2026-12-28 新增：评论意向词（线索库评论统计 + AI 意图研判 + 回写线索库）
   - 按 IP 人设分组统计：线索库里已采集评论的候选意向词 → 命中线索数 / 高意向占比 /
     等级分布 / 常见来源搜索词 / 代表评论
   - AI 研判：已配模型逐词判 是否意向 / 意图类型 / 意向等级 S-A-B-C / 理由，
     结果存回本行业 knowledge_base.json 的 intentWords（重扫只判新增/未判词）
   - 人工在知识库里改某个意向词的 AI意图 → 同步该 IP 下评论含该词的全部线索
     （leads.intent_level / score / insight_json.aiIntentAnalysis）
   ============================================================ */
const IW_LEVELS = [['S', '极高意向'], ['A', '高意向'], ['B', '中意向'], ['C', '低意向']];
const IW_LEVEL_LABEL = { S: '极高意向', A: '高意向', B: '中意向', C: '低意向' };
const IW_LEVEL_RANK = { S: 0, A: 1, B: 2, C: 3 };
const IW_SRC_LABEL = { kb: '行业词', lexicon: '词表', config: '任务词', mined: '评论挖掘', kept: '沿用' };
const IW_TYPES = ['购买信号', '价格询问', '方法追问', '求带索取', '资料/工具索取', '合作咨询', '联系/下单', '效果求证', '同行探价', '弱信号占位', '非意向'];

function iwMetaFor(i) {
  const m = state.iwMeta;
  if (!m || m.industry !== (i && i.name)) return { industry: '', groups: [], accounts: [], ai: null, loaded: false, loading: false, error: '' };
  return m;
}
function iwPct(v) { const n = Number(v) || 0; return (Math.round(n * 1000) / 10) + '%'; }
function iwTime(s) {
  const t = String(s || ''); if (!t) return '';
  const d = new Date(t); if (isNaN(d.getTime())) return t.slice(0, 16).replace('T', ' ');
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function iwPending(w) { return w.isIntent === null || w.isIntent === undefined; }
function iwSrcTags(src) {
  return String(src || '').split('+').filter(Boolean).map((s) => `<span class="iw-src" title="候选来源">${esc(IW_SRC_LABEL[s] || s)}</span>`).join('');
}
function iwCounts(words) {
  const c = { all: 0, intent: 0, non: 0, pending: 0, S: 0, A: 0, B: 0, C: 0 };
  (words || []).forEach((w) => {
    c.all++;
    if (iwPending(w)) c.pending++;
    else if (w.isIntent) { c.intent++; if (IW_LEVEL_RANK[w.level] !== undefined) c[w.level]++; }
    else c.non++;
  });
  return c;
}
function iwIpByKey(i, key) {
  const iw = i && i.intentWords;
  if (!iw || !Array.isArray(iw.ips)) return null;
  return iw.ips.find((x) => x.key === key) || null;
}
/* 未绑定分组：老快照没存 bound 时按 key 兜底（__unbound__ = 未绑定人设，acct:<账号> = 未绑定的抖音账号单独成组） */
function iwIsAcct(ip) { return !!ip && (ip.kind === 'account' || String(ip.key || '').indexOf('acct:') === 0); }
function iwIsUnbound(ip) { return !!ip && (ip.bound === false || String(ip.key || '') === '__unbound__'); }
function iwTabCount(i) {
  const iw = i.intentWords;
  if (!iw || !Array.isArray(iw.ips)) return 0;
  let n = 0;
  iw.ips.forEach((ip) => (ip.words || []).forEach((w) => { if (w.isIntent === true) n++; }));
  return n;
}
function iwSearchText(w) {
  return low([w.text, w.type, w.reason, ...(w.kw || []).map((k) => k[0])].join(' '));
}
function iwTypeList() { return IW_TYPES.map((t) => `<option value="${esc(t)}"></option>`).join(''); }

function iwSegHtml(name, val) {
  return `<div class="iw-segs">${IW_LEVELS.map(([lv, lb]) => `<label class="iw-seg s${lv}${val === lv ? ' on' : ''}"><input type="radio" name="${esc(name)}" value="${lv}"${val === lv ? ' checked' : ''}><b>${lv}</b><span>${lb}</span></label>`).join('')}</div>`;
}

/* 线索等级分布：S/A/B/C 堆叠条 + 计数 */
function iwDistHtml(w) {
  const lv = w.levels || {};
  const total = ['S', 'A', 'B', 'C'].reduce((n, k) => n + (Number(lv[k]) || 0), 0);
  if (!total) return '<span class="ov-empty">—</span>';
  const seg = (k) => { const n = Number(lv[k]) || 0; return n ? `<i class="iw-seg-bar s${k}" style="width:${(n * 100 / total).toFixed(1)}%"></i>` : ''; };
  return `<div class="iw-dist" title="命中线索里 AI意向等级分布：S 极高 ${lv.S || 0} · A 高 ${lv.A || 0} · B 中 ${lv.B || 0} · C 低 ${lv.C || 0}">${seg('S')}${seg('A')}${seg('B')}${seg('C')}</div>
    <div class="iw-dist-txt"><span class="sS">S ${lv.S || 0}</span><span class="sA">A ${lv.A || 0}</span><span class="sB">B ${lv.B || 0}</span><span class="sC">C ${lv.C || 0}</span></div>`;
}

/* AI意图单元格：等级徽标 + 类型 + 人工/AI 标记 + 理由 */
function iwAiHtml(w) {
  if (iwPending(w)) return '<span class="iw-lv none">待研判</span><span class="iw-ai-hint">点「改」可人工判</span>';
  const by = w.by === 'manual'
    ? '<span class="iw-by man" title="在知识库里人工改过，已同步线索库">人工</span>'
    : (w.by === 'ai' ? '<span class="iw-by" title="AI 研判">AI</span>' : '');
  if (w.isIntent === false) {
    return `<div class="iw-ai-top"><span class="iw-lv off">非意向</span><span class="iw-type">${esc(w.type || '非意向')}</span>${by}</div>${w.reason ? `<div class="iw-reason" title="${esc(w.reason)}">${esc(w.reason)}</div>` : ''}`;
  }
  const lv = IW_LEVEL_RANK[w.level] !== undefined ? w.level : 'C';
  return `<div class="iw-ai-top"><span class="iw-lv ${lv}" title="${esc(IW_LEVEL_LABEL[lv])}">${lv} · ${esc(IW_LEVEL_LABEL[lv])}</span><span class="iw-type">${esc(w.type || '未分类')}</span>${by}</div>${w.reason ? `<div class="iw-reason" title="${esc(w.reason)}">${esc(w.reason)}</div>` : ''}`;
}

function iwSortKey(w) {
  if (iwPending(w)) return 3;
  return w.isIntent ? (IW_LEVEL_RANK[w.level] !== undefined ? IW_LEVEL_RANK[w.level] : 3) : 4;
}
function iwVisibleRows(ip) {
  const q = low(String(state.iwQuery || '').trim());
  const rows = (ip.words || []).filter((w) => {
    if (state.iwView === 'intent' && w.isIntent !== true) return false;
    if (state.iwView === 'non' && w.isIntent !== false) return false;
    if (state.iwView === 'pending' && !iwPending(w)) return false;
    if (state.iwLevel && (w.level || '') !== state.iwLevel) return false;
    if (q && !iwSearchText(w).includes(q)) return false;
    return true;
  });
  const by = state.iwSort || 'level';
  rows.sort((a, b) => {
    if (by === 'level') { const d = iwSortKey(a) - iwSortKey(b); if (d) return d; }
    if (by === 'text') return String(a.text).localeCompare(String(b.text), 'zh');
    if (by === 'level' || by === 'high') { const d = (b.high || 0) - (a.high || 0); if (d) return d; }
    const d2 = (b.hits || 0) - (a.hits || 0); if (d2) return d2;
    return String(a.text).localeCompare(String(b.text), 'zh');
  });
  return rows;
}

/* ---------- 评论意向词：统计范围（IP 人设 / 抖音账号） ---------- */
function iwScopeSaved(i) {
  const iw = i && i.intentWords;
  const sc = iw && iw.scope && typeof iw.scope === 'object' ? iw.scope : null;
  return {
    ipKeys: sc && Array.isArray(sc.ipKeys) ? sc.ipKeys.slice() : [],
    accounts: sc && Array.isArray(sc.accounts) ? sc.accounts.slice() : [],
  };
}
/* 当前生效的选择：用户改过就用草稿，否则跟已保存的范围 */
function iwScopeCur(i) { return state.iwScope || iwScopeSaved(i); }
function iwScopePayload(i) { const s = iwScopeCur(i); return { ipKeys: s.ipKeys.slice(), accounts: s.accounts.slice() }; }
function iwScopeDirty(i) {
  if (!state.iwScope) return false;
  const key = (x) => JSON.stringify([x.ipKeys.slice().sort(), x.accounts.slice().sort()]);
  return key(iwScopeSaved(i)) !== key(state.iwScope);
}
function iwScopeNames(sc, meta) {
  const gs = (meta && meta.groups) || [], as = (meta && meta.accounts) || [];
  return {
    ips: sc.ipKeys.map((k) => { const g = gs.find((x) => x.key === k); return g ? g.name : k; }),
    acs: sc.accounts.map((k) => { const a = as.find((x) => x.key === k); return a ? a.name : k; }),
  };
}
/* 按当前选择估算会统计多少条线索（IP 人设、抖音账号两个条件同时生效） */
function iwScopeExpect(i, sc, meta) {
  const gs = meta.groups || [], as = meta.accounts || [];
  const ipSet = new Set(sc.ipKeys || []), acSet = new Set(sc.accounts || []);
  if (!ipSet.size && !acSet.size) return gs.reduce((n, g) => n + (g.leadCount || 0), 0);
  if (acSet.size) return as.reduce((n, a) => n + ((acSet.has(a.key) && (!ipSet.size || ipSet.has(a.personaId))) ? (a.leadCount || 0) : 0), 0);
  return gs.reduce((n, g) => n + (ipSet.has(g.key) ? (g.leadCount || 0) : 0), 0);
}
function iwScopeHtml(i, meta) {
  const sc = iwScopeCur(i);
  const gs = meta.groups || [], as = meta.accounts || [];
  if (!gs.length && !as.length) return '';
  const ipSet = new Set(sc.ipKeys), acSet = new Set(sc.accounts);
  const exp = iwScopeExpect(i, sc, meta);
  const dirty = iwScopeDirty(i);
  const open = state.iwScopeOpen || '';
  const running = !!(state.iwJob && state.iwJob.status === 'running' && state.iwJob.industry === i.name);
  const picked = ipSet.size || acSet.size;
  const ipBtn = `<button type="button" class="iw-scope-btn${open === 'ip' ? ' open' : ''}" data-iw-scope="ip" title="按 IP 人设筛选：只统计所选人设绑定账号采集的线索"><span>IP 人设</span><em class="${ipSet.size ? 'on' : ''}">${ipSet.size ? '已选 ' + ipSet.size + ' 个' : '全部 ' + gs.length}</em><i>▾</i></button>`;
  const acBtn = `<button type="button" class="iw-scope-btn${open === 'acct' ? ' open' : ''}" data-iw-scope="acct" title="按抖音账号筛选：只统计所选账号采集的线索（可与 IP 人设同时筛选）"><span>抖音账号</span><em class="${acSet.size ? 'on' : ''}">${acSet.size ? '已选 ' + acSet.size + ' 个' : '全部 ' + as.length}</em><i>▾</i></button>`;
  let pop = '';
  if (open === 'ip') {
    pop = `<div class="iw-scope-mask" data-iw-scope-close="1"></div><div class="iw-scope-pop" id="iwScopePop">
      <div class="iw-scope-pop-h"><b>选择 IP 人设</b><span>可多选；一个都不选 = 全部 IP 人设。只统计该人设名下抖音账号采集的线索。</span></div>
      <div class="iw-scope-pop-list">${gs.map((g) => `<button type="button" class="iw-scope-item${ipSet.has(g.key) ? ' on' : ''}" data-iw-scope-pick="ip" data-key="${esc(g.key)}"><i class="bx"></i><span class="nm">${esc(g.name)}</span>${g.bound === false ? '<i class="tag un">未绑定</i>' : ''}<em>${g.leadCount} 线索 · 评论 ${g.commentCount}</em></button>`).join('') || '<div class="iw-scope-none">线索库里还没有可用的人设分组</div>'}</div>
      <div class="iw-scope-pop-f"><button type="button" data-iw-scope-none="1">清空（=全部）</button><span>已选 ${ipSet.size} / ${gs.length}</span></div>
    </div>`;
  } else if (open === 'acct') {
    pop = `<div class="iw-scope-mask" data-iw-scope-close="1"></div><div class="iw-scope-pop pop-acct" id="iwScopePop">
      <div class="iw-scope-pop-h"><b>选择抖音账号</b><span>可多选；一个都不选 = 全部抖音账号。未绑定人设的账号被选中时，单独按该账号成组统计。</span></div>
      <div class="iw-scope-pop-list">${as.map((a) => `<button type="button" class="iw-scope-item${acSet.has(a.key) ? ' on' : ''}" data-iw-scope-pick="acct" data-key="${esc(a.key)}"><i class="bx"></i><span class="nm">${esc(a.name)}</span><i class="tag ${a.bound ? 'pb' : 'un'}">${esc(a.personaName)}</i><em>${a.leadCount} 线索</em></button>`).join('') || '<div class="iw-scope-none">线索库里还没有带账号的线索</div>'}</div>
      <div class="iw-scope-pop-f"><button type="button" data-iw-scope-none="1">清空（=全部）</button><span>已选 ${acSet.size} / ${as.length}</span></div>
    </div>`;
  }
  // 已选范围：每项一枚可移除的标签，完整换行显示（不再挤在一行被截断）
  const chips = [];
  sc.ipKeys.forEach((k) => {
    const g = gs.find((x) => x.key === k);
    chips.push(`<span class="iw-scope-chip ip"><em>IP 人设</em><span class="nm">${esc(g ? g.name : k)}</span><button type="button" data-iw-scope-drop="ip" data-key="${esc(k)}" title="从统计范围移除" aria-label="移除">×</button></span>`);
  });
  sc.accounts.forEach((k) => {
    const a = as.find((x) => x.key === k);
    chips.push(`<span class="iw-scope-chip acct"><em>抖音账号</em><span class="nm">${esc(a ? a.name : k)}</span><button type="button" data-iw-scope-drop="acct" data-key="${esc(k)}" title="从统计范围移除" aria-label="移除">×</button></span>`);
  });
  const pickedLine = `<div class="iw-scope-picked"><span class="iw-scope-picked-t">已选</span><div class="iw-scope-chips">${picked ? chips.join('') : `<span class="iw-scope-all">未限定范围：统计全部 ${gs.length} 个 IP 人设、${as.length} 个抖音账号</span>`}</div></div>`;
  const dirtyHtml = dirty
    ? `<span class="iw-scope-dirty">${running ? '范围已改，下次统计生效' : '范围已改，尚未生效'}</span><button type="button" class="btn sm ghost iw-scope-reset" data-iw-scope-reset="1">还原</button>`
    : '';
  return `<div class="iw-scope" id="iwScope">
    <div class="iw-scope-main">
      <span class="iw-scope-t">统计范围</span>
      ${ipBtn}${acBtn}
      ${dirtyHtml}
      <span class="grow"></span>
      <span class="iw-scope-exp${exp ? '' : ' zero'}" title="按当前选择估算会纳入统计的线索条数"><em>预计纳入</em><b>${exp}</b><span>条线索</span></span>
    </div>
    ${pickedLine}
    ${pop}
  </div>`;
}

function iwProgHtml(j) {
  const total = j.total || 0, done = j.done || 0;
  const pct = total ? Math.max(0, Math.min(100, Math.round(done * 100 / total))) : (j.phase === 'scanning' ? 6 : 3);
  const phase = j.phase === 'queued' ? '排队中…' : j.phase === 'scanning' ? '正在统计线索库评论（按 IP 人设分组）…' : `正在 AI 研判 ${done} / ${total} 个候选词`;
  const logs = j.logs || [];
  return `<div class="lt-prog iw-prog">
    <div class="lt-prog-top"><span class="iw-prog-l"><span class="lt-pulse"></span><span id="iwProgText">${esc(phase + (j.current ? ' · ' + j.current : ''))}</span></span><b id="iwProgPct">${pct}%</b></div>
    <div class="lt-prog-bar"><i id="iwProgFill" style="width:${pct}%"></i></div>
    <div class="lt-prog-sub"><span id="iwProgLog">${esc(logs.length ? logs[logs.length - 1] : '正在启动…')}</span></div>
  </div>`;
}

function iwHeroHtml(i) {
  const iw = i.intentWords && Array.isArray(i.intentWords.ips) ? i.intentWords : null;
  const meta = iwMetaFor(i);
  const ai = meta.ai;
  const job = state.iwJob && state.iwJob.industry === i.name ? state.iwJob : null;
  const running = !!(job && job.status === 'running');
  const kwN = (i.keywords || []).length;
  // 模型就绪时不再展示状态标签；仅未配置模型时给出提示
  const aiLine = ai && ai.configured
    ? ''
    : `<span class="iw-ai-tag off"><i></i>未配置 AI 模型：只能统计，不能研判（请先到「模型设置」配好模型）</span>`;
  let prog = '';
  if (running) prog = iwProgHtml(job);
  else if (job && job.status === 'error') prog = `<div class="lt-err"><b>本次研判未完成</b><span>${esc(job.error || 'AI 研判失败，请稍后重试')}</span></div>`;
  let stats = '';
  if (iw) {
    const sv = iwScopeSaved(i), sn = iwScopeNames(sv, meta);
    const scoped = sv.ipKeys.length || sv.accounts.length;
    const parts = [
      `统计于 <b>${esc(iwTime(iw.statsAt))}</b>`,
      `IP 人设 <b>${esc(sv.ipKeys.length ? sn.ips.join('、') : '全部')}</b>`,
      `抖音账号 <b>${esc(sv.accounts.length ? sn.acs.join('、') : '全部')}</b>`,
    ];
    if (scoped && !sv.ipKeys.length && sv.accounts.length) parts.push('未绑定人设的账号各自成组');
    parts.push(`<b>${iw.ips.length}</b> 个分组`);
    stats = `<div class="lt-last iw-stats"><span class="iw-stats-k">当前结果</span><div class="iw-stats-items">${parts.map((p) => `<span>${p}</span>`).join('<i>·</i>')}</div></div>`;
  } else if (meta.loaded && !meta.error) {
    const gs = meta.groups || [], as = meta.accounts || [];
    const exp = iwScopeExpect(i, iwScopeCur(i), meta);
    stats = `<div class="lt-last">${gs.length || as.length ? `线索库里现有 ${gs.reduce((n, g) => n + (g.leadCount || 0), 0)} 条线索、${as.length} 个抖音账号；按上方统计范围预计纳入 <b>${exp}</b> 条。还没统计过评论意向词，选好范围后点上方按钮开始。` : '线索库里还没有线索：先去采集线索，再回来统计评论意向词。'}</div>`;
  } else if (meta.error) {
    stats = `<div class="lt-err"><b>读取评论意向词失败</b><span>${esc(meta.error)}</span></div>`;
  }
  return `<section class="lt-hero iw-hero">
    <div class="iw-hero-head">
      <div class="lt-title"><span aria-hidden="true">💬</span>评论意向词 · 统计 + AI 意图研判<span class="lt-badge">按 IP 人设分组</span></div>
      <button class="btn sm ghost iw-kwlink" data-goto-tab="keywords" type="button" title="搜索关键词 = 抖音搜索下拉长尾词（采集长尾词），和评论意向词并列：一个看用户在搜什么，一个看用户在评论区问什么">搜索关键词（采集长尾词）<em>${kwN}</em> →</button>
    </div>
    ${aiLine}
    ${meta.loaded && !meta.error ? iwScopeHtml(i, meta) : ''}
    <div class="lt-form iw-actions">
      <button class="btn primary sm lt-go" id="iwStart" type="button"${running ? ' disabled' : ''}>${running ? '研判中…' : '▶ 统计并 AI 研判'}</button>
      <button class="btn sm" id="iwScan" type="button"${running ? ' disabled' : ''}>仅重新统计</button>
      <button class="btn sm ghost" id="iwRejudge" type="button" data-label="${state.iwIp && iw ? '重新研判此 IP' : '重新研判全部'}"${running ? ' disabled' : ''}>${state.iwIp && iw ? '重新研判此 IP' : '重新研判全部'}</button>
    </div>
    ${prog}${stats}
  </section>`;
}

function iwIpsHtml(i) {
  const iw = i.intentWords;
  if (!iw || !Array.isArray(iw.ips)) return '';
  const totLeads = iw.ips.reduce((n, ip) => n + (ip.leadCount || 0), 0);
  const totWords = iw.ips.reduce((n, ip) => n + (ip.words || []).length, 0);
  const active = state.iwIp || '';
  return `<div class="iw-ips" id="iwIps">
    <button type="button" class="iw-ip${active === '' ? ' active' : ''}" data-iw-ip=""><b>全部 IP</b><em>${totLeads} 线索 · ${totWords} 词</em></button>
    ${iw.ips.map((ip) => {
      const c = iwCounts(ip.words);
      return `<button type="button" class="iw-ip${active === ip.key ? ' active' : ''}" data-iw-ip="${esc(ip.key)}" title="${esc(ip.name)}：${ip.leadCount} 条线索 / ${ip.total} 条有评论 · 高意向 ${ip.high} 条（${iwPct(ip.highRate)}）">
        <b>${esc(ip.name)}</b>${iwIsAcct(ip) ? '<i class="iw-unbound acct">抖音账号</i>' : (iwIsUnbound(ip) ? '<i class="iw-unbound">未绑定</i>' : '')}<em>${ip.leadCount} 线索 · ${(ip.words || []).length} 词 · 意向 ${c.intent}</em>
      </button>`;
    }).join('')}
  </div>`;
}

/* ---------- 评论意向词：勾选（分组 / 词）→ 批量删除 / 设为人设 ---------- */
const IW_SEP = '\u0001';
function iwWKey(ipKey, text) { return String(ipKey || '') + IW_SEP + String(text || ''); }
function iwSelCounts(i) {
  const iw = (i && i.intentWords) || {};
  const gs = new Set();
  (iw.ips || []).forEach((ip) => { if (state.iwSelG.has(ip.key)) gs.add(ip.key); });
  const ws = [];
  (iw.ips || []).forEach((ip) => {
    if (gs.has(ip.key)) return;
    (ip.words || []).forEach((w) => { if (state.iwSelW.has(iwWKey(ip.key, w.text))) ws.push({ ipKey: ip.key, text: w.text }); });
  });
  return { groups: Array.from(gs), words: ws, n: gs.size + ws.length };
}
function iwSelClear() { state.iwSelG = new Set(); state.iwSelW = new Set(); }
function iwBatchHtml(i) {
  const sel = iwSelCounts(i);
  if (!sel.n) return '';
  const parts = [];
  if (sel.groups.length) parts.push(sel.groups.length + ' 个分组');
  if (sel.words.length) parts.push(sel.words.length + ' 个词');
  return `<div class="iw-batch" id="iwBatch">
    <span class="iw-batch-t">已勾选 <b>${sel.n}</b> 项${parts.length ? '（' + esc(parts.join(' + ')) + '）' : ''}</span>
    <span class="iw-batch-tip">删除 / 设为人设只对勾选的分组或词生效</span>
    <span class="grow"></span>
    <button type="button" class="btn sm" data-iw-act="assign">设为人设…</button>
    <button type="button" class="btn sm danger iw-del" data-iw-act="del">删除所选</button>
    <button type="button" class="btn sm ghost" data-iw-act="clear">清空勾选</button>
  </div>`;
}

/* 「全部 IP」概览：每个 IP 一张卡（统计 + 高价值意向词 Top） */
function iwOverviewHtml(i) {
  const iw = i.intentWords;
  const cards = iw.ips.map((ip) => {
    const c = iwCounts(ip.words);
    const lvC = { S: 0, A: 0, B: 0, C: 0 };
    (ip.words || []).forEach((w) => { if (w.isIntent === true && lvC[w.level] !== undefined) lvC[w.level]++; });
    const top = (ip.words || []).filter((w) => w.isIntent === true)
      .sort((a, b) => ((IW_LEVEL_RANK[a.level] ?? 3) - (IW_LEVEL_RANK[b.level] ?? 3)) || ((b.high || 0) - (a.high || 0)) || ((b.hits || 0) - (a.hits || 0)))
      .slice(0, 6);
    const gOn = state.iwSelG.has(ip.key);
    return `<article class="iw-card${gOn ? ' sel' : ''}">
      <header class="iw-card-head">
        <label class="iw-ck" title="勾选整个分组（可批量删除 / 设为人设）"><input type="checkbox" data-iw-selg="${esc(ip.key)}"${gOn ? ' checked' : ''}><i></i></label>
        <div class="iw-card-name"><h4>${esc(ip.name)}</h4>${iwIsAcct(ip) ? '<span class="pill">抖音账号</span>' : (iwIsUnbound(ip) ? '<span class="pill">未绑定人设</span>' : '<span class="pill">IP 人设</span>')}</div>
        <span class="grow"></span>
        <button class="btn sm iw-setp" data-iw-setp="${esc(ip.key)}" type="button" title="把这个分组绑定到「我的人设」里的某个人设（可现建）；有勾选时只对勾选的分组 / 词生效">设为人设</button>
        <button class="btn sm" data-iw-ip="${esc(ip.key)}" type="button">查看明细表 →</button>
      </header>
      <div class="iw-card-stats">
        <div title="${ip.leadCount} 条线索，其中 ${ip.total} 条有评论"><b>${ip.leadCount}</b><span>线索</span></div>
        <div title="高意向（S/A）线索 ${ip.high} 条 / 有评论线索 ${ip.total} 条"><b>${iwPct(ip.highRate)}</b><span>高意向占比</span></div>
        <div title="AI / 人工判为意向词的个数（候选词共 ${c.all} 个）"><b>${c.intent}</b><span>意向词</span></div>
        <div title="已研判 ${c.all - c.pending} 个 / 候选词 ${c.all} 个"><b>${c.all - c.pending}/${c.all}</b><span>已研判</span></div>
      </div>
      <div class="iw-card-lvs">
        ${IW_LEVELS.map(([lv]) => `<span class="iw-lv ${lv}">${lv} ${lvC[lv]}</span>`).join('')}
        <span class="iw-lv off">非意向词 ${c.non}</span>
        ${c.pending ? `<span class="iw-lv none">待研判 ${c.pending}</span>` : ''}
      </div>
      ${top.length ? `<table class="iw-mini"><thead><tr><th class="iw-ckcell"></th><th>高价值意向词</th><th>AI意图</th><th class="num">命中</th><th class="num">高意向</th><th class="num">占比</th></tr></thead><tbody>${top.map((w) => {
        const wOn = state.iwSelW.has(iwWKey(ip.key, w.text));
        return `<tr data-iw-ip="${esc(ip.key)}" title="点击查看 ${esc(ip.name)} 的完整明细表"><td class="iw-ckcell"><label class="iw-ck" title="勾选该词"><input type="checkbox" data-iw-selw="${esc(ip.key)}" data-text="${esc(w.text)}"${wOn ? ' checked' : ''}><i></i></label></td><td><b>${esc(w.text)}</b></td><td><span class="iw-lv ${w.level}">${w.level}</span> ${esc(w.type || '')}</td><td class="num">${w.hits}</td><td class="num">${w.high}</td><td class="num">${iwPct(w.highRate)}</td></tr>`;
      }).join('')}</tbody></table>` : `<div class="iw-card-empty">${c.pending ? '还没研判：点上方「▶ 统计并 AI 研判」。' : '还没有判为意向的词，可点「查看明细表」人工改。'}</div>`}
    </article>`;
  }).join('');
  return `<div class="iw-cards">${cards}</div>`;
}

/* 逐条编辑：AI意图单元格里的行内编辑器（意图类型 / 等级 / 判定理由），保存走同一套「编辑评论意向词」逻辑并同步线索库 */
function iwEdHtml(w) {
  const curLevel = IW_LEVEL_RANK[w.level] !== undefined ? w.level : (w.isIntent === false ? 'C' : 'B');
  const lvs = IW_LEVELS.map(([lv, lb]) => `<button type="button" class="iw-ed-lvb s${lv}${curLevel === lv ? ' on' : ''}" data-iw-ed-lv="${lv}" title="${lv} · ${esc(lb)}">${lv}</button>`).join('');
  return `<div class="iw-ed" data-iw-ed="${esc(w.text)}" data-type="${esc(w.type || '')}" data-level="${esc(curLevel)}" data-reason="${esc(w.reason || '')}">
    <div class="iw-ed-r1">
      <input class="input iw-ed-type" data-iw-ed-f="type" type="text" value="${esc(w.type || '')}" list="iwTypeDl" placeholder="意图类型" autocomplete="off" spellcheck="false" title="意图类型（如：购买信号 / 价格询问 / 求带索取）">
      <div class="iw-ed-lvs" role="group" aria-label="意向等级">${lvs}</div>
    </div>
    <input class="input iw-ed-reason" data-iw-ed-f="reason" type="text" value="${esc(w.reason || '')}" maxlength="240" placeholder="判定理由（选填）" autocomplete="off" spellcheck="false" title="判定理由，会写进线索库对应线索的 AI意向理由">
    <div class="iw-ed-foot"><span class="iw-ed-st">未修改</span><button type="button" class="iw-ed-btn" data-iw-ed-reset="1" title="还原为修改前的内容">还原</button><button type="button" class="iw-ed-btn save" data-iw-ed-save="1" title="保存该词的人工判定，并同步线索库">保存</button></div>
  </div>`;
}

function iwRowHtml(w, ipKey) {
  const smp = (w.smp || [])[0] || '';
  const kw = (w.kw || []).slice(0, 3);
  const wOn = state.iwSelW.has(iwWKey(ipKey, w.text));
  return `<tr class="iw-row${w.isIntent === false ? ' off' : ''}${iwPending(w) ? ' pend' : ''}${state.iwEdit ? ' editing' : ''}" data-iw-row="${esc(w.text)}" data-iw-q="${esc(iwSearchText(w))}">
    <td>
      <div class="iw-word"><label class="iw-ck" title="勾选该词（可批量删除 / 设为人设）"><input type="checkbox" data-iw-selw="${esc(ipKey)}" data-text="${esc(w.text)}"${wOn ? ' checked' : ''}><i></i></label><b>${esc(w.text)}</b>${iwSrcTags(w.src)}</div>
      ${smp ? `<div class="iw-smp" title="${esc((w.smp || []).join('  /  '))}">“${esc(smp)}”</div>` : ''}
    </td>
    <td>
      <div class="iw-hits"><b>${w.hits}</b><span>条命中</span><em title="命中线索里 AI意向为 S/A 的条数">高意向 ${w.high}</em></div>
      <div class="iw-rate"><i><em style="width:${Math.round((Number(w.highRate) || 0) * 100)}%"></em></i><span>${iwPct(w.highRate)}</span></div>
    </td>
    <td>${iwDistHtml(w)}<div class="iw-avg">平均分 ${Number(w.avg) || 0}</div></td>
    <td>${state.iwEdit ? iwEdHtml(w) : iwAiHtml(w)}</td>
    <td>${kw.length ? kw.map(([k, n]) => `<span class="iw-kw-chip" title="来源搜索词「${esc(k)}」带来的线索里有 ${n} 条含该词">${esc(k)}<em>${n}</em></span>`).join('') : '<span class="ov-empty">—</span>'}</td>
    <td>
      <div class="iw-ops">
        ${state.iwEdit ? '' : `<button class="copy" data-iw-edit="${esc(w.text)}" type="button" title="编辑 AI意图，并同步该 IP 下含该词的全部线索">改</button>`}
        <button class="copy" data-iw-leads="${esc(w.text)}" type="button" title="查看 / 逐条修改含该词的线索">线索 ${w.hits}</button>
        ${w.by === 'manual' && w.ai ? `<button class="copy" data-iw-restore="${esc(w.text)}" type="button" title="放弃人工修改，恢复最近一次 AI 判定并同步线索">恢复AI</button>` : ''}
      </div>
    </td>
  </tr>`;
}

/* 选中某个 IP 的明细表 */
function iwTableHtml(i) {
  const ip = iwIpByKey(i, state.iwIp);
  if (!ip) { state.iwIp = ''; return iwOverviewHtml(i); }
  const c = iwCounts(ip.words);
  const rows = iwVisibleRows(ip);
  const allOn = rows.length > 0 && rows.every((w) => state.iwSelW.has(iwWKey(ip.key, w.text)));
  return `<div class="iw-ip-head">
      <div class="iw-ip-title"><h3>${esc(ip.name)}</h3>${iwIsAcct(ip) ? '<span class="pill">抖音账号</span>' : (iwIsUnbound(ip) ? '<span class="pill">未绑定人设</span>' : '<span class="pill">IP 人设</span>')}
        <span class="iw-ip-stats">线索 <b>${ip.leadCount}</b> 条（有评论 <b>${ip.total}</b>）· 高意向 <b>${ip.high}</b> 条（<b>${iwPct(ip.highRate)}</b>）· 候选词 <b>${c.all}</b> 个（意向词 <b>${c.intent}</b> · 非意向 <b>${c.non}</b> · 待研判 <b>${c.pending}</b>）</span>
        <span class="grow"></span>
        <button class="btn sm iw-edmode${state.iwEdit ? ' active' : ''}" data-iw-edmode="1" type="button" aria-pressed="${state.iwEdit ? 'true' : 'false'}" title="开启后，下面每一条都可以直接改「意图类型 / 等级 / 判定理由」，保存后同步线索库">✎ ${state.iwEdit ? '完成编辑' : '编辑每条'}</button>
        <button class="btn sm iw-setp" data-iw-setp="${esc(ip.key)}" type="button" title="把本组绑定到「我的人设」里的某个人设（可现建）；有勾选的词时只对勾选的词生效">设为人设</button>
        <button class="btn sm danger iw-del" data-iw-delg="${esc(ip.key)}" type="button" title="把这个分组从本行业评论意向词统计里删除">删除本组</button>
      </div>
      <div class="iw-legend"><span class="iw-lv S">S 极高</span><span class="iw-lv A">A 高</span><span class="iw-lv B">B 中</span><span class="iw-lv C">C 低</span></div>
    </div>
    <div class="iw-bar lt-bar">
      <div class="chip-row" id="iwViews">
        <button class="chip${state.iwView === '' ? ' active' : ''}" data-iw-view="" type="button">全部 ${c.all}</button>
        <button class="chip${state.iwView === 'intent' ? ' active' : ''}" data-iw-view="intent" type="button">意向词 ${c.intent}</button>
        <button class="chip${state.iwView === 'pending' ? ' active' : ''}" data-iw-view="pending" type="button">待研判 ${c.pending}</button>
        <button class="chip${state.iwView === 'non' ? ' active' : ''}" data-iw-view="non" type="button">非意向 ${c.non}</button>
      </div>
      <select class="input iw-sel" id="iwLevelSel" title="按意向等级筛选"><option value="">全部等级</option>${IW_LEVELS.map(([lv, lb]) => `<option value="${lv}"${state.iwLevel === lv ? ' selected' : ''}>${lv} · ${lb}</option>`).join('')}</select>
      <select class="input iw-sel iw-sel-wide" id="iwSortSel" title="排序"><option value="level"${state.iwSort === 'level' ? ' selected' : ''}>按意向等级排序</option><option value="high"${state.iwSort === 'high' ? ' selected' : ''}>按高意向线索数</option><option value="hits"${state.iwSort === 'hits' ? ' selected' : ''}>按命中线索数</option><option value="text"${state.iwSort === 'text' ? ' selected' : ''}>按词名排序</option></select>
      <input class="input lt-search" id="iwSearch" value="${esc(state.iwQuery)}" placeholder="筛选意向词 / 类型 / 理由 / 来源词" autocomplete="off" spellcheck="false">
      <span class="grow"></span>
      <span class="lt-sum" id="iwSum">显示 <b>${rows.length}</b> / ${(ip.words || []).length} 个候选词</span>
    </div>
    ${state.iwEdit ? `<div class="iw-edbar" id="iwEdBar">
      <span class="iw-edbar-ico" aria-hidden="true">✎</span>
      <span class="iw-edbar-t"><b>逐条编辑</b>下面每一条都能直接改「意图类型 / 意向等级 / 判定理由」；改完点该行「保存」，或点右侧「全部保存」，都会同步线索库</span>
      <span class="iw-edbar-n" id="iwEdBarN"></span>
      <button type="button" class="btn primary sm" data-iw-edall="1" id="iwEdAll">全部保存</button>
      <button type="button" class="btn sm ghost" data-iw-edmode="1">退出编辑</button>
    </div>
    <datalist id="iwTypeDl">${iwTypeList()}</datalist>` : ''}
    ${rows.length ? `<div class="iw-tbl-wrap"><table class="tbl iw-tbl${state.iwEdit ? ' editing' : ''}">
      <thead><tr><th><span class="iw-th-ck"><label class="iw-ck" title="全选当前列表的意向词"><input type="checkbox" id="iwSelAll"${allOn ? ' checked' : ''}><i></i></label>评论意向词 / 代表评论</span></th><th>线索命中 · 高意向占比</th><th>命中线索等级分布</th><th>${state.iwEdit ? 'AI 意图 · 逐条编辑' : 'AI 意图（可编辑，改后同步线索库）'}</th><th>常见来源搜索词</th><th>操作</th></tr></thead>
      <tbody>${rows.map((w) => iwRowHtml(w, ip.key)).join('')}</tbody>
    </table></div>` : `<div class="lt-empty"><span class="lt-empty-ico" aria-hidden="true">⌕</span><h3>没有符合条件的意向词</h3><p>换个筛选条件，或把上方筛选项切回「全部」查看这个 IP 下全部候选词。</p></div>`}
  `;
}

function intentTabHtml(i) {
  const meta = iwMetaFor(i);
  const iw = i.intentWords && Array.isArray(i.intentWords.ips) && i.intentWords.ips.length ? i.intentWords : null;
  const hero = iwHeroHtml(i);
  if (!iw) {
    if (meta.loading || !meta.loaded) {
      return `${hero}<div class="lt-empty"><span class="lt-empty-ico" aria-hidden="true">💬</span><h3>正在读取线索库分组…</h3><p>稍等片刻；若一直停在这里，切到别的页签再回来试试。</p></div>`;
    }
    return `${hero}<div class="lt-empty">
      <span class="lt-empty-ico" aria-hidden="true">💬</span>
      <h3>还没有评论意向词统计</h3>
      <p>点上方「▶ 统计并 AI 研判」：先按 IP 人设统计线索库里已采集评论的候选意向词（命中线索数、高意向占比、等级分布、常见来源搜索词、代表评论），再由已配模型逐词判 AI意图（意图类型 / 等级 S-A-B-C / 理由），结果存进本行业知识库并生成这张表。</p>
    </div>`;
  }
  return `${hero}${iwIpsHtml(i)}${iwBatchHtml(i)}${state.iwIp ? iwTableHtml(i) : iwOverviewHtml(i)}`;
}

/* 搜索框筛选：只隐藏行，不重绘（输入框不丢焦点） */
function iwApplyFilter() {
  const i = cur();
  if (!i || state.dtab !== 'intent') return;
  const ip = iwIpByKey(i, state.iwIp);
  if (!ip) return;
  const q = low(String(state.iwQuery || '').trim());
  let shown = 0;
  $$('.iw-tbl tbody tr.iw-row').forEach((tr) => {
    const ok = !q || (tr.dataset.iwQ || '').includes(q);
    tr.hidden = !ok;
    if (ok) shown++;
  });
  const sum = $('#iwSum');
  if (sum) sum.innerHTML = `显示 <b>${shown}</b> / ${(ip.words || []).length} 个候选词`;
}

/* ---------- 评论意向词：任务（统计 / AI 研判） ---------- */
let iwPollTimer = null;
function iwStopPoll() { if (iwPollTimer) { clearInterval(iwPollTimer); iwPollTimer = null; } }
function iwStartPoll() { iwStopPoll(); iwPollTimer = setInterval(iwPollOnce, 1500); }

function iwPaintJob(j) {
  if (!j || j.status !== 'running') return;
  const fill = $('#iwProgFill');
  if (!fill) return;
  const total = j.total || 0, done = j.done || 0;
  const pct = total ? Math.max(0, Math.min(100, Math.round(done * 100 / total))) : (j.phase === 'scanning' ? 6 : 3);
  fill.style.width = pct + '%';
  const pc = $('#iwProgPct'); if (pc) pc.textContent = pct + '%';
  const txt = $('#iwProgText');
  if (txt) {
    const phase = j.phase === 'queued' ? '排队中…' : j.phase === 'scanning' ? '正在统计线索库评论（按 IP 人设分组）…' : ('正在 AI 研判 ' + done + ' / ' + total + ' 个候选词');
    txt.textContent = phase + (j.phase === 'judging' && j.current ? ' · ' + j.current : '');
  }
  const lg = $('#iwProgLog');
  if (lg) { const logs = j.logs || []; lg.textContent = logs.length ? logs[logs.length - 1] : '正在启动…'; }
}

/* 拉取某行业的意向词概览（intentWords / 线索库 IP 分组 / AI 模型状态 / 最近任务） */
async function iwReload(industry) {
  try {
    const res = await ipc('intent-words-overview', { industry });
    const ind = findInd(industry);
    if (ind && res.intentWords) ind.intentWords = res.intentWords;
    if (state.selected === industry) {
      state.iwMeta = { industry, groups: res.groups || [], accounts: res.accounts || [], ai: res.ai || null, loaded: true, loading: false, error: '' };
    }
    state.iwJob = res.job || null;
    if (res.job && res.job.status === 'running') iwStartPoll();
    return res;
  } catch (err) {
    if (state.selected === industry) {
      state.iwMeta = { industry, groups: [], accounts: [], ai: null, loaded: true, loading: false, error: String(err.message || err) };
    }
    return null;
  }
}

async function iwResume(industry) {
  if (!CAN_IPC || !industry) return;
  if (state.iwMeta && state.iwMeta.industry === industry && state.iwMeta.loading) return;
  state.iwMeta = { industry, groups: [], accounts: [], ai: null, loaded: false, loading: true, error: '' };
  if (state.selected === industry && state.dtab === 'intent') renderDetail();
  const res = await iwReload(industry);
  if (state.selected === industry && state.dtab === 'intent') renderDetail();
  if (!res && state.iwMeta && state.iwMeta.error) toast('读取评论意向词失败：' + state.iwMeta.error);
}

async function iwPollOnce() {
  const job = state.iwJob;
  if (!job || !job.id || job.status !== 'running') { iwStopPoll(); return; }
  try {
    const res = await ipc('intent-words-judge-status', { jobId: job.id });
    const j = res && res.job;
    if (!j) return;
    if (j.status === 'running') { state.iwJob = j; iwPaintJob(j); return; }
    iwStopPoll();
    state.iwJob = j;
    const indName = j.industry || state.selected;
    state.iwScope = null; state.iwScopeOpen = ''; state.iwSelG = new Set(); state.iwSelW = new Set();
    state.iwEdit = false; IW_KEEP = null;
    if (j.status === 'done') {
      const r = j.result || {};
      await iwReload(indName);
      if (state.selected === indName && state.dtab === 'intent') renderDetail();
      toast(r.msg ? r.msg : `AI 研判完成：成功 ${r.judged || 0} 个词 · ${r.batches || 0} 批${r.failed ? ' · 未判定 ' + r.failed + ' 个' : ''}`);
      try { await refreshStatus(); } catch (e) { /* ignore */ }
    } else {
      // 失败前可能已完成统计（如未配模型）：重新拉一次，至少让统计结果上屏
      const msg = j.error || '请稍后重试';
      await iwReload(indName);
      if (state.selected === indName && state.dtab === 'intent') renderDetail();
      toast('研判失败：' + msg);
    }
  } catch (err) { /* 轮询偶发失败不打断，下个周期重试 */ }
}

async function iwStartJudge(rejudge) {
  const i = cur();
  if (!i) return;
  if (!CAN_IPC) { toast('未连接系统，无法启动研判'); return; }
  if (state.iwJob && state.iwJob.status === 'running') { toast('正在研判中，请等待本次完成'); return; }
  if (state.iwEdit && !iwDirtyConfirm()) return;
  const btn = $('#iwStart');
  if (btn) { btn.disabled = true; btn.textContent = '正在启动…'; }
  try {
    const res = await ipc('intent-words-judge-start', { industry: i.name, ipKey: state.iwIp || '', rejudge: !!rejudge, scope: iwScopePayload(i) });
    state.iwJob = (res && res.job) || null;
    state.iwEdit = false; IW_KEEP = null;
    renderDetail();
    iwStartPoll();
  } catch (err) {
    toast('启动失败：' + (err.message || err));
    if (state.selected === i.name && state.dtab === 'intent') renderDetail();
  }
}

async function iwStartScan() {
  const i = cur();
  if (!i) return;
  if (!CAN_IPC) { toast('未连接系统，无法统计'); return; }
  if (state.iwJob && state.iwJob.status === 'running') { toast('正在研判中，请等待本次完成'); return; }
  if (state.iwEdit && !iwDirtyConfirm()) return;
  const btn = $('#iwScan');
  if (btn) { btn.disabled = true; btn.textContent = '统计中…'; }
  try {
    const res = await ipc('intent-words-scan', { industry: i.name, scope: iwScopePayload(i) });
    const ind = findInd(i.name);
    if (ind && res.intentWords) ind.intentWords = res.intentWords;
    state.iwScope = null; state.iwScopeOpen = ''; state.iwSelG = new Set(); state.iwSelW = new Set();
    state.iwEdit = false; IW_KEEP = null;
    renderDetail();
    const ips = (res.intentWords && res.intentWords.ips) || [];
    const n = ips.reduce((s, ip) => s + (ip.words || []).length, 0);
    toast(ips.length ? `统计完成：${ips.length} 个分组 · ${n} 个候选词（已有 AI / 人工判定已保留）` : '所选范围内没有带评论的线索，换个统计范围再试');
  } catch (err) {
    toast('统计失败：' + (err.message || err));
    if (state.dtab === 'intent') renderDetail();
  }
}

/* ---------- 评论意向词：编辑 AI意图（同步线索库） ---------- */
function iwOpenEdit(ipKey, word) {
  const i = cur();
  if (!i) return;
  const ip = iwIpByKey(i, ipKey);
  if (!ip) { toast('找不到该 IP 分组，请重新统计'); return; }
  const w = (ip.words || []).find((x) => x.text === word);
  if (!w) { toast('找不到该意向词，请重新统计'); return; }
  const curLevel = IW_LEVEL_RANK[w.level] !== undefined ? w.level : (w.isIntent === false ? 'C' : 'B');
  const smp = (w.smp || []).length ? `<div class="iw-edit-smp"><span>代表评论</span>${(w.smp || []).map((s) => `<q>${esc(s)}</q>`).join('')}</div>` : '';
  let stateTip = '';
  if (w.by === 'manual') stateTip = `<div class="iw-edit-warn man">当前是<b>人工判定</b>${w.ai ? '；可点左下「恢复 AI 判定」回到最近一次 AI 结果。' : '；这个词没有 AI 判定记录，无法恢复。'}</div>`;
  else if (w.isIntent === false) stateTip = '<div class="iw-edit-warn">AI 判为非意向词；保存后会改为<b>人工判定的意向词</b>，并同步到含该词的线索。</div>';
  else if (iwPending(w)) stateTip = '<div class="iw-edit-warn">这个词还没有 AI 判定；保存即人工判定。</div>';
  const html = `<form id="iwEditForm" autocomplete="off" data-ip="${esc(ipKey)}" data-word="${esc(word)}">
    <div class="iw-edit-top">
      <div class="iw-edit-word"><b>${esc(word)}</b>${iwSrcTags(w.src)}</div>
      <div class="iw-edit-meta">IP 人设 <b>${esc(ip.name)}</b> · 命中线索 <b>${w.hits}</b> 条 · 高意向 <b>${w.high}</b> 条（${iwPct(w.highRate)}）· 平均分 ${Number(w.avg) || 0}</div>
    </div>
    ${stateTip}${smp}
    <div class="fld"><label>意图类型<span class="req">*</span></label><input class="input" name="type" type="text" required value="${esc(w.type || '')}" list="iwTypeList" placeholder="如：购买信号 / 价格询问 / 求带索取 / 方法追问"><datalist id="iwTypeList">${iwTypeList()}</datalist></div>
    <div class="fld"><label>意向等级<span class="req">*</span></label>${iwSegHtml('level', curLevel)}<span class="field-hint">S 极高（明确询价 / 购买 / 下单 / 合作）· A 高（求带 / 求方法 / 想学 / 求工具资料）· B 中（弱信号或语义模糊）· C 低（非意向 / 同行探价）</span></div>
    <div class="fld"><label>判定理由</label><textarea class="input" name="reason" rows="3" maxlength="240" placeholder="写清依据（选填）；会写进线索库对应线索的 AI意向理由">${esc(w.reason || '')}</textarea></div>
    <div class="iw-sync-tip">保存后：① 写回本行业知识库；② 该 IP 下评论含「${esc(word)}」的 <b>${w.hits}</b> 条线索，AI意向的等级 / 理由 / 分数同步更新（线索列表「AI意向」列随之变化）。</div>
    <div class="form-acts">
      ${w.by === 'manual' && w.ai ? `<button class="btn sm" id="iwRestoreBtn" data-ip="${esc(ipKey)}" data-word="${esc(word)}" type="button">恢复 AI 判定</button>` : ''}
      <span class="grow"></span>
      <button class="btn sm" data-cancel-edit type="button">取消</button>
      <button class="btn primary sm" type="submit">保存并同步线索</button>
    </div>
  </form>`;
  openDrawer('编辑评论意向词 · AI意图', html);
  setTimeout(() => { const f = $('#iwEditForm input[name=type]'); if (f) { try { f.focus(); } catch (e) { /* ignore */ } } }, 80);
}

async function iwSubmitEdit(form) {
  const i = cur();
  if (!i) return;
  const fd = new FormData(form);
  const ipKey = form.dataset.ip, word = form.dataset.word;
  const type = String(fd.get('type') ?? '').trim();
  const level = String(fd.get('level') ?? '').trim();
  const reason = String(fd.get('reason') ?? '').trim();
  if (!type) { toast('请填写意图类型'); return; }
  if (!level) { toast('请选择意向等级'); return; }
  const btn = form.querySelector('button[type=submit]');
  if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
  try {
    const res = await ipc('intent-words-save', { industry: i.name, ipKey, word, type, level, reason, sync: true });
    const ind = findInd(i.name);
    if (ind && res.intentWords) ind.intentWords = res.intentWords;
    if (state.iwMeta && state.iwMeta.industry === i.name && Array.isArray(res.groups)) state.iwMeta.groups = res.groups;
    closeDrawer();
    renderDetail();
    const lv = res.level || level;
    toast(`已保存「${word}」：${res.type || type} · ${lv} ${IW_LEVEL_LABEL[lv] || ''}，已同步 ${res.synced || 0} 条线索的 AI意向`);
  } catch (err) {
    toast('保存失败：' + (err.message || err));
    if (btn) { btn.disabled = false; btn.textContent = '保存并同步线索'; }
  }
}

/* ---------- 评论意向词：逐条编辑（表内每行直接改 类型 / 等级 / 理由，保存同步线索库） ---------- */
let IW_KEEP = null;   // 重绘前暂存的未保存草稿（{ 词: {type, level, reason} }）
function iwCaptureDrafts() {
  const out = {};
  $$('.iw-tbl .iw-ed.dirty').forEach((el) => {
    const word = el.dataset.iwEd || '';
    const ti = el.querySelector('[data-iw-ed-f="type"]');
    const ri = el.querySelector('[data-iw-ed-f="reason"]');
    const lv = el.querySelector('.iw-ed-lvb.on');
    out[word] = { type: ti ? ti.value : '', reason: ri ? ri.value : '', level: lv ? lv.dataset.iwEdLv || '' : '' };
  });
  return out;
}
function iwRestoreDrafts(drafts) {
  $$('.iw-tbl .iw-ed').forEach((el) => {
    const d = drafts[el.dataset.iwEd || ''];
    if (!d) return;
    const ti = el.querySelector('[data-iw-ed-f="type"]'); if (ti) ti.value = d.type;
    const ri = el.querySelector('[data-iw-ed-f="reason"]'); if (ri) ri.value = d.reason;
    if (d.level) $$('.iw-ed-lvb', el).forEach((b) => b.classList.toggle('on', b.dataset.iwEdLv === d.level));
    el.classList.add('dirty');
    const st = el.querySelector('.iw-ed-st'); if (st) st.textContent = '已修改，待保存';
  });
}
function iwDirtyCount() { return $$('.iw-tbl .iw-ed.dirty').length; }
function iwEdCount() {
  const n = iwDirtyCount();
  const el = $('#iwEdBarN'); if (el) el.textContent = n ? `已改 ${n} 条，待保存` : '';
  const all = $('#iwEdAll'); if (all) all.disabled = !n;
  return n;
}
function iwDirtyConfirm() {
  return !iwDirtyCount() || window.confirm('还有改过但没保存的词，继续操作会丢掉这些修改。确定继续吗？');
}
function iwReadEd(el) {
  const ti = el.querySelector('[data-iw-ed-f="type"]');
  const ri = el.querySelector('[data-iw-ed-f="reason"]');
  const lv = el.querySelector('.iw-ed-lvb.on');
  return {
    word: el.dataset.iwEd || '',
    type: String(ti ? ti.value : '').trim(),
    reason: String(ri ? ri.value : '').trim(),
    level: lv ? (lv.dataset.iwEdLv || '') : '',
    ti, ri,
  };
}
async function iwSaveInlineRow(el) {
  const i = cur(); if (!i || !state.iwIp) return;
  const d = iwReadEd(el);
  if (!d.type) { toast(`「${d.word}」还没填意图类型`); if (d.ti) d.ti.focus(); return; }
  if (!d.level) { toast(`「${d.word}」还没选意向等级 S / A / B / C`); return; }
  const btn = el.querySelector('[data-iw-ed-save]');
  if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
  // 先收好其它行没保存的草稿，保存完重绘时再接回去
  const drafts = iwCaptureDrafts(); delete drafts[d.word];
  try {
    const res = await ipc('intent-words-save', { industry: i.name, ipKey: state.iwIp, word: d.word, type: d.type, level: d.level, reason: d.reason, sync: true });
    const ind = findInd(i.name);
    if (ind && res.intentWords) ind.intentWords = res.intentWords;
    if (state.iwMeta && state.iwMeta.industry === i.name && Array.isArray(res.groups)) state.iwMeta.groups = res.groups;
    IW_KEEP = drafts;
    renderDetail();
    const lv = res.level || d.level;
    toast(`已保存「${d.word}」：${res.type || d.type} · ${lv} ${IW_LEVEL_LABEL[lv] || ''}，已同步 ${res.synced || 0} 条线索`);
  } catch (err) {
    toast('保存失败：' + (err.message || err));
    if (btn) { btn.disabled = false; btn.textContent = '保存'; }
  }
}
async function iwSaveInlineAll() {
  const i = cur(); if (!i || !state.iwIp) return;
  const dirty = $$('.iw-tbl .iw-ed.dirty');
  if (!dirty.length) { toast('没有改过、待保存的词'); return; }
  const jobs = [];
  for (const el of dirty) {
    const d = iwReadEd(el);
    if (!d.type) { toast(`「${d.word}」还没填意图类型`); if (d.ti) { try { d.ti.focus(); } catch (e) { /* ignore */ } } return; }
    if (!d.level) { toast(`「${d.word}」还没选意向等级 S / A / B / C`); return; }
    jobs.push({ el, ...d });
  }
  const all = $('#iwEdAll'); if (all) all.disabled = true;
  let done = 0, synced = 0, last = null; const fail = [];
  for (let n = 0; n < jobs.length; n++) {
    const j = jobs[n];
    const nb = $('#iwEdBarN'); if (nb) nb.textContent = `正在保存 ${n + 1} / ${jobs.length}…`;
    const b = j.el.querySelector('[data-iw-ed-save]'); if (b) { b.disabled = true; b.textContent = '保存中…'; }
    try {
      const res = await ipc('intent-words-save', { industry: i.name, ipKey: state.iwIp, word: j.word, type: j.type, level: j.level, reason: j.reason, sync: true });
      done++; synced += Number(res.synced) || 0; last = res;
      // 成功的行去掉待保存标记，重绘时不会再被当成草稿接回去
      j.el.classList.remove('dirty');
      j.el.dataset.type = j.type; j.el.dataset.level = j.level; j.el.dataset.reason = j.reason;
      const st = j.el.querySelector('.iw-ed-st'); if (st) st.textContent = '已保存';
    } catch (err) {
      fail.push(`「${j.word}」${err.message || err}`);
      if (b) { b.disabled = false; b.textContent = '保存'; }
    }
  }
  if (last) {
    const ind = findInd(i.name);
    if (ind && last.intentWords) ind.intentWords = last.intentWords;
    if (state.iwMeta && state.iwMeta.industry === i.name && Array.isArray(last.groups)) state.iwMeta.groups = last.groups;
    try { await iwReload(i.name); } catch (e) { /* 用最后一次保存返回的结果兜底 */ }
  }
  IW_KEEP = iwCaptureDrafts();
  renderDetail();
  if (fail.length) toast(`已保存 ${done} 条，${fail.length} 条未保存：${fail[0]}`);
  else toast(`已保存 ${done} 个词的人工判定，共同步 ${synced} 条线索`);
}

async function iwRestore(ipKey, word) {
  const i = cur();
  if (!i) return;
  try {
    const res = await ipc('intent-words-restore', { industry: i.name, ipKey, word });
    const ind = findInd(i.name);
    if (ind && res.intentWords) ind.intentWords = res.intentWords;
    closeDrawer();
    renderDetail();
    toast(`已恢复「${word}」的 AI 判定，并同步 ${res.synced || 0} 条线索`);
  } catch (err) { toast('恢复失败：' + (err.message || err)); }
}

/* ---------- 评论意向词：删除所选 / 设为人设（绑定到「我的人设」，可现建） ---------- */
async function iwDeleteSelected(i, sel) {
  if (!i || !sel || !sel.n) return;
  try {
    const res = await ipc('intent-words-delete', { industry: i.name, groups: sel.groups || [], words: sel.words || [] });
    const ind = findInd(i.name);
    if (ind && res.intentWords) ind.intentWords = res.intentWords;
    iwSelClear();
    const iw = (ind && ind.intentWords) || {};
    if (state.iwIp && !(iw.ips || []).some((x) => x.key === state.iwIp)) {
      state.iwIp = ''; state.iwView = ''; state.iwLevel = ''; state.iwQuery = '';
    }
    renderDetail();
    const parts = [];
    if (res.deletedGroups) parts.push(res.deletedGroups + ' 个分组');
    if (res.deletedWords) parts.push(res.deletedWords + ' 个词');
    toast('已删除：' + (parts.join(' + ') || '所选内容') + '（重新统计也不会再生成）');
  } catch (err) {
    toast('删除失败：' + (err.message || err));
    renderDetail();
  }
}

function openIwPersonaPicker(i, cardKey) {
  if (!i) return;
  const sel = iwSelCounts(i);
  let items;
  if (sel.n) items = { groups: sel.groups.slice(), words: sel.words.slice() };
  else if (cardKey) items = { groups: [cardKey], words: [] };
  else { toast('先勾选要设为人设的分组或词'); return; }
  ipc('get-task-config', {}).then((cfg) => {
    const raw = (cfg && cfg.config && Array.isArray(cfg.config.personas)) ? cfg.config.personas : [];
    const ps = raw.filter((p) => p && p.id).map((p) => ({ id: String(p.id), name: String(p.name || p.id), role: String(p.role || '') }));
    showIwPickModal(i, items, ps);
  }).catch((err) => toast('读取「我的人设」失败：' + (err.message || err)));
}

function showIwPickModal(i, items, personas) {
  const iw = i.intentWords || {};
  const byKey = {};
  (iw.ips || []).forEach((g) => { byKey[g.key] = g; });
  const gnames = (items.groups || []).map((k) => (byKey[k] && byKey[k].name) || k);
  const desc = [];
  if (gnames.length) desc.push('分组 ' + gnames.map((n) => '「' + n + '」').join('、'));
  if (items.words.length) {
    const ws = items.words.map((w) => '「' + w.text + '」');
    desc.push(ws.length > 6 ? '词 ' + ws.slice(0, 6).join('') + ' 等 ' + ws.length + ' 个' : '词 ' + ws.join(''));
  }
  const old = $('#iwPick'); if (old) old.remove();
  const el = document.createElement('div');
  el.className = 'iw-pm-mask';
  el.id = 'iwPick';
  const listHtml = personas.length ? personas.map((p) => {
    const has = (iw.ips || []).some((g) => g.key === p.id || (g.srcKeys || []).includes(p.id));
    return `<label class="iw-pm-item"><input type="radio" name="iwPmTarget" value="p:${esc(p.id)}" data-id="${esc(p.id)}" data-name="${esc(p.name)}"><span class="nm">${esc(p.name)}</span>${p.role ? `<em>${esc(p.role)}</em>` : ''}${has ? '<i class="tag">本行业已有分组 · 将合并</i>' : ''}</label>`;
  }).join('') : '<div class="iw-pm-none">「我的人设」里还没有人设，选下方「＋ 新建人设」。</div>';
  el.innerHTML = `<div class="iw-pm" role="dialog" aria-modal="true" aria-label="设为人设">
    <header><b>设为人设</b><button type="button" class="iw-pm-x" data-iw-pm-close="1" title="关闭">×</button></header>
    <p class="iw-pm-sub">把 ${esc(desc.join(' + '))} 绑定到下面的人设，<b>只对所选部分生效</b>；绑定后该人设在「IP定位 › 你要找什么人？」同步显示这些评论意向词。</p>
    <div class="iw-pm-list">${listHtml}
      <label class="iw-pm-item iw-pm-new"><input type="radio" name="iwPmTarget" value="new"><span class="nm">＋ 新建人设</span><em>直接建一个 IP 人设并绑定</em></label>
    </div>
    <div class="iw-pm-newbox" id="iwPmNewBox" hidden>
      <div class="fld"><label>新 IP 人设名称<span class="req">*</span></label><input class="input" id="iwPmNewName" maxlength="24" placeholder="如：获客截流 · 沉香号" autocomplete="off" spellcheck="false"></div>
      <div class="fld"><label>定位 / 角色（选填）</label><input class="input" id="iwPmNewRole" maxlength="40" placeholder="默认：名称 + 行业获客顾问" autocomplete="off" spellcheck="false"></div>
      <p class="iw-pm-tip">新的人设会自动关联本行业方案「${esc(i.name)}」，并出现在「IP定位 › 我的人设」里。</p>
    </div>
    <footer><button type="button" class="btn sm" data-iw-pm-close="1">取消</button><span class="grow"></span><button type="button" class="btn primary sm" id="iwPmOk">绑定</button></footer>
  </div>`;
  document.body.appendChild(el);
  const close = () => { el.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  el.addEventListener('click', (ev) => {
    if (ev.target === el || ev.target.closest('[data-iw-pm-close]')) close();
  });
  const box = $('#iwPmNewBox', el);
  el.addEventListener('change', (ev) => {
    if (ev.target && ev.target.name === 'iwPmTarget') {
      const isNew = ev.target.value === 'new';
      box.hidden = !isNew;
      if (isNew) setTimeout(() => { const inp = $('#iwPmNewName', el); if (inp) { try { inp.focus(); } catch (e) { /* ignore */ } } }, 30);
    }
  });
  const okBtn = $('#iwPmOk', el);
  okBtn.addEventListener('click', async () => {
    const picked = el.querySelector('input[name="iwPmTarget"]:checked');
    if (!picked) { toast('请选择要绑定的人设，或选「＋ 新建人设」'); return; }
    const orig = okBtn.textContent;
    okBtn.disabled = true; okBtn.textContent = '绑定中…';
    try {
      let target;
      if (picked.value === 'new') {
        const nm = String(($('#iwPmNewName', el) || {}).value || '').trim();
        if (!nm) { toast('请填写新 IP 人设名称'); okBtn.disabled = false; okBtn.textContent = orig; const inp = $('#iwPmNewName', el); if (inp) inp.focus(); return; }
        const role = String(($('#iwPmNewRole', el) || {}).value || '').trim() || (nm + '行业获客顾问');
        const pid = 'persona_custom_' + Date.now();
        const persona = { id: pid, category: 'custom', name: nm, subtitle: '', role, goal: '', style: '', prompt: '', firstPostGoal: '', firstPostStyle: '', playbookIndustry: i.name };
        const pr = await ipc('upsert-playbook-persona', persona);
        target = { id: (pr && pr.id) || pid, name: nm };
      } else {
        target = { id: picked.dataset.id, name: picked.dataset.name };
      }
      const res = await ipc('intent-words-assign', { industry: i.name, target, groups: items.groups, words: items.words });
      const ind = findInd(i.name);
      if (ind && res.intentWords) ind.intentWords = res.intentWords;
      iwSelClear();
      close();
      renderDetail();
      const bits = [];
      if (res.boundGroups) bits.push(res.boundGroups + ' 个分组');
      if (res.boundWords) bits.push(res.boundWords + ' 个词');
      toast(`已设为「${target.name}」：${bits.join(' + ') || '所选内容'}；到「IP定位」该人设下即可看到这些评论意向词`);
    } catch (err) {
      toast('设为人设失败：' + (err.message || err));
      okBtn.disabled = false; okBtn.textContent = orig;
    }
  });
}

/* ---------- 评论意向词：某词的关联线索（抽屉内逐条看 / 逐条改） ---------- */
function iwOpenLeads(ipKey, word) {
  const i = cur();
  if (!i) return;
  state.iwLead = { industry: i.name, ipKey, word, items: [], total: 0, levels: {}, loading: true, error: '', editId: '' };
  openDrawer('关联线索 · 「' + word + '」', `<div class="iw-dw-loading">正在读取含「${esc(word)}」的线索…</div>`);
  iwLoadLeads(false);
}

async function iwLoadLeads(more) {
  const L = state.iwLead;
  if (!L) return;
  if (L.loading && more) return;
  const offset = more ? L.items.length : 0;
  const seq = (L._seq || 0) + 1;
  L._seq = seq;
  L.loading = true;
  try {
    const res = await ipc('intent-words-leads', { industry: L.industry, ipKey: L.ipKey, word: L.word, limit: 40, offset });
    if (state.iwLead !== L || L._seq !== seq) return;
    L.total = res.total || 0;
    L.levels = res.levels || {};
    L.items = more ? L.items.concat(res.items || []) : (res.items || []);
    L.error = '';
  } catch (err) {
    if (state.iwLead !== L || L._seq !== seq) return;
    L.error = String(err.message || err);
  }
  L.loading = false;
  if (state.iwLead === L) iwRenderLeads();
}

function iwLeadItemHtml(it) {
  return `<article class="iw-lead${it.man ? ' man' : ''}" data-iw-lead="${esc(it.leadId)}">
    <header class="iw-lead-head">
      <span class="iw-lead-nick">${esc(it.nickname || '未知用户')}</span>
      <span class="iw-lv ${esc(it.level)}">${esc(it.level)} · ${esc(it.levelLabel || IW_LEVEL_LABEL[it.level] || '')}</span>
      ${it.man ? '<span class="iw-by man">人工</span>' : '<span class="iw-by">AI / 规则</span>'}
      <span class="grow"></span>
      ${it.keyword ? `<span class="iw-kw-chip" title="来源搜索关键词">搜：${esc(it.keyword)}</span>` : ''}
      <span class="iw-lead-at">${esc(it.at || '')}</span>
    </header>
    <p class="iw-lead-cmt">${esc(it.comment)}</p>
    <div class="iw-lead-ai">${it.type ? `<span class="iw-type">${esc(it.type)}</span>` : ''}<span class="iw-lead-reason">${it.reason ? esc(it.reason) : '（暂无 AI 判定理由）'}</span></div>
    <footer class="iw-lead-foot"><span class="iw-lead-score">分数 ${Number(it.score) || 0}</span><span class="grow"></span><button class="copy" data-iw-lead-edit="${esc(it.leadId)}" type="button">改这条的 AI意向</button></footer>
  </article>`;
}

function iwLeadFormHtml(it) {
  const curLevel = IW_LEVEL_RANK[it.level] !== undefined ? it.level : 'C';
  return `<form class="iw-lead iw-lead-form" data-iw-lead-form="${esc(it.leadId)}" autocomplete="off">
    <header class="iw-lead-head"><span class="iw-lead-nick">${esc(it.nickname || '未知用户')}</span><span class="grow"></span><span class="iw-lead-at">${esc(it.at || '')}</span></header>
    <p class="iw-lead-cmt">${esc(it.comment)}</p>
    <div class="fld"><label>AI意向等级<span class="req">*</span></label>${iwSegHtml('level', curLevel)}</div>
    <div class="fld"><label>意图类型</label><input class="input" name="type" type="text" value="${esc(it.type || '')}" list="iwTypeList2" placeholder="选填，如：购买信号 / 方法追问"><datalist id="iwTypeList2">${iwTypeList()}</datalist></div>
    <div class="fld"><label>判定理由</label><textarea class="input" name="reason" rows="2" maxlength="260" placeholder="选填">${esc(it.reason || '')}</textarea></div>
    <div class="iw-lead-acts"><button class="btn sm" data-iw-lead-cancel type="button">取消</button><span class="grow"></span><button class="btn primary sm" type="submit">保存到这条线索</button></div>
  </form>`;
}

function iwRenderLeads() {
  const L = state.iwLead;
  if (!L) return;
  const i = findInd(L.industry);
  const ip = i ? iwIpByKey(i, L.ipKey) : null;
  if (L.error) {
    $('#drawerBody').innerHTML = `<div class="lt-err"><b>读取线索失败</b><span>${esc(L.error)}</span></div>`;
    return;
  }
  const lv = L.levels || {};
  $('#drawerBody').innerHTML = `<div class="iw-dw-top">
      <div class="iw-dw-word"><b>「${esc(L.word)}」</b><span>${esc(ip ? ip.name : '')}</span></div>
      <div class="iw-dw-sum">共 <b>${L.total}</b> 条线索的评论含该词 · <span class="iw-lv S">S ${lv.S || 0}</span><span class="iw-lv A">A ${lv.A || 0}</span><span class="iw-lv B">B ${lv.B || 0}</span><span class="iw-lv C">C ${lv.C || 0}</span></div>
      <div class="iw-dw-tip">这里改的是<b>单条线索</b>的 AI意向，只写回这一条线索；要整词改等级 / 理由并批量同步，请在表里点该词的「改」。</div>
    </div>
    ${L.items.length ? `<div class="iw-leads" id="iwLeads">${L.items.map((it) => (L.editId === it.leadId ? iwLeadFormHtml(it) : iwLeadItemHtml(it))).join('')}</div>` : `<div class="empty">没有找到含该词的线索</div>`}
    ${L.items.length < L.total ? `<button class="btn sm iw-more" id="iwMoreLeads" type="button"${L.loading ? ' disabled' : ''}>${L.loading ? '加载中…' : `加载更多（还有 ${L.total - L.items.length} 条）`}</button>` : ''}`;
}

async function iwSubmitLead(form) {
  const L = state.iwLead;
  if (!L) return;
  const fd = new FormData(form);
  const leadId = form.dataset.iwLeadForm;
  const level = String(fd.get('level') ?? '').trim();
  const type = String(fd.get('type') ?? '').trim();
  const reason = String(fd.get('reason') ?? '').trim();
  if (!level) { toast('请选择意向等级'); return; }
  const btn = form.querySelector('button[type=submit]');
  if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
  try {
    const res = await ipc('intent-words-lead-save', { leadId, level, type, reason });
    if (state.iwLead !== L) return;
    L.editId = '';
    const it = L.items.find((x) => x.leadId === leadId);
    if (it) {
      it.level = res.level || level;
      it.levelLabel = res.levelLabel || IW_LEVEL_LABEL[level] || '';
      it.type = res.type || type || it.type;
      it.reason = res.reason || reason || it.reason;
      it.score = res.score || it.score;
      it.man = true;
    }
    toast(`已保存这条线索的 AI意向：${it ? it.level : level} · ${(it && it.levelLabel) || ''}`);
    await iwLoadLeads(false);
    iwSilentScan();
  } catch (err) {
    toast('保存失败：' + (err.message || err));
    if (btn) { btn.disabled = false; btn.textContent = '保存到这条线索'; }
  }
}

/* 单条线索改完后，后台重扫一次让表里的等级分布 / 高意向数跟上（保留所有人工判定） */
async function iwSilentScan() {
  const L = state.iwLead;
  if (!L) return;
  try {
    const res = await ipc('intent-words-scan', { industry: L.industry });
    const ind = findInd(L.industry);
    if (ind && res.intentWords) ind.intentWords = res.intentWords;
    if (state.selected === L.industry && state.dtab === 'intent') {
      if (state.iwMeta && state.iwMeta.industry === L.industry && Array.isArray(res.groups)) state.iwMeta.groups = res.groups;
      renderDetail();
    }
  } catch (e) { /* 统计刷新失败不影响已保存的线索 */ }
}

function detailBody(i) {
  if (state.dtab === 'overview') {
    const chips = String(i.kwHeadline || '').split(/[；;]/).map((k) => k.trim()).filter(Boolean)
      .map((k) => `<span class="kw-chip">${esc(k)}</span>`).join('');
    const extra = Array.isArray(i.extra) ? i.extra : [];
    const filled = ['target', 'need', 'pain', 'kwHeadline', 'hook', 'opener', 'qualify', 'avoid'].some((k) => i[k]);
    if (!filled && !extra.length) {
      return `<div class="blank-state">
        <span class="blank-ico" aria-hidden="true">＋</span>
        <h3>「${esc(i.name)}」还没配置话术</h3>
        <p>说到「行业」，填的是这个行业的客户是谁、卡在哪、话术怎么写。可以先在「评论话术」里加几条按一捧二秀三钩写好的话术，或补全行业资料。</p>
        <div class="blank-acts">
          <button class="btn primary sm" data-goto-tab="keywords" type="button">🔥 去采集长尾词</button>
          <button class="btn sm" data-add="comment" data-name="${esc(i.name)}" type="button">＋ 添加话术</button>
          <button class="btn sm" data-edit="industry" data-name="${esc(i.name)}" type="button">填写行业资料</button>
        </div>
      </div>`;
    }
    return `<div>${[
      ovRow('目标客户', i.target ? esc(i.target) : '', { key: 'target' }),
      ovRow('核心需求', i.need ? esc(i.need) : '', { key: 'need' }),
      ovRow('主要痛点', i.pain ? esc(i.pain) : '', { key: 'pain' }),
      ovRow('高意向关键词', i.kwHeadline ? chips : '', { key: 'kwHeadline' }),
      ovRow('评论截流话术', i.hook ? `<blockquote>${esc(i.hook)}</blockquote>` : '', { key: 'hook' }),
      ovRow('私信 / 评论开场', i.opener ? esc(i.opener) : '', { key: 'opener' }),
      ovRow('资格摸底问题', i.qualify ? esc(i.qualify) : '', { key: 'qualify' }),
      ovRow('禁用表述', i.avoid ? `<span class="avoid">${esc(i.avoid)}</span>` : '', { key: 'avoid' }),
      ...extra.map((e, idx) => ovRow(e.label || '未命名条目', e.text ? esc(e.text) : '', { key: 'extra', idx })),
    ].join('')}</div>
    <button class="ov-add" data-ovadd type="button">＋ 添加条目（自定义一行，如：常见异议、成交案例、竞品对比）</button>`;
  }
  if (state.dtab === 'keywords') return keywordsTabHtml(i);
  if (state.dtab === 'intent') return intentTabHtml(i);
  if (state.dtab === 'comments') {
    const comments = i.comments || [];
    const types = uniq(comments.map((c) => c.type));
    const list = comments.map((c, idx) => ({ c, idx })).filter(({ c }) => !state.dcmType || c.type === state.dcmType);
    return `<div class="dbar">
        <div class="chip-row" id="dcmTypes">
          <button class="chip${state.dcmType === '' ? ' active' : ''}" data-dcm="" type="button">全部 ${comments.length}</button>
          ${types.map((t) => `<button class="chip${state.dcmType === t ? ' active' : ''}" data-dcm="${esc(t)}" type="button">${esc(t)}</button>`).join('')}
        </div>
        <span class="grow"></span>
        <button class="btn sm" data-add="comment" data-name="${esc(i.name)}" type="button">＋ 添加话术</button>
      </div>
      ${list.length ? `<div class="cm-grid">${list.map(({ c, idx }) => `
        <article class="cm-card">
          <div class="cm-head"><span class="tag">${esc(c.type)}</span><span class="row-acts">
            <button class="copy" data-edit="comment" data-name="${esc(i.name)}" data-idx="${idx}" type="button">编辑</button>
            <button class="copy" data-copy="${esc(c.text)}" type="button">复制</button>
            <button class="copy danger" data-del="comment" data-name="${esc(i.name)}" data-idx="${idx}" type="button">删除</button>
          </span></div>
          <p>${esc(c.text)}</p>
          <div class="cm-foot">对应关键词：${esc(c.kw)}</div>
        </article>`).join('')}</div>` : `<div class="empty">还没有符合条件的话术，点右上角「添加话术」</div>`}`;
  }
  if (state.dtab === 'delivery') {
    const d = i.delivery;
    if (!d) return `<div class="empty">该行业暂无交付方案<br><br><button class="btn primary sm" data-add="delivery" data-name="${esc(i.name)}" type="button">＋ 新建交付方案</button></div>`;
    return `<div class="dbar">
        <span class="meta">产品化交付方案</span>
        <span class="grow"></span>
        <button class="btn sm" data-edit="delivery" data-name="${esc(i.name)}" type="button">编辑交付方案</button>
      </div>
      <div>${[
        ovRow('买家画像', esc(d.buyer)),
        ovRow('核心卖点', esc(d.selling)),
        ovRow('30 秒介绍话术', `<blockquote>${esc(d.pitch)}</blockquote>`),
        ovRow('演示流程', esc(d.demo)),
        ovRow('建议套餐', esc(d.plan)),
        ovRow('交付清单', esc(d.checklist)),
        ovRow('客户成功指标', esc(d.kpi)),
        ovRow('风险提示', `<span class="avoid">${esc(d.risk)}</span>`),
        ovRow('首批样板建议', esc(d.sample)),
      ].join('')}</div>`;
  }
  if (state.dtab === 'export') return exportHtml(i);
  return '';
}

function renderDetail() {
  const i = cur();
  if (!i) {
    $('#indDetail').innerHTML = `<div class="empty">还没有行业，点左上角「＋ 新建行业」开始添加</div>`;
    return;
  }
  const tab = IND_DTABS.includes(state.dtab) ? state.dtab : (state.dtab = 'overview');
  const iwSb = $('#detailBody'); const iwTop = iwSb ? iwSb.scrollTop : 0;
  // 逐条编辑模式：重绘前先收好未保存的草稿（勾选 / 筛选 / 保存后重绘都不丢）
  const iwDrafts = IW_KEEP !== null ? IW_KEEP : ((state.iwEdit && tab === 'intent' && $('#iwEdBar')) ? iwCaptureDrafts() : null);
  IW_KEEP = null;
  $('#indDetail').innerHTML = `
    <div class="detail-head">
      <div class="detail-title">
        <h2>${esc(i.name)}</h2>
        <span class="pill">${esc(i.priority)} 优先级</span>
        ${i.segment ? `<span class="pill">${esc(i.segment)}</span>` : ''}
      </div>
      <div class="detail-tabs" id="detailTabs">
        <button class="dtab${tab === 'overview' ? ' active' : ''}" data-dtab="overview" type="button">概览</button>
        <button class="dtab${tab === 'keywords' ? ' active' : ''}" data-dtab="keywords" type="button">采集长尾词<em>${(i.keywords || []).length}</em></button>
        <button class="dtab${tab === 'intent' ? ' active' : ''}" data-dtab="intent" type="button" title="评论意向词：线索库评论统计 + AI 意图研判（按 IP 人设分组）">评论意向词<em>${iwTabCount(i)}</em></button>
        <button class="dtab${tab === 'comments' ? ' active' : ''}" data-dtab="comments" type="button">评论话术<em>${(i.comments || []).length}</em></button>
        <button class="dtab${tab === 'delivery' ? ' active' : ''}" data-dtab="delivery" type="button">交付方案</button>
        <span class="dtab-sep" aria-hidden="true"></span>
        <button class="dtab${tab === 'export' ? ' active' : ''}" data-dtab="export" type="button">导出</button>
      </div>
      <div class="detail-actions">
        <button class="btn primary sm" data-act="persona" type="button">设为 IP 人设</button>
        <button class="btn sm" data-act="install" type="button">接入话术库</button>
      </div>
    </div>
    <div class="detail-body" id="detailBody">${detailBody(i)}</div>`;
  const iwNb = $('#detailBody'); if (iwNb && iwTop) iwNb.scrollTop = iwTop;
  if (state.dtab === 'intent' && state.iwEdit) {
    if (iwDrafts) iwRestoreDrafts(iwDrafts);
    iwEdCount();
  }
  if (state.dtab === 'export') updateExport();
  if (state.dtab === 'keywords') { ltApplyFilter(); ltSync(); }
  if (state.dtab === 'intent') {
    if (state.iwMeta && state.iwMeta.industry === i.name) iwApplyFilter();
    else if (!state.iwMeta || !state.iwMeta.loading) setTimeout(() => { if (state.selected === i.name && state.dtab === 'intent') iwResume(i.name); }, 0);
  }
}

/* ---------- 导出 ---------- */
function buildMd(name, mods) {
  const i = findInd(name);
  if (!i) return '';
  const L = [`# ${i.name} · 行业获客包`, '', '> 来自系统知识库。发布前请结合具体视频改写并核对平台规则。', ''];
  if (mods.industry) {
    L.push('## 行业痛点与目标客户', '', `目标客户：${i.target}`, `核心需求：${i.need}`, `主要痛点：${i.pain}`, `资格摸底：${i.qualify}`, '');
    (i.extra || []).forEach((e) => L.push(`${e.label}：${e.text}`));
    if ((i.extra || []).length) L.push('');
  }
  if (mods.keywords) { L.push('## 高意向关键词', ''); (i.keywords || []).forEach((k) => L.push(`- ${k.text}（${k.type} / ${k.level}）`)); L.push(''); }
  if (mods.comments) { L.push('## 评论话术（前 30 条）', ''); (i.comments || []).slice(0, 30).forEach((c) => L.push(`- [${c.type}] ${c.text}`)); L.push(''); }
  if (mods.delivery && i.delivery) { const d = i.delivery; L.push('## 产品化交付', '', `买家画像：${d.buyer}`, `核心卖点：${d.selling}`, `介绍话术：${d.pitch}`, `演示流程：${d.demo}`, `建议套餐：${d.plan}`, `交付清单：${d.checklist}`, `客户成功指标：${d.kpi}`, ''); }
  if (mods.compliance) { L.push('## 合规红线', ''); DB.compliance.forEach((c) => L.push(`- ${c.type}：${c.good}`)); }
  return L.join('\n');
}
function updateExport() {
  const sel = $('#exIndustry');
  if (!sel) return;
  state.exIndustry = sel.value;
  const text = buildMd(sel.value, state.exMods);
  $('#exPreview').textContent = text ? (text.length > 2400 ? text.slice(0, 2400) + '\n\n… 预览已截断，导出文件包含完整内容。' : text) : '选择一个行业后，这里显示将要导出的内容结构。';
}

/* ---------- 抽屉 ---------- */
function openDrawer(title, html) {
  $('#drawerTitle').textContent = title;
  $('#drawerBody').innerHTML = html;
  $('#drawer').classList.add('open');
  $('#drawer').setAttribute('aria-hidden', 'false');
  $('#drawerBackdrop').classList.add('open');
}
function closeDrawer() {
  editing = null;
  $('#drawer').classList.remove('open');
  $('#drawer').setAttribute('aria-hidden', 'true');
  $('#drawerBackdrop').classList.remove('open');
}

/* ---------- 编辑 / 添加 ---------- */
let editing = null;

function armDelete(btn) {
  if (!btn._orig) btn._orig = btn.textContent;
  if (btn._timer) clearTimeout(btn._timer);
  btn.dataset.armed = '1';
  btn.textContent = '确认删除？';
  btn.classList.add('armed');
  btn._timer = setTimeout(() => {
    if (!btn.isConnected) return;
    btn.dataset.armed = '';
    btn.textContent = btn._orig;
    btn.classList.remove('armed');
  }, 2800);
}

function formSchema(kind) {
  if (kind === 'industry') {
    return { fields: [
      { k: 'name', label: '行业名称', type: 'text', req: true },
      { k: 'priority', label: '优先级', type: 'select', options: ['A', 'B', 'C'] },
      { k: 'segment', label: '赛道', type: 'text', ph: '如：本地生活 / 招商加盟' },
      { k: 'target', label: '目标客户', type: 'textarea', rows: 2 },
      { k: 'need', label: '核心需求', type: 'textarea', rows: 2 },
      { k: 'pain', label: '主要痛点', type: 'textarea', rows: 3 },
      { k: 'kwHeadline', label: '高意向关键词', type: 'textarea', rows: 2, hint: '多个关键词用分号「；」分隔' },
      { k: 'hook', label: '评论截流话术', type: 'textarea', rows: 3 },
      { k: 'opener', label: '私信 / 评论开场', type: 'textarea', rows: 2 },
      { k: 'qualify', label: '资格摸底问题', type: 'textarea', rows: 2 },
      { k: 'avoid', label: '禁用表述', type: 'textarea', rows: 2 },
      { k: 'note', label: '备注', type: 'textarea', rows: 2 },
    ] };
  }
  if (kind === 'keyword') {
    return { fields: [
      { k: 'industry', label: '所属行业', type: 'select', options: DB.industries.map((x) => x.name) },
      { k: 'text', label: '关键词', type: 'text', req: true },
      { k: 'type', label: '关键词类型', type: 'text', ph: '如：痛点共鸣 / 场景需求词' },
      { k: 'level', label: '意向层级', type: 'select', options: uniq(FLAT_KW.map((x) => x.level).concat(['L1 高意向', 'L2 决策期', 'L3 培育期'])) },
      { k: 'place', label: '建议布局位置', type: 'textarea', rows: 2, ph: '如：视频标题 / 口播前 3 秒 / 评论区置顶' },
    ] };
  }
  if (kind === 'comment') {
    return { fields: [
      { k: 'industry', label: '所属行业', type: 'select', options: DB.industries.map((x) => x.name) },
      { k: 'type', label: '话术类型', type: 'text', req: true, ph: '如：痛点共鸣 / 经验分享 / 避坑提醒' },
      { k: 'text', label: '评论内容', type: 'textarea', rows: 4, req: true },
      { k: 'kw', label: '对应关键词', type: 'text' },
    ] };
  }
  if (kind === 'delivery') {
    return { fields: [
      { k: 'buyer', label: '买家画像', type: 'textarea', rows: 2 },
      { k: 'selling', label: '核心卖点', type: 'textarea', rows: 2 },
      { k: 'pitch', label: '30 秒介绍话术', type: 'textarea', rows: 3 },
      { k: 'demo', label: '演示流程', type: 'textarea', rows: 3 },
      { k: 'plan', label: '建议套餐', type: 'textarea', rows: 2 },
      { k: 'checklist', label: '交付清单', type: 'textarea', rows: 3 },
      { k: 'kpi', label: '客户成功指标', type: 'textarea', rows: 2 },
      { k: 'risk', label: '风险提示', type: 'textarea', rows: 2 },
      { k: 'sample', label: '首批样板建议', type: 'textarea', rows: 2 },
    ] };
  }
  if (kind === 'compliance') {
    return { fields: [
      { k: 'type', label: '风险类型', type: 'text', req: true },
      { k: 'bad', label: '高风险示例', type: 'textarea', rows: 2 },
      { k: 'good', label: '合规替代做法', type: 'textarea', rows: 2 },
    ] };
  }
  return { fields: [] };
}

function fieldHtml(f, val) {
  const req = f.req ? '<span class="req">*</span>' : '';
  const hint = f.hint ? `<span class="field-hint">${esc(f.hint)}</span>` : '';
  if (f.type === 'textarea') {
    return `<div class="fld"><label>${esc(f.label)}${req}</label>${hint}<textarea class="input" name="${f.k}" rows="${f.rows || 3}" placeholder="${esc(f.ph || '')}">${esc(val ?? '')}</textarea></div>`;
  }
  if (f.type === 'select') {
    return `<div class="fld"><label>${esc(f.label)}${req}</label>${hint}<select class="input" name="${f.k}">${(f.options || []).map((o) => `<option value="${esc(o)}"${String(val ?? '') === o ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select></div>`;
  }
  return `<div class="fld"><label>${esc(f.label)}${req}</label>${hint}<input class="input" name="${f.k}" type="text" value="${esc(val ?? '')}" placeholder="${esc(f.ph || '')}"></div>`;
}

function renderEditor(prefix, fields, values, isNew, opts) {
  opts = opts || {};
  const title = opts.title || ((isNew ? '新建' : '编辑') + prefix);
  const html = `<form id="editForm" autocomplete="off">
    ${fields.map((f) => fieldHtml(f, values[f.k])).join('')}
    <div class="form-acts">
      ${isNew || opts.noDelete ? '' : '<button class="btn sm danger" id="editDelete" type="button">删除</button>'}
      <span class="grow"></span>
      <button class="btn sm" data-cancel-edit type="button">取消</button>
      <button class="btn primary sm" type="submit">保存</button>
    </div>
  </form>`;
  openDrawer(title, html);
  const form = $('#editForm');
  form.addEventListener('submit', (e) => { e.preventDefault(); saveEditor(new FormData(form)); });
  const del = $('#editDelete');
  if (del) del.addEventListener('click', () => {
    if (del.dataset.armed === '1') { performEditorDelete(); return; }
    armDelete(del);
  });
  const first = form.querySelector('input[type=text], textarea') || form.querySelector('select');
  if (first) setTimeout(() => { try { first.focus(); } catch (err) { /* ignore */ } }, 80);
}

function openEditor(kind, opts) {
  opts = opts || {};
  if (kind === 'industry') {
    const ind = opts.name ? findInd(opts.name) : null;
    editing = { kind, ind, isNew: !ind };
    const blank = { name: '', priority: 'C', segment: '', target: '', need: '', pain: '', kwHeadline: '', hook: '', opener: '', qualify: '', avoid: '', note: '' };
    renderEditor('行业', formSchema('industry').fields, ind || blank, !ind);
  } else if (kind === 'keyword') {
    const ind = (opts.name ? findInd(opts.name) : null) || findInd(state.selected) || DB.industries[0];
    if (!ind) return toast('请先新建行业');
    const idx = typeof opts.idx === 'number' ? opts.idx : -1;
    const isNew = idx < 0 || !(ind.keywords || [])[idx];
    editing = { kind, ind, idx, isNew };
    const v = isNew ? { industry: ind.name, text: '', type: '', level: '', place: '' } : Object.assign({ industry: ind.name }, ind.keywords[idx]);
    renderEditor('关键词', formSchema('keyword').fields, v, isNew);
  } else if (kind === 'comment') {
    const ind = (opts.name ? findInd(opts.name) : null) || findInd(state.selected) || DB.industries[0];
    if (!ind) return toast('请先新建行业');
    const idx = typeof opts.idx === 'number' ? opts.idx : -1;
    const isNew = idx < 0 || !(ind.comments || [])[idx];
    editing = { kind, ind, idx, isNew };
    const v = isNew ? { industry: ind.name, type: '', text: '', kw: '' } : Object.assign({ industry: ind.name }, ind.comments[idx]);
    renderEditor('话术', formSchema('comment').fields, v, isNew);
  } else if (kind === 'delivery') {
    const ind = (opts.name ? findInd(opts.name) : null) || findInd(state.selected) || DB.industries[0];
    if (!ind) return toast('请先新建行业');
    const isNew = !ind.delivery;
    editing = { kind, ind, isNew };
    renderEditor('交付方案', formSchema('delivery').fields, ind.delivery || {}, isNew);
  } else if (kind === 'compliance') {
    const idx = typeof opts.idx === 'number' ? opts.idx : -1;
    const isNew = idx < 0 || !DB.compliance[idx];
    editing = { kind, idx, isNew };
    const v = isNew ? { type: '', bad: '', good: '' } : DB.compliance[idx];
    renderEditor('合规红线', formSchema('compliance').fields, v, isNew);
  }
}

/* ---------- 概览：单项编辑 / 自定义条目 ---------- */
function openOvFieldEdit(key) {
  const ind = cur();
  const meta = OV_FIELDS[key];
  if (!ind || !meta) return;
  editing = { kind: 'overview', ind, key };
  const fields = [{ k: 'value', label: meta.label, type: 'textarea', rows: meta.rows || 2, ph: meta.ph || '', hint: meta.hint || '' }];
  renderEditor(meta.label, fields, { value: ind[key] || '' }, false, { title: '编辑概览 · ' + meta.label, noDelete: true });
}

const OV_EXTRA_FIELDS = [
  { k: 'label', label: '条目标题', type: 'text', req: true, ph: '如：常见异议 / 成交案例 / 竞品对比' },
  { k: 'text', label: '条目内容', type: 'textarea', rows: 4, req: true, ph: '这一行要展示的内容' },
];

function openOvExtraAdd() {
  const ind = cur();
  if (!ind) return toast('请先新建行业');
  editing = { kind: 'ovextra', ind, idx: -1, isNew: true };
  renderEditor('概览条目', OV_EXTRA_FIELDS, { label: '', text: '' }, true);
}
function openOvExtraEdit(idx) {
  const ind = cur();
  const e = ind && Array.isArray(ind.extra) ? ind.extra[idx] : null;
  if (!e) return;
  editing = { kind: 'ovextra', ind, idx, isNew: false };
  renderEditor('概览条目', OV_EXTRA_FIELDS, e, false);
}

async function saveEditor(fd) {
  if (!editing) return;
  const prev = snapshot();
  const get = (k) => String(fd.get(k) ?? '').trim();
  const kind = editing.kind;
  const isNew = editing.isNew;

  if (kind === 'industry') {
    const name = get('name');
    if (!name) return toast('请填写行业名称');
    if (DB.industries.some((x) => x !== editing.ind && x.name === name)) return toast('已存在同名行业');
    const data = {
      name,
      priority: get('priority') || 'C',
      segment: get('segment'),
      target: get('target'),
      need: get('need'),
      pain: get('pain'),
      kwHeadline: get('kwHeadline'),
      hook: get('hook'),
      opener: get('opener'),
      qualify: get('qualify'),
      avoid: get('avoid'),
      note: get('note'),
    };
    if (isNew) {
      DB.industries.push(Object.assign({ keywords: [], comments: [], delivery: null, extra: [] }, data));
      state.selected = name;
    } else {
      const old = editing.ind.name;
      Object.assign(editing.ind, data);
      if (state.selected === old) state.selected = name;
      if (state.exIndustry === old) state.exIndustry = name;
    }
  } else if (kind === 'keyword') {
    const text = get('text');
    if (!text) return toast('请填写关键词');
    const item = Object.assign({}, editing.isNew ? {} : (editing.ind.keywords[editing.idx] || {}), { text, type: get('type'), level: get('level'), place: get('place') });
    const target = findInd(get('industry')) || editing.ind;
    if (isNew) target.keywords = (target.keywords || []).concat([item]);
    else if (target === editing.ind) editing.ind.keywords[editing.idx] = item;
    else { editing.ind.keywords.splice(editing.idx, 1); target.keywords = (target.keywords || []).concat([item]); }
  } else if (kind === 'comment') {
    const text = get('text');
    if (!text) return toast('请填写评论内容');
    const item = Object.assign({}, isNew ? {} : (editing.ind.comments[editing.idx] || {}), { type: get('type') || '未分类', text, kw: get('kw') });
    const target = findInd(get('industry')) || editing.ind;
    if (isNew) target.comments = (target.comments || []).concat([item]);
    else if (target === editing.ind) editing.ind.comments[editing.idx] = item;
    else { editing.ind.comments.splice(editing.idx, 1); target.comments = (target.comments || []).concat([item]); }
  } else if (kind === 'delivery') {
    editing.ind.delivery = Object.assign({}, editing.ind.delivery || {}, {
      buyer: get('buyer'), selling: get('selling'), pitch: get('pitch'), demo: get('demo'),
      plan: get('plan'), checklist: get('checklist'), kpi: get('kpi'), risk: get('risk'), sample: get('sample'),
    });
  } else if (kind === 'compliance') {
    const type = get('type');
    if (!type) return toast('请填写风险类型');
    const item = Object.assign({}, isNew ? {} : (DB.compliance[editing.idx] || {}), { type, bad: get('bad'), good: get('good') });
    if (isNew) DB.compliance.push(item);
    else DB.compliance[editing.idx] = item;
  } else if (kind === 'overview') {
    editing.ind[editing.key] = get('value');
  } else if (kind === 'ovextra') {
    const label = get('label');
    const text = get('text');
    if (!label) return toast('请填写条目标题');
    if (!text) return toast('请填写条目内容');
    if (!Array.isArray(editing.ind.extra)) editing.ind.extra = [];
    if (isNew) editing.ind.extra.push({ label, text });
    else editing.ind.extra[editing.idx] = { label, text };
  }
  editing = null;
  closeDrawer();
  await commit(prev, '已保存');
}

async function performEditorDelete() {
  if (!editing) return;
  const prev = snapshot();
  const kind = editing.kind;
  if (kind === 'industry') {
    const idx = DB.industries.indexOf(editing.ind);
    if (idx >= 0) DB.industries.splice(idx, 1);
    if (state.selected === editing.ind.name) state.selected = DB.industries[0] ? DB.industries[0].name : '';
    if (state.exIndustry === editing.ind.name) state.exIndustry = '';
  } else if (kind === 'keyword') editing.ind.keywords.splice(editing.idx, 1);
  else if (kind === 'comment') editing.ind.comments.splice(editing.idx, 1);
  else if (kind === 'delivery') editing.ind.delivery = null;
  else if (kind === 'compliance') DB.compliance.splice(editing.idx, 1);
  else if (kind === 'ovextra') { if (!editing.isNew && Array.isArray(editing.ind.extra)) editing.ind.extra.splice(editing.idx, 1); }
  editing = null;
  closeDrawer();
  await commit(prev, '已删除');
}

async function doDelete(kind, name, idx) {
  const prev = snapshot();
  if (kind === 'industry') {
    const i = DB.industries.findIndex((x) => x.name === name);
    if (i < 0) return;
    const removed = DB.industries.splice(i, 1)[0];
    if (state.selected === removed.name) state.selected = DB.industries[0] ? DB.industries[0].name : '';
    if (state.exIndustry === removed.name) state.exIndustry = '';
  } else if (kind === 'keyword') { const ind = findInd(name); if (ind) ind.keywords.splice(idx, 1); }
  else if (kind === 'comment') { const ind = findInd(name); if (ind) ind.comments.splice(idx, 1); }
  else if (kind === 'delivery') { const ind = findInd(name); if (ind) ind.delivery = null; }
  else if (kind === 'compliance') { if (idx >= 0) DB.compliance.splice(idx, 1); }
  await commit(prev, '已删除');
}

/* ---------- 选项刷新 ---------- */
function refreshOptions() {
  const segEl = $('#indSegment');
  const prev = segEl.value;
  fillSelect(segEl, uniq(DB.industries.map((i) => i.segment)), '全部赛道');
  if (prev && Array.from(segEl.options).some((o) => o.value === prev)) segEl.value = prev;
  state.indSegment = segEl.value;
}

function renderAll() {
  rebuildFlat();
  if (!DB.industries.some((i) => i.name === state.selected)) state.selected = DB.industries[0] ? DB.industries[0].name : '';
  if (state.exIndustry && !DB.industries.some((i) => i.name === state.exIndustry)) state.exIndustry = '';
  refreshOptions();
  renderStats(); renderIndList(); renderDetail();
  renderComplianceView(); renderFramework(); renderNav();
  updateStatusText();
}

/* ---------- 事件 ---------- */
document.addEventListener('click', (e) => {
  const kbtab = e.target.closest('[data-kbtab]');
  if (kbtab) { switchView(kbtab.dataset.kbtab); return; }

  /* ---- 行业列表：置顶 / 取消置顶 ---- */
  const pinEl = e.target.closest('[data-ind-pin]');
  if (pinEl) { toggleIndPin(pinEl.dataset.indPin || ''); return; }

  /* ---- 采集长尾词：交互 ---- */
  const goto = e.target.closest('[data-goto-tab]');
  if (goto) {
    state.dtab = goto.dataset.gotoTab;
    state.dcmType = '';
    renderDetail();
    const gd = $('#detailBody'); if (gd) gd.scrollTop = 0;
    ltResume(state.selected);
    if (state.dtab === 'intent') iwResume(state.selected);
    return;
  }
  if (e.target.closest('#ltStart')) { ltStartMine(); return; }
  if (e.target.closest('#ltStop')) { ltStopMine(false); return; }
  if (e.target.closest('#ltRestart')) { ltStopMine(true); return; }
  if (e.target.closest('#ltSavePartial, #ltDlgSave')) { ltSavePartial(); return; }
  if (e.target.closest('#ltDiscardPartial, #ltDlgDiscard')) { ltDiscardPartial(); return; }
  const hotEl = e.target.closest('[data-lt-hot]');
  if (hotEl) {
    const w = hotEl.dataset.ltHot;
    if (state.ltSel.has(w)) state.ltSel.delete(w); else state.ltSel.add(w);
    ltSync();
    return;
  }
  const aspEl = e.target.closest('[data-lt-aspect]');
  if (aspEl) {
    const g = aspEl.dataset.ltAspect;
    state.ltAspect = state.ltAspect === g ? '' : g;
    renderDetail();
    ltApplyFilter();
    ltSync();
    return;
  }
  if (e.target.closest('#ltSelAll')) { ltVisibleWords().forEach((w) => state.ltSel.add(w)); ltSync(); return; }
  if (e.target.closest('#ltSelNone')) { state.ltSel.clear(); ltSync(); return; }
  if (e.target.closest('#ltBatchEdit')) { ltOpenBatchEdit(); return; }
  const bdel = e.target.closest('#ltBatchDel');
  if (bdel) {
    if (bdel.disabled) return;
    if (bdel.dataset.armed === '1') { bdel.dataset.armed = ''; ltBatchDelete(); return; }
    bdel.dataset.armed = '1';
    bdel.classList.add('armed');
    bdel.textContent = `确认删除 ${state.ltSel.size} 项？`;
    clearTimeout(bdel._t);
    bdel._t = setTimeout(() => {
      if (!bdel.isConnected) return;
      bdel.dataset.armed = '';
      bdel.classList.remove('armed');
      bdel.textContent = '批量删除';
    }, 3000);
    return;
  }

  /* ---- 评论意向词：交互 ---- */
  if (e.target.closest('[data-iw-scope-close]')) { state.iwScopeOpen = ''; renderDetail(); return; }
  const iwScopeBtn = e.target.closest('[data-iw-scope]');
  if (iwScopeBtn) {
    const k = iwScopeBtn.dataset.iwScope;
    state.iwScopeOpen = state.iwScopeOpen === k ? '' : k;
    renderDetail();
    return;
  }
  if (e.target.closest('[data-iw-scope-reset]')) { state.iwScope = null; state.iwScopeOpen = ''; state.iwSelG = new Set(); state.iwSelW = new Set(); renderDetail(); return; }
  const iwScopePick = e.target.closest('[data-iw-scope-pick]');
  if (iwScopePick) {
    const i = cur(); if (!i) return;
    const kind = iwScopePick.dataset.iwScopePick === 'acct' ? 'accounts' : 'ipKeys';
    const key = iwScopePick.dataset.key || '';
    const sc = iwScopeCur(i);
    const next = { ipKeys: sc.ipKeys.slice(), accounts: sc.accounts.slice() };
    const idx = next[kind].indexOf(key);
    if (idx >= 0) next[kind].splice(idx, 1); else next[kind].push(key);
    state.iwScope = next;
    renderDetail();
    return;
  }
  const iwScopeNone = e.target.closest('[data-iw-scope-none]');
  if (iwScopeNone) {
    const i = cur(); if (!i) return;
    const kind = state.iwScopeOpen === 'acct' ? 'accounts' : 'ipKeys';
    const sc = iwScopeCur(i);
    const next = { ipKeys: sc.ipKeys.slice(), accounts: sc.accounts.slice() };
    next[kind] = [];
    state.iwScope = next;
    renderDetail();
    return;
  }
  const iwScopeDrop = e.target.closest('[data-iw-scope-drop]');
  if (iwScopeDrop) {
    const i = cur(); if (!i) return;
    const kind = iwScopeDrop.dataset.iwScopeDrop === 'acct' ? 'accounts' : 'ipKeys';
    const key = iwScopeDrop.dataset.key || '';
    const sc = iwScopeCur(i);
    const next = { ipKeys: sc.ipKeys.slice(), accounts: sc.accounts.slice() };
    next[kind] = next[kind].filter((k) => k !== key);
    state.iwScope = next;
    renderDetail();
    return;
  }
  if (e.target.closest('#iwStart')) { iwStartJudge(false); return; }
  if (e.target.closest('#iwScan')) { iwStartScan(); return; }
  const rej = e.target.closest('#iwRejudge');
  if (rej) {
    const rejLabel = rej.dataset.label || '重新研判全部';
    if (rej.dataset.armed === '1') {
      rej.dataset.armed = ''; rej.classList.remove('armed'); rej.textContent = rejLabel;
      iwStartJudge(true);
      return;
    }
    rej.dataset.armed = '1'; rej.classList.add('armed'); rej.textContent = '确认' + rejLabel + '？';
    clearTimeout(rej._t);
    rej._t = setTimeout(() => { if (!rej.isConnected) return; rej.dataset.armed = ''; rej.classList.remove('armed'); rej.textContent = rejLabel; }, 3000);
    return;
  }
  if (e.target.closest('.iw-ck')) return;   /* 勾选框：点击交给 change 事件，不触发行 / 卡片跳转 */
  /* ---- 评论意向词：逐条编辑（组头「编辑每条」开关 + 行内保存 / 还原 / 全部保存） ---- */
  const iwEdModeEl = e.target.closest('[data-iw-edmode]');
  if (iwEdModeEl) {
    if (state.iwEdit && !iwDirtyConfirm()) return;
    state.iwEdit = !state.iwEdit;
    IW_KEEP = null;
    renderDetail();
    return;
  }
  const iwEdLv = e.target.closest('[data-iw-ed-lv]');
  if (iwEdLv) {
    const box = iwEdLv.closest('.iw-ed'); if (!box) return;
    $$('.iw-ed-lvb', box).forEach((b) => b.classList.toggle('on', b === iwEdLv));
    box.classList.add('dirty');
    const st = box.querySelector('.iw-ed-st'); if (st) st.textContent = '已修改，待保存';
    iwEdCount();
    return;
  }
  const iwEdReset = e.target.closest('[data-iw-ed-reset]');
  if (iwEdReset) {
    const box = iwEdReset.closest('.iw-ed'); if (!box) return;
    const ti = box.querySelector('[data-iw-ed-f="type"]'); if (ti) ti.value = box.dataset.type || '';
    const ri = box.querySelector('[data-iw-ed-f="reason"]'); if (ri) ri.value = box.dataset.reason || '';
    const dl = box.dataset.level || '';
    $$('.iw-ed-lvb', box).forEach((b) => b.classList.toggle('on', b.dataset.iwEdLv === dl));
    box.classList.remove('dirty');
    const st = box.querySelector('.iw-ed-st'); if (st) st.textContent = '未修改';
    iwEdCount();
    return;
  }
  const iwEdSave = e.target.closest('[data-iw-ed-save]');
  if (iwEdSave) { const box = iwEdSave.closest('.iw-ed'); if (box) iwSaveInlineRow(box); return; }
  if (e.target.closest('[data-iw-edall]')) { iwSaveInlineAll(); return; }
  const iwActEl = e.target.closest('[data-iw-act]');
  if (iwActEl) {
    const i = cur(); if (!i) return;
    const act = iwActEl.dataset.iwAct;
    if (act === 'clear') { iwSelClear(); renderDetail(); return; }
    if (act === 'assign') { openIwPersonaPicker(i, ''); return; }
    if (act === 'del') {
      const sel = iwSelCounts(i);
      if (!sel.n) return;
      if (iwActEl.dataset.armed === '1') { iwDeleteSelected(i, sel); return; }
      if (!iwActEl.dataset.txt) iwActEl.dataset.txt = iwActEl.textContent;
      iwActEl.dataset.armed = '1'; iwActEl.classList.add('armed');
      iwActEl.textContent = '确认删除 ' + sel.n + ' 项？';
      clearTimeout(iwActEl._t);
      iwActEl._t = setTimeout(() => { if (!iwActEl.isConnected) return; iwActEl.dataset.armed = ''; iwActEl.classList.remove('armed'); iwActEl.textContent = iwActEl.dataset.txt || '删除所选'; }, 3500);
      return;
    }
    return;
  }
  const iwDelgEl = e.target.closest('[data-iw-delg]');
  if (iwDelgEl) {
    const i = cur(); if (!i) return;
    if (iwDelgEl.dataset.armed === '1') { iwDeleteSelected(i, { groups: [iwDelgEl.dataset.iwDelg || ''], words: [], n: 1 }); return; }
    if (!iwDelgEl.dataset.txt) iwDelgEl.dataset.txt = iwDelgEl.textContent;
    iwDelgEl.dataset.armed = '1'; iwDelgEl.classList.add('armed');
    iwDelgEl.textContent = '确认删除本组？';
    clearTimeout(iwDelgEl._t);
    iwDelgEl._t = setTimeout(() => { if (!iwDelgEl.isConnected) return; iwDelgEl.dataset.armed = ''; iwDelgEl.classList.remove('armed'); iwDelgEl.textContent = iwDelgEl.dataset.txt || '删除本组'; }, 3500);
    return;
  }
  const iwSetpEl = e.target.closest('[data-iw-setp]');
  if (iwSetpEl) {
    const i = cur(); if (!i) return;
    openIwPersonaPicker(i, iwSetpEl.dataset.iwSetp || '');
    return;
  }
  const iwIpEl = e.target.closest('[data-iw-ip]');
  if (iwIpEl) {
    if (state.iwEdit && !iwDirtyConfirm()) return;
    state.iwEdit = false; IW_KEEP = null;
    state.iwIp = iwIpEl.dataset.iwIp || '';
    state.iwView = ''; state.iwLevel = ''; state.iwQuery = '';
    renderDetail();
    const ib = $('#detailBody'); if (ib) ib.scrollTop = 0;
    return;
  }
  const iwViewEl = e.target.closest('[data-iw-view]');
  if (iwViewEl) {
    if (state.iwEdit && !iwDirtyConfirm()) return;
    state.iwView = iwViewEl.dataset.iwView || ''; renderDetail(); return;
  }
  const iwEditEl = e.target.closest('[data-iw-edit]');
  if (iwEditEl) { iwOpenEdit(state.iwIp, iwEditEl.dataset.iwEdit); return; }
  const iwLeadsEl = e.target.closest('[data-iw-leads]');
  if (iwLeadsEl) { iwOpenLeads(state.iwIp, iwLeadsEl.dataset.iwLeads); return; }
  const iwRestoreEl = e.target.closest('[data-iw-restore]');
  if (iwRestoreEl) {
    if (iwRestoreEl.dataset.armed === '1') { iwRestore(state.iwIp, iwRestoreEl.dataset.iwRestore); return; }
    iwRestoreEl.dataset.armed = '1'; iwRestoreEl.classList.add('armed'); iwRestoreEl.textContent = '确认恢复？';
    clearTimeout(iwRestoreEl._t);
    iwRestoreEl._t = setTimeout(() => { if (!iwRestoreEl.isConnected) return; iwRestoreEl.dataset.armed = ''; iwRestoreEl.classList.remove('armed'); iwRestoreEl.textContent = '恢复AI'; }, 2800);
    return;
  }
  const iwRestoreBtn = e.target.closest('#iwRestoreBtn');
  if (iwRestoreBtn) { iwRestore(iwRestoreBtn.dataset.ip, iwRestoreBtn.dataset.word); return; }
  const iwLeadEdit = e.target.closest('[data-iw-lead-edit]');
  if (iwLeadEdit && state.iwLead) { state.iwLead.editId = iwLeadEdit.dataset.iwLeadEdit; iwRenderLeads(); return; }
  const iwLeadCancel = e.target.closest('[data-iw-lead-cancel]');
  if (iwLeadCancel && state.iwLead) { state.iwLead.editId = ''; iwRenderLeads(); return; }
  if (e.target.closest('#iwMoreLeads')) { iwLoadLeads(true); return; }

  const grade = e.target.closest('#view-framework [data-grade]');
  if (grade) { state.fwGrade = grade.dataset.grade || ''; renderFramework(); return; }

  const cancel = e.target.closest('[data-cancel-edit]');
  if (cancel) { closeDrawer(); return; }

  const del = e.target.closest('[data-del]');
  if (del) {
    if (del.dataset.armed === '1') doDelete(del.dataset.del, del.dataset.name, Number(del.dataset.idx));
    else armDelete(del);
    return;
  }

  const oved = e.target.closest('[data-ovedit]');
  if (oved) {
    const key = oved.dataset.ovedit;
    if (key === 'extra') openOvExtraEdit(Number(oved.dataset.idx));
    else openOvFieldEdit(key);
    return;
  }

  const ovadd = e.target.closest('[data-ovadd]');
  if (ovadd) { openOvExtraAdd(); return; }

  const ovdel = e.target.closest('[data-ovdel]');
  if (ovdel) {
    if (ovdel.dataset.armed === '1') {
      const ind = cur();
      if (ind && Array.isArray(ind.extra)) {
        const prev = snapshot();
        ind.extra.splice(Number(ovdel.dataset.ovdel), 1);
        commit(prev, '已删除');
      }
    } else armDelete(ovdel);
    return;
  }

  const ed = e.target.closest('[data-edit]');
  if (ed) {
    openEditor(ed.dataset.edit, { name: ed.dataset.name, idx: ed.dataset.idx !== undefined ? Number(ed.dataset.idx) : undefined });
    return;
  }

  const add = e.target.closest('[data-add]');
  if (add) {
    const kind = add.dataset.add;
    // 新建行业没有 data-name，不能回落到当前选中行业（否则会变成编辑现有行业）
    openEditor(kind, { name: kind === 'industry' ? '' : (add.dataset.name || state.selected) });
    return;
  }

  const ind = e.target.closest('[data-ind]');
  if (ind) {
    const prevInd = state.selected;
    state.selected = ind.dataset.ind;
    if (prevInd !== state.selected) {
      state.ltSel.clear(); state.ltQuery = ''; state.ltAspect = '';
      if (state.ltJob && state.ltJob.industry !== state.selected) state.ltJob = null;
      state.iwIp = ''; state.iwQuery = ''; state.iwView = ''; state.iwLevel = ''; state.iwSort = 'level';
      state.iwScope = null; state.iwScopeOpen = ''; state.iwSelG = new Set(); state.iwSelW = new Set();
      state.iwEdit = false; IW_KEEP = null;
      if (state.iwJob && state.iwJob.industry !== state.selected) state.iwJob = null;
      state.iwLead = null;
      state.iwMeta = { industry: '', groups: [], accounts: [], ai: null, loaded: false, loading: false, error: '' };
    }
    if (!IND_DTABS.includes(state.dtab)) state.dtab = 'overview';
    state.dcmType = '';
    renderIndList(); renderDetail();
    if (state.dtab === 'keywords') ltResume(state.selected);
    if (state.dtab === 'intent') iwResume(state.selected);
    return;
  }

  const dtab = e.target.closest('[data-dtab]');
  if (dtab) {
    const nextTab = dtab.dataset.dtab || '';
    if (state.iwEdit && state.dtab === 'intent' && nextTab !== 'intent' && !iwDirtyConfirm()) return;
    if (nextTab !== 'intent') { state.iwEdit = false; IW_KEEP = null; }
    state.dtab = nextTab;
    state.dcmType = '';
    renderDetail();
    const body = $('#detailBody');
    if (body) body.scrollTop = 0;
    if (state.dtab === 'keywords') ltResume(state.selected);
    if (state.dtab === 'intent') iwResume(state.selected);
    return;
  }

  const dcm = e.target.closest('[data-dcm]');
  if (dcm) { state.dcmType = dcm.dataset.dcm; renderDetail(); return; }

  const cpy = e.target.closest('[data-copy]');
  if (cpy) { copy(cpy.dataset.copy, '已复制到剪贴板'); return; }

  const act = e.target.closest('[data-act]');
  if (act) {
    const i = cur();
    if (!i) return;
    if (act.dataset.act === 'persona') setIndustryAsPersona(i.name);
    if (act.dataset.act === 'install') installIndustry(i.name);
    return;
  }

  if (e.target.closest('#exMd')) {
    const sel = $('#exIndustry'); if (!sel) return;
    const ind = findInd(sel.value);
    downloadFile(`知识库-${ind ? ind.name.replace(/[\\/:*?"<>|]/g, '_') : '导出'}-获客包.md`, buildMd(sel.value, state.exMods), 'text/markdown;charset=utf-8');
    return;
  }
  if (e.target.closest('#exJson')) {
    const sel = $('#exIndustry'); if (!sel) return;
    const ind = findInd(sel.value);
    downloadFile(`知识库-${ind ? ind.name.replace(/[\\/:*?"<>|]/g, '_') : '导出'}-获客包.json`, JSON.stringify(ind ? { industry: ind } : {}, null, 2), 'application/json;charset=utf-8');
    return;
  }
});

document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.matches && t.matches('[data-iw-selg]')) {
    const k = t.dataset.iwSelg || '';
    if (t.checked) state.iwSelG.add(k); else state.iwSelG.delete(k);
    renderDetail();
    return;
  }
  if (t.matches && t.matches('[data-iw-selw]')) {
    const k = iwWKey(t.dataset.iwSelw || '', t.dataset.text || '');
    if (t.checked) state.iwSelW.add(k); else state.iwSelW.delete(k);
    renderDetail();
    return;
  }
  if (t.id === 'iwSelAll') {
    const ip = iwIpByKey(cur(), state.iwIp);
    if (ip) {
      iwVisibleRows(ip).forEach((w) => {
        const k = iwWKey(ip.key, w.text);
        if (t.checked) state.iwSelW.add(k); else state.iwSelW.delete(k);
      });
      renderDetail();
    }
    return;
  }
  if (t.matches && t.matches('.iw-seg input[type=radio]')) {
    const segs = t.closest('.iw-segs');
    if (segs) $$('.iw-seg', segs).forEach((s) => s.classList.toggle('on', s === t.closest('.iw-seg')));
    return;
  }
  if (t.matches && t.matches('[data-lt-word]')) {
    const w = t.dataset.ltWord;
    if (t.checked) state.ltSel.add(w); else state.ltSel.delete(w);
    ltSync();
    return;
  }
  if (t.matches && t.matches('[data-lt-group]')) {
    const card = t.closest('.lt-card');
    if (card) {
      $$('.lt-word', card).forEach((row) => {
        if (row.hidden) return;
        const w = row.dataset.ltRow;
        if (!w) return;
        if (t.checked) state.ltSel.add(w); else state.ltSel.delete(w);
      });
    }
    ltSync();
    return;
  }
  if (t.id === 'exIndustry') { state.exIndustry = t.value; updateExport(); return; }
  if (t.id === 'iwLevelSel' || t.id === 'iwSortSel') {
    if (state.iwEdit && !iwDirtyConfirm()) { t.value = t.id === 'iwLevelSel' ? state.iwLevel : state.iwSort; return; }
    if (t.id === 'iwLevelSel') state.iwLevel = t.value || ''; else state.iwSort = t.value || 'level';
    renderDetail(); return;
  }
  if (t.matches && t.matches('[data-module]')) {
    state.exMods[t.dataset.module] = t.checked;
    updateExport();
  }
});

document.addEventListener('input', (e) => {
  const t = e.target;
  if (t && t.closest && t.closest('.iw-ed')) {
    if (t.matches && t.matches('[data-iw-ed-f]')) {
      const box = t.closest('.iw-ed');
      box.classList.add('dirty');
      const st = box.querySelector('.iw-ed-st'); if (st) st.textContent = '已修改，待保存';
      iwEdCount();
    }
    return;
  }
  if (!t || !t.id) return;
  if (t.id === 'ltSearch') { state.ltQuery = t.value; ltApplyFilter(); return; }
  if (t.id === 'ltKeyword') { const i = cur(); if (i) state.ltDraft[i.name] = t.value; return; }
  if (t.id === 'iwSearch') { state.iwQuery = t.value; iwApplyFilter(); return; }
});

document.addEventListener('submit', (e) => {
  const form = e.target;
  if (!form || !form.matches) return;
  if (form.id === 'iwEditForm') { e.preventDefault(); iwSubmitEdit(form); return; }
  if (form.matches('[data-iw-lead-form]')) { e.preventDefault(); iwSubmitLead(form); return; }
});

$('#indSearch').addEventListener('input', (e) => { state.indQuery = e.target.value; renderIndList(); });
$('#indPriority').addEventListener('click', (e) => {
  const c = e.target.closest('.chip'); if (!c) return;
  state.indPriority = c.dataset.p;
  $$('#indPriority .chip').forEach((x) => x.classList.toggle('active', x === c));
  renderIndList();
});
$('#indSegment').addEventListener('change', (e) => { state.indSegment = e.target.value; renderIndList(); });

$('#syncPlaybook').addEventListener('click', () => syncPlaybook(true));

$('#resetDb').addEventListener('click', async () => {
  const btn = $('#resetDb');
  if (btn.dataset.armed !== '1') {
    btn.dataset.armed = '1';
    btn.textContent = '再次点击确认恢复';
    clearTimeout(btn._t);
    btn._t = setTimeout(() => { btn.dataset.armed = ''; btn.textContent = '恢复初始数据'; }, 2600);
    return;
  }
  btn.dataset.armed = '';
  btn.textContent = '恢复初始数据';
  if (!CAN_IPC) { toast('未连接系统，无法恢复初始数据'); return; }
  btn.disabled = true;
  try {
    const res = await ipc('reset-knowledge-base', {});
    DB = res.db && Array.isArray(res.db.industries) ? res.db : { industries: [], compliance: [] };
    if (res.framework) FW = res.framework;
    META = res.meta || META;
    state.selected = DB.industries[0] ? DB.industries[0].name : '';
    state.dtab = 'overview'; state.dcmType = '';
    state.exIndustry = '';
    state.exMods = { industry: true, keywords: true, comments: true, delivery: true, compliance: true };
    state.ltSel.clear(); state.ltQuery = ''; state.ltAspect = ''; state.ltDraft = {}; state.ltJob = null;
    state.iwIp = ''; state.iwQuery = ''; state.iwView = ''; state.iwLevel = ''; state.iwSort = 'level';
    state.iwJob = null; state.iwLead = null; state.iwScope = null; state.iwScopeOpen = ''; state.iwSelG = new Set(); state.iwSelW = new Set();
    state.iwMeta = { industry: '', groups: [], accounts: [], ai: null, loaded: false, loading: false, error: '' };
    iwStopPoll();
    renderAll();
    await refreshStatus();
    toast('已恢复初始数据');
  } catch (err) {
    toast('恢复失败：' + (err.message || err));
  } finally {
    btn.disabled = false;
  }
});

$('#drawerClose').addEventListener('click', closeDrawer);
$('#drawerBackdrop').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });

/* ---------- 启动 ---------- */
async function bootstrap() {
  if (!CAN_IPC) {
    READY = true;
    $('#kbBody').innerHTML = '<div class="kb-loading">未连接系统后端：请从「红豆铺 AI获客」侧边栏进入「知识库」。</div>';
    updateStatusText();
    return;
  }
  try {
    const res = await ipc('get-knowledge-base', {});
    DB = res.db && Array.isArray(res.db.industries) ? res.db : { industries: [], compliance: [] };
    FW = res.framework || null;
    META = res.meta || META;
    READY = true;
    renderAll();
    ltResume(state.selected);
  } catch (err) {
    $('#kbBody').innerHTML = `<div class="kb-loading">知识库加载失败：${esc(err.message || err)}</div>`;
    updateStatusText();
    return;
  }
  await refreshStatus();
  // 打开时幂等同步一次系统话术库：知识库有改动（修订号变化）会自动重新接入
  try { await ipc('sync-playbook-library', {}); } catch (e) { /* 只读展示仍可用 */ }
  await refreshStatus();
}

bootstrap();
