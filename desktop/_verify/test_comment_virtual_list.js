// 验证 COMMENT_EXTRACT_JS 在「虚拟列表（滚出视口的节点被回收）」下能逐屏累积
// 读全评论，而不是只抓回顶后残留的首屏。对应 2026-12-19 吞评检测误报修复。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '..', 'douyin_agent.js');
const source = fs.readFileSync(SRC, 'utf8');

// 抽出 COMMENT_EXTRACT_JS 模板字符串（反引号包裹，内部无嵌套反引号）
const m = source.match(/const COMMENT_EXTRACT_JS = `([\s\S]*?)`;\n\nfunction commentExtractScript/);
assert.ok(m, 'COMMENT_EXTRACT_JS not found');

function makeScript({ limit = 60, rounds = 12, windowMinutes = 0, thorough = false } = {}) {
  // m[1] 是源码文本，反斜杠是双写的（模板字符串字面量），用 eval 还原成运行时真实文本
  const tpl = eval('`' + m[1] + '`');
  return tpl
    .replace(/__COMMENT_WINDOW_MINUTES__/g, String(windowMinutes))
    .replace(/__EXPAND_SUB_COMMENTS__/g, 'false')
    .replace(/__COMMENT_THOROUGH__/g, thorough ? 'true' : 'false')
    .replace(/__COMMENT_SCROLL_ROUNDS__/g, String(rounds))
    .replace(/__COMMENT_LIMIT__/g, String(limit))
    .replace(/__COMMENT_EXTRACT_CAP__/g, String(Math.min(limit, thorough ? 200 : 120)));
}

// 最小 DOM：模拟 20 条评论的虚拟列表。querySelectorAll('[data-e2e="comment-item"]')
// 只返回「当前 scrollTop 对应视口窗口」的 7 个节点 —— 滚过的节点被回收，
// 这正是真机 read-comments 只读到 7 条的原因。
function buildDom({ total = 20, viewport = 7, rowH = 100 } = {}) {
  const rect = () => ({ width: 336, height: 700, top: 0, bottom: 700, left: 10, right: 346 });
  const scroller = {
    scrollHeight: total * rowH,
    clientHeight: viewport * rowH,
    scrollTop: 0,
    className: 'parent-route-container route-scroll-container',
    parentElement: null,
    getAttribute() { return null; },
    getBoundingClientRect: rect,
    querySelectorAll() { return []; },
    dispatchEvent() {},
  };
  const nodes = [];
  for (let i = 0; i < total; i++) {
    nodes.push({
      __i: i,
      innerText: `昵称${i}\n这是第${i}条评论正文内容足够长`,
      getAttribute() { return null; },
      getBoundingClientRect() { return { width: 300, height: 80, top: 10, bottom: 90, left: 10, right: 310 }; },
      querySelectorAll() { return []; },
      parentElement: null,
    });
  }
  const commentList = {
    querySelectorAll: () => [],
    getBoundingClientRect() { return { width: 336, height: 700, top: 0, bottom: 700, left: 10, right: 346 }; },
    parentElement: scroller,
  };
  const bodyStub = { innerText: '', parentElement: null, getBoundingClientRect: rect, getAttribute() { return null; } };
  scroller.parentElement = { parentElement: bodyStub, getBoundingClientRect: rect, getAttribute() { return null; }, querySelectorAll() { return []; } };

  const document = {
    bodyStub,
    get body() { return bodyStub; },
    visibilityState: 'visible',
    location: { pathname: '/video/7714647991067556707', href: 'https://www.douyin.com/video/7714647991067556707' },
    documentElement: { scrollHeight: total * rowH, clientHeight: viewport * rowH, scrollTop: 0 },
    scrollingElement: null,
    querySelector(sel) {
      if (sel === '[data-e2e="comment-list"]') return commentList;
      if (sel === '[data-e2e="comment-count"]') return null;
      if (sel === '#login-pannel, [data-e2e="login-guide"], .login-mask') return null;
      if (sel === '[data-e2e="video-desc"], h1') return { innerText: '测试视频' };
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-e2e="comment-item"]') {
        // 视口窗口：由 scrollTop 决定哪些节点「还没被回收」
        const first = Math.max(0, Math.floor(scroller.scrollTop / rowH) - 1);
        const win = nodes.slice(first, first + viewport + 1);
        // 挂 parent 链，供 depthOf/parentItemOf 使用（都指向同一 scroller 祖先）
        win.forEach(n => { n.parentElement = commentList; });
        return win;
      }
      if (sel === 'div[class*="comment-item"]:not([class*="avatar"]), div[class*="CommentItem"]') return [];
      if (sel.includes('[aria-label]')) return [];
      if (sel === '[data-e2e="comment-level-1"]') return [];
      return [];
    },
  };
  document.scrollingElement = document.documentElement;
  return { document, scroller, commentList, nodes };
}

async function run(script, dom) {
  const sandbox = {
    document: dom.document,
    window: { innerWidth: 1280, innerHeight: 900 },
    location: dom.document.location,
    innerWidth: 1280, innerHeight: 900,
    setTimeout: (fn) => { fn(); return 0; },  // sleep 立即返回，加快测试
    Date, Math, JSON, Map, Set, Array, String, Number, RegExp, parseFloat,
    URL: class { constructor(u) { this.pathname = new global.URL(u).pathname; } },
    Event: class { constructor() {} },
    console: { log() {}, error() {} },
  };
  sandbox.window.document = dom.document;
  vm.createContext(sandbox);
  return vm.runInContext(script, sandbox);
}

test('虚拟列表：逐屏累积读全 20 条，而非残留首屏 7 条', async () => {
  const script = makeScript({ limit: 30, rounds: 12 });
  const dom = buildDom({ total: 20, viewport: 7 });
  // 让 scroller 每次被读 scrollTop 时模拟滚动前进（脚本内直接改 scrollTop）
  Object.defineProperty(dom.scroller, 'scrollTop', {
    get() { return this.__top || 0; },
    set(v) { this.__top = v; },
  });
  const res = await run(script, dom);
  assert.equal(res.comments.length, 20, `期望读全 20 条，实际 ${res.comments.length}`);
  const texts = res.comments.map(c => c.text).join('|');
  for (let i = 0; i < 20; i++) assert.ok(texts.includes(`第${i}条`), `缺少第${i}条评论`);
});

test('累积去重：同一条评论在相邻视口重复出现只记一次', async () => {
  const script = makeScript({ limit: 30, rounds: 12 });
  const dom = buildDom({ total: 20, viewport: 7 });
  Object.defineProperty(dom.scroller, 'scrollTop', { get() { return this.__top || 0; }, set(v) { this.__top = v; } });
  const res = await run(script, dom);
  const keys = res.comments.map(c => c.nickname + '|' + c.text);
  assert.equal(new Set(keys).size, keys.length, '出现重复评论');
});

test('生产函数 commentExtractScript 不留未替换占位符（回归：CAP 只换第一处）', () => {
  const fm = source.match(/function commentExtractScript\(options = \{\}\) \{[\s\S]*?\n\}/);
  assert.ok(fm, 'commentExtractScript not found');
  const tpl = eval('`' + m[1] + '`');
  const build = new Function('COMMENT_EXTRACT_JS', fm[0] + '; return commentExtractScript;')(tpl);
  const out = build({ limit: 60, expandSubComments: true, commentWindowMinutes: 30 });
  assert.equal(/__[A-Z][A-Z0-9_]+__/.test(out), false,
    '生成脚本里残留未替换占位符：' + String(out.match(/__[A-Z][A-Z0-9_]+__/)));
});
