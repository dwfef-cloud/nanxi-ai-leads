"""数字人口播任务层：状态落库、引擎可用性判定、送发布的边界。

这里只测不碰网络的路径。真实推理要显存和 6GB 权重，属于人工验收
（desktop/_verify 里的脚本负责），单元测试只保证状态机与队列写入不跑偏。
"""

from __future__ import annotations

import json
import sqlite3
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from app.digital_human import service, store
from app.digital_human.engines import LocalMusetalkEngine


@pytest.fixture()
def db(tmp_path):
    path = tmp_path / "lead_system.db"
    con = sqlite3.connect(path)
    con.execute(
        "CREATE TABLE tasks (id TEXT PRIMARY KEY, task_type TEXT, status TEXT, payload TEXT, "
        "error_message TEXT, created_at TEXT, updated_at TEXT)"
    )
    con.execute(
        "CREATE TABLE system_settings (category TEXT NOT NULL, key TEXT NOT NULL, "
        "value TEXT, updated_at TEXT, PRIMARY KEY (category, key))"
    )
    con.commit()
    con.close()
    return str(path)


def test_create_and_update_roundtrip(db):
    task = store.create(db, engine="local", avatar_path="a.mp4", audio_path="b.mp3")
    assert task["status"] == "queued"
    assert task["progress"] == 0

    store.update(db, task["id"], status="running", stage="合成中", progress=40)
    again = store.get(db, task["id"])
    assert again["status"] == "running"
    assert again["stage"] == "合成中"
    assert again["progress"] == 40
    assert [t["id"] for t in store.list_tasks(db)] == [task["id"]]


def test_append_log_keeps_tail(db):
    task = store.create(db, engine="local")
    for i in range(300):
        store.append_log(db, task["id"], f"line-{i:04d}", keep=500)
    text = store.get(db, task["id"])["log_text"]
    assert len(text) <= 500
    assert "line-0299" in text
    assert "line-0000" not in text


def test_config_hides_api_key(db):
    service.settings_save(db, {"quantv_api_key": "sk-secret", "local_dir": "D:/x"})
    payload = service.engines_status(db)
    assert payload["config"]["quantv_key_configured"] is True
    assert "sk-secret" not in json.dumps(payload, ensure_ascii=False)
    assert payload["config"]["local_dir"] == "D:/x"


def test_engines_status_reports_reason_when_unavailable(db):
    payload = service.engines_status(db)
    keys = [item["key"] for item in payload["engines"]]
    assert keys == ["local", "quantv"]
    for item in payload["engines"]:
        assert item["available"] is False
        assert item["reason"]


def test_submit_rejects_missing_files(db, tmp_path):
    bad = service.submit(db, {"engine": "local"})
    assert bad["success"] is False
    assert "形象视频" in bad["error"]

    avatar = tmp_path / "a.mp4"
    avatar.write_bytes(b"0")
    bad = service.submit(db, {"engine": "local", "avatarPath": str(avatar)})
    assert bad["success"] is False
    assert "配音音频" in bad["error"]


def test_submit_rejects_unknown_engine(db):
    result = service.submit(db, {"engine": "openai"})
    assert result["success"] is False
    assert "未知引擎" in result["error"]


def test_to_publish_requires_done_task(db, tmp_path):
    task = store.create(db, engine="local", status="running")
    result = service.to_publish(db, task["id"])
    assert result["success"] is False
    assert "还没有成片" in result["error"]


def test_to_publish_writes_draft_publish_task(db, tmp_path):
    video = tmp_path / "out.mp4"
    video.write_bytes(b"fake-mp4")
    task = store.create(
        db, engine="local", status="done", output_path=str(video),
        title="三信号", description="口播稿",
    )

    result = service.to_publish(db, task["id"])
    assert result["success"] is True
    assert result["count"] == 1

    con = sqlite3.connect(db)
    con.row_factory = sqlite3.Row
    row = con.execute("SELECT task_type, status, payload FROM tasks").fetchone()
    con.close()
    assert row["task_type"] == "work_publish"
    # status 列走 task_store 的四态归一（draft → stopped），原始状态留在 payload 里，
    # 这是既有约定：前端读 payload.status，统计读列。
    assert row["status"] == "stopped"
    record = json.loads(row["payload"])
    assert record["status"] == "draft"
    assert record["items"][0]["title"] == "三信号"
    assert record["items"][0]["media"]["filePath"] == str(video)
    assert record["mediaType"] == "video"
    assert store.get(db, task["id"])["publish_task_id"] == result["publishTaskId"]


def test_local_engine_run_refuses_without_service(tmp_path, monkeypatch):
    """7860 没起时必须给出可操作的原因，而不是抛连接栈。"""
    local = tmp_path / "数字人系统"
    local.mkdir()
    (local / "run_generation.py").write_text("", encoding="utf-8")
    engine = LocalMusetalkEngine({"local_dir": str(local), "local_base_url": "http://127.0.0.1:1"})

    state = engine.probe()
    assert state["available"] is False
    assert "启动数字人.bat" in state["reason"]


class _FakeGradio:
    """最小的 Gradio 协议桩：upload → call/inference → SSE complete。

    目的是把 engines.py 里那段协议实现真的跑一遍（含 SSE 逐行解析），
    而不是用 mock 把 HTTP 也一起假装掉——真出问题时往往就错在路径和事件名上。
    """

    def __init__(self, result_file: str):
        self.result_file = result_file
        self.uploads: list[str] = []
        self.payload: dict = {}
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):  # 静音
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length)
                if self.path == "/gradio_api/upload":
                    outer.uploads.append(body[:60].decode("utf-8", "ignore"))
                    self._json(["/tmp/uploaded.bin"])
                elif self.path == "/gradio_api/call/inference":
                    outer.payload = json.loads(body.decode("utf-8"))
                    self._json({"event_id": "evt-1"})
                else:
                    self.send_error(404)

            def do_GET(self):
                if self.path == "/":
                    self._json({"ok": True})
                elif self.path == "/gradio_api/call/inference/evt-1":
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    lines = [
                        "event: progress",
                        'data: {"progress": 0.5}',
                        "event: complete",
                        "data: " + json.dumps([{"video": {"path": outer.result_file}}]),
                        "",
                    ]
                    self.wfile.write(("\n".join(lines) + "\n").encode("utf-8"))
                else:
                    self.send_error(404)

            def _json(self, obj):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def test_local_engine_end_to_end_with_stub_gradio(db, tmp_path, monkeypatch):
    local = tmp_path / "数字人系统"
    local.mkdir()
    (local / "run_generation.py").write_text("", encoding="utf-8")
    results = tmp_path / "v15"
    results.mkdir()
    (results / "out.mp4").write_bytes(b"RENDERED")

    stub = _FakeGradio(str(results / "out.mp4"))
    try:
        engine = LocalMusetalkEngine({
            "local_dir": str(local),
            "local_base_url": f"http://127.0.0.1:{stub.port}",
            "local_results_dir": str(results),
        })
        assert engine.probe()["available"] is True

        avatar = tmp_path / "a.mp4"
        avatar.write_bytes(b"avatar")
        audio = tmp_path / "b.mp3"
        audio.write_bytes(b"audio")
        task = store.create(db, engine="local", avatar_path=str(avatar), audio_path=str(audio))

        stages = []
        output = engine.run(task, on_stage=lambda text, pct: stages.append((text, pct)))
    finally:
        stub.close()

    assert output.endswith(task["id"] + ".mp4")
    with open(output, "rb") as handle:
        assert handle.read() == b"RENDERED"

    # 上传顺序是 音频 → 视频，推理入参与 MuseTalk app.py 的签名顺序一致
    assert len(stub.uploads) == 2
    data = stub.payload["data"]
    assert data[0]["path"] == "/tmp/uploaded.bin"
    assert data[1]["video"]["path"] == "/tmp/uploaded.bin"
    assert data[2:] == [0, 10, "jaw", 90, 90]
    assert [text for text, _ in stages][-1] == "完成"
