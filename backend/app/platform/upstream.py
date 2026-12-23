"""上游上游平台 AI（ggai.quantv.com /models-api）客户端。

平台方统一持有上游 Key（存 upstream_keys 表，仅服务端可见，绝不下发前端）。
客户不接触上游平台账号：素材上传、提交生成、查询结果、转存成片都由平台后端代做。

环境变量：
  PLATFORM_UPSTREAM=mock   走内置 MockPanda（本地开发 / 自动化测试，不连外网）
  PANDA_API_BASE=...       上游地址，默认 https://ggai.quantv.com/models-api
"""
from __future__ import annotations

import json
import os
import secrets
import threading
import time
from typing import Any

import httpx

from app.platform import store

DEFAULT_BASE = "https://ggai.quantv.com/models-api"
_MODELS_TTL = 300.0
_MODELS_CACHE: dict[str, Any] = {"ts": 0.0, "items": []}
_MODELS_LOCK = threading.RLock()


class UpstreamError(Exception):
    def __init__(self, message: str, status: int = 0) -> None:
        super().__init__(message)
        self.message = message
        self.status = status


def mode() -> str:
    return "mock" if os.getenv("PLATFORM_UPSTREAM", "").strip().lower() == "mock" else "panda"


def _base() -> str:
    return os.getenv("PANDA_API_BASE", DEFAULT_BASE).rstrip("/")


def _parse_schema(raw: Any) -> list[dict[str, Any]]:
    if isinstance(raw, list):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            obj = json.loads(raw)
        except (ValueError, TypeError):
            return []
        params = obj.get("params") if isinstance(obj, dict) else obj
        return [p for p in params if isinstance(p, dict)] if isinstance(params, list) else []
    return []


def _normalize_model(it: dict[str, Any]) -> dict[str, Any] | None:
    mid = str(it.get("id") or "").strip()
    if not mid:
        return None
    if it.get("enabled") is False or it.get("isDeleted") is True:
        return None
    schema = _parse_schema(it.get("genParams"))
    return {
        "id": mid,
        "title": str(it.get("title") or mid),
        "type": str(it.get("type") or "video"),
        "description": str(it.get("description") or ""),
        "icon": str(it.get("icon") or ""),
        "schema": schema,
        "priceUnit": str(it.get("priceUnit") or ""),
        "pricePerMillion": it.get("pricePerMillion"),
        "sortWeight": it.get("sortWeight") or 0,
    }


def get_models(force: bool = False) -> list[dict[str, Any]]:
    if mode() == "mock":
        return [dict(m, schema=[dict(p) for p in m["schema"]]) for m in MOCK_MODELS]
    with _MODELS_LOCK:
        now = time.time()
        if not force and _MODELS_CACHE["items"] and now - _MODELS_CACHE["ts"] < _MODELS_TTL:
            return list(_MODELS_CACHE["items"])
    try:
        r = httpx.get(_base() + "/models", params={"page": 1, "pageSize": 100}, timeout=15.0)
        if r.status_code != 200:
            raise UpstreamError(f"模型列表获取失败（HTTP {r.status_code}）", r.status_code)
        data = r.json()
    except UpstreamError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise UpstreamError("连接上游模型服务失败，请稍后重试") from exc
    items = []
    for it in data.get("items") or []:
        if isinstance(it, dict):
            m = _normalize_model(it)
            if m:
                items.append(m)
    with _MODELS_LOCK:
        _MODELS_CACHE["ts"] = time.time()
        _MODELS_CACHE["items"] = items
    return list(items)


def find_model(model_id: str) -> dict[str, Any]:
    for m in get_models():
        if m["id"] == model_id:
            return m
    # 缓存里没有时强制刷新一次（上游可能刚上新）
    for m in get_models(force=True):
        if m["id"] == model_id:
            return m
    raise UpstreamError("所选模型不存在或已下架，请刷新后重试", 404)


# ---------------- Key 池 ----------------
def _active_keys() -> list[dict[str, Any]]:
    store.ensure_db()
    with store.read() as conn:
        rows = conn.execute(
            "SELECT id, label, api_key FROM upstream_keys WHERE status='active' ORDER BY priority ASC, id ASC"
        ).fetchall()
    return [{"id": r["id"], "label": r["label"], "api_key": r["api_key"]} for r in rows]


def _mark_key_used(key_id: int) -> None:
    try:
        with store.tx() as conn:
            conn.execute("UPDATE upstream_keys SET last_used_at=? WHERE id=?", (store.now_iso(), key_id))
    except Exception:  # noqa: BLE001
        pass


def _mark_key_error(key_id: int, message: str) -> None:
    try:
        with store.tx() as conn:
            conn.execute(
                "UPDATE upstream_keys SET last_error=?, last_used_at=? WHERE id=?",
                (message[:300], store.now_iso(), key_id),
            )
    except Exception:  # noqa: BLE001
        pass


def _error_text(r: httpx.Response) -> str:
    try:
        data = r.json()
    except Exception:  # noqa: BLE001
        data = None
    if isinstance(data, dict):
        for k in ("message", "error", "errorMsg", "msg"):
            v = data.get(k)
            if isinstance(v, str) and v.strip():
                return v.strip()
    text = (r.text or "").strip()
    return text[:200] if text and not text.startswith("<") else f"HTTP {r.status_code}"


def _with_key(method: str, path: str, *, json_body: Any = None, timeout: float = 30.0) -> Any:
    keys = _active_keys()
    if not keys:
        raise UpstreamError("平台尚未配置上游 Key，请联系运营在后台配置", 503)
    last_err: UpstreamError | None = None
    url = _base() + path
    with httpx.Client(timeout=timeout) as client:
        for k in keys:
            headers = {"Authorization": "Bearer " + k["api_key"], "X-Key": k["api_key"]}
            try:
                if method == "GET":
                    r = client.get(url, headers=headers)
                else:
                    r = client.post(url, headers=headers, json=json_body)
            except Exception as exc:  # noqa: BLE001
                last_err = UpstreamError(f"连接上游失败：{exc}")
                continue
            if r.status_code in (401, 403):
                _mark_key_error(k["id"], f"鉴权失败 HTTP {r.status_code}")
                last_err = UpstreamError("上游平台鉴权失败：请检查平台上游 Key 是否有效", 502)
                continue
            if r.status_code == 429:
                _mark_key_error(k["id"], "上游限流 429")
                last_err = UpstreamError("上游平台繁忙（限流），请稍后重试", 429)
                continue
            if r.status_code >= 400:
                raise UpstreamError(_error_text(r), r.status_code)
            _mark_key_used(k["id"])
            try:
                return r.json()
            except Exception as exc:  # noqa: BLE001
                raise UpstreamError("上游返回内容无法解析") from exc
    raise last_err or UpstreamError("上游平台暂时不可用，请稍后重试", 502)


# ---------------- 账户余额（仅网页登录令牌可查） ----------------
def fetch_balance(session_token: str) -> float:
    """查询上游平台账户积分余额。

    注意：API Key（X-Key / 平台 Key 池）没有余额查询权限（401），
    这里用的是 ggai.quantv.com 网页端登录后的会话令牌（Bearer JWT）。
    返回积分数（float）。
    """
    tok = str(session_token or "").strip()
    if not tok:
        raise UpstreamError("未配置上游网页登录令牌", 401)
    if tok.lower().startswith("bearer "):
        tok = tok[7:].strip()
    if tok.lower().startswith(("sk_", "sk-")):
        raise UpstreamError("这是上游 API Key（sk_ 开头），只能用于生成、不能查余额；请填网页登录后的 token（eyJ 开头）", 400)
    path = os.getenv("PANDA_BALANCE_PATH", "/users/me/balance")
    url = _base() + path
    try:
        r = httpx.get(url, headers={"Authorization": "Bearer " + tok, "Accept": "application/json"}, timeout=12.0)
    except Exception as exc:  # noqa: BLE001
        raise UpstreamError("连接上游平台失败：%s" % exc) from exc
    if r.status_code in (401, 403):
        raise UpstreamError("上游登录令牌已失效，请重新登录 ggai.quantv.com 后粘贴新的令牌", 401)
    if r.status_code >= 400:
        raise UpstreamError("查询余额失败：" + _error_text(r), r.status_code)
    try:
        data = r.json()
    except Exception as exc:  # noqa: BLE001
        raise UpstreamError("余额返回内容无法解析") from exc
    raw: Any = data
    if isinstance(data, dict) and "balance" not in data and isinstance(data.get("data"), dict):
        raw = data["data"]
    val: Any = None
    if isinstance(raw, dict):
        for k in ("balance", "points", "remaining", "available", "total"):
            if raw.get(k) is not None:
                val = raw.get(k)
                break
    elif isinstance(raw, (int, float)):
        val = raw
    try:
        return float(val)
    except (TypeError, ValueError) as exc:
        raise UpstreamError("余额返回内容缺少 balance 字段") from exc


# ---------------- 素材上传 ----------------
def upload_media(data: bytes, filename: str, content_type: str) -> str:
    """上传素材到上游 OSS（临时桶），返回可被生成参数引用的公网 URL。"""
    if mode() == "mock":
        ext = os.path.splitext(filename or "")[1] or ".bin"
        return "mock://upload/" + secrets.token_hex(8) + ext
    keys = _active_keys()
    if not keys:
        raise UpstreamError("平台尚未配置上游 Key，请联系运营在后台配置", 503)
    last_err: UpstreamError | None = None
    with httpx.Client(timeout=httpx.Timeout(120.0, connect=10.0)) as client:
        for k in keys:
            headers = {"Authorization": "Bearer " + k["api_key"], "X-Key": k["api_key"]}
            try:
                r = client.post(_base() + "/models/oss-token-temp", headers=headers)
            except Exception as exc:  # noqa: BLE001
                last_err = UpstreamError(f"连接上游失败：{exc}")
                continue
            if r.status_code in (401, 403):
                _mark_key_error(k["id"], f"鉴权失败 HTTP {r.status_code}")
                last_err = UpstreamError("上游平台鉴权失败：请检查平台上游 Key 是否有效", 502)
                continue
            if r.status_code >= 400:
                raise UpstreamError("获取上传凭证失败：" + _error_text(r), r.status_code)
            tok = r.json() if r.content else {}
            host = str(tok.get("host") or "").rstrip("/")
            if host and not host.startswith("http"):
                host = "https://" + host
            key = str(tok.get("dir") or "") + secrets.token_hex(6) + "_" + os.path.basename(filename or "file")
            fields = {
                "OSSAccessKeyId": str(tok.get("OSSAccessKeyId") or ""),
                "policy": str(tok.get("policy") or ""),
                "signature": str(tok.get("signature") or ""),
                "key": key,
                "success_action_status": "200",
            }
            try:
                r2 = client.post(
                    host,
                    data=fields,
                    files={"file": (os.path.basename(filename or "file"), data, content_type or "application/octet-stream")},
                )
            except Exception as exc:  # noqa: BLE001
                last_err = UpstreamError(f"素材上传失败：{exc}")
                continue
            if r2.status_code not in (200, 201, 204):
                raise UpstreamError("素材上传失败：OSS 返回 HTTP %s" % r2.status_code, 502)
            _mark_key_used(k["id"])
            return host + "/" + key
    raise last_err or UpstreamError("素材上传失败，请稍后重试", 502)


# ---------------- 生成任务 ----------------
def generate(model_id: str, params: dict[str, Any], source: str = "platform") -> dict[str, Any]:
    if mode() == "mock":
        return _mock_generate(model_id, params)
    data = _with_key("POST", "/gen/generate", json_body={"modelId": model_id, "params": params, "source": source})
    if not isinstance(data, dict):
        raise UpstreamError("上游返回异常：未返回任务信息", 502)
    return data


def get_task(task_id: str) -> dict[str, Any]:
    if mode() == "mock":
        if str(task_id).startswith("mock-tts"):
            return {"id": task_id, "status": "completed", "results": json.dumps(["mock://gen/tts.mp3"])}
        return _mock_task(task_id)
    data = _with_key("GET", "/gen/tasks/" + str(task_id))
    if not isinstance(data, dict):
        raise UpstreamError("上游返回异常：任务信息无法解析", 502)
    return data


# ---------------- 上游平台 AI 能力（超级编导 / AI分析 / 文案 / 标题关键词 / 云端配音） ----------------
def ai_post(path: str, body: Any, timeout: float = 180.0) -> Any:
    """带 Key 池调用上游平台 /models-api 的 AI 接口（POST）。"""
    if mode() == "mock":
        return _mock_ai_post(path, body)
    return _with_key("POST", path, json_body=body, timeout=timeout)


def ai_get(path: str, timeout: float = 60.0) -> Any:
    """带 Key 池调用上游平台 /models-api 的 AI 接口（GET）。"""
    if mode() == "mock":
        return _mock_ai_get(path)
    return _with_key("GET", path, timeout=timeout)


def _mock_ai_post(path: str, body: Any) -> Any:
    b = body if isinstance(body, dict) else {}
    if path == "/ai-video/script-generate":
        return {"script": "【示例脚本】" + str(b.get("prompt") or "根据素材生成的口播脚本")[:80], "costPoints": 0.1}
    if path == "/store-visit-video/analyze-product":
        return {"result": "一、门店基础视觉信息\n- 示例分析结果（mock）"}
    if path == "/store-visit-video/script-generate":
        return {"script": "今天带大家来打卡一家宝藏门店（mock 脚本）。"}
    if path == "/digital-human/ai-generate":
        return {"taskId": "mock-ai-copy-1"}
    if path == "/digital-human/ai-title-tags-keywords":
        return {"taskId": "mock-ai-meta-1"}
    if path == "/digital-human/generate-tts":
        return {"id": "mock-tts-1", "status": "processing"}
    return {}


def _mock_ai_get(path: str) -> Any:
    if path.startswith("/voice-library"):
        return [{"id": "mock-voice-1", "name": "示例音色", "referenceId": "mock-ref-1", "audioUrl": ""}]
    if path.startswith("/digital-human/ai-tasks/mock-ai-meta"):
        return {"taskId": "mock-ai-meta-1", "status": "completed", "result": json.dumps({
            "title": "示例标题", "tags": "#示例标签 #好物分享",
            "keywords": {"重点词/成语词": ["示例词"], "描述词": ["示例描述"], "行动词": ["试试"], "情感词": ["安心"]},
        }, ensure_ascii=False)}
    if path.startswith("/digital-human/ai-tasks/mock-ai-copy"):
        return {"taskId": "mock-ai-copy-1", "status": "completed", "result": json.dumps(["这是 mock 生成的口播文案。"], ensure_ascii=False)}
    if path.startswith("/digital-human/ai-tasks/"):
        return {"taskId": path.rsplit("/", 1)[-1], "status": "completed", "result": ""}
    return {}


# ---------------- Mock 上游（开发 / 测试） ----------------
MOCK_MODELS: list[dict[str, Any]] = [
    {
        "id": "mock-image",
        "title": "智能图片（演示）",
        "type": "image",
        "description": "演示用图片模型",
        "icon": "",
        "priceUnit": "次",
        "pricePerMillion": 0.6,
        "sortWeight": 10,
        "schema": [
            {"key": "prompt", "type": "prompt", "label": "画面描述", "placeholder": "描述你想生成的画面"},
            {"key": "ratio", "type": "select", "label": "图片比例", "options": [
                {"label": "1:1", "value": "1:1"}, {"label": "16:9", "value": "16:9"}, {"label": "9:16", "value": "9:16"},
            ]},
            {"key": "images", "type": "referenceImages", "label": "参考图", "multiple": True, "maxSize": 6},
        ],
    },
    {
        "id": "mock-video",
        "title": "全能参考视频（演示）",
        "type": "video",
        "description": "演示用视频模型：参考图 / 参考视频 + 文案",
        "icon": "",
        "priceUnit": "秒",
        "pricePerMillion": 0.8,
        "sortWeight": 20,
        "schema": [
            {"key": "prompt", "type": "prompt", "label": "画面描述 / 口播文案", "placeholder": "描述画面或输入口播文案"},
            {"key": "images", "type": "referenceImages", "label": "参考图", "multiple": True, "maxSize": 9},
            {"key": "videos", "type": "referenceVideo", "label": "参考视频", "multiple": True, "maxSize": 3},
            {"key": "ratio", "type": "select", "label": "画面比例", "options": [
                {"label": "16:9", "value": "16:9"}, {"label": "9:16", "value": "9:16"}, {"label": "1:1", "value": "1:1"},
            ]},
            {"key": "duration", "type": "select", "label": "视频时长", "options": [
                {"label": "4秒", "value": 4}, {"label": "8秒", "value": 8}, {"label": "10秒", "value": 10},
            ]},
        ],
    },
    {
        "id": "mock-dh",
        "title": "数字人（演示）",
        "type": "video",
        "description": "演示用数字人口播模型：形象视频 + 音频",
        "icon": "",
        "priceUnit": "分钟",
        "pricePerMillion": 2.4,
        "sortWeight": 30,
        "schema": [
            {"key": "source_video_url", "type": "referenceVideo", "label": "形象视频", "multiple": False, "maxSize": 1},
            {"key": "source_audio_url", "type": "referenceAudio", "label": "口播音频", "multiple": False, "maxSize": 1},
            {"key": "duration", "type": "select", "label": "视频时长", "options": [
                {"label": "1分钟", "value": 1}, {"label": "2分钟", "value": 2},
            ]},
            {"key": "prompt", "type": "prompt", "label": "提示词（可选）", "placeholder": ""},
        ],
    },
]

_MOCK_TASKS: dict[str, dict[str, Any]] = {}
_MOCK_LOCK = threading.RLock()


def _mock_generate(model_id: str, params: dict[str, Any]) -> dict[str, Any]:
    tid = "mt_" + secrets.token_hex(6)
    fail = "__fail__" in str(params.get("prompt") or "")
    with _MOCK_LOCK:
        _MOCK_TASKS[tid] = {"polls": 0, "fail": fail, "model": model_id}
    return {"id": tid, "status": "pending", "modelId": model_id}


def _mock_task(task_id: str) -> dict[str, Any]:
    with _MOCK_LOCK:
        st = _MOCK_TASKS.get(task_id)
        if st is None:
            return {"id": task_id, "status": "failed", "errorMsg": "任务不存在"}
        st["polls"] += 1
        if st["polls"] < 2:
            return {"id": task_id, "status": "processing"}
        if st["fail"]:
            return {"id": task_id, "status": "failed", "errorMsg": "模拟上游生成失败"}
        url = "mock://gen/image.png" if st["model"] == "mock-image" else "mock://gen/video.mp4"
        return {
            "id": task_id,
            "status": "completed",
            "chargePoints": 1,
            "results": json.dumps([{"url": url}], ensure_ascii=False),
        }
