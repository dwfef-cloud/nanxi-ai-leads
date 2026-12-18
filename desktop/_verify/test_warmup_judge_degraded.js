/**
 * 养号研判服务不可用的「无研判兜底」契约（2026-12-19）。
 *
 * 背景：模型账户欠费 → 研判请求 GenerationError → 后端返回 matched=null；
 * 旧逻辑把每条视频都当「人设不匹配」跳过，账号 0 浏览空转。
 * 修复：后端用 serviceUnavailable 标记「服务不可用」；壳侧继续浏览视频但
 * 不点赞/收藏/转发（没确认人设就不冒险互动），并把真实原因写诊断日志。
 *
 * 这是注入脚本，依赖 DOM/Pinia，难以整段单测；这里对源码做静态契约断言，
 * 防止以后重建或误改把兜底逻辑改回去。
 */
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.resolve(__dirname, "../douyin_agent.js"), "utf8");

test("宿主侧：研判服务不可用时透传 degraded 并记一次日志", () => {
  assert.match(source, /verdict\s*&&\s*verdict\.serviceUnavailable/,
    "应读取后端 serviceUnavailable 标记");
  assert.match(source, /judgeSvcLogged/, "诊断日志只记一次的开关应存在");
  assert.match(source, /研判服务不可用：/, "应把真实原因写入诊断日志");
  assert.match(source, /req\.degraded\s*=/, "应把 degraded 标记写回页面 judge 对象");
});

test("页面侧：degraded 时不计入研判不可用、不筛掉视频", () => {
  assert.match(source, /judgeDegraded\s*=\s*judge\.degraded\s*===\s*true/,
    "页面应读取 judge.degraded");
  assert.match(source, /typeof judge\.matched !== 'boolean' && !judgeDegraded/,
    "degraded 不应计入 judgeUnavailable（不是模型判不匹配）");
  assert.match(source, /if \(judgeDegraded\) matched = true/,
    "degraded 应放行浏览，不跳过视频");
});

test("页面侧：degraded 时只浏览不互动", () => {
  assert.match(source, /const canInteract = !judgeDegraded/,
    "degraded 应关闭互动开关");
  assert.match(source, /const like = canInteract &&/,
    "点赞应受 canInteract 约束");
  assert.match(source, /const collect = canInteract &&/,
    "收藏应受 canInteract 约束");
  assert.match(source, /const copy = canInteract &&/,
    "转发应受 canInteract 约束");
  assert.match(source, /judge-unavailable/,
    "互动记录应标明因研判不可用而未互动");
});

test("每屏重置 degraded 标志，避免跨屏串味", () => {
  const loopStart = source.indexOf("for (let i = 1; i <= scrolls; i++)");
  const resetIdx = source.indexOf("let judgeDegraded = false;", loopStart);
  assert.ok(loopStart >= 0, "应找到养号主循环");
  assert.ok(resetIdx > loopStart && resetIdx - loopStart < 400,
    "judgeDegraded 应在每屏循环开头重置");
});
