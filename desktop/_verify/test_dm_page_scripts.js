// 2026-12-19 回归：dmThreadJs / dmConversationsJs 生成的页面脚本必须能编译。
// 旧版 dmThreadJs 模板字符串里写了单反斜杠 `\/user\/`，进入模板字面量后
// `\/` 被吃成 `/`，输出 `match(//user/([^/?#]+)/)` —— `//` 起注释吞掉整行，
// 每次 read-dm-threads 都抛 SyntaxError（重试一次仍失败），8 个会话全记
// 「读取失败」，私信自动回复从未真正发出过一条。单测只测后端消息处理，
// 没编译过壳侧页面脚本，所以一直没暴露。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'douyin_agent.js'), 'utf8');

function grab(name) {
  const i = src.indexOf('function ' + name + '(');
  assert.ok(i >= 0, 'missing ' + name);
  const body = [];
  for (const line of src.slice(i).split('\n')) {
    body.push(line);
    if (line === '}') break;
  }
  return body.join('\n');
}

const fns = new Function(
  grab('dmConversationsJs') + '\n' + grab('dmThreadJs') +
  '\nreturn { dmConversationsJs, dmThreadJs };')();

function grabTemplateConst(name) {
  const start = src.indexOf('const ' + name + ' = `');
  assert.ok(start >= 0, 'missing ' + name);
  const bodyStart = src.indexOf('`', start) + 1;
  let i = bodyStart;
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue; }
    if (src[i] === '`') break;
    i++;
  }
  const lineEnd = src.indexOf('\n', i);
  return src.slice(start, lineEnd);
}

const authorWorksScript = new Function(
  grabTemplateConst('AUTHOR_WORKS_JS') + '\n' + grab('authorWorksScript') +
  '\nreturn authorWorksScript;')();

function compile(name, code) {
  try {
    new vm.Script(code);
  } catch (e) {
    assert.fail(name + ' 生成的页面脚本无法编译: ' + e.message);
  }
}

test('dmThreadJs 生成的页面脚本可编译且保留 /user/ 锚点正则', () => {
  const code = fns.dmThreadJs('霁越主理人', 12);
  compile('dmThreadJs', code);
  assert.match(code, /\.match\(\/\\\/user\\\/\(\[\^\/\?#\]\+\)\/\)/);
});

test('dmConversationsJs 生成的页面脚本可编译', () => {
  compile('dmConversationsJs', fns.dmConversationsJs(1));
});

test('私信读取脚本支持展开「陌生人消息」折叠入口', () => {
  const list = fns.dmConversationsJs(1);
  const thread = fns.dmThreadJs('闪亮登场', 12);
  assert.ok(list.includes('陌生人消息'), '会话列表读取应尝试展开陌生人消息折叠');
  assert.ok(thread.includes('陌生人消息'), '单会话读取找不到时也应展开陌生人消息再找');
});

test('dmThreadJs 正确携带会话名与条数上限（含引号/特殊字符）', () => {
  const code = fns.dmThreadJs('a"b\'c\\d', 20);
  compile('dmThreadJs(special)', code);
  assert.ok(code.includes('const TITLE = "a\\"b\'c\\\\d";'));
  assert.ok(code.includes('const LIMIT = 20;'));
});

test('authorWorksScript 生成的页面脚本可编译，并按 limit 往下滚读全部作品', () => {
  const code = authorWorksScript({ limit: 200 });
  compile('authorWorksScript', code);
  assert.ok(!/__AUTHOR_WORKS_LIMIT__|__AUTHOR_WORKS_BUDGET_MS__|__FILTER_PINNED_AUTHOR_WORKS__/.test(code),
    '占位符必须全部替换，否则页面脚本 ReferenceError');
  assert.ok(code.includes('const want = Math.max(1, 200);'));
  assert.ok(code.includes('const filterPinned = false;'));
  assert.ok(code.includes('scrollHeight'), '应能滚动容器加载更多作品');
  // 只读 12 条的老调用方不应被拖去滚全部作品
  const small = authorWorksScript({ limit: 12 });
  assert.ok(small.includes('const want = Math.max(1, 12);'));
});
