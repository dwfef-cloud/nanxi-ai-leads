"use strict";

const assert = require("node:assert/strict");
const { applyPublishOptions, OPTIONS_JS, COVER_OPEN_JS } = require("../work-publish");

const options = {
  visibilityEnabled: true,
  declarationEnabled: true,
  downloadEnabled: true,
  topicsEnabled: true,
  collectionEnabled: true,
  mentionsEnabled: true,
  activityEnabled: true,
  musicEnabled: true,
  locationEnabled: true,
  hotspotEnabled: true,
  syncEnabled: true,
};

async function main() {
  const script = OPTIONS_JS(options);
  assert.doesNotThrow(() => new Function(`return ${script}`));
  assert.doesNotThrow(() => new Function(`return ${COVER_OPEN_JS(1)}`));
  assert.match(script, /options\.collectionEnabled/);
  assert.match(script, /options\.mentionsEnabled/);
  assert.match(script, /options\.activityEnabled/);
  assert.match(script, /options\.musicEnabled/);
  assert.match(script, /options\.locationEnabled/);
  assert.match(script, /options\.hotspotEnabled/);
  assert.match(script, /options\.syncEnabled/);

  const applied = await applyPublishOptions(options, {
    evaluate: async () => ({ ok: true, topics: ["测试"], syncTargets: ["今日头条"] }),
  });
  assert.equal(applied.ok, true);
  assert.deepEqual(applied.publishOptionsApplied.syncTargets, ["今日头条"]);

  const failed = await applyPublishOptions({ musicEnabled: true }, {
    evaluate: async () => ({ ok: false, error: "找不到音乐" }),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /找不到音乐/);

  console.log("work-publish executor checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
