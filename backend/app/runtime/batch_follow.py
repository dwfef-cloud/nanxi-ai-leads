"""线索库 · 批量跟进：任务、运行记录、领取规则。

为什么单独一层
--------------
批量跟进的页面（配置弹窗、任务列表、运行历史、日志、结果、用户跟进历史）
全都已经画好了，缺的是后面这套数据。这里只做**本地真实数据**：

- 任务：保存 / 编辑 / 删除 / 停用，按 schedule 计算 `nextRunAt`
- 运行记录：每次执行的 run（当前/总数/成功/失败/跳过）
- 明细：每条线索每个动作的结果与失败原因
- 日志：按时间线与账号的行日志
- 领取规则：8 类跳过原因，命中即跳过，并把原因记进 run 的统计

**执行边界（不假成功）**：真正点「开始执行」要往抖音发关注 / 私信 / 分享，
需要桌面端逐动作授权（`app/execution/live_leadgen.perform` 的 scope 签名）与
壳侧扩展桥。没有授权时 `start_batch` 直接拒绝启动并说明原因，绝不创建一个
「运行中」但什么都没发的假 run。
"""
from __future__ import annotations

import json
import shutil
import sqlite3
import time
import uuid
from pathlib import Path
from typing import Any, Iterable, Mapping

# 领取规则的跳过原因（页面「领取规则」文案对应的 8 类）
SKIP_REASONS: dict[str, str] = {
    "touched": "已触达（跟进历史里已有动作记录）",
    "duplicate": "本轮重复（同一次执行里已领取过）",
    "processing": "正在处理（另一任务正在跟进该用户）",
    "recent_failed": "最近已尝试且失败（未到重试窗口）",
    "missing_identity": "缺少用户标识（无抖音号/主页链接）",
    "low_intent": "低意向（按筛选条件排除）",
    "removed": "线索已删除或隐藏",
    "unavailable": "账号不可用（已登录态失效）",
}

_RUN_STATUS = {"queued", "preparing", "running", "draining", "retrying",
               "blocked", "disabled", "stopped", "completed", "empty", "interrupted"}

# 定时任务开启「自动重启」后：异常中断（桌面壳断开 / 线程异常 / 服务重启等）且未到
# 每日结束时间，延迟一段时间重新领取剩余线索继续执行；同一执行时段内最多重启次数。
AUTO_RESTART_DELAY_MS = 60_000
AUTO_RESTART_MAX_PER_WINDOW = 20

_DDL = """
CREATE TABLE IF NOT EXISTS batch_follow_tasks (
    id TEXT PRIMARY KEY,
    name TEXT,
    schedule TEXT,
    filters TEXT,
    max_leads INTEGER,
    quantity_mode TEXT,
    account_success_limits TEXT,
    config TEXT,
    enabled INTEGER DEFAULT 1,
    created_ms INTEGER,
    updated_ms INTEGER,
    last_ended_ms INTEGER,
    next_run_ms INTEGER,
    last_status TEXT,
    last_run_id TEXT,
    last_selection TEXT,
    last_progress TEXT
);
CREATE TABLE IF NOT EXISTS batch_follow_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT,
    task_name TEXT,
    kind TEXT,
    status TEXT,
    started_ms INTEGER,
    ended_ms INTEGER,
    total INTEGER DEFAULT 0,
    current INTEGER DEFAULT 0,
    success INTEGER DEFAULT 0,
    failed INTEGER DEFAULT 0,
    skipped INTEGER DEFAULT 0,
    account_ids TEXT,
    selection TEXT,
    progress TEXT,
    logs_cleared INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS batch_follow_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT,
    lead_id TEXT,
    nickname TEXT,
    account_id TEXT,
    action TEXT,
    status TEXT,
    reason TEXT,
    created_ms INTEGER
);
CREATE TABLE IF NOT EXISTS batch_follow_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT,
    ts_ms INTEGER,
    level TEXT,
    account TEXT,
    message TEXT
);
CREATE TABLE IF NOT EXISTS batch_follow_claims (
    lead_id TEXT,
    run_id TEXT,
    account_id TEXT,
    created_ms INTEGER,
    PRIMARY KEY (lead_id, run_id)
);
CREATE INDEX IF NOT EXISTS idx_bf_runs_task ON batch_follow_runs(task_id, started_ms);
CREATE INDEX IF NOT EXISTS idx_bf_items_run ON batch_follow_items(run_id, created_ms);
CREATE INDEX IF NOT EXISTS idx_bf_items_lead ON batch_follow_items(lead_id, created_ms);
CREATE INDEX IF NOT EXISTS idx_bf_logs_run ON batch_follow_logs(run_id, ts_ms);
"""


def _now_ms() -> int:
    return int(time.time() * 1000)


def _connect(db_path) -> sqlite3.Connection:
    con = sqlite3.connect(str(db_path), timeout=15)
    con.row_factory = sqlite3.Row
    return con


def ensure_tables(db_path) -> None:
    with _connect(db_path) as con:
        con.executescript(_DDL)


def _json(raw: Any, default: Any) -> Any:
    if isinstance(raw, (dict, list)):
        return raw
    try:
        value = json.loads(raw or "")
        return value if isinstance(value, type(default)) else default
    except (TypeError, ValueError):
        return default


# --------------------------------------------------------------------- 任务
def _task_public(row: Mapping, last_run: Mapping | None, logs: list[dict]) -> dict:
    schedule = _json(row["schedule"], {})
    config = _json(row["config"], {})
    progress = _json(row["last_progress"], {}) if "last_progress" in row.keys() else {}
    item = {
        "id": row["id"],
        "name": row["name"] or "",
        "schedule": {
            "type": schedule.get("type") or "once",
            "startHm": schedule.get("startHm") or "",
            "endHm": schedule.get("endHm") or "",
            "intervalHours": schedule.get("intervalHours") or 0,
            "intervalMinutes": schedule.get("intervalMinutes") or 0,
            "runAt": schedule.get("runAt") or "",
            "firstRunAt": schedule.get("firstRunAt") or "",
            "firstRunMode": schedule.get("firstRunMode") or "immediate",
            "enabled": bool(schedule.get("enabled", row["enabled"])),
        },
        "filters": _json(row["filters"], {}),
        "maxLeads": int(row["max_leads"] or 0),
        "quantityMode": row["quantity_mode"] or "total",
        "accountSuccessLimits": _json(row["account_success_limits"], {}),
        "config": config,
        "enabled": bool(row["enabled"]),
        "status": row["last_status"] or ("scheduled" if row["enabled"] else "disabled"),
        "nextRunAt": row["next_run_ms"] or 0,
        "lastEndedAt": row["last_ended_ms"] or 0,
        "lastSelection": _json(row["last_selection"], {}) if "last_selection" in row.keys() else {},
        "lastProgress": progress,
        "activeOccurrence": None,
        "logs": logs,
        "createdAt": row["created_ms"] or 0,
        "updatedAt": row["updated_ms"] or 0,
    }
    if last_run:
        item["lastRun"] = {
            "id": last_run["id"], "status": last_run["status"],
            "startedAt": last_run["started_ms"] or 0,
            "endedAt": last_run["ended_ms"] or 0,
            "total": last_run["total"] or 0, "current": last_run["current"] or 0,
            "success": last_run["success"] or 0,
            "failed": last_run["failed"] or 0, "skipped": last_run["skipped"] or 0,
        }
        if not item["lastProgress"]:
            item["lastProgress"] = {
                "total": last_run["total"] or 0, "current": last_run["current"] or 0,
                "success": last_run["success"] or 0, "failed": last_run["failed"] or 0,
            }
    return item


def tasks(db_path) -> dict:
    ensure_tables(db_path)
    with _connect(db_path) as con:
        rows = con.execute("SELECT * FROM batch_follow_tasks ORDER BY updated_ms DESC").fetchall()
        items = []
        for row in rows:
            last = con.execute(
                "SELECT * FROM batch_follow_runs WHERE task_id=? ORDER BY started_ms DESC LIMIT 1",
                (row["id"],),
            ).fetchone()
            logs = [
                {"id": r["id"], "ts": r["ts_ms"], "level": r["level"] or "normal",
                 "account": r["account"] or "", "message": r["message"] or ""}
                for r in con.execute(
                    "SELECT * FROM batch_follow_logs WHERE run_id IN "
                    "(SELECT id FROM batch_follow_runs WHERE task_id=?) "
                    "ORDER BY ts_ms DESC LIMIT 50", (row["id"],)).fetchall()
            ]
            items.append(_task_public(row, last, logs))
    return {"success": True, "items": items, "total": len(items)}


def _next_run_ms(schedule: Mapping) -> int:
    """按 schedule 推下一次执行时间（0 = 无定时）。"""
    kind = str(schedule.get("type") or "once")
    if kind == "once":
        raw = str(schedule.get("runAt") or "")
        return _parse_ms(raw)
    if kind == "daily":
        # 每天固定时段：下一次起点取今天的 startHm，已过则明天
        start_hm = str(schedule.get("startHm") or "")
        if not start_hm:
            return 0
        now = time.localtime()
        hh, _, mm = start_hm.partition(":")
        target = time.mktime((now.tm_year, now.tm_mon, now.tm_mday,
                              int(hh or 0), int(mm or 0), 0, 0, 0, -1))
        if target * 1000 <= _now_ms():
            target += 86400
        return int(target * 1000)
    if kind == "after_finish":
        hours = int(schedule.get("intervalHours") or 0)
        minutes = int(schedule.get("intervalMinutes") or 0)
        delta = max(0, hours * 60 + minutes) * 60_000
        base = _parse_ms(str(schedule.get("firstRunAt") or "")) or _now_ms()
        return base + delta
    return 0


def _parse_ms(raw: str) -> int:
    raw = str(raw or "").strip()
    if not raw:
        return 0
    if raw.isdigit():
        return int(raw)
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M"):
        try:
            return int(time.mktime(time.strptime(raw, fmt)) * 1000)
        except ValueError:
            continue
    return 0


def _hm_minutes(raw: Any) -> int | None:
    text = str(raw or "").strip()
    if not text:
        return None
    hh, _, mm = text.partition(":")
    try:
        hour, minute = int(hh), int(mm or 0)
    except ValueError:
        return None
    if not (0 <= hour <= 23 and 0 <= minute <= 59):
        return None
    return hour * 60 + minute


def daily_end_ms(schedule: Mapping, now_ms: int | None = None) -> int:
    """daily 任务当前时段的结束时间戳（毫秒）；跨天时段（startHm > endHm）也能算。"""
    end = _hm_minutes(schedule.get("endHm"))
    if end is None:
        return 0
    start = _hm_minutes(schedule.get("startHm"))
    now_ms = int(now_ms if now_ms is not None else _now_ms())
    lt = time.localtime(now_ms / 1000.0)
    now_min = lt.tm_hour * 60 + lt.tm_min
    day_offset = 1 if start is not None and start > end and now_min >= start else 0
    target = time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday + day_offset,
                          end // 60, end % 60, 0, 0, 0, -1))
    return int(target * 1000)


def _daily_window_start_ms(schedule: Mapping, now_ms: int) -> int:
    """daily 时段开始时间戳（毫秒），用于统计同一时段内的自动重启次数。"""
    end = daily_end_ms(schedule, now_ms)
    if not end:
        return 0
    start_min = _hm_minutes(schedule.get("startHm"))
    end_min = _hm_minutes(schedule.get("endHm"))
    if start_min is None or end_min is None:
        return 0
    duration = (end_min - start_min) % (24 * 60)
    if duration <= 0:
        duration = 24 * 60
    return end - duration * 60_000


def _auto_restart_delay_ms(schedule: Mapping, run_status: str, *,
                           manual_stop: bool, interrupted: bool,
                           unfinished: bool, ended_ms: int) -> int:
    """返回自动重启的 next_run_ms；不满足条件返回 0。

    仅 daily 定时任务、未到结束时间、非人工停止、异常中断且有未处理线索时重启。
    """
    if manual_stop or not unfinished:
        return 0
    if not (interrupted or run_status == "stopped"):
        return 0
    end_ms = daily_end_ms(schedule, ended_ms)
    if not end_ms or ended_ms >= end_ms:
        return 0
    retry_ms = int(ended_ms) + AUTO_RESTART_DELAY_MS
    return retry_ms if retry_ms < end_ms else 0


def _auto_restart_next_ms(con: sqlite3.Connection, task_row: Mapping, run_id: str,
                          ended_ms: int, run_status: str, *,
                          manual_stop: bool = False, interrupted: bool = False) -> int:
    if manual_stop or not bool(task_row["enabled"]):
        return 0
    schedule = _json(task_row["schedule"], {})
    if str(schedule.get("type") or "") != "daily":
        return 0
    cfg = _json(task_row["config"], {})
    if cfg.get("autoRestart") is not True:
        return 0
    run = con.execute(
        "SELECT total,current,status FROM batch_follow_runs WHERE id=?", (run_id,)).fetchone()
    if not run:
        return 0
    total = int(run["total"] or 0)
    current = int(run["current"] or 0)
    status = str(run["status"] or run_status or "")
    retry_ms = _auto_restart_delay_ms(
        schedule, status, manual_stop=manual_stop, interrupted=interrupted,
        unfinished=current < total, ended_ms=ended_ms)
    if not retry_ms:
        return 0
    win_start = _daily_window_start_ms(schedule, ended_ms)
    if win_start:
        count = con.execute(
            "SELECT COUNT(*) FROM batch_follow_runs WHERE task_id=? AND started_ms>=?",
            (task_row["id"], win_start)).fetchone()[0]
        if int(count or 0) >= AUTO_RESTART_MAX_PER_WINDOW:
            return 0
    return retry_ms


def recover_interrupted_tasks(db_path, now_ms: int | None = None) -> int:
    """服务重启/进程退出后恢复任务：执行中的任务 next_run_ms 为 0，这里补排。

    开启 autoRestart 的 daily 任务：未到结束时间且仍有未处理线索 → 60 秒后自动重启；
    其他情况（关闭自动重启、已到结束时间、无剩余线索）→ 按正常计划排下一轮，
    避免任务永久卡在「运行中」。
    """
    now = int(now_ms if now_ms is not None else _now_ms())
    ensure_tables(db_path)
    from app.runtime import batch_runner

    with _connect(db_path) as con:
        rows = con.execute(
            "SELECT * FROM batch_follow_tasks WHERE enabled=1 AND next_run_ms=0 "
            "AND last_run_id IS NOT NULL AND last_run_id<>'' "
            "AND last_status IN ('running','stopping')").fetchall()
    changed = 0
    for row in rows:
        run_id = str(row["last_run_id"] or "")
        if not run_id or batch_runner.is_running(run_id):
            continue
        with _connect(db_path) as con:
            run = con.execute(
                "SELECT status,ended_ms FROM batch_follow_runs WHERE id=?", (run_id,)).fetchone()
        if not run:
            continue
        run_status = str(run["status"] or "")
        if run_status in ("running", "queued", "preparing", "draining", "retrying",
                          "paused", "pending"):
            batch_runner.mark_stale_stopped(db_path, run_id)
            run_status = "stopped"
        ended_ms = int(run["ended_ms"] or now)
        with _connect(db_path) as con:
            retry_ms = _auto_restart_next_ms(
                con, row, run_id, ended_ms, run_status, manual_stop=False, interrupted=True)
            schedule = _json(row["schedule"], {})
            if retry_ms:
                con.execute(
                    "UPDATE batch_follow_tasks SET next_run_ms=?,last_status=?,updated_ms=? WHERE id=?",
                    (retry_ms, "retrying", now, row["id"]))
                con.execute(
                    "INSERT INTO batch_follow_logs(run_id,ts_ms,level,account,message) VALUES(?,?,?,?,?)",
                    (run_id, now, "warning", "",
                     f"检测到上次执行异常中断（服务重启等），未到每日结束时间；"
                     f"将在 {int(round((retry_ms - ended_ms) / 1000))} 秒后自动重启剩余线索"))
            else:
                next_ms = _schedule_next_ms(schedule, now_ms=now, ended_ms=now)
                con.execute(
                    "UPDATE batch_follow_tasks SET next_run_ms=?,last_status=?,updated_ms=? WHERE id=?",
                    (next_ms, "scheduled" if next_ms else "completed", now, row["id"]))
            changed += 1
    return changed


def _reschedule_task_after_manual_stop(db_path, run_ids: Iterable[str]) -> None:
    """人工停止后取消自动重启，把任务排到正常下一轮。"""
    ids = [str(x) for x in run_ids if str(x or "").strip()]
    if not ids:
        return
    now = _now_ms()
    with _connect(db_path) as con:
        for run_id in ids:
            run = con.execute("SELECT task_id FROM batch_follow_runs WHERE id=?", (run_id,)).fetchone()
            if not run or not run["task_id"]:
                continue
            task = con.execute(
                "SELECT * FROM batch_follow_tasks WHERE id=?", (run["task_id"],)).fetchone()
            if not task:
                continue
            schedule = _json(task["schedule"], {})
            next_ms = _schedule_next_ms(schedule, now_ms=now, ended_ms=now) if task["enabled"] else 0
            con.execute(
                "UPDATE batch_follow_tasks SET next_run_ms=?,last_status=?,updated_ms=? WHERE id=?",
                (next_ms, "stopped" if task["enabled"] else "disabled", now, task["id"]))


def save_task(db_path, payload: Any) -> dict:
    """保存定时任务。id 存在即更新，否则新建。"""
    data = payload if isinstance(payload, Mapping) else {}
    name = str(data.get("name") or "").strip()
    if not name:
        return {"success": False, "error": "请填写任务名称"}
    schedule = data.get("schedule") if isinstance(data.get("schedule"), Mapping) else {}
    config = data.get("config") if isinstance(data.get("config"), Mapping) else {}
    accounts = config.get("batchAccountIds") or []
    if not isinstance(accounts, list) or not accounts:
        return {"success": False, "error": "请至少选择一个执行账号"}

    ensure_tables(db_path)
    task_id = str(data.get("id") or "").strip() or f"bf_{uuid.uuid4().hex[:12]}"
    now = _now_ms()
    enabled = bool(schedule.get("enabled", 1))
    next_ms = _next_run_ms(schedule) if enabled else 0
    with _connect(db_path) as con:
        exists = con.execute("SELECT 1 FROM batch_follow_tasks WHERE id=?", (task_id,)).fetchone()
        common = (
            name, json.dumps(schedule, ensure_ascii=False),
            json.dumps(data.get("filters") or {}, ensure_ascii=False),
            int(data.get("maxLeads") or 0), str(data.get("quantityMode") or "total"),
            json.dumps(data.get("accountSuccessLimits") or {}, ensure_ascii=False),
            json.dumps(config, ensure_ascii=False), 1 if enabled else 0,
        )
        if exists:
            con.execute(
                "UPDATE batch_follow_tasks SET name=?,schedule=?,filters=?,max_leads=?,"
                "quantity_mode=?,account_success_limits=?,config=?,enabled=?,updated_ms=?,"
                "next_run_ms=? WHERE id=?",
                common + (now, next_ms, task_id),
            )
        else:
            con.execute(
                "INSERT INTO batch_follow_tasks(id,name,schedule,filters,max_leads,quantity_mode,"
                "account_success_limits,config,enabled,created_ms,updated_ms,next_run_ms,last_status) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (task_id,) + common + (now, now, next_ms,
                                       "scheduled" if enabled else "disabled"),
            )
    return {"success": True, "id": task_id, "nextRunAt": next_ms}


def _schedule_next_ms(schedule: Mapping, *, now_ms: int, ended_ms: int | None = None) -> int:
    kind = str(schedule.get("type") or "once")
    if kind == "once":
        return 0
    if kind == "daily":
        return _next_run_ms(schedule)
    if kind == "after_finish":
        hours = int(schedule.get("intervalHours") or 0)
        minutes = int(schedule.get("intervalMinutes") or 0)
        delta = max(0, hours * 60 + minutes) * 60_000
        if delta <= 0:
            return 0
        return int(ended_ms if ended_ms is not None else now_ms) + delta
    return 0


def active_run_id(db_path, task_id: str) -> str:
    """该任务当前是否已有执行中的 run（用于定时触发/手动开始去重）。"""
    if not task_id:
        return ""
    ensure_tables(db_path)
    with _connect(db_path) as con:
        row = con.execute(
            "SELECT id FROM batch_follow_runs WHERE task_id=? AND status IN "
            "('running','paused','pending','preparing','queued','draining','retrying') "
            "ORDER BY started_ms DESC LIMIT 1", (task_id,)).fetchone()
    return str(row["id"]) if row else ""


def _advance_task_after_attempt(db_path, task_id: str, now_ms: int, retry_ms: int = 0) -> None:
    """定时触发失败/无新线索时推进 next_run_ms，避免同一轮次反复触发。"""
    with _connect(db_path) as con:
        row = con.execute("SELECT * FROM batch_follow_tasks WHERE id=?", (task_id,)).fetchone()
        if not row:
            return
        enabled = bool(row["enabled"])
        schedule = _json(row["schedule"], {})
        typ = str(schedule.get("type") or "once")
        if not enabled:
            next_ms, last_status = 0, "disabled"
        elif retry_ms:
            next_ms, last_status = now_ms + int(retry_ms), "scheduled"
        else:
            next_ms = _schedule_next_ms(schedule, now_ms=now_ms)
            last_status = "completed" if typ == "once" else "scheduled"
        con.execute(
            "UPDATE batch_follow_tasks SET next_run_ms=?,last_status=?,updated_ms=? WHERE id=?",
            (next_ms, last_status, now_ms, task_id))


def on_run_finished(db_path, task_id: str, run_id: str, ended_ms: int,
                    run_status: str = "", *, manual_stop: bool = False,
                    interrupted: bool = False) -> None:
    """批量 run 结束后重排定时任务的 next_run_ms（daily 按完成时刻算下一轮，
    after_finish 从本轮结束起算间隔；once 跑完即无下次）。

    开启「自动重启」的 daily 任务：未到每日结束时间、非人工停止且异常中断、
    仍有未处理线索时，60 秒后重新领取剩余线索继续执行。
    """
    if not task_id:
        return
    try:
        ensure_tables(db_path)
        with _connect(db_path) as con:
            row = con.execute("SELECT * FROM batch_follow_tasks WHERE id=?", (task_id,)).fetchone()
            if not row:
                return
            enabled = bool(row["enabled"])
            schedule = _json(row["schedule"], {})
            typ = str(schedule.get("type") or "once")
            retry_ms = 0
            if not enabled:
                next_ms, last_status = 0, "disabled"
            elif typ == "once":
                next_ms, last_status = 0, "completed"
            else:
                retry_ms = _auto_restart_next_ms(
                    con, row, run_id, ended_ms, run_status,
                    manual_stop=manual_stop, interrupted=interrupted)
                if retry_ms:
                    next_ms, last_status = retry_ms, "retrying"
                else:
                    next_ms = _schedule_next_ms(schedule, now_ms=ended_ms, ended_ms=ended_ms)
                    last_status = "scheduled" if next_ms else "completed"
            con.execute(
                "UPDATE batch_follow_tasks SET last_ended_ms=?,next_run_ms=?,last_status=?,"
                "last_run_id=COALESCE(?,last_run_id),updated_ms=? WHERE id=?",
                (ended_ms, next_ms, last_status, run_id or None, ended_ms, task_id))
            if retry_ms and run_id:
                con.execute(
                    "INSERT INTO batch_follow_logs(run_id,ts_ms,level,account,message) VALUES(?,?,?,?,?)",
                    (run_id, ended_ms, "warning", "",
                     f"未到每日结束时间，执行异常中断；"
                     f"将在 {int(round((retry_ms - ended_ms) / 1000))} 秒后自动重启剩余线索"))
    except sqlite3.Error:
        return


def due_tasks(db_path, now_ms: int) -> list[dict]:
    """到点且启用的定时批量跟进任务。"""
    ensure_tables(db_path)
    with _connect(db_path) as con:
        rows = con.execute(
            "SELECT id,name,next_run_ms FROM batch_follow_tasks "
            "WHERE enabled=1 AND next_run_ms>0 AND next_run_ms<=? "
            "ORDER BY next_run_ms ASC", (int(now_ms),)).fetchall()
    return [{"id": r["id"], "name": r["name"] or "",
             "nextRunAt": r["next_run_ms"] or 0} for r in rows]


def run_saved_task(db_path, task_id: str, *, from_schedule: bool = False) -> dict:
    """按已保存任务配置立即执行一轮（任务「开始」按钮与定时调度共用）。"""
    ensure_tables(db_path)
    with _connect(db_path) as con:
        row = con.execute("SELECT * FROM batch_follow_tasks WHERE id=?", (task_id,)).fetchone()
    if not row:
        return {"ok": False, "success": False, "error": "任务不存在"}
    active = active_run_id(db_path, task_id)
    if active:
        return {"ok": False, "success": False, "error": "任务正在执行中", "runId": active}
    blocked = _start_block_reason(db_path)
    if blocked:
        if from_schedule:
            _advance_task_after_attempt(db_path, task_id, _now_ms(), retry_ms=60_000)
        return {"ok": False, "success": False, "error": blocked}
    filters = _json(row["filters"], {})
    if not isinstance(filters, dict):
        filters = {}
    max_leads = int(row["max_leads"] or 0)
    quantity_mode = str(row["quantity_mode"] or "total")
    account_limits = _json(row["account_success_limits"], {})
    if not isinstance(account_limits, dict):
        account_limits = {}
    limit = max_leads
    if limit <= 0:
        if quantity_mode == "account_success" and account_limits:
            limit = sum(max(0, int(v or 0)) for v in account_limits.values())
        if limit <= 0:
            limit = 50000
    limit = max(1, min(50000, limit))
    from app.api import ipc_bridge

    items = ipc_bridge._leads_for_batch({"filters": filters, "limit": limit}).get("items") or []
    if not items:
        if from_schedule:
            _advance_task_after_attempt(db_path, task_id, _now_ms())
        return {"ok": False, "success": False, "error": "没有可跟进的线索"}
    cfg = _json(row["config"], {})
    if not isinstance(cfg, dict):
        cfg = {}
    if account_limits:
        cfg["accountSuccessLimits"] = account_limits
    if quantity_mode:
        cfg["quantityMode"] = quantity_mode
    schedule = _json(row["schedule"], {})
    if isinstance(schedule, dict) and str(schedule.get("type") or "") == "daily":
        now_ms = _now_ms()
        end_ms = daily_end_ms(schedule, now_ms)
        if end_ms and (end_ms > now_ms or from_schedule):
            # 到点强制停止：执行器在每条线索/动作前检查，超过每日结束时间不再发新动作。
            cfg["_dailyEndAt"] = end_ms
    res = start_batch(db_path, {"leads": items, "config": cfg, "taskId": task_id,
                                "taskName": row["name"] or "定时跟进"})
    if not res.get("ok"):
        if from_schedule:
            _advance_task_after_attempt(db_path, task_id, _now_ms(), retry_ms=60_000)
        return {"ok": False, "success": False, "error": res.get("reason") or "启动失败"}
    run_id = str(res.get("runId") or "")
    now = _now_ms()
    with _connect(db_path) as con:
        con.execute(
            "UPDATE batch_follow_tasks SET last_run_id=?,last_status=?,next_run_ms=0,updated_ms=? "
            "WHERE id=?", (run_id, "running", now, task_id))
    return {"ok": True, "success": True, "runId": run_id,
            "total": int(res.get("total") or len(items))}


def control_task(db_path, payload: Any) -> dict:
    """任务操作：run / stop / pause(disable) / resume(enable) / delete / clear_logs。"""
    data = payload if isinstance(payload, Mapping) else {}
    task_id = str(data.get("id") or "").strip()
    action = str(data.get("action") or "").strip()
    if not task_id:
        return {"success": False, "error": "缺少任务 id"}
    ensure_tables(db_path)
    if action in {"run", "run_now"}:
        return run_saved_task(db_path, task_id)
    if action == "enable":
        action = "resume"
    elif action == "disable":
        action = "pause"
    with _connect(db_path) as con:
        row = con.execute("SELECT * FROM batch_follow_tasks WHERE id=?", (task_id,)).fetchone()
        if not row:
            return {"success": False, "error": "任务不存在"}
        if action == "delete":
            con.execute("DELETE FROM batch_follow_tasks WHERE id=?", (task_id,))
            run_ids = [r["id"] for r in con.execute(
                "SELECT id FROM batch_follow_runs WHERE task_id=?", (task_id,)).fetchall()]
            for rid in run_ids:
                con.execute("DELETE FROM batch_follow_items WHERE run_id=?", (rid,))
                con.execute("DELETE FROM batch_follow_logs WHERE run_id=?", (rid,))
                con.execute("DELETE FROM batch_follow_claims WHERE run_id=?", (rid,))
            con.execute("DELETE FROM batch_follow_runs WHERE task_id=?", (task_id,))
            return {"success": True}
        if action == "clear_logs":
            con.execute("UPDATE batch_follow_runs SET logs_cleared=1 WHERE task_id=?", (task_id,))
            con.execute(
                "DELETE FROM batch_follow_logs WHERE run_id IN "
                "(SELECT id FROM batch_follow_runs WHERE task_id=?)", (task_id,))
            return {"success": True}
        if action == "pause":
            schedule = _json(row["schedule"], {})
            schedule["enabled"] = False
            con.execute("UPDATE batch_follow_tasks SET enabled=0,schedule=?,next_run_ms=0,"
                        "last_status=?,updated_ms=? WHERE id=?",
                        (json.dumps(schedule, ensure_ascii=False), "disabled", _now_ms(), task_id))
            return {"success": True, "enabled": False}
        if action == "resume":
            schedule = _json(row["schedule"], {})
            schedule["enabled"] = True
            next_ms = _next_run_ms(schedule)
            con.execute("UPDATE batch_follow_tasks SET enabled=1,schedule=?,next_run_ms=?,"
                        "last_status=?,updated_ms=? WHERE id=?",
                        (json.dumps(schedule, ensure_ascii=False), next_ms, "scheduled",
                         _now_ms(), task_id))
            return {"success": True, "enabled": True, "nextRunAt": next_ms}
        if action in {"stop", "stop_run", "cancel"}:
            from app.runtime import batch_runner
            active_ids = [str(r["id"]) for r in con.execute(
                "SELECT id FROM batch_follow_runs WHERE task_id=? AND status IN "
                "('running','queued','preparing','draining','retrying')", (task_id,)).fetchall()]
            for rid in active_ids:
                if not batch_runner.stop(rid):
                    batch_runner.mark_manual_stop(rid)
                    batch_runner.mark_stale_stopped(db_path, rid)
            now = _now_ms()
            con.execute("UPDATE batch_follow_runs SET status='stopped',ended_ms=? "
                        "WHERE task_id=? AND status IN ('running','queued','preparing','draining','retrying')",
                        (now, task_id))
            schedule = _json(row["schedule"], {})
            next_ms = _schedule_next_ms(schedule, now_ms=now, ended_ms=now) if row["enabled"] else 0
            con.execute("UPDATE batch_follow_tasks SET last_status=?,next_run_ms=?,updated_ms=? WHERE id=?",
                        ("stopped", next_ms, now, task_id))
            return {"success": True}
        return {"success": False, "error": f"不支持的任务操作：{action or '空'}"}


# ----------------------------------------------------------------- 运行记录
def runs_page(db_path, payload: Any) -> dict:
    data = payload if isinstance(payload, Mapping) else {}
    task_id = str(data.get("taskId") or "").strip()
    page = max(1, int(data.get("page") or 1))
    size = max(1, min(200, int(data.get("pageSize") or 20)))
    ensure_tables(db_path)
    where, params = "", ()
    if task_id:
        where, params = " WHERE task_id=?", (task_id,)
    with _connect(db_path) as con:
        total = con.execute(f"SELECT COUNT(*) FROM batch_follow_runs{where}", params).fetchone()[0]
        rows = con.execute(
            f"SELECT * FROM batch_follow_runs{where} ORDER BY started_ms DESC LIMIT ? OFFSET ?",
            params + (size, (page - 1) * size),
        ).fetchall()
    items = [{
        "id": r["id"], "runId": r["id"], "taskId": r["task_id"] or "",
        "taskName": r["task_name"] or "", "type": r["kind"] or "immediate",
        "status": r["status"] or "completed",
        "startedAt": r["started_ms"] or 0, "endedAt": r["ended_ms"] or 0,
        "total": r["total"] or 0, "current": r["current"] or 0,
        "success": r["success"] or 0, "failed": r["failed"] or 0,
        "skipped": r["skipped"] or 0,
        "accounts": _json(r["account_ids"], []),
        "logCount": 0 if r["logs_cleared"] else _log_count(db_path, r["id"]),
    } for r in rows]
    return {"items": items, "total": total, "page": page, "pageSize": size}


def _log_count(db_path, run_id: str) -> int:
    with _connect(db_path) as con:
        return con.execute("SELECT COUNT(*) FROM batch_follow_logs WHERE run_id=?",
                           (run_id,)).fetchone()[0]


def run_details(db_path, payload: Any) -> dict:
    """运行详情：kind=logs 返回日志，kind=results 返回每条线索的结果。

    前端契约（线索库 BatchFollowHistory / 实况大屏批量详情）：
      * results 行除了 status/reason 还要带 leadName / type / success / skipped /
        error / skipReason / accountName —— 以前只给 nickname/action/status，
        前端按 success 判成功，undefined 恒为假 → 详情列表全部显示「失败」、
        线索对象空白。
      * logs 的 page 传 Number.MAX_SAFE_INTEGER 表示「看最新一页」（followLatest），
        以前直接拿它算 OFFSET → 越界 0 行而 total=43 → 「暂无日志」「共 43 条」。
        这里把超界页码夹到最后一页。
      * run 上补 resultCount / logCount（详情头部「匹配 x/y」「日志 n」）。
    """
    data = payload if isinstance(payload, Mapping) else {}
    run_id = str(data.get("id") or data.get("runId") or "").strip()
    kind = str(data.get("kind") or "logs")
    page = max(1, int(data.get("page") or 1))
    size = max(1, min(500, int(data.get("pageSize") or 50)))
    search = str(data.get("search") or "").strip()
    status = str(data.get("status") or "").strip()
    ensure_tables(db_path)
    with _connect(db_path) as con:
        run = con.execute("SELECT * FROM batch_follow_runs WHERE id=?", (run_id,)).fetchone()
        if not run:
            return {"run": None, "items": [], "total": 0, "page": page}
        try:
            account_rows = con.execute("SELECT id, name, nickname FROM accounts").fetchall()
        except sqlite3.Error:
            account_rows = []
        account_names: dict[str, str] = {}
        for a in account_rows:
            aid = str(a["id"] or "")
            if aid:
                account_names[aid] = str(a["nickname"] or a["name"] or aid)
        result_all = con.execute(
            "SELECT COUNT(*) FROM batch_follow_items WHERE run_id=?", (run_id,)).fetchone()[0]
        logs_cleared = bool(run["logs_cleared"])
        logs_total = 0 if logs_cleared else con.execute(
            "SELECT COUNT(*) FROM batch_follow_logs WHERE run_id=?", (run_id,)).fetchone()[0]
        sel = _json(run["selection"], {})
        run_public = {
            "id": run["id"], "runId": run["id"], "taskId": run["task_id"] or "",
            "taskName": run["task_name"] or "", "type": run["kind"] or "immediate",
            "status": run["status"] or "completed",
            "startedAt": run["started_ms"] or 0, "endedAt": run["ended_ms"] or 0,
            "total": run["total"] or 0, "current": run["current"] or 0,
            "success": run["success"] or 0, "failed": run["failed"] or 0,
            "skipped": run["skipped"] or 0,
            "accounts": _json(run["account_ids"], []),
            "selection": sel,
            "progress": _json(run["progress"], {}),
            "resultCount": int(result_all or 0),
            "logCount": int(logs_total or 0),
            "genderFilter": str(sel.get("genderFilter") or "all") if isinstance(sel, dict) else "all",
            "of": 0,
        }
        if kind == "results":
            clauses, params = ["run_id=?"], [run_id]
            if search:
                clauses.append("(nickname LIKE ? OR reason LIKE ?)")
                params += [f"%{search}%", f"%{search}%"]
            if status and status not in {"all", "全部"}:
                clauses.append("status=?")
                params.append(_status_key(status))
            where = " WHERE " + " AND ".join(clauses)
            total = con.execute(f"SELECT COUNT(*) FROM batch_follow_items{where}", params).fetchone()[0]
            last_page = max(1, (int(total or 0) + size - 1) // size)
            page = min(page, last_page)
            rows = con.execute(
                f"SELECT * FROM batch_follow_items{where} ORDER BY created_ms DESC LIMIT ? OFFSET ?",
                tuple(params) + (size, (page - 1) * size)).fetchall()
            items = []
            for r in rows:
                st = r["status"] or ""
                reason = r["reason"] or ""
                aid = r["account_id"] or ""
                items.append({
                    "id": r["id"], "leadId": r["lead_id"] or "", "nickname": r["nickname"] or "",
                    "leadName": r["nickname"] or "",
                    "accountId": aid, "accountName": account_names.get(str(aid), ""),
                    "action": r["action"] or "", "type": r["action"] or "",
                    "status": st,
                    "success": st == "success", "skipped": st == "skipped",
                    "error": reason if st == "failed" else "",
                    "skipReason": reason if st == "skipped" else "",
                    "reason": reason,
                    "time": _fmt_ms(r["created_ms"]), "ts": r["created_ms"] or 0,
                    "timestamp": r["created_ms"] or 0,
                })
            return {"run": run_public, "items": items, "total": total, "page": page,
                    "pageSize": size, "through": _now_ms()}
        if logs_cleared:
            return {"run": run_public, "items": [], "total": 0, "page": page,
                    "pageSize": size, "through": _now_ms()}
        clauses, params = ["run_id=?"], [run_id]
        if search:
            clauses.append("(message LIKE ? OR account LIKE ?)")
            params += [f"%{search}%", f"%{search}%"]
        where = " WHERE " + " AND ".join(clauses)
        total = con.execute(f"SELECT COUNT(*) FROM batch_follow_logs{where}", params).fetchone()[0]
        last_page = max(1, (int(total or 0) + size - 1) // size)
        page = min(page, last_page)
        rows = con.execute(
            f"SELECT * FROM batch_follow_logs{where} ORDER BY ts_ms ASC, id ASC LIMIT ? OFFSET ?",
            tuple(params) + (size, (page - 1) * size)).fetchall()
        items = []
        for r in rows:
            raw_account = r["account"] or ""
            items.append({
                "id": r["id"], "time": _fmt_ms(r["ts_ms"]), "ts": r["ts_ms"] or 0,
                "level": r["level"] or "normal", "account": raw_account,
                "accountName": account_names.get(raw_account, raw_account),
                "message": r["message"] or "",
            })
        return {"run": run_public, "items": items, "total": total, "page": page,
                "pageSize": size, "through": _now_ms()}


def _status_key(label: str) -> str:
    return {"成功": "success", "失败": "failed", "跳过": "skipped"}.get(label, label)


def _fmt_ms(ms: Any) -> str:
    try:
        return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(int(ms) / 1000))
    except (TypeError, ValueError, OSError):
        return ""


def user_history(db_path, payload: Any) -> dict:
    """某个用户（线索）在各次执行里的动作历史，按昵称 / leadId 查。"""
    data = payload if isinstance(payload, Mapping) else {}
    limit = max(1, min(200, int(data.get("limit") or 30)))
    offset = int(data.get("cursor") or 0) if str(data.get("cursor") or "").isdigit() else 0
    lead_id = str(data.get("leadId") or data.get("userKey") or "").strip()
    nickname = str(data.get("nickname") or "").strip()
    ensure_tables(db_path)
    clauses, params = [], []
    if lead_id:
        clauses.append("lead_id=?")
        params.append(lead_id)
    if nickname:
        clauses.append("nickname LIKE ?")
        params.append(f"%{nickname}%")
    if not clauses:
        return {"success": False, "error": "请先选择要查看的用户", "items": [],
                "total": 0, "exact": False, "hasMore": False}
    where = " WHERE " + " AND ".join(clauses)
    with _connect(db_path) as con:
        total = con.execute(f"SELECT COUNT(*) FROM batch_follow_items{where}", params).fetchone()[0]
        rows = con.execute(
            f"SELECT * FROM batch_follow_items{where} ORDER BY created_ms DESC LIMIT ? OFFSET ?",
            tuple(params) + (limit, offset)).fetchall()
    items = []
    for r in rows:
        run = None
        with _connect(db_path) as con:
            run = con.execute("SELECT task_name,kind FROM batch_follow_runs WHERE id=?",
                              (r["run_id"],)).fetchone()
        items.append({
            "id": r["id"], "runId": r["run_id"], "leadId": r["lead_id"] or "",
            "nickname": r["nickname"] or "", "accountId": r["account_id"] or "",
            "action": r["action"] or "", "status": r["status"] or "",
            "outcome": "success" if r["status"] == "success" else
                       "failed" if r["status"] == "failed" else "skipped",
            "reason": r["reason"] or "", "time": _fmt_ms(r["created_ms"]),
            "ts": r["created_ms"] or 0,
            "taskName": (run["task_name"] if run else "") or "",
        })
    return {"success": True, "items": items, "total": total, "exact": bool(lead_id),
            "claim": {"leadId": lead_id, "nickname": nickname},
            "hasMore": offset + len(items) < total, "nextCursor": offset + len(items)}


# ------------------------------------------------------------------ 清理类
def clear_runs(db_path) -> dict:
    ensure_tables(db_path)
    with _connect(db_path) as con:
        con.execute("DELETE FROM batch_follow_items")
        con.execute("DELETE FROM batch_follow_logs")
        con.execute("DELETE FROM batch_follow_claims")
        con.execute("DELETE FROM batch_follow_runs")
        con.execute("UPDATE batch_follow_tasks SET last_run_id=NULL,last_status=NULL,"
                    "last_progress=NULL,last_selection=NULL")
    return {"success": True}


def delete_runs(db_path, ids: Any) -> dict:
    """删除运行记录。入参可能是 id 数组、单个 id，或（RAW 通道）外层包一层的数组。"""
    raw = ids if isinstance(ids, list) else [ids]
    flat: list[Any] = []
    for entry in raw:
        if isinstance(entry, (list, tuple, set)):
            flat.extend(entry)
        else:
            flat.append(entry)
    targets = [str(x).strip() for x in flat if str(x or "").strip()]
    if not targets:
        return {"success": False, "error": "未选择要删除的记录"}
    ensure_tables(db_path)
    marks = ",".join("?" * len(targets))
    with _connect(db_path) as con:
        con.execute(f"DELETE FROM batch_follow_items WHERE run_id IN ({marks})", tuple(targets))
        con.execute(f"DELETE FROM batch_follow_logs WHERE run_id IN ({marks})", tuple(targets))
        con.execute(f"DELETE FROM batch_follow_claims WHERE run_id IN ({marks})", tuple(targets))
        con.execute(f"DELETE FROM batch_follow_runs WHERE id IN ({marks})", tuple(targets))
    return {"success": True, "deleted": len(targets)}


def clear_run_logs(db_path, payload: Any) -> dict:
    data = payload if isinstance(payload, Mapping) else {}
    run_id = str(data.get("id") or data.get("runId") or "").strip()
    if not run_id:
        return {"success": False, "error": "缺少记录 id"}
    ensure_tables(db_path)
    with _connect(db_path) as con:
        con.execute("DELETE FROM batch_follow_logs WHERE run_id=?", (run_id,))
        con.execute("UPDATE batch_follow_runs SET logs_cleared=1 WHERE id=?", (run_id,))
    return {"success": True}


def cancel_user_history(payload: Any) -> dict:
    """用户历史是本地分页查询，没有长任务可取消：如实返回已取消。"""
    data = payload if isinstance(payload, Mapping) else {}
    return {"success": True, "requestKey": str(data.get("requestKey") or "")}


def delete_failed_leads(db_path) -> dict:
    """清空跟进失败线索：删除最终失败且没有成功记录的 leads 行。

    旧实现只删 leads.status='batch_follow_failed'，而全库从未写入该状态，
    按钮恒 deleted=0。现在以 batch_follow_items 的真实失败记录为准（兼容
    lead_id=leads.id 与历史 sec_uid 口径），曾经成功过的线索不删。
    """
    ensure_tables(db_path)
    with _connect(db_path) as con:
        has = con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='leads'").fetchone()
        if not has:
            return {"success": True, "deleted": 0}
        cols = {r[1] for r in con.execute("PRAGMA table_info(leads)")}
        failed = {str(r[0]) for r in con.execute(
            "SELECT DISTINCT lead_id FROM batch_follow_items "
            "WHERE status='failed' AND TRIM(COALESCE(lead_id,''))<>'' "
            "AND lead_id NOT IN (SELECT DISTINCT lead_id FROM batch_follow_items "
            "                    WHERE status='success' AND TRIM(COALESCE(lead_id,''))<>'')"
        ).fetchall()}
        deleted = 0
        targets = sorted(failed)
        for start in range(0, len(targets), 500):
            chunk = targets[start:start + 500]
            marks = ",".join("?" * len(chunk))
            clauses = [f"id IN ({marks})"]
            params: list[Any] = list(chunk)
            if "comment_user_id" in cols:
                clauses.append(f"comment_user_id IN ({marks})")
                params.extend(chunk)
            where = " OR ".join(clauses)
            deleted += con.execute(f"SELECT COUNT(*) FROM leads WHERE {where}",
                                   tuple(params)).fetchone()[0]
            con.execute(f"DELETE FROM leads WHERE {where}", tuple(params))
        if "status" in cols:
            cur = con.execute("DELETE FROM leads WHERE status='batch_follow_failed'")
            deleted += max(0, cur.rowcount or 0)
        con.commit()
    return {"success": True, "deleted": int(deleted)}


def test_proxy(payload: Any) -> dict:
    """代理连通性：与账号池「测试连接」同一实现（真实请求目标站）。"""
    from app.api import ipc_bridge

    return ipc_bridge._test_account_proxy(payload)


# ------------------------------------------------------------------ 领取规则
def claim(
    db_path,
    filters: Mapping,
    *,
    limit: int,
    skip_touched: bool = True,
    run_id: str = "",
    exclude_lead_ids: Iterable[str] = (),
) -> dict:
    """按筛选条件领取线索，并把跳过原因分类统计。

    8 类原因见 SKIP_REASONS；这里只对**有数据依据**的原因做判断，
    不编造「性别 / 年龄」这类本地没有的维度（那类线索照常领取）。
    """
    from app.api import ipc_bridge

    ensure_tables(db_path)
    limit = max(1, min(50000, int(limit or 1000)))
    where, params, _notes = ipc_bridge._leads_where(dict(filters or {}))
    clause = " WHERE " + " AND ".join(where) if where else ""
    with _connect(db_path) as con:
        rows = con.execute(
            f"SELECT * FROM leads{clause} ORDER BY created_at DESC LIMIT ?",
            tuple(params) + (limit * 3,)).fetchall()
        claimed = {r[0] for r in con.execute(
            "SELECT lead_id FROM batch_follow_claims WHERE run_id<>?", (run_id,)).fetchall()}
        this_run = {r[0] for r in con.execute(
            "SELECT lead_id FROM batch_follow_claims WHERE run_id=?", (run_id,)).fetchall()}
        recent_failed = {r[0] for r in con.execute(
            "SELECT lead_id FROM batch_follow_items WHERE status='failed' "
            "AND created_ms > ?", (_now_ms() - 24 * 3600 * 1000,)).fetchall()}
        touched = ipc_bridge._touch_ledger().touched_ids() if skip_touched else set()

    excluded = {str(x) for x in exclude_lead_ids}
    picked: list[dict] = []
    skipped: dict[str, int] = {key: 0 for key in SKIP_REASONS}
    for row in rows:
        lead_id = str(row["id"])
        if len(picked) >= limit:
            break
        if lead_id in excluded or lead_id in this_run:
            skipped["duplicate"] += 1
            continue
        if lead_id in claimed:
            skipped["processing"] += 1
            continue
        if lead_id in touched:
            skipped["touched"] += 1
            continue
        if lead_id in recent_failed:
            skipped["recent_failed"] += 1
            continue
        from app.runtime.batch_runner import _lead_user_url

        user_url = _lead_user_url(dict(row))
        if not user_url:
            skipped["missing_identity"] += 1
            continue
        picked.append({
            "leadId": lead_id, "nickname": row["nickname"] or "",
            "userUrl": user_url,
            "sourceUrl": row["source_url"] or "", "comment": row["comment"] or "",
            "intentLevel": row["intent_level"] or "",
        })
    return {
        "items": picked,
        "requested": limit,
        "skipped": {k: v for k, v in skipped.items() if v},
        "skippedReasons": {k: SKIP_REASONS[k] for k in skipped if skipped[k]},
    }


def claim_mark(db_path, run_id: str, lead_ids: Iterable[str], account_id: str = "") -> int:
    """把本轮领取的线索写入 claims（去重 / 处理中判断的依据）。"""
    ensure_tables(db_path)
    now = _now_ms()
    count = 0
    with _connect(db_path) as con:
        for lead_id in lead_ids:
            try:
                con.execute("INSERT OR IGNORE INTO batch_follow_claims(lead_id,run_id,account_id,created_ms) "
                            "VALUES(?,?,?,?)", (str(lead_id), run_id, account_id, now))
                count += 1
            except sqlite3.Error:
                continue
    return count


def claim_release(db_path, run_id: str) -> None:
    ensure_tables(db_path)
    with _connect(db_path) as con:
        con.execute("DELETE FROM batch_follow_claims WHERE run_id=?", (run_id,))


# 最近失败线索的重试窗口（与 claim() 的 24 小时口径一致）。
RETRY_WINDOW_MS = 24 * 3600 * 1000
_ACTIVE_RUN_STATUSES = ("running", "paused", "pending", "preparing", "queued",
                        "draining", "retrying", "stopping")


def prefilter_leads(db_path, leads: list[dict], cfg: Mapping, run_id: str) -> tuple[list[dict], list[dict]]:
    """按「领取规则」在真正执行前筛一遍线索，返回 (可执行线索, 跳过记录)。

    跳过记录形如 ``{"lead": lead, "key": reason_key, "reason": 中文原因}``。
    - duplicate：本轮同一批里重复出现
    - processing：另一条正在执行的批量 run 已领取该用户（batch_follow_claims）
    - recent_failed：24 小时内已有失败动作记录
    - touched：已触达（skipTouched/filterFollowHistory 开启时按触达账本过滤）
    """
    ensure_tables(db_path)
    now = _now_ms()
    touched_on = (cfg.get("skipTouched") is not False
                  and cfg.get("filterFollowHistory") is not False)
    with _connect(db_path) as con:
        marks = ",".join("?" * len(_ACTIVE_RUN_STATUSES))
        processing = {str(r["lead_id"]) for r in con.execute(
            f"SELECT c.lead_id FROM batch_follow_claims c "
            f"JOIN batch_follow_runs r ON r.id=c.run_id "
            f"WHERE c.run_id<>? AND r.status IN ({marks})",
            (run_id, *_ACTIVE_RUN_STATUSES)).fetchall()}
        recent_failed = {str(r["lead_id"]) for r in con.execute(
            "SELECT DISTINCT lead_id FROM batch_follow_items "
            "WHERE status='failed' AND created_ms>?", (now - RETRY_WINDOW_MS,)).fetchall()}
    touched: set[str] = set()
    if touched_on:
        try:
            from app.api import ipc_bridge
            touched = {str(x) for x in ipc_bridge._touch_ledger().touched_ids()}
        except Exception:  # noqa: BLE001 账本不可用不能阻断批量启动
            touched = set()

    runnable: list[dict] = []
    skipped: list[dict] = []
    seen: set[str] = set()
    for lead in leads:
        lead_id = str(lead.get("leadId") or lead.get("id") or "").strip()
        key = lead_id or str(lead.get("userUrl") or "").strip()
        reason_key = ""
        if key and key in seen:
            reason_key = "duplicate"
        elif lead_id and lead_id in processing:
            reason_key = "processing"
        elif lead_id and lead_id in recent_failed:
            reason_key = "recent_failed"
        elif lead_id and lead_id in touched:
            reason_key = "touched"
        if key:
            seen.add(key)
        if reason_key:
            skipped.append({"lead": lead, "key": reason_key, "reason": SKIP_REASONS[reason_key]})
        else:
            runnable.append(lead)
    return runnable, skipped


# ------------------------------------------------------------------- 启动
def _start_block_reason(db_path) -> str:
    """批量执行的真实前置条件：桌面壳在线。

    授权范围不再靠「有没有授权文件」判断 —— 用户点「开始执行」时选定的
    账号 + 跟进方式 + 线索清单本身就是授权，执行器会把它固化成一次性作用域。
    """
    from app.runtime import browser

    if not browser.shell_available():
        return "桌面壳未运行：批量跟进的动作需要在本机账号窗口里执行"
    return ""


def start_batch(db_path, payload: Any) -> dict:
    """立即执行入口：条件不满足时如实拒绝，不创建「运行中」的假记录。"""
    data = payload if isinstance(payload, Mapping) else {}
    leads = data.get("leads")
    config = data.get("config") if isinstance(data.get("config"), Mapping) else {}
    if not isinstance(leads, list) or not leads:
        return {"ok": False, "reason": "没有可跟进的线索"}
    if not (config.get("batchAccountIds") or []):
        return {"ok": False, "reason": "请至少选择一个执行账号"}
    if config.get("share") and not str(config.get("profileShareFriends") or "").strip():
        return {"ok": False, "reason": "请填写接收主页的好友昵称、备注名或群聊名称"}
    try:
        free_bytes = shutil.disk_usage(Path(db_path).resolve().parent).free
    except OSError as exc:
        return {"ok": False, "reason": f"无法检查数据盘剩余空间，批量跟进未启动：{exc}"}
    if free_bytes < 1024 ** 3:
        return {"ok": False, "reason": "数据盘剩余空间不足 1 GB，批量跟进未启动。请先释放空间再启动。"}
    blocked = _start_block_reason(db_path)
    if blocked:
        return {"ok": False, "reason": blocked}
    ensure_tables(db_path)
    from app.runtime import batch_runner

    return batch_runner.start(db_path, data)


def stop_batch(db_path, payload: Any) -> dict:
    """Stop requested runs, or all active runs when no IDs are supplied."""
    from app.runtime import batch_runner

    data = payload if isinstance(payload, Mapping) else {}
    requested = data.get("runIds")
    if not isinstance(requested, list):
        requested = [data.get("runId")] if data.get("runId") else []
    run_ids = list(dict.fromkeys(str(value).strip() for value in requested if str(value or "").strip()))
    if not run_ids:
        ensure_tables(db_path)
        with _connect(db_path) as con:
            run_ids = [str(row[0]) for row in con.execute(
                "SELECT id FROM batch_follow_runs WHERE status IN "
                "('running','paused','pending','preparing','queued')").fetchall()]
    if not run_ids:
        return {"ok": False, "reason": "当前没有可停止的批量任务", "stopped": 0}

    requested_stop, reconciled = [], []
    for run_id in run_ids:
        if batch_runner.stop(run_id):
            requested_stop.append(run_id)
        else:
            batch_runner.mark_manual_stop(run_id)
            if batch_runner.mark_stale_stopped(db_path, run_id):
                reconciled.append(run_id)
    stopped = len(requested_stop) + len(reconciled)
    if requested_stop:
        placeholders = ",".join("?" for _ in requested_stop)
        with sqlite3.connect(str(db_path), timeout=15) as con:
            con.execute(
                f"UPDATE batch_follow_runs SET status='stopping' WHERE id IN ({placeholders}) "
                "AND status IN ('running','paused','pending','preparing','queued')",
                requested_stop,
            )
    if requested_stop or reconciled:
        _reschedule_task_after_manual_stop(db_path, requested_stop + reconciled)
    return {"ok": stopped > 0, "stopped": stopped, "requested": requested_stop,
            "reconciled": reconciled, "runIds": run_ids}


def stop_batch_account(db_path, payload: Any) -> dict:
    """大屏卡片「仅停止此账号」：只停该账号，同批其他账号继续跑。"""
    from app.runtime import batch_runner

    data = payload if isinstance(payload, Mapping) else {}
    raw = str(data.get("accountId") or data.get("viewKey") or "").strip()
    account_id = raw
    for prefix in ("douyin_", "batch_"):
        if account_id.startswith(prefix):
            account_id = account_id[len(prefix):]
            break
    if not account_id:
        return {"ok": False, "success": False, "reason": "缺少要停止的账号"}
    stopped = batch_runner.stop_account(account_id)
    return {"ok": bool(stopped), "success": bool(stopped), "stopped": len(stopped),
            "runIds": stopped, "accountId": account_id,
            "reason": "" if stopped else "该账号当前没有运行中的批量任务"}


def runtime_state(db_path) -> dict:
    """get-batch-runtime-state：大屏「批量跟进进度」卡片的真实运行态。

    前端契约（TaskStore.applyBatchRuntimeState）：
      {active, starting, runningViewKeys:[], runs:[{runId,...}],
       progress:{total,current,success,failed,skipped}}
    以前这里恒返回 {state:"disabled"}，前端拿不到 runningViewKeys 直接 no-op，
    卡片永远显示「正在等待授权连接恢复」。现在按真实 runs 表统计；没有运行时
    就是 0 —— 0 是事实，不是占位。
    """
    ensure_tables(db_path)
    from app.runtime import batch_runner

    batch_runner.reconcile_stale_runs(db_path)
    con = _connect(db_path)
    try:
        rows = con.execute(
            "SELECT id, task_id, task_name, status, total, current, success, failed, skipped, "
            "account_ids, logs_cleared FROM batch_follow_runs WHERE status IN ('running','paused','pending','stopping') "
            "ORDER BY started_ms DESC").fetchall()
    except sqlite3.Error:
        rows = []
    finally:
        con.close()

    runs = []
    progress = {"total": 0, "current": 0, "success": 0, "failed": 0, "skipped": 0}
    keys: set[str] = set()
    run_ids = [str(r["id"]) for r in rows]
    latest_item = None
    if run_ids:
        placeholders = ",".join("?" for _ in run_ids)
        with _connect(db_path) as con:
            latest_item = con.execute(
                f"SELECT nickname, action, lead_id FROM batch_follow_items "
                f"WHERE run_id IN ({placeholders}) ORDER BY created_ms DESC, id DESC LIMIT 1",
                run_ids).fetchone()

    account_names: dict[str, str] = {}
    try:
        with _connect(db_path) as acon:
            for a in acon.execute("SELECT id, name, nickname FROM accounts").fetchall():
                aid = str(a["id"] or "")
                if aid:
                    account_names[aid] = str(a["nickname"] or a["name"] or aid)
    except sqlite3.Error:
        account_names = {}

    for r in rows:
        account_ids = _json(r["account_ids"], []) or []
        run_active = batch_runner.active_account_ids(str(r["id"]))
        # 只把已真正拿到执行槽的账号标为「批量任务中」；排队账号在日志里有
        # 「排队等待执行槽」说明，避免 4 个窗口全亮着却只有 2 个在动。
        # 内存态缺失（如壳刚重启但旧 run 尚未归位）时退回全部账号，避免标签全丢。
        running_ids = (run_active & set(account_ids)) if run_active else set(account_ids)
        queued_ids = [str(a) for a in account_ids if a not in running_ids]
        for aid in running_ids:
            # 与实况大屏卡片、账号池、任务流使用同一套 viewKey（douyin_<账号id>）。
            # 以前这里给 batch_<id>：大屏按 douyin_<id> 查 batchRunningStates 永远查不到，
            # 批量运行的账号卡片与实况画面因此从未出现。
            keys.add(f"douyin_{aid}")
        for field in ("total", "current", "success", "failed", "skipped"):
            progress[field] += int(r[field] or 0)
        # 实况大屏右侧「批量详情 / 轨迹详情」与卡片终端读 card.logs；以前运行态里
        # 没有任何日志，卡片右侧永远「暂无运行日志...」。这里附带本次运行最近 120 条
        # 日志（account 可能是账号 id 或昵称，一并带回 accountName 供前端按账号筛选）。
        run_logs: list[dict] = []
        if not bool(r["logs_cleared"]):
            try:
                with _connect(db_path) as lcon:
                    lrows = lcon.execute(
                        "SELECT ts_ms, level, account, message FROM batch_follow_logs "
                        "WHERE run_id=? ORDER BY ts_ms DESC, id DESC LIMIT 120",
                        (str(r["id"]),)).fetchall()
                for x in reversed(lrows):
                    raw_account = x["account"] or ""
                    run_logs.append({
                        "ts": int(x["ts_ms"] or 0), "level": x["level"] or "normal",
                        "account": raw_account,
                        "accountName": account_names.get(raw_account, raw_account),
                        "message": x["message"] or "",
                    })
            except sqlite3.Error:
                run_logs = []
        runs.append({
            "runId": str(r["id"]), "taskId": str(r["task_id"]),
            "taskName": str(r["task_name"] or ""), "status": str(r["status"]),
            "accounts": [str(a) for a in account_ids],
            "queuedAccounts": queued_ids,
            "total": int(r["total"] or 0), "current": int(r["current"] or 0),
            "success": int(r["success"] or 0), "failed": int(r["failed"] or 0),
            "skipped": int(r["skipped"] or 0),
            "logs": run_logs,
        })

    if latest_item:
        progress["lastLeadName"] = str(latest_item["nickname"] or latest_item["lead_id"] or "")
        progress["lastAction"] = str(latest_item["action"] or "")

    return {
        "success": True,
        "active": bool(runs),
        "starting": False,
        "runningViewKeys": sorted(keys),
        "runs": runs,
        "progress": progress,
        "state": "executing" if runs else "idle",
        "note": "" if runs else "当前没有正在执行的批量跟进",
    }
