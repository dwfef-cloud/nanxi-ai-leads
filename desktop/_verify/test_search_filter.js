/* 搜索筛选流程回归：用真实 Chromium 鼠标事件驱动「抖音结构」的筛选弹层 fixture，
   直接执行 douyin_agent.js 里的 applyLeadgenSearchFilters 原函数。
   结构按 2026-12-19 真机采样还原：下拉菜单渲染在「筛选」按钮同一个 span 内，
   所以展开后按钮 innerText 会变成「筛选 排序依据 …」整串文字。 */
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const SRC = fs.readFileSync(path.join(__dirname, "..", "douyin_agent.js"), "utf8");
function extractConst(name) {
  const start = SRC.indexOf("const " + name + " = `");
  if (start < 0) throw new Error("missing const " + name);
  const from = SRC.indexOf("`", start) + 1;
  const end = SRC.indexOf("`;", from);
  return SRC.slice(from, end);
}
function extractFn(name) {
  const start = SRC.indexOf("async function " + name + "(");
  const end = SRC.indexOf("\n/** 搜索关键词", start);
  return SRC.slice(start, end).trim();
}
const PIECES = {
  SEARCH_FILTERS: (() => { const m = SRC.match(/const SEARCH_FILTERS = (\{[\s\S]*?\n\});/); return new Function("return " + m[1])(); })(),
  SEARCH_FILTER_OPTION_JS: extractConst("SEARCH_FILTER_OPTION_JS"),
  SEARCH_FILTER_BUTTON_JS: extractConst("SEARCH_FILTER_BUTTON_JS"),
  SEARCH_FILTER_DIAG_JS: extractConst("SEARCH_FILTER_DIAG_JS"),
};
const FN_SRC = extractFn("applyLeadgenSearchFilters");
const buildFilterFn = ({ evaluate, clickPoint, trace = () => {} }) => new Function(
  "SEARCH_FILTERS", "SEARCH_FILTER_OPTION_JS", "SEARCH_FILTER_BUTTON_JS", "SEARCH_FILTER_DIAG_JS", "trace", "evaluate", "clickPoint",
  `return (${FN_SRC});`
)(PIECES.SEARCH_FILTERS, PIECES.SEARCH_FILTER_OPTION_JS, PIECES.SEARCH_FILTER_BUTTON_JS, PIECES.SEARCH_FILTER_DIAG_JS, trace, evaluate, clickPoint);

const FIXTURE = (opts = {}) => `<!doctype html><meta charset="utf-8"><style>
body{margin:0;font:14px sans-serif;background:#111;color:#eee}
.topline{display:flex;gap:14px;align-items:center;padding:16px 22px}
#btn{padding:4px 10px;background:#222;cursor:pointer;display:inline-block}
#menu{display:none;position:absolute;top:110px;left:40px;background:#1c1c1c;padding:10px 14px;border:1px solid #333}
#menu.open{display:block}
.row{display:flex;gap:10px;align-items:center;height:34px}
.hd{width:90px}
.opt{cursor:pointer;padding:2px 6px;color:#bbb}
.opt.active{color:rgb(254,44,85);font-weight:600;background:rgba(254,44,85,.1)}
</style>
<div class="topline"><span>综合</span><span>视频</span><span>用户</span><span>直播</span><div id="btn" tabindex="0"><span id="lab">筛选<svg width="12" height="12" class="arrow"></svg><div id="menu">
  <div class="row" data-field="searchPublishTime"><span class="hd">发布时间</span><span class="opt" data-val="0">不限</span><span class="opt" data-val="1">一天内</span><span class="opt" data-val="2">一周内</span><span class="opt" data-val="3">半年内</span></div>
  <div class="row" data-field="searchScope"><span class="hd">搜索范围</span><span class="opt" data-val="0">不限</span><span class="opt" data-val="1">关注的人</span><span class="opt" data-val="2">最近看过</span><span class="opt" data-val="3">还未看过</span></div>
</div></span></div></div>
<script>
window.__applied = {}; window.__openCount = 0; window.__clicks = 0;
const menu = document.getElementById('menu');
const delay = ${opts.openDelay || 0};
const swallowFirst = ${opts.swallowFirstClick ? "true" : "false"};
let timer = null;
document.getElementById('btn').addEventListener('click', () => {
  window.__clicks++;
  if (swallowFirst && window.__clicks === 1) return; // 真机复现：页面加载后第一次点击被吞
  clearTimeout(timer);
  if (menu.classList.contains('open')) { menu.classList.remove('open'); return; }
  timer = setTimeout(() => { menu.classList.add('open'); window.__openCount++; }, delay);
});
document.querySelectorAll('.opt').forEach(el => el.addEventListener('click', (ev) => {
  ev.stopPropagation();
  const row = el.closest('.row');
  row.querySelectorAll('.opt').forEach(o => o.classList.remove('active'));
  el.classList.add('active');
  window.__applied[row.dataset.field] = el.dataset.val;
}));
</script>`;

function startEdge() {
  const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
  const port = 9371 + Math.floor(Math.random() * 60);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "sf-test-"));
  const proc = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--window-size=1280,900", "about:blank"], { stdio: "ignore" });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  return (async () => {
    let page;
    for (let i = 0; i < 60; i++) { try { const j = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); page = j.find((t) => t.type === "page"); if (page) break; } catch {} await sleep(200); }
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    let seq = 0; const pend = new Map();
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
    const send = (method, params = {}) => new Promise((res) => { const id = ++seq; pend.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
    await send("Page.enable"); await send("Runtime.enable");
    return {
      send, sleep,
      async load(html) { await send("Page.navigate", { url: "data:text/html;charset=utf-8," + encodeURIComponent(html) }); await sleep(500); },
      async evalRaw(expr) {
        const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
        if (r.result?.exceptionDetails) throw new Error("page eval: " + JSON.stringify(r.result.exceptionDetails).slice(0, 220));
        return r.result?.result?.value;
      },
      async click(x, y) {
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        await sleep(40);
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
        await sleep(30);
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
      },
      close() { try { ws.close(); } catch (_) {} proc.kill(); try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {} },
    };
  })();
}

function makeHarness(cdp, { dropMouseClicks = false } = {}) {
  const view = { webContents: { sendInputEvent() {} } };
  const evaluate = async (_view, expr) => cdp.evalRaw(expr);
  const clickPoint = async (_view, x, y, opts = {}) => {
    if (!dropMouseClicks) await cdp.click(x, y);
    await cdp.sleep(Math.max(20, Number(opts.wait) || 60));
  };
  const wait = (p) => p;
  const fn = buildFilterFn({ evaluate, clickPoint });
  return () => fn(view, { searchPublishTime: "2", searchScope: "3" }, wait);
}

(async () => {
  let pass = 0, fail = 0;
  const check = (name, ok, extra = "") => { if (ok) { pass++; console.log("PASS", name); } else { fail++; console.log("FAIL", name, extra); } };
  const cdp = await startEdge();
  try {
    const expectApplied = JSON.stringify({ searchPublishTime: "2", searchScope: "3" });

    // 1) 正常鼠标点击：两个筛选项都选中
    await cdp.load(FIXTURE());
    let r = await makeHarness(cdp)();
    let applied = await cdp.evalRaw("JSON.stringify(window.__applied)");
    check("正常鼠标点击应用两项筛选", r.ok === true && r.applied.length === 2 && applied === expectApplied, JSON.stringify({ r, applied }));

    // 2) 首击被吞（加载后第一次点击激活窗口）：重试点击后应成功
    await cdp.load(FIXTURE({ swallowFirstClick: true }));
    r = await makeHarness(cdp)();
    applied = await cdp.evalRaw("JSON.stringify(window.__applied)");
    const clicks = await cdp.evalRaw("window.__clicks");
    check("首击被吞后重试点击成功", r.ok === true && applied === expectApplied && clicks >= 2, JSON.stringify({ r, applied, clicks }));

    // 3) 鼠标事件全部丢失：DOM click 兜底也能应用
    await cdp.load(FIXTURE());
    r = await makeHarness(cdp, { dropMouseClicks: true })();
    applied = await cdp.evalRaw("JSON.stringify(window.__applied)");
    check("鼠标点击丢失时 DOM click 兜底成功", r.ok === true && r.applied.length === 2 && applied === expectApplied, JSON.stringify({ r, applied }));

    // 4) 菜单动画慢（800ms 才渲染）：轮询等待要能等到
    await cdp.load(FIXTURE({ openDelay: 800 }));
    r = await makeHarness(cdp)();
    applied = await cdp.evalRaw("JSON.stringify(window.__applied)");
    check("菜单慢开（0.8s）仍能应用", r.ok === true && applied === expectApplied, JSON.stringify({ r, applied }));

    // 5) 菜单打不开：报错带可定位诊断（页面状态 / 标题 / 按钮数量 / 可见选项）
    await cdp.load(FIXTURE().replace("clearTimeout(timer);", "return; clearTimeout(timer);"));
    r = await makeHarness(cdp)();
    check("菜单打不开时返回诊断信息", r.ok === false && /未找到/.test(r.error) && /页面visible/.test(r.error) && /筛选按钮1个/.test(r.error) && /标题/.test(r.error), JSON.stringify(r));

    console.log(`\n${pass} passed, ${fail} failed`);
  } finally {
    cdp.close();
  }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
