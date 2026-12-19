// 实况大屏原生画面「黑屏 / 漂浮到其他模块」兜底守卫的回归测试。
// 真实原因（2026-12-19 真机 02:42 录屏）：把只随坐标变化才发的 update-automation-bounds
// 当成 40ms 心跳做 3s 超时收起 → 静止看大屏被反复 detach，整屏黑一下再挂回来。
// 现方案：以主窗 DOM 里是否仍有可见的「实况大屏」工作区卡片为准，探不到才收起，未知不动。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MAIN = fs.readFileSync(path.resolve(__dirname, '../main.js'), 'utf8');

function extractGuard() {
  const start = MAIN.indexOf('async function probeDashboardStillOpen()');
  assert.ok(start > 0, 'main.js 缺少 probeDashboardStillOpen');
  const end = MAIN.indexOf('async function syncBounds()', start);
  assert.ok(end > start, 'probeDashboardStillOpen 不完整');
  return MAIN.slice(start, end);
}

function extractAliveJs() {
  const start = MAIN.indexOf('const DASHBOARD_ALIVE_JS =');
  const end = MAIN.indexOf('const DASHBOARD_PROBE_INTERVAL_MS', start);
  assert.ok(start > 0 && end > start, 'main.js 缺少 DASHBOARD_ALIVE_JS');
  const ctx = {};
  vm.createContext(ctx);
  return vm.runInContext(MAIN.slice(start, end) + '\n;DASHBOARD_ALIVE_JS;', ctx)
    || vm.runInContext('DASHBOARD_ALIVE_JS', ctx);
}

// 抽出真实 guard 函数体，按传入的 executeJavaScript 行为跑一遍
function runGuard({ entries, exec }) {
  const calls = { exec: 0 };
  const ctx = {
    win: { isDestroyed: () => false, webContents: { executeJavaScript: (...a) => { calls.exec++; return exec(...a); } } },
    autoViews: new Map(entries.map(([k, v]) => [k, { ...v }])),
    dashboardPageActive: true,
    dashboardProbeAt: 0,
    dashboardProbeBusy: false,
    DASHBOARD_PROBE_INTERVAL_MS: 1200,
    DASHBOARD_ALIVE_JS: 'ALIVE_JS',
    Date: { now: () => 10000 },
    setTimeout, clearTimeout, Promise,
    detachAuto: (entry) => { entry.detached = true; },
    diagLive: (...args) => { ctx.logs.push(args); },
    logs: [],
  };
  vm.createContext(ctx);
  vm.runInContext(extractGuard(), ctx);
  return { ctx, calls, fire: () => vm.runInContext('probeDashboardStillOpen()', ctx) };
}

test('大屏仍在页面（探测为 true）→ 一个画面都不收，也不改激活态', async () => {
  const { ctx, fire } = runGuard({ entries: [['a', { attached: true }], ['b', { attached: true }]], exec: async () => true });
  await fire();
  assert.equal(ctx.autoViews.get('a').detached, undefined);
  assert.equal(ctx.autoViews.get('b').detached, undefined);
  assert.equal(ctx.dashboardPageActive, true);
  assert.equal(ctx.logs.length, 0);
});

test('大屏确实不在页面（探测为 false）→ 收起全部普通画面、激活态归零并留日志；登录弹窗不动', async () => {
  const { ctx, fire } = runGuard({
    entries: [
      ['a', { attached: true }], ['b', { attached: true }],
      ['off', { attached: false }], ['login', { attached: true, manualAccountView: true }],
    ],
    exec: async () => false,
  });
  await fire();
  assert.equal(ctx.autoViews.get('a').detached, true);
  assert.equal(ctx.autoViews.get('b').detached, true);
  assert.equal(ctx.autoViews.get('off').detached, undefined);
  assert.equal(ctx.autoViews.get('login').detached, undefined);
  assert.equal(ctx.dashboardPageActive, false);
  assert.equal(ctx.logs.length, 1);
  assert.equal(ctx.logs[0][0], '实况大屏已不在当前页面，自动收起漂浮画面');
  assert.equal(ctx.logs[0][1], 2);
});

test('探测抛错（页面正切换/忙）按未知处理，不误伤', async () => {
  const { ctx, fire } = runGuard({ entries: [['a', { attached: true }]], exec: async () => { throw Error('busy'); } });
  await fire();
  assert.equal(ctx.autoViews.get('a').detached, undefined);
  assert.equal(ctx.dashboardPageActive, true);
  assert.equal(ctx.logs.length, 0);
});

test('探测超时（主线程卡住不返回）同样不误伤', async () => {
  const { ctx, fire } = runGuard({ entries: [['a', { attached: true }]], exec: () => new Promise(() => {}) });
  await fire();
  assert.equal(ctx.autoViews.get('a').detached, undefined);
  assert.equal(ctx.dashboardPageActive, true);
  assert.equal(ctx.logs.length, 0);
});

test('没有挂载中的普通画面时不探测（静态大屏不产生额外开销）', async () => {
  const { ctx, calls, fire } = runGuard({
    entries: [['off', { attached: false }], ['login', { attached: true, manualAccountView: true }]],
    exec: async () => false,
  });
  await fire();
  assert.equal(calls.exec, 0);
  assert.equal(ctx.logs.length, 0);
});

test('探测节流：1.2s 内重复调用不会重复执行页面脚本', async () => {
  const { calls, fire } = runGuard({ entries: [['a', { attached: true }]], exec: async () => true });
  await fire(); await fire(); await fire();
  assert.equal(calls.exec, 1);
});

test('main.js 不再出现把坐标通道当心跳的超时收起文案/逻辑', () => {
  assert.equal(/大屏心跳超时/.test(MAIN), false);
  assert.equal(/dashboardHeartbeatAt|DASHBOARD_HEARTBEAT_GRACE_MS/.test(MAIN), false);
  assert.match(MAIN, /void probeDashboardStillOpen\(\);/);
});

// —— DOM 探针脚本本身：用最小假 DOM 验证判据 ——
function evalAlive(documentImpl) {
  const ctx = { document: documentImpl };
  vm.createContext(ctx);
  return vm.runInContext(extractAliveJs(), ctx);
}

test('DOM 探针：有可见的「实况大屏」工作区卡片标题 → true', () => {
  const el = { isConnected: true, textContent: ' 实况大屏 ', getClientRects: () => [{ width: 100 }] };
  const doc = { querySelectorAll: (sel) => { assert.equal(sel, '.workspace-card .card-title'); return [{ textContent: '其他' }, el]; }, querySelector: () => null };
  assert.equal(evalAlive(doc), true);
});

test('DOM 探针：卡片已卸载或隐藏（display:none 无布局盒）→ false', () => {
  const unmounted = { querySelectorAll: () => [] };
  assert.equal(evalAlive(unmounted), false);
  const hidden = { querySelectorAll: () => [{ isConnected: true, textContent: '实况大屏', getClientRects: () => [] }] };
  assert.equal(evalAlive(hidden), false);
});

test('DOM 探针：页面异常 → null（未知，不触发收起）', () => {
  assert.equal(evalAlive({ querySelectorAll: () => { throw Error('boom'); } }), null);
});
