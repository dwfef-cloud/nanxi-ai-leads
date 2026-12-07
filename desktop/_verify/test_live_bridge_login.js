const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.handlers = {}; this.value = ''; }
  get firstChild() { return this.children[0] || null; }
  get textContent() { return this.value + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this.value = String(value); this.children = []; }
  appendChild(child) { this.children.push(child); return child; }
  removeChild(child) { this.children.splice(this.children.indexOf(child), 1); return child; }
  addEventListener(name, handler) { this.handlers[name] = handler; }
}

test('native login errors are shown and retry requests a guarded reload', async () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../ui/live-bridge.js'), 'utf8');
  const placeholder = new Element('div');
  const calls = [];
  const demo = { invoke: async () => ({ success: true }), send() {}, on() {} };
  const window = {
    __DESKTOP_SHELL__: true,
    __desktopShell: {
      viewInvoke: async (channel, argsJson) => {
        calls.push({ channel, args: JSON.parse(argsJson) });
        if (calls.length === 1) throw new Error('view unavailable');
        return { success: true };
      },
    },
    ipcRenderer: demo,
    location: { search: '' },
    localStorage: { getItem: () => null },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    dispatchEvent() {},
    CustomEvent: class { constructor(name, options) { this.type = name; this.detail = options.detail; } },
  };
  const document = {
    querySelector: selector => selector === '.login-view-container .loading-placeholder' ? placeholder : null,
    createElement: tag => new Element(tag),
  };
  vm.runInNewContext(source, { window, document, URLSearchParams, Promise, Map, console, fetch() {} });

  window.ipcRenderer.send('init-automation-view', { accountId: 'test-account', platform: 'douyin' });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(placeholder.textContent, /抖音登录页打开失败：view unavailable/);
  assert.equal(placeholder.children[1].textContent, '重新加载抖音登录页');

  placeholder.children[1].handlers.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args[0].forceReload, true);
  assert.match(placeholder.textContent, /抖音页面已连接/);
});
