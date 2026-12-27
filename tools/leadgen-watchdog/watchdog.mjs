#!/usr/bin/env node
/**
 * 评论获客 · 看门狗（leadgen-watchdog）
 *
 * 作用：定时巡检「评论获客」任务；只要被盯着的任务自己停掉 / 失败 / 掉线（幽灵），
 *       就通过桌面壳页面上的「重启」按钮把它重新启动（等价于人工点一下「重启」）。
 *
 * 用法：
 *   node watchdog.mjs --once                 单次巡检（Windows 计划任务每分钟调一次）
 *   node watchdog.mjs --status               打印当前巡检结论
 *   node watchdog.mjs --restart <taskId>     立即重启某个任务（忽略手动停止保护）
 *   node watchdog.mjs --unpause <taskId>     恢复对某任务的自动重启（清除暂停标记）
 *   node watchdog.mjs --watch <taskId> <显示名>  把任务加入盯守名单
 *   node watchdog.mjs --unwatch <taskId>     把任务移出盯守名单
 *
 * 规则：
 *   - 状态为 running 且有活线程 → 正常
 *   - 状态为 running 但后端没有任何活线程（幽灵）→ 连续 ghostGraceSeconds 秒后按失败处理
 *   - 状态为 failed / stopped / interrupted / completed（非手动停止）→ 重启
 *   - 任务被人工点「停止」（endReason=manual_stop）→ 自动暂停盯守，不重启
 *   - 每小时最多重启 maxRestartsPerHour 次，两次重启至少间隔 restartBackoffSeconds 秒
 *
 * 只读写本目录下的 config.json / state.json / watchdog.log，所有动作都走本机
 * 127.0.0.1:8899（后端 /ipc）与 127.0.0.1:9333（桌面壳 CDP，模拟点「重启」）。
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
function hms(ms) { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; }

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
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch { return { tasks: {}, hourHistory: [] }; }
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

/* ------------------------------ CDP 执行 ------------------------------ */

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

/** 点桌面壳「评论获客」页上的某一行的「重启」→ 确认框「重 启」（antd 两字按钮中间会插空格） */
function restartScript(label) {
  return `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const label = ${JSON.stringify(label)};
    const vis = (el) => !!(el && el.offsetParent !== null);
    const txt = (el) => ((el && el.innerText) || '').replace(/\\s+/g, '');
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
    const btn = [...tr.querySelectorAll('button')].find((b) => txt(b) === '重启');
    if (!btn) return { ok: false, step: 'button', msg: '该行没有「重启」按钮：' + (tr.innerText || '').replace(/\\s+/g, ' ').slice(0, 120) };
    btn.click();
    // 等确认框出现（antd Modal.confirm，按钮文案被插空格）
    let modal = null;
    for (let i = 0; i < 15 && !modal; i++) {
      await sleep(200);
      modal = [...document.querySelectorAll('.ant-modal-confirm')].filter(vis).pop() || null;
    }
    if (!modal) return { ok: false, step: 'confirm', msg: '点「重启」后没有出现确认框' };
    const okBtn = [...modal.querySelectorAll('button')].find((b) => /^重启$/.test(txt(b)));
    if (!okBtn) return { ok: false, step: 'confirm-btn', msg: '确认框里没找到「重启」按钮：' + [...modal.querySelectorAll('button')].map(txt).join('|') };
    okBtn.click();
    await sleep(1500);
    const toast = [...document.querySelectorAll('.ant-message, .el-message, .ant-notification, .el-notification')]
      .map((e) => (e.innerText || '').trim()).filter(Boolean).join(' | ');
    return { ok: true, step: 'clicked', toast: toast.slice(0, 200) };
  })()`;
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

/* ------------------------------ 核心巡检 ------------------------------ */

async function fetchTasks(cfg) {
  const list = await ipc(cfg.apiBase, 'get-leadgen-tasks', {});
  return Array.isArray(list) ? list : [];
}

function taskLabel(rec) {
  return String(rec && rec.name || '').trim();
}

async function doRestart(cfg, state, rec, reasonText) {
  const id = rec.id;
  const label = taskLabel(rec);
  const st = state.tasks[id] || (state.tasks[id] = { id, label });
  st.label = label || st.label;
  const now = Date.now();
  st.lastRestartAt = now;
  st.restarts = (st.restarts || []).filter((t) => now - t < 3600 * 1000);
  st.restarts.push(now);
  saveState(state);

  log(`▶ 重启 ${id}（${label}）：${reasonText}`);
  let result;
  try {
    result = await cdpEvaluate(cfg.cdpPort, restartScript(label));
  } catch (e) {
    log(`✖ 重启失败（CDP）：${e.message}`);
    st.lastResult = 'cdp-error: ' + e.message;
    return false;
  }
  if (!result || !result.ok) {
    log(`✖ 重启失败（页面）：${JSON.stringify(result)}`);
    st.lastResult = 'ui-fail: ' + JSON.stringify(result);
    return false;
  }
  // 轮询确认任务记录是否真的回到 running
  let finalRec = null;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const list = await fetchTasks(cfg);
      finalRec = list.find((t) => t.id === id) || null;
      if (finalRec && finalRec.status === 'running') break;
    } catch { /* 继续等 */ }
  }
  if (finalRec && finalRec.status === 'running') {
    log(`✔ 重启成功 ${id} 当前状态=running${result.toast ? '（' + result.toast + '）' : ''}`);
    st.lastResult = 'restarted';
    st.lastRestartOkAt = Date.now();
    st.ghostSince = null;
    return true;
  }
  log(`✖ 重启后未确认到 running，${id} 当前状态=${finalRec ? finalRec.status : '未知'}${result.toast ? '（' + result.toast + '）' : ''}`);
  st.lastResult = 'not-running-after-restart';
  return false;
}

function restartAllowed(cfg, state, st) {
  const now = Date.now();
  const hist = (state.hourHistory || []).filter((t) => now - t < 3600 * 1000);
  state.hourHistory = hist;
  if (hist.length >= cfg.maxRestartsPerHour) {
    return { ok: false, why: `本小时已重启 ${hist.length} 次，达到上限 ${cfg.maxRestartsPerHour}` };
  }
  if (st.lastRestartAt && now - st.lastRestartAt < cfg.restartBackoffSeconds * 1000) {
    return { ok: false, why: `距上次重启不足 ${cfg.restartBackoffSeconds}s，等冷却` };
  }
  return { ok: true };
}

async function runOnce() {
  const cfg = loadConfig();
  const state = loadState();
  state.tasks = state.tasks || {};
  state.hourHistory = state.hourHistory || [];
  const now = Date.now();

  let tasks;
  try {
    tasks = await fetchTasks(cfg); // 顺带触发后端对账（幽灵记录会被归位为 stopped）
  } catch (e) {
    log(`㊀ 后端不可用（${e.message}），本轮跳过`);
    return { ok: false, reason: 'backend-down' };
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
    if (!state.tasks[w.id]) state.tasks[w.id] = { id: w.id, label: w.label || '' };
    else if (w.label) state.tasks[w.id].label = state.tasks[w.id].label || w.label;
  }

  // 自动纳入：正在 running 的评论获客任务也盯上（已经手动暂停的不自动恢复）
  if (cfg.autoWatch) {
    for (const rec of tasks) {
      if (rec.status === 'running' && !state.tasks[rec.id]) {
        state.tasks[rec.id] = { id: rec.id, label: taskLabel(rec) };
        log(`＋ 发现运行中的任务并纳入盯守：${rec.id}（${taskLabel(rec)}）`);
      }
    }
  }

  const summary = [];
  for (const [id, st] of Object.entries(state.tasks)) {
    const rec = byId.get(id);
    if (!rec) {
      // 任务可能被用户删了
      delete state.tasks[id];
      log(`－ 任务已不在列表，移出盯守：${id}`);
      continue;
    }
    st.label = taskLabel(rec);
    const status = String(rec.status || '');
    const endReason = String(rec.endReason || '');
    const liveCount = active.filter((a) => (a.kind === 'leadgen' || !a.kind) && (String(a.leadgenTaskId || '') === id)).length;

    if (st.paused) { summary.push(`${id}：已暂停盯守（${st.pausedReason || ''}）`); continue; }
    if (status === 'completed') {
      // 达上限/正常跑完的一轮：按配置视作可重启（持续获客），除非用户要求不重启 completed
      if (cfg.restartOnCompleted === false) { summary.push(`${id}：completed，不重启`); continue; }
    }

    if (status === 'running') {
      if (liveCount > 0) {
        st.ghostSince = null;
        st.lastSeenRunningAt = now;
        summary.push(`${id}：运行中（${liveCount} 个活线程）`);
        continue;
      }
      // 幽灵：记录还 running，但后端没有活线程
      if (!st.ghostSince) { st.ghostSince = now; log(`！${id} 记录显示 running 但没有活线程（幽灵），观察中…`); }
      if (now - st.ghostSince < cfg.ghostGraceSeconds * 1000) {
        summary.push(`${id}：疑似幽灵，观察中`);
        continue;
      }
      // 走到这里：确认幽灵，等同失败处理（后端对账多半已把它改成 stopped）
      const allow = restartAllowed(cfg, state, st);
      if (!allow.ok) { summary.push(`${id}：幽灵但${allow.why}`); log(`… ${id} 幽灵但${allow.why}`); continue; }
      state.hourHistory.push(now);
      const ok = await doRestart(cfg, state, rec, `running 但无活线程（幽灵）持续 ${Math.round((now - st.ghostSince) / 1000)}s`);
      summary.push(`${id}：幽灵重启${ok ? '成功' : '失败'}`);
      continue;
    }

    // 终态
    if (status === 'stopped' && endReason === 'manual_stop') {
      st.paused = true;
      st.pausedReason = 'manual_stop';
      log(`■ ${id}（${st.label}）被人工停止（manual_stop），暂停自动重启；需要恢复请运行 --unpause ${id}`);
      summary.push(`${id}：人工停止，已暂停盯守`);
      continue;
    }

    // failed / stopped / interrupted / completed ...
    const allow = restartAllowed(cfg, state, st);
    if (!allow.ok) {
      summary.push(`${id}：${status}(${endReason}) 但${allow.why}`);
      if (st.lastResult !== 'wait:' + allow.why) log(`… ${id} 需要重启但${allow.why}`);
      st.lastResult = 'wait:' + allow.why;
      continue;
    }
    state.hourHistory.push(now);
    const ok = await doRestart(cfg, state, rec, `状态=${status}${endReason ? '，endReason=' + endReason : ''}`);
    summary.push(`${id}：${status} → 重启${ok ? '成功' : '失败'}`);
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
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const out = [];
    for (const [id, st] of Object.entries(state.tasks || {})) {
      const r = byId.get(id);
      out.push({
        id, label: st.label, status: r ? r.status : '(不在列表)',
        endReason: r ? r.endReason : '', paused: !!st.paused, pausedReason: st.pausedReason || '',
        lastResult: st.lastResult || '', restartsLastHour: (st.restarts || []).filter((t) => Date.now() - t < 3600 * 1000).length,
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
      if (state.tasks[id]) { state.tasks[id].paused = false; delete state.tasks[id].pausedReason; log(`↺ 恢复自动重启：${id}`); }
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
    const ok = await doRestart(cfg, state, rec, '手动 --restart');
    saveState(state);
    console.log(ok ? 'OK' : 'FAILED');
    process.exit(ok ? 0 : 1);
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
