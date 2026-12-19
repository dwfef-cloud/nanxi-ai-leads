// Shared by the desktop UI and isolated tests. Offline runs never become cards.
export function projectLiveCards(items = [], occupied = new Set(), dismissed = new Set()) {
  const cards = new Map();
  for (const item of [...items].sort((a, b) => b.startedAt - a.startedAt)) {
    if (item.mode !== "live" || item.taskKind !== "comment_like" || !item.runId || !item.accountId) continue;
    // 一个运行可以同时带多个执行账号（评论点赞最多 30 个）：每个账号一张卡、一个实况窗口。
    // 以前只按 runId 去重，多账号运行只剩下返回列表里的第一个账号（大屏「只打开一个」）。
    const cardKey = `${item.runId}:${item.accountId}`;
    if (dismissed.has(item.runId) || dismissed.has(cardKey) ||
        occupied.has(item.runId) || occupied.has(cardKey) || cards.has(cardKey)) continue;
    const stats = item.stats || {};
    cards.set(cardKey, {...item, id: executionCardId(item), taskKind: "entity_leadgen",
      dashboardKind: "comment_like", entityLeadgenTaskId: item.taskId, sourceTypes: ["comment_like"],
      finishReason: stats.commentLikeUncertain ? "uncertain" : item.status,
      displayStats: {status: item.isSessionFinished ? "finished" : "running", action: item.phase,
        actionLevel: stats.commentLikeUncertain ? "warning" : "",
        keyword: item.target?.authorName ? "评论作者：" + item.target.authorName : "评论点赞",
        commentLikeStats: {processed: stats.commentLikeProcessed || 0, planned: stats.commentLikePlanned || 0,
          success: stats.commentLikeSuccess || 0, already: stats.commentLikeAlready || 0,
          uncertain: stats.commentLikeUncertain || 0, failed: stats.commentLikeFailed || 0}}});
  }
  return [...cards.values()];
}

export function executionCardId(run) {
  return [run.kind || run.taskKind, run.taskId, run.runId, run.accountId]
    .map(value => encodeURIComponent(String(value || ""))).join(":");
}

export function preferredDashboardLogId(cards = [], selectedId = null) {
  const selected = cards.find(card => String(card.id) === String(selectedId));
  if (selected && !selected.isSessionFinished) return selected.id;
  return cards.find(card => !card.isSessionFinished)?.id || null;
}

export function projectExecutionCards(executions = [], accounts = [], viewKeys = [], storeCards = [], views = []) {
  const byAccount = new Map((accounts || []).map(account => [String(account.id), account]));
  const previews = new Set((viewKeys || []).map(String));
  return (executions || []).filter(run =>
    ["entity", "leadgen"].includes(run.kind) && run.taskId && run.runId && run.accountId
  ).map(run => {
    const accountId = String(run.accountId);
    const account = byAccount.get(accountId);
    const storeCard = storeCards.find(card =>
      String(card.accountId || card.id) === accountId &&
      (String(card.taskId || "") === String(run.taskId) ||
       String(card.entityLeadgenTaskId || "") === String(run.leadgenTaskId || run.taskId)));
    const defaultView = `${run.kind === "leadgen" ? "douyin" : "entity"}_${accountId}`;
    const observedView = (views || []).find(view =>
      String(view.accountId) === accountId && view.runId &&
      (view.runId === run.runId || view.runId === run.taskId));
    const viewKey = observedView?.viewKey ||
      (previews.has(defaultView) ? defaultView : storeCard?.viewKey || defaultView);
    const stats = run.stats || {};
    const logs = Array.isArray(run.logs) ? run.logs : [];
    return {
      ...storeCard, id: executionCardId(run), accountId, taskId: run.taskId, runId: run.runId,
      entityLeadgenTaskId: run.kind === "entity" ? run.taskId : run.leadgenTaskId,
      taskKind: run.kind === "entity" ? "entity_leadgen" : "leadgen",
      name: account?.name || run.name || storeCard?.name || "",
      nickname: account?.nickname || run.name || storeCard?.nickname || "",
      platform: account?.platform || storeCard?.platform || "douyin",
      sourceTypes: storeCard?.sourceTypes || [], viewKey, logs, executionKind: run.kind,
      isSessionFinished: false,
      displayStats: {
        status: run.stopping ? "stopping" : "running",
        action: logs.at(-1)?.message || storeCard?.displayStats?.action || "运行中",
        actionLevel: logs.at(-1)?.level || "normal",
        videos: Number(stats.videos || 0),
        entityStats: {collected: Number(stats.leads || 0), duplicates: Number(stats.duplicated || 0),
          comment: Number(stats.comments || 0), video: Number(stats.videos || 0)},
      },
    };
  });
}

export function liveStatusText(card) {
  if (card.stats?.commentLikeUncertain) return "结果待核验";
  if (card.status === "completed" && card.stats?.commentLikeNotFound) return "未找到评论";
  if (card.status === "completed" && card.stats?.commentLikeSkipped) return "未执行";
  return {running: "执行中", stopping: "停止中", stopped: "已停止", completed: "已完成",
    failed: "执行失败", interrupted: "运行中断"}[card.status] || "准备执行";
}
