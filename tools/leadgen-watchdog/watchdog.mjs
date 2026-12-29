#!/usr/bin/env node
/**
 * 评论获客 · 看门狗（leadgen-watchdog）
 *
 * 作用：定时巡检「评论获客」任务；只要被盯着的任务自己停掉 / 失败 / 掉线（幽灵），
 *       就通过后端 IPC（restart-leadgen-account）把该任务里已停止的账号重新启动
 *       （多账号任务只重启掉线的那一个账号，其余仍在运行的账号不受影响）。
 *
 * 用法：
 *   node watchdog.mjs --once                 单次巡检（Windows 计划任务每分钟调一次）
 *   node watchdog.mjs --status               打印当前巡检结论
 *   node watchdog.mjs --restart <taskId>     立即重启某个任务里已停止的账号（忽略手动停止保护）
 *   node watchdog.mjs --unpause <taskId>     恢复对某任务的自动重启（清除暂停标记）
 *   node watchdog.mjs --watch <taskId> <显示名>  把任务加入盯守名单
 *   node watchdog.mjs --unwatch <taskId>     把任务移出盯守名单
 *
 * 规则：
 *   - 账号有活线程 → 正常
 *   - 账号记录显示运行中但后端没有活线程（幽灵）→ 连续 ghostGraceSeconds 秒后按失败处理
 *   - 账号已结束（failed / stopped / interrupted / completed，非人工停止）→ 重启该账号
 *   - 任务被人工点「停止」（endReason=manual_stop）→ 自动暂停盯守，不重启；再次手动启动后自动恢复
 *   - 每个账号每小时最多重启 maxRestartsPerHour 次，两次重启至少间隔 restartBackoffSeconds 秒
 *
 * 只读写本目录下的 config.json / state.json / watchdog.log，所有动作都走本机
 * 127.0.0.1:8899（后端 /ipc）；--stop 仍通过 127.0.0.1:9333 CDP 点页面停止按钮。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(HERE, 'config.json');
const STATE_PATH = path.join(HERE, 'state.json');
const LOG_PATH = path.join(HERE, 'watchdog.log');
const MAX_LOG_BYTES = 1024 * 1024;

const argv = process.argv.slice(2);

function pad(n) { return String(n).padStart(2, '0'); }
function ts(ms = Date.now()) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function log(msg) {
  try {
    if (fs.existsSync(LOG_PATH) && fs.statSync(LOG_PATH).size > MAX_LOG_BYTES) {
      try { fs.renameSync(LOG_PATH, LOG_PATH + '.1'); } catch { /* ignore */ }
    }
    fs.appendFileSync(LOG_PATH, `[${ts()}] ${msg}\n`, 'utf8');
  } catch { /* 日志失败不影响巡检 */ }
}

function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}
function loadState() {
  try {
    const value = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    value.tasks = value.tasks || {};
    value.hourHistory = value.hourHistory || [];
    return value;
  } catch {
    return { tasks: {}, hourHistory: [] };
  }
}
function saveState(state) {
  try { fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf8'); } catch (e) { log('state.json 写入失败: ' + e.message); }
}

async function ipc(base, channel, arg) {
  const res = await fetch(`${base}/ipc/${channel}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ args: arg === undefined ? [] : [arg] }),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let pkt = null;
  try { pkt = JSON.parse(text); } catch { /* ignore */ }
  if (!pkt || pkt.success !== true) throw new Error(pkt && pkt.error ? String(pkt.error) : `HTTP ${res.status}`);
  return pkt.data;
}

/* ------------------------------ CDP 执行（仅 --stop 使用） ------------------------------ */

async function cdpEvaluate(cdpPort, expression) {
  const listRes = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(5000) });
  const targets = await listRes.json();
  const pages = targets.filter((t) => t.type === 'page');
  const page = pages.find((t) => /127\.0\.0\.1/.test(t.url || '') && /\/ui\b/.test(t.url || ''))
    || pages.find((t) => /^https?:\/\/127\.0\.0\.1/.test(t.url || ''));
  if (!page) throw new Error('桌面壳主界面页面未找到（CDP）');
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    let id = 0;
    const pending = new Map();
    let settled = false;
    const finish = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); try { ws.close(); } catch { /* ignore */ } fn(v); };
    const timer = setTimeout(() => finish(reject, new Error('CDP evaluate 超时')), 60000);
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    });
    ws.addEventListener('error', () => finish(reject, new Error('CDP 连接失败')));
    ws.addEventListener('open', async () => {
      try {
        const mid = ++id;
        const p = new Promise((r) => pending.set(mid, r));
        ws.send(JSON.stringify({
          id: mid, method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true, userGesture: true },
        }));
        const msg = await p;
        if (msg.result && msg.result.exceptionDetails) {
          finish(reject, new Error('页面脚本异常: ' + JSON.stringify(msg.result.exceptionDetails).slice(0, 300)));
        } else {
          finish(resolve, msg.result && msg.result.result ? msg.result.result.value : undefined);
        }
      } catch (e) { finish(reject, e); }
    });
  });
}

/** 点「停止」→ 确认框（给 --stop 用；正常巡检不会主动停止任务） */
function stopScript(label) {
  return `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const label = ${JSON.stringify(label)};
    const vis = (el) => !!(el && el.offsetParent !== null);
    let root = document.querySelector('.leadgen-tasks-view');
    if (!root) {
      const nav = [...document.querySelectorAll('.nav-item')].find((e) => (e.textContent || '').includes('评论获客'));
      if (!nav) return { ok: false, step: 'nav', msg: '侧栏没有「评论获客」入口' };
      nav.click();
      for (let i = 0; i < 25 && !root; i++) { await sleep(300); root = document.querySelector('.leadgen-tasks-view'); }
      if (!root) return { ok: false, step: 'view', msg: '评论获客页面未打开' };
      await sleep(600);
    }
    const refresh = [...root.querySelectorAll('button')].find((b) => /^刷\\s*新$/.test((b.innerText || '').trim()));
    if (refresh) { refresh.click(); await sleep(2000); }
    const rows = [...root.querySelectorAll('tbody tr')].filter((tr) => !tr.classList.contains('ant-table-measure-row'));
    const tr = rows.find((tr) => [...tr.querySelectorAll('td')].some((td) => (td.innerText || '').trim() === label));
    if (!tr) return { ok: false, step: 'row', msg: '任务列表里没找到「' + label + '」' };
    const norm = (b) => ((b && b.innerText) || '').replace(/\\s+/g, '');
    const btn = [...tr.querySelectorAll('button')].find((b) => norm(b) === '停止');
    if (!btn) return { ok: false, step: 'button', msg: '该行没有「停止」按钮' };
    btn.click();
    let modal = null;
    for (let i = 0; i < 15 && !modal; i++) { await sleep(200); modal = [...document.querySelectorAll('.ant-modal-confirm')].filter(vis).pop() || null; }
    if (modal) {
      const confirmBtn = [...modal.querySelectorAll('button')].find((b) => /^(确定|停止|确认)$/.test(norm(b)));
      if (confirmBtn) confirmBtn.click();
    }
    await sleep(1200);
    return { ok: true, step: 'clicked' };
  })()`;
}

/* ------------------------------ 任务/账号状态读取 ------------------------------ */

async function fetchTasks(cfg) {
  const list = await ipc(cfg.apiBase, 'get-leadgen-tasks', {});
  return Array.isArray(list) ? list : [];
}

function taskLabel(rec) {
  return String(rec && rec.name || '').trim();
}

/** 任务配置里应参与运行的账号：优先 selectedAccounts，再补运行记录里的账号。 */
function configuredAccounts(rec) {
  const ids = [];
  const push = (value) => {
    let v = value;
    if (v && typeof v === 'object') v = v.id || v.accountId || v.value;
    v = String(v || '').trim();
    if (v && !ids.includes(v)) ids.push(v);
  };
  const snapshot = (rec && rec.configSnapshot) || {};
  if (Array.isArray(snapshot.selectedAccounts)) snapshot.selectedAccounts.forEach(push);
  for (const run of (rec && rec.runs) || []) {
    if (run && typeof run === 'object') push(run.accountId);
  }
  push(rec && rec.accountId);
  return ids;
}

function accountState(st, accountId) {
  if (!st.accounts) st.accounts = {};
  if (!st.accounts[accountId]) st.accounts[accountId] = { restarts: [] };
  const as = st.accounts[accountId];
  if (!Array.isArray(as.restarts)) as.restarts = [];
  return as;
}

function accountRestartAllowed(cfg, as) {
  const now = Date.now();
  as.restarts = as.restarts.filter((t) => now - t < 3600 * 1000);
  const cap = Number(cfg.maxRestartsPerAccountPerHour || cfg.maxRestartsPerHour || 6);
  if (as.restarts.length >= cap) {
    return { ok: false, why: `本小时已重启 ${as.restarts.length} 次，达到上限 ${cap}` };
  }
  if (as.lastRestartAt && now - as.lastRestartAt < Number(cfg.restartBackoffSeconds || 120) * 1000) {
    return { ok: false, why: `距上次重启不足 ${cfg.restartBackoffSeconds || 120}s，等冷却` };
  }
  return { ok: true };
}

async function restartAccount(cfg, state, st, rec, accountId, reasonText) {
  const as = accountState(st, accountId);
  const now = Date.now();
  as.lastRestartAt = now;
  as.restarts.push(now);
  as.lastResult = 'restarting';
  saveState(state);
  log(`▶ 重启账号 ${rec.id}/${accountId}（${st.label || taskLabel(rec)}）：${reasonText}`);
  let result;
  try {
    result = await ipc(cfg.apiBase, 'restart-leadgen-account', { leadgenTaskId: rec.id, accountId });
  } catch (e) {
    log(`✖ 重启账号失败（${rec.id}/${accountId}）：${e.message}`);
    as.lastResult = 'ipc-error: ' + e.message;
    return false;
  }
  if (!result || result.success !== true) {
    log(`✖ 重启账号失败（${rec.id}/${accountId}）：${(result && result.error) || '未知错误'}`);
    as.lastResult = 'failed: ' + ((result && result.error) || '');
    return false;
  }
  // 确认该账号真的有活线程
  let live = false;
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, i === 0 ? 800 : 1000));
    try {
      const rt = await ipc(cfg.apiBase, 'get-runtime-status', {});
      const active = (rt && rt.active) || [];
      live = active.some((a) => (a.kind === 'leadgen' || !a.kind)
        && String(a.leadgenTaskId || '') === String(rec.id)
        && String(a.accountId || '') === String(accountId));
      if (live) break;
    } catch { /* 继续等 */ }
  }
  if (live) {
    log(`✔ 账号已重新启动 ${rec.id}/${accountId}`);
    as.lastResult = 'restarted';
    as.lastRestartOkAt = Date.now();
    as.ghostSince = null;
    return true;
  }
  log(`✖ 重启后未确认到账号运行 ${rec.id}/${accountId}`);
  as.lastResult = 'not-running-after-restart';
  return false;
}

/* ------------------------------ 核心巡检 ------------------------------ */

function diskFreeMb() {
  // 脚本在 D 盘、日志与 %APPDATA% 在 C 盘，取两盘最小可用空间，任一盘写满都要停重启
  let min = 1024;
  if (typeof fs.statfsSync === 'function') {
    for (const root of [HERE, process.env.APPDATA || '']) {
      if (!root) continue;
      try {
        const st = fs.statfsSync(root);
        min = Math.min(min, st.bavail * st.bsize / (1024 * 1024));
      } catch { /* 目录不存在时跳过 */ }
    }
  }
  return min;
}

async function runOnce() {
  const cfg = loadConfig();
  const state = loadState();
  const now = Date.now();

  let tasks;
  try {
    tasks = await fetchTasks(cfg); // 顺带触发后端对账（幽灵记录会被归位为 stopped）
  } catch (e) {
    const key = String(e.message || '').slice(0, 80);
    // 磁盘满时后端会反复崩溃，旧版每分钟刷一条「后端不可用」，一晚上 279 条，
    // 既淹掉关键日志也掩盖真实原因。同类告警 5 分钟记一次，并提示磁盘余量。
    if (now - (state.lastBackendDownLogAt || 0) > 5 * 60 * 1000 || state.lastBackendDownKey !== key) {
      log(`㊀ 后端不可用（${e.message}），本轮跳过；磁盘剩余约 ${diskFreeMb().toFixed(0)}MB（同类告警 5 分钟内静默）`);
      state.lastBackendDownLogAt = now;
      state.lastBackendDownKey = key;
      saveState(state);
    }
    return { ok: false, reason: 'backend-down' };
  }
  // 磁盘不足时暂停自动重启，避免写满期间反复拉起账号把后端打崩
  const freeMb = diskFreeMb();
  if (freeMb < 300) {
    if (now - (state.lastDiskLowLogAt || 0) > 5 * 60 * 1000) {
      log(`㊁ 磁盘剩余不足 300MB（当前 ${freeMb.toFixed(0)}MB），本轮暂停自动重启`);
      state.lastDiskLowLogAt = now;
      saveState(state);
    }
    return { ok: false, reason: 'disk-low' };
  }
  const byId = new Map(tasks.map((t) => [String(t.id), t]));

  let active = [];
  try {
    const rt = await ipc(cfg.apiBase, 'get-runtime-status', {});
    active = (rt && rt.active) || [];
  } catch (e) {
    log(`㊀ 取运行态失败（${e.message}），本轮跳过`);
    return { ok: false, reason: 'runtime-down' };
  }

  // config.watch 里配置的盯守任务：状态文件里没有就补进去
  for (const w of cfg.watch || []) {
    if (!w || !w.id) continue;
    if (!state.tasks[w.id]) state.tasks[w.id] = { id: w.id, label: w.label || '', accounts: {} };
    else if (w.label) state.tasks[w.id].label = state.tasks[w.id].label || w.label;
  }

  // 自动纳入：正在运行的任务，以及刚刚非人工结束的任务（多账号全部掉线时也能及时拉起）
  if (cfg.autoWatch) {
    for (const rec of tasks) {
      if (state.tasks[rec.id]) continue;
      const endedAt = Number(rec.endedAt || 0);
      const recentEnd = endedAt > 0 && now - endedAt < 15 * 60 * 1000 && rec.endReason !== 'manual_stop';
      if (rec.status === 'running' || recentEnd) {
        state.tasks[rec.id] = { id: rec.id, label: taskLabel(rec), accounts: {} };
        log(`＋ 发现运行中的任务并纳入盯守：${rec.id}（${taskLabel(rec)}）`);
      }
    }
  }

  const summary = [];
  for (const [id, st] of Object.entries(state.tasks)) {
    const rec = byId.get(id);
    if (!rec) {
      delete state.tasks[id];
      log(`－ 任务已不在列表，移出盯守：${id}`);
      continue;
    }
    st.label = taskLabel(rec);
    const status = String(rec.status || '');
    const endReason = String(rec.endReason || '');
    const activeForTask = active.filter((a) => (a.kind === 'leadgen' || !a.kind)
      && String(a.leadgenTaskId || '') === id);
    const activeAccounts = new Set(activeForTask.map((a) => String(a.accountId || '')));

    // 人工停止：暂停整条任务；之后用户手动重新启动（出现活线程 / 状态回到 running）自动恢复盯守
    if (st.paused) {
      if (activeAccounts.size > 0 || status === 'running') {
        st.paused = false;
        delete st.pausedReason;
        log(`↺ ${id}（${st.label}）重新运行中，恢复自动盯守`);
      } else {
        summary.push(`${id}：已暂停盯守（${st.pausedReason || ''}）`);
        continue;
      }
    }
    if (status === 'stopped' && endReason === 'manual_stop' && activeAccounts.size === 0) {
      st.paused = true;
      st.pausedReason = 'manual_stop';
      log(`■ ${id}（${st.label}）被人工停止（manual_stop），暂停自动重启；需要恢复请运行 --unpause ${id}`);
      summary.push(`${id}：人工停止，已暂停盯守`);
      continue;
    }
    if (status === 'completed' && cfg.restartOnCompleted === false && activeAccounts.size === 0) {
      summary.push(`${id}：completed，不重启`);
      continue;
    }

    const accounts = configuredAccounts(rec);
    if (!accounts.length) {
      summary.push(`${id}：未找到配置账号，跳过`);
      continue;
    }
    for (const accountId of accounts) {
      const as = accountState(st, accountId);
      if (activeAccounts.has(accountId)) {
        as.ghostSince = null;
        as.lastSeenRunningAt = now;
        as.lastResult = 'running';
        summary.push(`${id}/${accountId}：运行中`);
        continue;
      }
      const accountRuns = (rec.runs || []).filter((r) => r && String(r.accountId || '') === accountId);
      const latest = accountRuns.length ? accountRuns[accountRuns.length - 1] : null;
      const latestStatus = String(latest && latest.status || '');
      const latestReason = String(latest && latest.endReason || '');
      const latestEnded = !!(latest && (latest.endedAt
        || ['failed', 'stopped', 'interrupted', 'completed'].includes(latestStatus)));
      if (latestReason === 'manual_stop') {
        summary.push(`${id}/${accountId}：人工停止，不重启`);
        continue;
      }
      if (!latestEnded) {
        // 幽灵：记录还挂着运行中，但后端没有任何活线程
        if (!as.ghostSince) {
          as.ghostSince = now;
          log(`！${id}/${accountId} 记录显示运行中但没有活线程（幽灵），观察中…`);
        }
        if (now - as.ghostSince < Number(cfg.ghostGraceSeconds || 120) * 1000) {
          summary.push(`${id}/${accountId}：疑似幽灵，观察中`);
          continue;
        }
      }
      // 后端重启造成的 interrupted(backend_restart) 属于外部中断，不是账号自身失败；
      // 收紧策略下仍应自动拉起，否则一次后端重启就会让账号永久停在中断态。
      const backendRestart = (latestStatus === 'interrupted' && latestReason === 'backend_restart')
        || (status === 'interrupted' && endReason === 'backend_restart');
      // 2026-12-29 收紧策略：已落终态的账号（含私信结果待核验、执行失败、停止）
      // 不再由看门狗自动重启，避免「失败 → 重启 → 再失败」循环；
      // 仅「幽灵线程」与「后端重启造成的中断」自动重启。
      // 如需旧行为，把 config.json 的 restartPolicy 设为 "all"。
      if (latestEnded && cfg.restartPolicy !== 'all' && !backendRestart) {
        const item = `${latestStatus || '已结束'}(${latestReason || '无'})`;
        if (as.lastResult !== 'no-restart:' + item) {
          log(`⊘ ${id}/${accountId} 已结束（${item}），按收紧策略不自动重启`);
          as.lastResult = 'no-restart:' + item;
        }
        summary.push(`${id}/${accountId}：${item} → 不自动重启（收紧策略）`);
        continue;
      }
      const allow = accountRestartAllowed(cfg, as);
      if (!allow.ok) {
        summary.push(`${id}/${accountId}：${latestEnded ? `${latestStatus || '已结束'}(${latestReason})` : '幽灵'} 但${allow.why}`);
        if (as.lastResult !== 'wait:' + allow.why) log(`… ${id}/${accountId} 需要重启但${allow.why}`);
        as.lastResult = 'wait:' + allow.why;
        continue;
      }
      const reason = backendRestart
        ? '后端重启导致的中断，自动恢复（继承已完成进度）'
        : latestEnded
          ? `状态=${latestStatus || '已结束'}${latestReason ? '，endReason=' + latestReason : ''}`
          : `running 但无活线程（幽灵）持续 ${Math.round((now - as.ghostSince) / 1000)}s`;
      const ok = await restartAccount(cfg, state, st, rec, accountId, reason);
      if (ok) as.ghostSince = null;
      summary.push(`${id}/${accountId}：${latestEnded ? (latestStatus || '已结束') : '幽灵'} → 重启${ok ? '成功' : '失败'}`);
    }
  }

  saveState(state);
  if (argv.includes('--verbose')) log('巡检：' + summary.join('；'));
  return { ok: true, summary };
}

/* ------------------------------ CLI ------------------------------ */

function usage() {
  console.log('用法: node watchdog.mjs --once | --status | --restart <taskId> | --unpause <taskId> | --watch <taskId> [label] | --unwatch <taskId>');
}

async function main() {
  const cmd = argv[0] || '--once';
  if (cmd === '--once') {
    const res = await runOnce();
    if (argv.includes('--verbose')) console.log(JSON.stringify(res));
    return;
  }
  if (cmd === '--status') {
    const cfg = loadConfig();
    const state = loadState();
    let tasks = [];
    try { tasks = await fetchTasks(cfg); } catch (e) { console.log('后端不可用: ' + e.message); }
    const byId = new Map(tasks.map((t) => [String(t.id), t]));
    const out = [];
    for (const [id, st] of Object.entries(state.tasks || {})) {
      const r = byId.get(id);
      out.push({
        id, label: st.label, status: r ? r.status : '(不在列表)',
        endReason: r ? r.endReason : '', paused: !!st.paused, pausedReason: st.pausedReason || '',
        accounts: Object.fromEntries(Object.entries(st.accounts || {}).map(([acct, as]) => [acct, {
          lastResult: as.lastResult || '',
          restartsLastHour: (as.restarts || []).filter((t) => Date.now() - t < 3600 * 1000).length,
        }])),
      });
    }
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (cmd === '--watch' || cmd === '--unwatch' || cmd === '--unpause') {
    const id = argv[1];
    if (!id) return usage();
    const state = loadState();
    state.tasks = state.tasks || {};
    if (cmd === '--watch') {
      state.tasks[id] = Object.assign({}, state.tasks[id] || { id }, { id, label: argv[2] || (state.tasks[id] && state.tasks[id].label) || '' });
      log(`＋ 手动加入盯守：${id}（${state.tasks[id].label}）`);
    } else if (cmd === '--unwatch') {
      delete state.tasks[id];
      log(`－ 手动移出盯守：${id}`);
    } else {
      if (state.tasks[id]) {
        state.tasks[id].paused = false;
        delete state.tasks[id].pausedReason;
        for (const as of Object.values(state.tasks[id].accounts || {})) {
          as.lastRestartAt = 0;
          as.restarts = [];
        }
        log(`↺ 恢复自动重启：${id}`);
      }
    }
    saveState(state);
    console.log(JSON.stringify(state.tasks, null, 2));
    return;
  }
  if (cmd === '--restart') {
    const id = argv[1];
    if (!id) return usage();
    const cfg = loadConfig();
    const state = loadState();
    state.tasks = state.tasks || {};
    const tasks = await fetchTasks(cfg);
    const rec = tasks.find((t) => t.id === id);
    if (!rec) { console.error('任务不存在: ' + id); process.exit(1); }
    const st = state.tasks[id] || (state.tasks[id] = { id, label: taskLabel(rec), accounts: {} });
    st.paused = false;
    let okCount = 0;
    for (const accountId of configuredAccounts(rec)) {
      if (await restartAccount(cfg, state, st, rec, accountId, '手动 --restart')) okCount += 1;
    }
    saveState(state);
    console.log(okCount > 0 ? 'OK' : 'FAILED');
    process.exit(okCount > 0 ? 0 : 1);
  }
  if (cmd === '--stop') {
    const id = argv[1];
    if (!id) return usage();
    const cfg = loadConfig();
    const tasks = await fetchTasks(cfg);
    const rec = tasks.find((t) => t.id === id);
    if (!rec) { console.error('任务不存在: ' + id); process.exit(1); }
    const r = await cdpEvaluate(cfg.cdpPort, stopScript(taskLabel(rec)));
    console.log(JSON.stringify(r));
    return;
  }
  usage();
}

main().catch((e) => { log('看门狗异常: ' + (e && e.stack || e)); process.exitCode = 1; });
