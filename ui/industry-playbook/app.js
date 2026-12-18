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
  indQuery: '', indPriority: '', indSegment: '',
  selected: '',
  dtab: 'overview',          // overview | keywords | comments | delivery | compliance | export
  dcmType: '',
  exIndustry: '',
  exMods: { industry: true, keywords: true, comments: true, delivery: true, compliance: true },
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
  $('#indCount').textContent = `${rows.length} 个行业`;
  $('#indList').innerHTML = rows.map((i) => `
    <button class="ind-row${i.name === state.selected ? ' active' : ''}" data-ind="${esc(i.name)}" type="button">
      <span class="pri ${esc(String(i.priority || 'C').toLowerCase())}">${esc(i.priority || 'C')}</span>
      <span class="ind-main">
        <strong>${esc(i.name)}</strong>
        <small>${esc(i.segment)} · ${esc(i.need)}</small>
      </span>
      <span class="ind-n">${(i.keywords || []).length} 词 · ${(i.comments || []).length} 话</span>
    </button>`).join('') || `<div class="empty">没有匹配的行业，换个词试试</div>`;
}

const IND_DTABS = ['overview', 'keywords', 'comments', 'delivery'];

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
  return `<div class="dbar">
      <span class="meta">全行业通用 · 共 ${DB.compliance.length} 条</span>
      <span class="grow"></span>
      <button class="btn sm" data-add="compliance" type="button">＋ 新增红线</button>
    </div>
    <table class="tbl" id="cmpTable">
      <thead><tr><th style="width:110px">风险类型</th><th>高风险示例</th><th>合规替代做法</th><th style="width:116px">操作</th></tr></thead>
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

function detailBody(i) {
  if (state.dtab === 'overview') {
    const chips = String(i.kwHeadline || '').split(/[；;]/).map((k) => k.trim()).filter(Boolean)
      .map((k) => `<span class="kw-chip">${esc(k)}</span>`).join('');
    const extra = Array.isArray(i.extra) ? i.extra : [];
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
  if (state.dtab === 'keywords') {
    const rows = (i.keywords || []).map((k, idx) => `
      <tr>
        <td class="sub">${idx + 1}</td>
        <td class="strong">${esc(k.text)}</td>
        <td class="sub">${esc(k.type)}</td>
        <td><span class="lv ${esc(low(k.level).slice(0, 2))}">${esc(k.level)}</span></td>
        <td class="sub">${esc(k.place)}</td>
        <td><div class="row-acts">
          <button class="copy" data-edit="keyword" data-name="${esc(i.name)}" data-idx="${idx}" type="button">编辑</button>
          <button class="copy" data-copy="${esc(k.text)}" type="button">复制</button>
          <button class="copy danger" data-del="keyword" data-name="${esc(i.name)}" data-idx="${idx}" type="button">删除</button>
        </div></td>
      </tr>`).join('');
    return `<div class="dbar">
        <span class="meta">共 ${(i.keywords || []).length} 条</span>
        <span class="grow"></span>
        <button class="btn sm" data-add="keyword" data-name="${esc(i.name)}" type="button">＋ 添加关键词</button>
      </div>
      <table class="tbl">
      <thead><tr><th style="width:34px">#</th><th>关键词</th><th style="width:96px">类型</th><th style="width:96px">意向</th><th>建议布局位置</th><th style="width:134px">操作</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="6" class="empty">还没有关键词，点右上角「添加关键词」</td></tr>`}</tbody>
    </table>`;
  }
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
  if (state.dtab === 'compliance') return complianceHtml();
  if (state.dtab === 'export') return exportHtml(i);
  return '';
}

function renderDetail() {
  const i = cur();
  if (!i) {
    $('#indDetail').innerHTML = `<div class="empty">还没有行业，点左上角「＋ 新建行业」开始添加</div>`;
    return;
  }
  const tab = state.dtab;
  $('#indDetail').innerHTML = `
    <div class="detail-head">
      <div class="detail-title">
        <h2>${esc(i.name)}</h2>
        <span class="pill">${esc(i.priority)} 优先级</span>
        <span class="pill">${esc(i.segment)}</span>
      </div>
      <div class="detail-tabs" id="detailTabs">
        <button class="dtab${tab === 'overview' ? ' active' : ''}" data-dtab="overview" type="button">概览</button>
        <button class="dtab${tab === 'keywords' ? ' active' : ''}" data-dtab="keywords" type="button">关键词<em>${(i.keywords || []).length}</em></button>
        <button class="dtab${tab === 'comments' ? ' active' : ''}" data-dtab="comments" type="button">评论话术<em>${(i.comments || []).length}</em></button>
        <button class="dtab${tab === 'delivery' ? ' active' : ''}" data-dtab="delivery" type="button">交付方案</button>
        <span class="dtab-sep" aria-hidden="true"></span>
        <button class="dtab${tab === 'compliance' ? ' active' : ''}" data-dtab="compliance" type="button">合规<em>${DB.compliance.length}</em></button>
        <button class="dtab${tab === 'export' ? ' active' : ''}" data-dtab="export" type="button">导出</button>
      </div>
      <div class="detail-actions">
        <button class="btn sm" data-edit="industry" data-name="${esc(i.name)}" type="button">编辑行业</button>
        <button class="btn primary sm" data-act="persona" type="button">设为 IP 人设</button>
        <button class="btn sm" data-act="install" type="button">接入话术库</button>
      </div>
    </div>
    <div class="detail-body" id="detailBody">${detailBody(i)}</div>`;
  if (state.dtab === 'export') updateExport();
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
  updateStatusText();
}

/* ---------- 事件 ---------- */
document.addEventListener('click', (e) => {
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
    state.selected = ind.dataset.ind;
    if (!IND_DTABS.includes(state.dtab)) state.dtab = 'overview';
    state.dcmType = '';
    renderIndList(); renderDetail();
    return;
  }

  const dtab = e.target.closest('[data-dtab]');
  if (dtab) {
    state.dtab = dtab.dataset.dtab;
    state.dcmType = '';
    renderDetail();
    const body = $('#detailBody');
    if (body) body.scrollTop = 0;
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
  if (t.id === 'exIndustry') { state.exIndustry = t.value; updateExport(); return; }
  if (t.matches && t.matches('[data-module]')) {
    state.exMods[t.dataset.module] = t.checked;
    updateExport();
  }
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
    META = res.meta || META;
    state.selected = DB.industries[0] ? DB.industries[0].name : '';
    state.dtab = 'overview'; state.dcmType = '';
    state.exIndustry = '';
    state.exMods = { industry: true, keywords: true, comments: true, delivery: true, compliance: true };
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
    META = res.meta || META;
    READY = true;
    renderAll();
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
