/* Keep the current task and its timing visible below the scrollable task log. */
import { localizeLeadgenLog } from "./assets/LeadgenLogText.js";

(function () {
  var tasks = new Map();
  var rendered = new WeakMap();
  var ticker = null;
  var sequence = 0;
  var style = document.createElement("style");
  style.textContent = [
    ".task-countdown-status{display:flex;align-items:center;gap:12px;min-height:52px;min-width:0;padding:7px 12px;border-top:1px solid var(--overlay-05,#263441);background:var(--card-30,#17212b);color:var(--text-secondary,#cbd5e1);box-shadow:0 -5px 14px #0003;box-sizing:border-box}",
    ".task-countdown-status[data-active=false]{display:none}",
    ".zoom-terminal-sidebar>.task-countdown-status{flex:0 0 auto}",
    ".zoom-terminal-sidebar>.sidebar-body{min-height:0}",
    ".task-log-list+.task-countdown-status{flex:0 0 auto;margin-top:0;border:1px solid var(--overlay-05,#263441);border-top:0;border-radius:0 0 6px 6px}",
    ".task-countdown-pulse{width:6px;height:6px;flex:0 0 auto;border-radius:50%;background:var(--text-muted,#64748b);box-shadow:none}",
    ".task-countdown-status[data-running=true] .task-countdown-pulse{background:#48c8f2;box-shadow:0 0 8px #48c8f2aa}",
    ".task-countdown-status[data-tone=attention] .task-countdown-pulse{background:#d99728;box-shadow:none}",
    ".task-countdown-status[data-tone=done] .task-countdown-pulse{background:#31936b;box-shadow:none}",
    ".task-countdown-status[data-tone=stopped] .task-countdown-pulse{background:#8995a1;box-shadow:none}",
    ".task-countdown-next{min-width:0;flex:1;overflow:visible;text-overflow:clip;white-space:normal;overflow-wrap:anywhere;color:var(--text-secondary,#cbd5e1);font:11px/1.4 'Segoe UI','Microsoft YaHei',sans-serif}",
    ".task-countdown-times{display:flex;flex:0 0 auto;flex-direction:column;align-items:flex-end;gap:3px;min-width:178px;text-align:right}",
    ".task-countdown-time-row{display:flex;align-items:baseline;justify-content:flex-end;gap:8px;white-space:nowrap}",
    ".task-countdown-time-label{color:var(--text-secondary,#cbd5e1);font:10px/1.2 'Segoe UI','Microsoft YaHei',sans-serif}",
    ".task-countdown-total{color:var(--text-secondary,#cbd5e1);font:500 13px/1.15 Consolas,monospace;font-variant-numeric:tabular-nums}",
    ".task-countdown-phase{color:var(--text-secondary,#cbd5e1);font:500 12px/1.15 Consolas,monospace;font-variant-numeric:tabular-nums}",
    "@media (max-width:480px){.task-countdown-status{gap:8px;padding-inline:9px}.task-countdown-next{font-size:10px}.task-countdown-times{min-width:145px}.task-countdown-time-row{gap:5px}.task-countdown-time-label{font-size:9px}}",
  ].join("");
  document.head.appendChild(style);

  function describe(action, paused) {
    var next = String(action || "继续执行");
    var current = "等待中";
    if (next === "当前视频停留结束后浏览评论区") {
      current = "正在浏览视频";
      next = "读取评论";
    } else if (next === "执行下一项互动操作") {
      current = "互动间隔等待";
      next = "执行下一项互动";
    } else if (next === "视频预览结束后判断是否继续浏览") {
      current = "正在预览视频";
      next = "判断是否继续浏览";
    } else if (next === "继续浏览下一条视频并读取评论") {
      current = "浏览等待";
      next = "浏览下一条视频";
    } else if (next === "快速滑过当前视频并继续浏览") {
      current = "短暂停留";
      next = "浏览下一条视频";
    } else if (next === "继续浏览当前视频") {
      current = "正在浏览视频";
      next = "继续当前视频";
    } else if (next === "继续当前浏览流程") {
      next = "继续浏览流程";
    }
    return (paused ? "已暂停" : current) + " · 下一步：" + next;
  }

  function asTimestamp(value, fallback) {
    var timestamp = Number(value);
    return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : fallback;
  }

  function getTask(id, startedAt) {
    var task = tasks.get(id);
    if (!task) {
      task = {
        id: id,
        startedAt: asTimestamp(startedAt, Date.now()),
        countdownUpdatedAt: 0,
        phaseStartedAt: asTimestamp(startedAt, Date.now()),
        phaseText: "任务已启动",
        phaseLabel: "本阶段已耗时",
        countdown: null,
        pausedAt: 0,
        endedAt: 0,
        terminal: "",
        tone: "active",
        order: ++sequence,
      };
      tasks.set(id, task);
    } else if (startedAt && (!task.startedAt || Number(startedAt) < task.startedAt)) {
      task.startedAt = Number(startedAt);
    }
    return task;
  }

  function formatDuration(milliseconds, alwaysHours) {
    var elapsed = Math.max(0, Math.floor(milliseconds / 1000));
    var hours = Math.floor(elapsed / 3600);
    var minutes = Math.floor((elapsed % 3600) / 60);
    var seconds = elapsed % 60;
    if (alwaysHours || hours > 0)
      return [hours, minutes, seconds].map(function (value) { return String(value).padStart(2, "0"); }).join(":");
    return [minutes, seconds].map(function (value) { return String(value).padStart(2, "0"); }).join(":");
  }

  function formatClock(timestamp) {
    var date = new Date(timestamp);
    return [date.getHours(), date.getMinutes(), date.getSeconds()].map(function (value) {
      return String(value).padStart(2, "0");
    }).join(":");
  }

  function handleEvent(detail) {
    if (!detail || !["entity-leadgen-task-event", "automation-data"].includes(detail.channel)) return;
    var envelope = detail.payload || {};
    var payload = detail.channel === "automation-data" ? Object.assign({}, envelope.payload || {}, {
      type: envelope.type, taskId: envelope.taskId, ts: envelope.ts,
    }) : envelope;
    var type = payload.type;
    var id = String(payload.runTaskId || payload.taskId || "");
    if (!id) return;

    var now = Date.now();
    var task = tasks.get(id);
    if (detail.channel === "automation-data" && type === "countdown" && !payload.startedAt) return;
    if (type !== "started" && !task && type !== "countdown") return;
    if (type === "started") {
      var startedAt = asTimestamp(payload.startedAt, asTimestamp(payload.ts, now));
      task = getTask(id, startedAt);
      task.startedAt = startedAt;
      task.phaseStartedAt = startedAt;
      task.phaseText = "任务已启动";
      task.phaseLabel = "本阶段已耗时";
      task.countdown = null;
      task.countdownUpdatedAt = 0;
      task.pausedAt = 0;
      task.endedAt = 0;
      task.terminal = "";
      task.tone = "active";
      task.order = ++sequence;
    } else if (type === "countdown") {
      task = getTask(id, payload.startedAt);
      if (task.terminal) return;
      var eventAt = asTimestamp(payload.ts, now);
      if (eventAt < task.countdownUpdatedAt) return;
      task.countdownUpdatedAt = eventAt;
      if (payload.active) {
        var remaining = Math.max(0, Number(payload.remainingSeconds) || 0);
        task.countdown = { remaining: remaining, deadline: eventAt + remaining * 1000 };
        task.phaseText = describe(payload.action, !!payload.paused);
        if (payload.paused) {
          task.pausedAt = task.pausedAt || now;
          task.phaseLabel = "已暂停时长";
          task.phaseStartedAt = task.pausedAt;
          task.tone = "attention";
        } else {
          task.pausedAt = 0;
          task.phaseLabel = "剩余倒计时";
          task.tone = "active";
        }
      } else {
        task.countdown = null;
        task.pausedAt = 0;
        task.phaseText = "正在继续任务流程";
        task.phaseLabel = "本阶段已耗时";
        task.phaseStartedAt = now;
        task.tone = "active";
      }
    } else if (type === "paused") {
      task = getTask(id, payload.startedAt);
      if (task.terminal) return;
      task.pausedAt = now;
      task.phaseStartedAt = now;
      task.phaseLabel = "已暂停时长";
      task.phaseText = "任务已暂停 · 进度已保留";
      task.tone = "attention";
    } else if (type === "resumed") {
      task = getTask(id, payload.startedAt);
      if (task.terminal) return;
      task.pausedAt = 0;
      task.countdown = null;
      task.phaseStartedAt = now;
      task.phaseLabel = "本阶段已耗时";
      task.phaseText = "任务已恢复 · 正在继续";
      task.tone = "active";
    } else if (type === "finished") {
      task = getTask(id, payload.startedAt);
      task.endedAt = asTimestamp(payload.endedAt, asTimestamp(payload.ts, now));
      task.terminal = String(payload.status || "completed");
      task.countdown = null;
      task.pausedAt = 0;
      task.phaseLabel = task.terminal === "stopped" ? "停止时间" : "完成时间";
      task.phaseText = task.terminal === "stopped" ? "用户已停止任务" : "任务已完成";
      task.tone = task.terminal === "stopped" ? "stopped" : "done";
    } else if (type === "current-action") {
      task = getTask(id, payload.startedAt);
      if (task.terminal) return;
      var action = String(payload.action || "").trim();
      if (action && action !== task.phaseText) {
        task.phaseText = action;
        task.phaseStartedAt = now;
        task.phaseLabel = "本阶段已耗时";
        task.countdown = null;
        task.pausedAt = 0;
        task.tone = "active";
      }
    } else if (type === "trace-log" || type === "log") {
      task = getTask(id, payload.startedAt);
      if (task.terminal) return;
      var message = String(payload.message || "").trim();
      if (message && task.phaseText === "任务已启动") task.phaseText = message;
    } else return;

    task.order = ++sequence;
    syncTicker();
    render();
  }

  function createStatus(container) {
    var status = document.createElement("div");
    status.className = "task-countdown-status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "off");
    var pulse = document.createElement("span");
    pulse.className = "task-countdown-pulse";
    pulse.setAttribute("aria-hidden", "true");
    var label = document.createElement("span");
    label.className = "task-countdown-next";
    label.setAttribute("aria-live", "polite");
    var times = document.createElement("div");
    times.className = "task-countdown-times";
    var totalRow = document.createElement("div");
    totalRow.className = "task-countdown-time-row";
    var totalLabel = document.createElement("span");
    totalLabel.className = "task-countdown-time-label";
    totalLabel.textContent = "任务总时长";
    var total = document.createElement("strong");
    total.className = "task-countdown-total";
    var phaseRow = document.createElement("div");
    phaseRow.className = "task-countdown-time-row";
    var phaseLabel = document.createElement("span");
    phaseLabel.className = "task-countdown-time-label";
    var phase = document.createElement("strong");
    phase.className = "task-countdown-phase";
    totalRow.appendChild(totalLabel);
    totalRow.appendChild(total);
    phaseRow.appendChild(phaseLabel);
    phaseRow.appendChild(phase);
    times.appendChild(totalRow);
    times.appendChild(phaseRow);
    status.appendChild(pulse);
    status.appendChild(label);
    status.appendChild(times);
    if (container.classList.contains("sidebar-body")) container.parentElement.appendChild(status);
    else container.insertAdjacentElement("afterend", status);
    return { status: status, label: label, total: total, phaseLabel: phaseLabel, phase: phase };
  }

  function latestTask() {
    var latest = null;
    tasks.forEach(function (task) {
      if (!latest || task.order > latest.order) latest = task;
    });
    return latest;
  }

  function hasRunningTask() {
    var running = false;
    tasks.forEach(function (task) { if (!task.terminal) running = true; });
    return running;
  }

  function syncTicker() {
    if (hasRunningTask() && !ticker) ticker = window.setInterval(render, 250);
    else if (!hasRunningTask() && ticker) {
      window.clearInterval(ticker);
      ticker = null;
    }
  }

  function render() {
    document.querySelectorAll(".task-log-list, .sidebar-body").forEach(function (container) {
      var view = rendered.get(container);
      if (!view || !view.status.isConnected) {
        view = createStatus(container);
        rendered.set(container, view);
      }
      var selectedTaskId = String(container.dataset && container.dataset.countdownTaskId || "");
      var task = selectedTaskId ? tasks.get(selectedTaskId) : latestTask();
      if (!task) {
        view.status.dataset.active = "false";
        view.status.dataset.running = "false";
        return;
      }
      var now = Date.now();
      view.status.dataset.active = "true";
      view.status.dataset.running = task.terminal ? "false" : "true";
      view.status.dataset.tone = task.tone;
      var phaseText = localizeLeadgenLog(task.phaseText);
      view.label.textContent = phaseText;
      view.label.title = phaseText;
      var end = task.terminal ? task.endedAt : now;
      view.total.textContent = formatDuration(end - task.startedAt, true);
      var phaseValue;
      if (task.terminal) {
        phaseValue = formatClock(task.endedAt);
      } else if (task.phaseLabel === "剩余倒计时" && task.countdown) {
        var remaining = Math.max(0, Math.ceil((task.countdown.deadline - now) / 1000));
        phaseValue = remaining + " 秒";
      } else {
        var phaseStart = task.phaseLabel === "已暂停时长" ? task.pausedAt : task.phaseStartedAt;
        phaseValue = formatDuration(now - phaseStart, false);
      }
      view.phaseLabel.textContent = task.phaseLabel;
      view.phase.textContent = phaseValue;
    });
  }

  window.addEventListener("desktop-bridge-event", function (event) {
    handleEvent(event && event.detail);
  });
  new MutationObserver(render).observe(document.documentElement, { childList: true, subtree: true });
})();
