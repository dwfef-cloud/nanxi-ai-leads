"""数字人任务的编排层：提交、推进、取消、送发布。

并发口径
--------
本机 MuseTalk 独占 GPU，同时跑两个必然 OOM，所以 local 只给 1 个许可；
平台算在别人机器上，允许 3 个并发，防止一次点十个把积分烧光。

状态机
------
queued（已提交，等许可）→ running（上传 / 合成 / 落盘）→ done | failed | canceled
前端只轮询 status 与 stage，不解析日志猜进度。日志是给人看的证据，不是数据源。

送发布的边界
------------
生成完成不等于发布。这里只把成片写成一条 publish 任务（status=draft），账号
和排期留给用户在「作品发布」确认——那条链路的执行器明确要求「用户已点过启动」。
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from typing import Any

from app.digital_human import store
from app.digital_human.engines import EngineUnavailable, LocalMusetalkEngine, QuantvEngine

ENGINES = {LocalMusetalkEngine.key: LocalMusetalkEngine, QuantvEngine.key: QuantvEngine}
_SEM = {"local": threading.Semaphore(1), "quantv": threading.Semaphore(3)}
_STOP: set[str] = set()
_STOP_LOCK = threading.Lock()


def _config(db_path: str) -> dict:
    return store.config_get(db_path)


def engines_status(db_path: str) -> dict:
    """两个引擎各自能不能用，以及为什么不能用——原因要能直接展示给用户。"""
    cfg = _config(db_path)
    items = []
    for key, cls in ENGINES.items():
        state = cls(cfg).probe()
        items.append({"key": key, "label": cls.label, **state})
    return {"success": True, "engines": items, "config": _public_config(cfg)}


def _public_config(cfg: dict) -> dict:
    """返回给前端时把密钥遮掉，只留是否已配。"""
    out = dict(cfg)
    key = str(out.pop("quantv_api_key", "") or "")
    out["quantv_key_configured"] = bool(key)
    return out


def settings_save(db_path: str, patch: dict) -> dict:
    allowed = {
        "local_dir", "local_base_url", "local_results_dir", "bbox_shift",
        "extra_margin", "parsing_mode", "quantv_base_url", "quantv_api_key",
        "default_engine", "quantv_figure_id",
    }
    clean = {k: v for k, v in (patch or {}).items() if k in allowed}
    store.config_save(db_path, clean)
    return {"success": True, "config": _public_config(_config(db_path))}


def submit(db_path: str, payload: dict) -> dict:
    data = payload or {}
    engine = str(data.get("engine") or "").strip()
    if engine not in ENGINES:
        return {"success": False, "error": f"未知引擎：{engine or '（空）'}"}

    avatar = str(data.get("avatarPath") or "").strip()
    audio = str(data.get("audioPath") or "").strip()
    if not avatar or not os.path.isfile(avatar):
        return {"success": False, "error": "请先选择形象视频（正脸、光线均匀，10-30 秒）"}
    if not audio or not os.path.isfile(audio):
        return {"success": False, "error": "请先选择配音音频（16kHz 单声道，时长与形象视频接近）"}

    task = store.create(
        db_path,
        engine=engine,
        status="queued",
        stage="已提交",
        progress=0,
        avatar_path=avatar,
        audio_path=audio,
        script=str(data.get("script") or ""),
        title=str(data.get("title") or ""),
        description=str(data.get("description") or ""),
    )
    threading.Thread(
        target=_worker, args=(db_path, task["id"], engine), daemon=True, name=f"dh-{task['id']}"
    ).start()
    return {"success": True, "task": task}


def status(db_path: str, task_id: str) -> dict:
    task = store.get(db_path, str(task_id or ""))
    if not task:
        return {"success": False, "error": "任务不存在"}
    return {"success": True, "task": task}


def list_tasks(db_path: str, limit: int = 20) -> dict:
    return {"success": True, "tasks": store.list_tasks(db_path, limit)}


def cancel(db_path: str, task_id: str) -> dict:
    task_id = str(task_id or "")
    task = store.get(db_path, task_id)
    if not task:
        return {"success": False, "error": "任务不存在"}
    if task.get("status") in ("done", "failed", "canceled"):
        return {"success": True, "task": task}
    with _STOP_LOCK:
        _STOP.add(task_id)
    store.update(db_path, task_id, status="canceled", stage="已取消", finished_ms=_now_ms())
    store.append_log(db_path, task_id, "用户取消")
    return {"success": True, "task": store.get(db_path, task_id)}


def _now_ms() -> int:
    return int(time.time() * 1000)


def _is_stopped(task_id: str) -> bool:
    with _STOP_LOCK:
        return task_id in _STOP


def _worker(db_path: str, task_id: str, engine_key: str) -> None:
    def log(line: str) -> None:
        store.append_log(db_path, task_id, line)

    def stage(text: str, pct: int) -> None:
        store.update(db_path, task_id, stage=text, progress=max(0, min(100, int(pct))))
        log(f"[{text}] {pct}%")

    sem = _SEM[engine_key]
    sem.acquire()
    try:
        if _is_stopped(task_id):
            return
        task = store.get(db_path, task_id) or {}
        store.update(db_path, task_id, status="running", started_ms=_now_ms(), stage="开始", progress=3)
        log(f"engine={engine_key} avatar={task.get('avatar_path')} audio={task.get('audio_path')}")
        engine = ENGINES[engine_key](_config(db_path))
        output = engine.run(
            task,
            on_log=log,
            on_stage=stage,
            should_stop=lambda: _is_stopped(task_id),
        )
        if _is_stopped(task_id):
            return
        store.update(
            db_path, task_id,
            status="done", stage="完成", progress=100,
            output_path=str(output), finished_ms=_now_ms(),
        )
        log(f"DONE -> {output}")
    except EngineUnavailable as exc:
        if _is_stopped(task_id):
            return
        store.update(
            db_path, task_id,
            status="failed", stage="失败", error=str(exc), finished_ms=_now_ms(),
        )
        log(f"FAILED: {exc}")
    except Exception as exc:  # noqa: BLE001 - 任何异常都要落成用户看得懂的失败态
        if _is_stopped(task_id):
            return
        store.update(
            db_path, task_id,
            status="failed", stage="失败", error=f"{type(exc).__name__}: {exc}",
            finished_ms=_now_ms(),
        )
        log(f"FAILED: {type(exc).__name__}: {exc}")
    finally:
        with _STOP_LOCK:
            _STOP.discard(task_id)
        sem.release()


def to_publish(db_path: str, task_id: str, extra: dict | None = None) -> dict:
    """把成片写成一条作品发布任务（draft），账号与排期留给用户确认。"""
    from app.api import task_store

    task = store.get(db_path, str(task_id or ""))
    if not task:
        return {"success": False, "error": "任务不存在"}
    if task.get("status") != "done":
        return {"success": False, "error": "还没有成片，无法送入发布队列"}
    output = str(task.get("output_path") or "")
    if not output or not os.path.isfile(output):
        return {"success": False, "error": f"成片文件不在了：{output}"}

    extra = extra or {}
    title = str(extra.get("title") or task.get("title") or "").strip()
    desc = str(extra.get("description") or task.get("description") or "").strip()
    media_id = f"media_{_now_ms()}"
    media = {
        "id": media_id,
        "type": "video",
        "filePath": output,
        "filePaths": [output],
        "name": os.path.basename(output),
        "size": os.path.getsize(output),
        "origin": "digital_human",
    }
    item = {
        "id": f"item_{_now_ms()}",
        "media": media,
        "accountId": str(extra.get("accountId") or ""),
        "accountName": "",
        "title": title,
        "description": desc,
        "status": "ready",
        "error": "",
    }

    record = _load_recent_publish(db_path) or _blank_publish()
    record.setdefault("items", []).append(item)
    record.setdefault("mediaList", []).append(media)
    record["_queueInitialized"] = True
    if not record.get("name"):
        record["name"] = f"作品发布 {time.strftime('%m-%d %H:%M')}"
    if not record.get("id"):
        record["id"] = f"work_publish_{_now_ms()}"
    record["status"] = "draft"

    saved = task_store.save_task(db_path, "publish", record)
    if not saved.get("success", True):
        return {"success": False, "error": saved.get("error") or "写入发布任务失败"}
    store.update(db_path, task["id"], publish_task_id=str(record["id"]))
    return {
        "success": True,
        "publishTaskId": record["id"],
        "publishTaskName": record["name"],
        "count": len(record["items"]),
        "note": "已加入发布队列草稿，请到「作品发布」选择账号并确认后排期",
    }


def _blank_publish() -> dict:
    """与前端「作品发布」新建任务时的默认结构保持一致，避免读回时字段缺失。"""
    return {
        "name": f"作品发布 {time.strftime('%m-%d %H:%M')}",
        "mediaType": "video",
        "assignmentMode": "round_robin",
        "publishOptions": {},
        "schedule": {"enabled": False, "runAt": None},
        "accountOptions": {},
        "planDefaults": {"mode": "same", "gapMinutes": 120, "perAccount": True},
        "selectedAccounts": [],
        "mediaList": [],
        "seedTitle": "",
        "seedDesc": "",
        "similarity": 30,
        "publishMode": "interval",
        "staggerMinSec": 60,
        "staggerMaxSec": 180,
        "items": [],
        "_queueInitialized": False,
    }


def _load_recent_publish(db_path: str) -> dict | None:
    """接到最近一条未完成的发布任务上；没有就新建，避免每次成片都建一张空任务。"""
    try:
        with sqlite3.connect(db_path, timeout=10) as con:
            row = con.execute(
                "SELECT payload FROM tasks WHERE task_type='work_publish' "
                "AND status NOT IN ('completed','failed') ORDER BY updated_at DESC LIMIT 1"
            ).fetchone()
    except sqlite3.Error:
        return None
    if not row or not row[0]:
        return None
    try:
        record = json.loads(row[0])
    except (TypeError, ValueError):
        return None
    return record if isinstance(record, dict) else None
