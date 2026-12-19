"""数字人任务的编排层：配音 → 口播 → 剪辑 → 送发布。

并发口径
--------
本机 MuseTalk 独占 GPU，同时跑两个必然 OOM，所以 local 只给 1 个许可；
平台算在别人机器上，允许 3 个并发，防止一次点十个把积分烧光。

状态机
------
queued（已提交，等许可）→ running（配音 / 上传 / 合成 / 剪辑）→ done | failed | canceled
前端只轮询 status 与 stage，不解析日志猜进度。日志是给人看的证据，不是数据源。

为什么把配音和剪辑都放进来
--------------------------
用户在页面上点的是「生成口播视频」，不是「上传一个 wav 再上传一个 mp4」。
中间这几步如果推给用户手动做，链路就断了；放进 worker 里，一次提交只等一个
结果，失败也能定位到具体是哪一步（stage 字段就是为此存在的）。

送发布的边界
------------
生成完成不等于发布。这里只把成片写成一条 publish 任务（status=draft），账号
和排期留给用户在「作品发布」确认——那条链路的执行器明确要求「用户已点过启动」。
"""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

from app.digital_human import editor, store, tts
from app.digital_human.engines import EngineUnavailable, LocalMusetalkEngine, QuantvEngine

ENGINES = {LocalMusetalkEngine.key: LocalMusetalkEngine, QuantvEngine.key: QuantvEngine}
_SEM = {"local": threading.Semaphore(1), "quantv": threading.Semaphore(3)}
_STOP: set[str] = set()
_STOP_LOCK = threading.Lock()


def _config(db_path: str) -> dict:
    return store.config_get(db_path)


def _work_dir() -> Path:
    from app.paths import DATA_DIR

    folder = Path(DATA_DIR) / "digital_human"
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def engines_status(db_path: str) -> dict:
    """两个引擎各自能不能用，以及为什么不能用——原因要能直接展示给用户。"""
    cfg = _config(db_path)
    items = []
    for key, cls in ENGINES.items():
        state = cls(cfg).probe()
        items.append({"key": key, "label": cls.label, **state})
    return {
        "success": True,
        "engines": items,
        "config": _public_config(cfg),
        "voices": tts.voices_status(),
        "editor": editor.probe(),
        "styles": [{"key": k, **v} for k, v in editor.SUBTITLE_STYLES.items()],
    }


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
        "default_engine", "quantv_figure_id", "default_voice", "default_canvas",
        "quantv_duration", "quantv_poll_seconds",
    }
    clean = {k: v for k, v in (patch or {}).items() if k in allowed}
    store.config_save(db_path, clean)
    return {"success": True, "config": _public_config(_config(db_path))}


def normalize_post(raw: Any) -> dict:
    """剪辑参数的唯一入口：前端传什么都收敛成一套确定字段，worker 不再做判断。"""
    data = raw if isinstance(raw, dict) else {}
    canvas = str(data.get("canvas") or "9:16")
    if canvas not in editor.CANVAS:
        canvas = "9:16"
    style = str(data.get("style") or "default")
    if style not in editor.SUBTITLE_STYLES:
        style = "default"
    try:
        font_size = int(data.get("fontSize") or editor.FONT_SIZE_DEFAULT)
    except (TypeError, ValueError):
        font_size = editor.FONT_SIZE_DEFAULT

    def _num(key: str, default: int, low: int, high: int) -> int:
        try:
            return max(low, min(high, int(data.get(key, default))))
        except (TypeError, ValueError):
            return default

    return {
        "enabled": bool(data.get("enabled")),
        "canvas": canvas,
        "subtitles": bool(data.get("subtitles", True)),
        "fontSize": max(16, min(72, font_size)),
        "style": style,
        "highlight": str(data.get("highlight") or "").strip()[:60],
        "bgm": str(data.get("bgm") or "").strip(),
        "bgmVolume": _num("bgmVolume", editor.BGM_VOLUME_DEFAULT, 0, 100),
        "autoCut": bool(data.get("autoCut")),
    }


def submit(db_path: str, payload: dict) -> dict:
    data = payload or {}
    engine = str(data.get("engine") or "").strip()
    if engine not in ENGINES:
        return {"success": False, "error": f"未知引擎：{engine or '（空）'}"}

    avatar = str(data.get("avatarPath") or "").strip()
    if not avatar or not os.path.isfile(avatar):
        return {"success": False, "error": "请先选择形象视频（正脸、光线均匀，10-30 秒）"}

    audio = str(data.get("audioPath") or "").strip()
    script = str(data.get("script") or "").strip()
    if audio and not os.path.isfile(audio):
        audio = ""
    if not audio and not script:
        return {"success": False, "error": "配音音频和口播稿至少给一个：没有现成音频时我来合成"}

    voice = data.get("voice") if isinstance(data.get("voice"), dict) else {}
    spec = {
        "voice": {
            "key": str(voice.get("key") or "huihui"),
            "rate": int(voice.get("rate") or 100),
            "volume": int(voice.get("volume") or 100),
        },
        "audioSource": "file" if audio else "tts",
        "post": normalize_post(data.get("post")),
    }

    task = store.create(
        db_path,
        engine=engine,
        status="queued",
        stage="已提交",
        progress=0,
        avatar_path=avatar,
        audio_path=audio,
        script=script,
        title=str(data.get("title") or ""),
        description=str(data.get("description") or ""),
        spec=json.dumps(spec, ensure_ascii=False),
    )
    threading.Thread(
        target=_worker, args=(db_path, task["id"], engine), daemon=True, name=f"dh-{task['id']}"
    ).start()
    return {"success": True, "task": task}


def status(db_path: str, task_id: str) -> dict:
    task = store.get(db_path, str(task_id or ""))
    if not task:
        return {"success": False, "error": "任务不存在"}
    return {"success": True, "task": with_preview(task)}


def list_tasks(db_path: str, limit: int = 20) -> dict:
    return {"success": True, "tasks": [with_preview(t) for t in store.list_tasks(db_path, limit)]}


def with_preview(task: dict) -> dict:
    """给前端一个能直接塞进 <video> 的相对地址。

    成片都在 DATA_DIR/digital_human 下，`/dh-output` 就挂在这个目录，所以
    只要文件名。以前前端拼 /dh-output/<task_id>，一旦输出换了后缀就会 404。
    不在这个目录里的路径（比如用户从别处导入的素材）一律不给 URL——
    给了也是 404，前端还会以为是生成失败。
    """
    out = dict(task or {})
    root = _work_dir().resolve()
    for field in ("output_path", "raw_path"):
        path = str(out.get(field) or "")
        url = ""
        if path and os.path.isfile(path):
            try:
                if root in Path(path).resolve().parents:
                    url = "/dh-output/" + Path(path).name
            except OSError:
                url = ""
        out[field.replace("_path", "_url")] = url
    return out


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


def import_video(db_path: str, payload: dict) -> dict:
    """把外部已有的口播成片导入成一条任务。

    为什么需要它：平台（或别的工具）已经生成好的片子，用户想用这里的字幕、
    配乐、发布队列继续处理。导入后它就是一条 done 任务，后面所有卡片都能用，
    但不会重跑 GPU——这是「导入」和「生成」的区别。
    """
    data = payload or {}
    src = str(data.get("path") or "").strip()
    if not src or not os.path.isfile(src):
        return {"success": False, "error": "请先选择一个视频文件"}

    task_id = f"dh_imp_{int(time.time() * 1000)}"
    target = _work_dir() / f"{task_id}.mp4"
    try:
        shutil.copyfile(src, target)
    except OSError as exc:
        return {"success": False, "error": f"复制视频失败：{exc}"}

    task = store.create(
        db_path, id=task_id, engine="import", status="done", stage="已导入", progress=100,
        avatar_path="", audio_path="", script=str(data.get("script") or ""),
        title=str(data.get("title") or ""), description=str(data.get("description") or ""),
        output_path=str(target), raw_path=str(target), finished_ms=_now_ms(),
        spec=json.dumps({"post": normalize_post(data.get("post")), "importedFrom": src}, ensure_ascii=False),
    )
    store.append_log(db_path, task_id, f"导入 {src} -> {target}")
    return {"success": True, "task": with_preview(task)}


def render(db_path: str, payload: dict) -> dict:
    """对已完成任务重新剪辑（改画布 / 字幕 / 配乐都走这里，不重新跑 GPU 推理）。"""
    data = payload or {}
    task = store.get(db_path, str(data.get("id") or ""))
    if not task:
        return {"success": False, "error": "任务不存在"}
    raw = str(task.get("raw_path") or "") or str(task.get("output_path") or "")
    if not raw or not os.path.isfile(raw):
        return {"success": False, "error": "这条任务没有可剪辑的原始视频，请先生成口播视频"}

    post = normalize_post({**(data.get("post") or {}), "enabled": True})
    final = str(_work_dir() / f"{task['id']}.mp4")
    target = str(_work_dir() / f"{task['id']}.cut.mp4")

    try:
        source = raw
        if post["autoCut"]:
            source = editor.trim_silence(raw, target, on_log=lambda line: store.append_log(db_path, task["id"], line))
        editor.render(
            source, final,
            canvas=post["canvas"],
            subtitle_text=str(task.get("script") or "") if post["subtitles"] else "",
            font_size=post["fontSize"],
            style=post["style"],
            highlight=post["highlight"],
            bgm=post["bgm"],
            bgm_volume=post["bgmVolume"],
            on_log=lambda line: store.append_log(db_path, task["id"], line),
        )
    except editor.EditError as exc:
        return {"success": False, "error": str(exc)}
    except Exception as exc:  # noqa: BLE001
        return {"success": False, "error": f"剪辑失败：{type(exc).__name__}: {exc}"}

    store.update(
        db_path, task["id"],
        output_path=final, raw_path=raw, spec=json.dumps(
            {**(_spec(task)), "post": post}, ensure_ascii=False
        ),
    )
    return {"success": True, "task": with_preview(store.get(db_path, task["id"]) or {})}


def _spec(task: dict) -> dict:
    try:
        data = json.loads(str(task.get("spec") or "{}"))
        return data if isinstance(data, dict) else {}
    except ValueError:
        return {}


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
        spec = _spec(task)
        post = normalize_post(spec.get("post"))
        store.update(db_path, task_id, status="running", started_ms=_now_ms(), stage="准备素材", progress=3)
        log(f"engine={engine_key} avatar={task.get('avatar_path')}")

        # 1) 配音：没有现成音频就用文案合成，时长决定字幕总轴
        audio = str(task.get("audio_path") or "")
        if not audio:
            voice = spec.get("voice") or {}
            stage("配音合成", 6)
            out = _work_dir() / "audio" / f"{task_id}.wav"
            result = tts.synthesize(
                str(task.get("script") or ""), str(out),
                voice=str(voice.get("key") or "huihui"),
                rate_percent=int(voice.get("rate") or 100),
                volume_percent=int(voice.get("volume") or 100),
            )
            audio = result["path"]
            store.update(db_path, task_id, audio_path=audio)
            log(f"配音完成 {result['duration']}s，{result['chars']} 字，音色 {result['voice']}")
            if result["duration"] > 600:
                raise EngineUnavailable("配音时长超过 600 秒，请拆分文案后再生成")
        if _is_stopped(task_id):
            return

        # 2) 口播：交给引擎（本机 MuseTalk / 平台），产物落 DATA_DIR/digital_human
        engine = ENGINES[engine_key](_config(db_path))
        task = store.get(db_path, task_id) or {}
        raw = engine.run(
            task,
            on_log=log,
            on_stage=stage,
            should_stop=lambda: _is_stopped(task_id),
        )
        if _is_stopped(task_id):
            return
        log(f"口播原片 -> {raw}")

        # 3) 剪辑：只有用户开了才做，否则原片就是成片（不让"什么都没改"显得像处理过）
        output = str(raw)
        raw_path = str(raw)
        if post["enabled"]:
            stage("剪辑成片", 82)
            keep = str(_work_dir() / f"{task_id}.raw.mp4")
            if os.path.abspath(raw) != os.path.abspath(keep):
                if os.path.isfile(keep):
                    os.remove(keep)
                shutil.move(raw, keep)
                raw_path = keep
            source = raw_path
            if post["autoCut"]:
                cut = str(_work_dir() / f"{task_id}.cut.mp4")
                source = editor.trim_silence(raw_path, cut, on_log=log)
            output = str(_work_dir() / f"{task_id}.mp4")
            editor.render(
                source, output,
                canvas=post["canvas"],
                subtitle_text=str(task.get("script") or "") if post["subtitles"] else "",
                font_size=post["fontSize"],
                style=post["style"],
                highlight=post["highlight"],
                bgm=post["bgm"],
                bgm_volume=post["bgmVolume"],
                on_log=log,
            )

        store.update(
            db_path, task_id,
            status="done", stage="完成", progress=100,
            output_path=output, raw_path=raw_path, finished_ms=_now_ms(),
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
