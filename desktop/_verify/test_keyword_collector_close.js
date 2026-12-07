const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.resolve(__dirname, '../../ui/assets/Settings-B7liKQn3.js'), 'utf8');

test('closing the keyword collector requests stop before closing the modal', () => {
  const start = source.indexOf('async function ve(){');
  const end = source.indexOf('return D(()=>S.open,y=>', start);
  assert.ok(start >= 0 && end > start, 'keyword collector close handler is present');
  const closeHandler = source.slice(start, end);
  assert.match(closeHandler, /keyword-collector-stop/);
  assert.match(closeHandler, /\$\("update:open",!1\)/);
  assert.doesNotMatch(closeHandler, /后台继续|Gt\.confirm/);
});
