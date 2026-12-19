"""QuantvEngine（聚合 AI 平台）单元测试。

全部用本地 HTTP stub 跑真实 httpx 调用路径，不发外网、不扣积分。
接口契约见 docs/quantv-api-contract.md。
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from app.digital_human.engines import EngineUnavailable, QuantvEngine


class _Stub(BaseHTTPRequestHandler):
    """模拟平台：探测 / 上传 / 提交 / 轮询 / 下载。状态存在类变量里。"""

    state: dict = {}

    def log_message(self, *args):
        pass

    def _send(self, code, body, content_type="application/json"):
        raw = json.dumps(body, ensure_ascii=False).encode() if isinstance(body, (dict, list)) else body
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _auth_ok(self):
        return self.headers.get("Authorization") == "Bearer sk-test"

    def do_GET(self):
        path = self.path.split("?")[0]
        # 成片直链在 CDN，真实环境不带鉴权；stub  likewise 放行
        if path.endswith("/final.mp4"):
            return self._send(200, b"FAKE-MP4-BYTES", content_type="video/mp4")
        if not self._auth_ok():
            return self._send(401, {"message": "登录凭证无效"})
        if path.endswith("/digital-human-config"):
            return self._send(200, {"copywriting": {}})
        if path.endswith("/digital-human/video-tasks"):
            self.state["polls"] = self.state.get("polls", 0) + 1
            # 第一次 queued，第二次 completed，验证轮询
            status = "completed" if self.state["polls"] >= 2 else "queued"
            return self._send(200, {"items": [{
                "id": "task-1", "status": status,
                "results": json.dumps(["http://127.0.0.1:%d/final.mp4" % self.server.server_port]),
                "errorMsg": "",
            }]})
        if path.endswith("/final.mp4"):
            return self._send(200, b"FAKE-MP4-BYTES", content_type="video/mp4")
        return self._send(404, {"message": "not found"})

    def do_POST(self):
        if not self._auth_ok():
            return self._send(401, {"message": "登录凭证无效"})
        path = self.path.split("?")[0]
        length = int(self.headers.get("Content-Length") or 0)
        self.rfile.read(length)  # 消费 body（含 multipart）
        if path.endswith("/content-replace/upload-video"):
            return self._send(201, {"url": "https://cdn.quantv.com/temp/video_test.mp4"})
        if path.endswith("/digital-human/audio-history/upload"):
            return self._send(201, {"audioUrl": "https://cdn.quantv.com/temp/audio_test.mp3"})
        if path.endswith("/digital-human/generate-video"):
            self.state["submitted"] = True
            return self._send(200, {"id": "task-1"})
        return self._send(404, {"message": "not found"})


@pytest.fixture()
def stub(monkeypatch):
    _Stub.state = {}
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Stub)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = "http://127.0.0.1:%d/models-api" % server.server_port
    monkeypatch.setattr(QuantvEngine, "DEFAULT_BASE", base)
    monkeypatch.setattr(QuantvEngine, "DEFAULT_MODEL_ID", "model-test")
    yield base, _Stub.state
    server.shutdown()
    server.server_close()


def _cfg(base):
    return {"quantv_base_url": base, "quantv_api_key": "sk-test", "quantv_poll_seconds": 1}


def test_probe_ok_with_key(stub):
    base, _ = stub
    state = QuantvEngine(_cfg(base)).probe()
    assert state["available"] is True
    assert state["modelId"] == "model-test"


def test_probe_missing_key():
    state = QuantvEngine({"quantv_base_url": "http://x"}).probe()
    assert state["available"] is False
    assert "密钥" in state["reason"]


def test_probe_bad_key(stub):
    base, _ = stub
    state = QuantvEngine({"quantv_base_url": base, "quantv_api_key": "bad"}).probe()
    assert state["available"] is False
    assert "密钥无效" in state["reason"]


def test_run_full_flow(stub, tmp_path, monkeypatch):
    base, state = stub
    avatar = tmp_path / "avatar.mp4"
    avatar.write_bytes(b"video")
    audio = tmp_path / "audio.mp3"
    audio.write_bytes(b"audio")
    # 让成片落到 tmp 目录，别写真实 DATA_DIR
    monkeypatch.setattr(
        "app.paths.DATA_DIR", str(tmp_path), raising=False
    )
    engine = QuantvEngine(_cfg(base))
    logs = []
    out = engine.run(
        {"id": "dh-test", "avatar_path": str(avatar), "audio_path": str(audio)},
        on_log=logs.append,
    )
    assert state.get("submitted") is True, "应提交过 generate-video"
    assert state.get("polls", 0) >= 2, "应轮询到 completed"
    assert out.endswith("dh-test.mp4")
    with open(out, "rb") as fh:
        assert fh.read() == b"FAKE-MP4-BYTES"
    assert any("uploaded video" in line for line in logs)


def test_run_refuses_missing_files(stub):
    base, _ = stub
    engine = QuantvEngine(_cfg(base))
    with pytest.raises(EngineUnavailable, match="形象视频"):
        engine.run({"id": "x", "avatar_path": "", "audio_path": ""})


def test_business_error_is_surfaced(stub, monkeypatch):
    """积分不足这类业务错误要原样回显，不能吞成通用异常。"""
    base, state = stub
    # 让提交返回 400 业务错误
    original = _Stub.do_POST

    def fake_post(self):
        if self.path.endswith("/digital-human/generate-video"):
            if not self._auth_ok():
                return self._send(401, {"message": "登录凭证无效"})
            return self._send(400, {"message": "积分不足，需要 1.8 积分，当前余额 1.495 积分"})
        return original(self)

    monkeypatch.setattr(_Stub, "do_POST", fake_post)
    engine = QuantvEngine(_cfg(base))
    # 用真实文件
    import tempfile, os

    fd, ap = tempfile.mkstemp(suffix=".mp4")
    os.write(fd, b"v")
    os.close(fd)
    fd, au = tempfile.mkstemp(suffix=".mp3")
    os.write(fd, b"a")
    os.close(fd)
    with pytest.raises(EngineUnavailable, match="积分不足"):
        engine.run({"id": "x", "avatar_path": ap, "audio_path": au})
