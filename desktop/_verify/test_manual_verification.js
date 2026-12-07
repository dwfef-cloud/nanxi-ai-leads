const test = require('node:test');
const assert = require('node:assert/strict');
const { waitForManualVerification } = require('../command-control');

test('manual verification waits in place and only notifies once until the challenge clears', async () => {
  const states = [
    {verify: true, url: 'https://www.douyin.com/verify'},
    {verify: true, url: 'https://www.douyin.com/verify'},
    {verify: false, url: 'https://www.douyin.com/search/test?type=video'},
  ];
  let notices = 0;
  let waits = 0;
  const result = await waitForManualVerification({
    readState: async () => states.shift(),
    wait: async ms => { assert.equal(ms, 1200); waits++; },
    stopped: () => false,
    onRequired: state => { assert.equal(state.verify, true); notices++; },
  });
  assert.deepEqual(result, {ok: true, state: {verify: false, url: 'https://www.douyin.com/search/test?type=video'}, waited: true});
  assert.equal(notices, 1);
  assert.equal(waits, 2);
});

test('manual verification does not pause a normal page and can be cancelled', async () => {
  let reads = 0;
  const ready = await waitForManualVerification({
    readState: async () => { reads++; return {verify: false}; },
    wait: async () => assert.fail('normal pages must not wait'),
    stopped: () => false,
    onRequired: () => assert.fail('normal pages must not notify'),
  });
  assert.equal(ready.waited, false);
  assert.equal(reads, 1);

  const cancelled = await waitForManualVerification({
    readState: async () => ({verify: true}),
    wait: async () => {},
    stopped: () => true,
    onRequired: () => assert.fail('cancelled before first read'),
  });
  assert.deepEqual(cancelled, {ok: false, stopped: true});
});

test('an unreadable page stays on hold instead of being treated as a cleared challenge', async () => {
  const states = [{unavailable: true}, {verify: true}, {verify: false, url: '/search'}];
  let notices = 0;
  const result = await waitForManualVerification({
    readState: async () => states.shift(),
    wait: async () => {},
    stopped: () => false,
    onRequired: () => notices++,
  });
  assert.equal(result.ok, true);
  assert.equal(result.waited, true);
  assert.equal(notices, 1);
});
