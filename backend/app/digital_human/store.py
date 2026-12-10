"""数字人任务的持久化与配置读写。

任务表刻意不塞进 tasks 表：作品发布 / 监控 / 养号那三类是「用户配置的任务卡」，
而数字人一次生成是一笔有成本、有产物、有耗时的流水。混在一起会让两类查询
互相污染（任务列表要排除它、统计也要排除它），单独一张 dh_tasks 最省心。

配置（本机 MuseTalk 目录、平台接口地址与密钥）落 system_settings 表，
category 固定 digital_human，与 app_settings 其他配置同表不同类，互不干扰。
"""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from typing import Any

_LOCK = threading.Lock()
CATEGORY = "digital_human"

_SCHEMA = """
CREATE TABLE IF NOT EXISTS dh_tasks (
    id TEXT PRIMARY KEY,
    engine TEXT NOT NULL DEFAULT 'local',
    status TEXT NOT NULL DEFAULT 'queued',
    stage TEXT NOT NULL DEFAULT '',
    progress INTEGER NOT NULL DEFAULT 0,
    avatar_path TEXT NOT NULL DEFAULT '',
    audio_path TEXT NOT NULL DEFAULT '',
    script TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    output_path TEXT NOT NULL DEFAULT '',
    raw_path TEXT NOT NULL DEFAULT '',
    spec TEXT NOT NULL DEFAULT '{}',
    publish_task_id TEXT NOT NULL DEFAULT '',
    remote_id TEXT NOT NULL DEFAULT '',
    cost TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    log_text TEXT NOT NULL DEFAULT '',
    created_ms INTEGER NOT NULL DEFAULT 0,
    started_ms INTEGER NOT NULL DEFAULT 0,
    finished_ms INTEGER NOT NULL DEFAULT 0
)
"""

_COLUMNS = (
    "engine", "status", "stage", "progress", "avatar_path", "audio_path",
    "script", "title", "description", "output_path", "raw_path", "spec",
    "publish_task_id", "remote_id", "cost", "error", "log_text",
    "created_ms", "started_ms", "finished_ms",
)

# 建表之后新增的列。老库里的 dh_tasks 不会有这些列，ensure() 会补齐，
# 否则第一次升级后所有查询都会 no such column。
_MIGRATIONS = {
    "raw_path": "TEXT NOT NULL DEFAULT ''",
    "spec": "TEXT NOT NULL DEFAULT '{}'",
}


def _connect(db_path: str) -> sqlite3.Connection:
    con = sqlite3.connect(db_path, timeout=15)
    con.row_factory = sqlite3.Row
    return con


def ensure(con: sqlite3.Connection) -> None:
    con.execute(_SCHEMA)
    # 老库补列：CREATE TABLE IF NOT EXISTS 不会给已存在的表加字段
    have = {row[1] for row in con.execute("PRAGMA table_info(dh_tasks)").fetchall()}
    for name, ddl in _MIGRATIONS.items():
        if name not in have:
            con.execute(f"ALTER TABLE dh_tasks ADD COLUMN {name} {ddl}")
    con.commit()


def _row(row: sqlite3.Row | None) -> dict | None:
    if row is None:
        return None
    return {key: row[key] for key in row.keys()}


_DEFAULTS = {
    "engine": "local", "status": "queued", "stage": "", "progress": 0,
    "created_ms": 0, "started_ms": 0, "finished_ms": 0,
}


def create(db_path: str, **fields: Any) -> dict:
    task_id = str(fields.get("id") or f"dh_{int(time.time() * 1000)}")
    fields["id"] = task_id
    fields.setdefault("created_ms", int(time.time() * 1000))
    # 显式 INSERT 每一列，所以缺省值要在 Python 侧补齐——否则 status 会被写成空串，
    # 覆盖掉建表时的 DEFAULT，任务一创建就是"没有状态"。
    values = [fields.get(key, _DEFAULTS.get(key, "")) for key in _COLUMNS]
    keys = ", ".join(("id",) + _COLUMNS)
    marks = ", ".join("?" * (len(_COLUMNS) + 1))
    with _LOCK, _connect(db_path) as con:
        ensure(con)
        con.execute(f"INSERT INTO dh_tasks ({keys}) VALUES ({marks})", [task_id, *values])
        con.commit()
    return get(db_path, task_id) or {}


def update(db_path: str, task_id: str, **fields: Any) -> dict | None:
    pairs = [(key, value) for key, value in fields.items() if key in _COLUMNS]
    if not pairs:
        return get(db_path, task_id)
    assigns = ", ".join(f"{key}=?" for key, _ in pairs)
    with _LOCK, _connect(db_path) as con:
        ensure(con)
        con.execute(f"UPDATE dh_tasks SET {assigns} WHERE id=?", [*(v for _, v in pairs), task_id])
        con.commit()
    return get(db_path, task_id)


def get(db_path: str, task_id: str) -> dict | None:
    with _connect(db_path) as con:
        ensure(con)
        return _row(con.execute("SELECT * FROM dh_tasks WHERE id=?", (task_id,)).fetchone())


def list_tasks(db_path: str, limit: int = 30) -> list[dict]:
    with _connect(db_path) as con:
        ensure(con)
        rows = con.execute(
            "SELECT * FROM dh_tasks ORDER BY created_ms DESC LIMIT ?", (max(1, int(limit)),)
        ).fetchall()
    return [_row(row) or {} for row in rows]


def append_log(db_path: str, task_id: str, line: str, keep: int = 4000) -> None:
    """追加一行执行日志。只保留尾部 keep 字符，避免推理过程的 SSE 把库撑大。"""
    text = str(line or "").strip()
    if not text:
        return
    with _LOCK, _connect(db_path) as con:
        ensure(con)
        row = con.execute("SELECT log_text FROM dh_tasks WHERE id=?", (task_id,)).fetchone()
        merged = ((row["log_text"] if row else "") + text + "\n")[-keep:]
        con.execute("UPDATE dh_tasks SET log_text=? WHERE id=?", (merged, task_id))
        con.commit()


def config_get(db_path: str) -> dict:
    with _connect(db_path) as con:
        try:
            rows = con.execute(
                "SELECT key, value FROM system_settings WHERE category=?", (CATEGORY,)
            ).fetchall()
        except sqlite3.Error:
            return {}
    out: dict[str, Any] = {}
    for row in rows:
        try:
            out[row["key"]] = json.loads(row["value"])
        except (TypeError, ValueError):
            out[row["key"]] = row["value"]
    return out


def config_save(db_path: str, patch: dict) -> dict:
    now = time.strftime("%Y-%m-%dT%H:%M:%S")
    with _LOCK, _connect(db_path) as con:
        con.execute(
            "CREATE TABLE IF NOT EXISTS system_settings (category TEXT NOT NULL, key TEXT NOT NULL, "
            "value TEXT, updated_at TEXT, PRIMARY KEY (category, key))"
        )
        for key, value in (patch or {}).items():
            con.execute(
                "INSERT INTO system_settings (category, key, value, updated_at) VALUES (?,?,?,?) "
                "ON CONFLICT(category, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
                (CATEGORY, str(key), json.dumps(value, ensure_ascii=False), now),
            )
        con.commit()
    return config_get(db_path)
