import {x as reactive, ck as useStore} from "./index-1pPBwPwk.js";
import {projectLiveCards} from "./LiveDashboardModel.js?v=run-identity-v2";

export const liveDashboard = reactive({items: [], executions: [], views: [], focus: null, frames: {}, error: "", revision: 0, dismissed: new Set()});
let installed = false, inFlight = null;
const phases = new Map(), logKeys = new Set();
// 一次运行可能带多个执行账号（每个账号一张卡）：阶段/关闭/日志去重都要带账号，
// 只按 runId 会把 5 个账号的卡片当成同一个。
const cardKeyOf = (runId, accountId) => `${runId}:${accountId || ""}`;

export async function refreshLiveDashboard() {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const result = await window.ipcRenderer.invoke("get-live-dashboard-state");
      if (!result?.success || !Array.isArray(result.items) || !Array.isArray(result.executions))
        throw Error(result?.error || "无法核对实况任务状态");
      liveDashboard.items = result.items.map(item => {
        const phase = phases.get(cardKeyOf(item.runId, item.accountId));
        return !item.isSessionFinished && phase ? {...item, phase} : item;
      });
      liveDashboard.executions = result.executions;
      liveDashboard.error = "";
      if (window.__desktopShell?.viewInvoke) {
        const frames = await window.__desktopShell.viewInvoke("get-live-dashboard-frames", "[]");
        liveDashboard.frames = frames?.frames || {};
        liveDashboard.views = Array.isArray(frames?.views) ? frames.views : [];
      }
      const store = useStore();
      store.liveDashboardRunningCount = liveDashboard.items.filter(item => !item.isSessionFinished).length +
        liveDashboard.executions.length;
      // Replay only the displayed run; never append a previous run to a new one.
      for (const card of projectLiveCards(liveDashboard.items)) {
        if (!card.logs?.length) continue;
        for (const line of card.logs) {
          const key = `${card.runId}:${card.accountId}:${line.ts}:${line.message}`;
          if (logKeys.has(key)) continue;
          logKeys.add(key);
          store.addAccountLog(card.accountId, line.message, {level: line.level, ts: line.ts});
        }
      }
      liveDashboard.revision++;
    } catch (error) {
      // Keep the last state during failures; an error is not an empty task list.
      liveDashboard.error = error.message || "实况状态连接中断";
    } finally { inFlight = null; }
  })();
  return inFlight;
}

export async function focusLiveTask(payload = {}, options = {}) {
  if (!payload.accountId) return;
  liveDashboard.focus = {...payload, requestedAt: Date.now()};
  await refreshLiveDashboard();
  const store = useStore();
  // 后台任务（自动回复/监控/采集启动）只刷新状态，不再把界面强行切到实况大屏弹窗口；
  // 用户本来就在大屏时仍按原逻辑定位卡片与画面。
  if (options.navigate === false && store.activeKey !== "dashboard") return;
  store.activeKey = "dashboard";
  window.dispatchEvent(new CustomEvent("live-dashboard-focus", {detail: liveDashboard.focus}));
}

function taskAccountId(task) {
  const selected = task?.configSnapshot?.selectedAccounts || task?.selectedAccounts || [];
  const first = Array.isArray(selected) ? selected[0] : selected;
  if (typeof first === "string" || typeof first === "number") return String(first);
  return String(first?.accountId || first?.id || task?.accountId || "");
}

async function showSelfWarmupTask(task = {}) {
  const store = useStore();
  const accountId = taskAccountId(task);
  if (task.channel === "dm") {
    if (!store.canUseMessageCenter)
      return {success: false, msg: "当前授权不可使用消息聚合"};
    if (accountId) localStorage.setItem("message_center_account_id", accountId);
    localStorage.setItem("last_menu_douyin", "messages");
    store.activeKey = "messages";
    return {success: true};
  }
  if (!accountId) return {success: false, msg: "任务配置中没有可定位的账号"};
  await focusLiveTask({taskId: task.taskId || task.id || "", accountId});
  return {success: true};
}

function hideSelfWarmupTask() {
  const store = useStore();
  localStorage.setItem("last_menu_douyin", "self-warmup");
  store.activeKey = "self-warmup";
  return {success: true};
}

window.__SELF_WARMUP_TASK_WINDOW__ = {
  show: showSelfWarmupTask,
  hide: hideSelfWarmupTask,
};

export function dismissLiveTask(card) { liveDashboard.dismissed.add(cardKeyOf(card.runId, card.accountId)); }

export async function stopLiveTask(card) {
  const result = await window.ipcRenderer.invoke("stop-live-dashboard-task", {
    taskKind: card.dashboardKind, taskId: card.taskId, runId: card.runId});
  if (!result?.success) throw Error(result?.error || "停止请求未确认");
  // An acknowledged request does not mean the execution thread has stopped.
  // 停止按整次运行生效：同一次运行下所有账号卡片都要显示等待执行器确认。
  for (const item of liveDashboard.items) {
    if (item.runId === card.runId) phases.set(cardKeyOf(item.runId, item.accountId), "已请求停止，正在等待执行器确认");
  }
  if (!liveDashboard.items.some(item => item.runId === card.runId))
    phases.set(cardKeyOf(card.runId, card.accountId), "已请求停止，正在等待执行器确认");
  await refreshLiveDashboard();
  return result;
}

export function installLiveDashboard() {
  if (installed || !window.__LIVE_BRIDGE__ || !window.ipcRenderer?.on) return;
  installed = true;
  window.ipcRenderer.on("live-dashboard-focus", (_event, payload) => { void focusLiveTask(payload, {navigate: false}); });
  window.ipcRenderer.on("live-dashboard-phase", (_event, payload) => {
    if (!payload?.runId || !payload.phase) return;
    phases.set(cardKeyOf(payload.runId, payload.accountId), payload.phase);
    const item = liveDashboard.items.find(item => item.runId === payload.runId &&
      (!payload.accountId || String(item.accountId) === String(payload.accountId)));
    if (item && !item.isSessionFinished) item.phase = payload.phase;
  });
  window.ipcRenderer.on("comment-like-task-event", (_event, payload) => {
    if (payload?.mode === "live") void refreshLiveDashboard();
  });
  void refreshLiveDashboard();
  setInterval(() => { void refreshLiveDashboard(); }, 1000);
}

setTimeout(installLiveDashboard, 0);
