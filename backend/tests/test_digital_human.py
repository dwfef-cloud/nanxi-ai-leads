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


# ---------------------------------------------------------------- 新增：配音 / 剪辑

def test_normalize_post_clamps_and_defaults():
    post = service.normalize_post({"canvas": "4:3", "style": "neon", "fontSize": 999, "bgmVolume": -5})
    assert post["canvas"] == "9:16"        # 未知画布回落到竖屏
    assert post["style"] == "default"      # 未知样式回落
    assert post["fontSize"] == 72          # 上限收敛
    assert post["bgmVolume"] == 0          # 下限收敛
    assert post["enabled"] is False
    assert service.normalize_post(None)["subtitles"] is True


def test_import_video_registers_done_task(db, tmp_path, monkeypatch):
    from app.digital_human import service as svc

    work = tmp_path / "digital_human"
    monkeypatch.setattr(svc, "_work_dir", lambda: work)
    work.mkdir()

    src = tmp_path / "外部成片.mp4"
    src.write_bytes(b"IMPORTED")

    result = svc.import_video(db, {"path": str(src), "script": "稿子", "title": "标题"})
    assert result["success"] is True
    task = result["task"]
    assert task["status"] == "done"
    assert task["engine"] == "import"
    assert task["output_url"] == "/dh-output/" + task["id"] + ".mp4"
    assert (work / (task["id"] + ".mp4")).read_bytes() == b"IMPORTED"


def test_import_video_rejects_missing_file(db):
    result = service.import_video(db, {"path": ""})
    assert result["success"] is False
    assert "视频文件" in result["error"]


def test_preview_url_only_for_work_dir(db, tmp_path, monkeypatch):
    from app.digital_human import service as svc

    work = tmp_path / "digital_human"
    work.mkdir()
    monkeypatch.setattr(svc, "_work_dir", lambda: work)

    inside = work / "a.mp4"
    inside.write_bytes(b"x")
    outside = tmp_path / "b.mp4"
    outside.write_bytes(b"x")

    assert svc.with_preview({"output_path": str(inside)})["output_url"] == "/dh-output/a.mp4"
    # 目录外不给 URL：给了就是 404，前端会误判成生成失败
    assert svc.with_preview({"output_path": str(outside)})["output_url"] == ""


def test_split_sentences_respects_length():
    from app.digital_human import editor

    lines = editor.split_sentences("第一句很短。第二句稍微长一点点，需要按逗号切开再排。", max_len=8)
    assert lines
    assert all(len(line) <= 8 for line in lines), lines
    assert all(line.strip() for line in lines)


def test_build_ass_timeline_covers_duration():
    from app.digital_human import editor

    ass = editor.build_ass("第一句话。第二句话。", 6.0, canvas="9:16", font_size=30)
    assert "PlayResX: 1080" in ass and "PlayResY: 1920" in ass
    events = [line for line in ass.splitlines() if line.startswith("Dialogue:")]
    assert len(events) == 2
    # 最后一条必须收在总时长上，否则字幕会提前消失
    assert events[-1].split(",")[2] == "0:00:06.00"


def test_editor_render_writes_mp4(tmp_path):
    from app.digital_human import editor

    if not editor.probe()["available"]:
        pytest.skip("本机没有 ffmpeg")

    src = tmp_path / "src.mp4"
    import subprocess

    subprocess.run(
        [editor._ffmpeg(), "-y", "-hide_banner", "-loglevel", "error",
         "-f", "lavfi", "-i", "color=c=0x102030:s=320x240:d=2",
         "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
         "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(src)],
        check=True,
    )
    dst = tmp_path / "out.mp4"
    logs = []
    editor.render(str(src), str(dst), canvas="9:16",
                  subtitle_text="这是一句测试字幕。", font_size=30, on_log=logs.append)
    assert dst.is_file() and dst.stat().st_size > 2048
    assert round(editor.duration_of(str(dst))) == 2
    assert any("字幕" in line for line in logs)


def test_worker_runs_tts_then_edit(db, tmp_path, monkeypatch):
    """编排层：没有音频时先配音，再把引擎原片剪成成片。

    这里用假引擎 + 假配音，只验证「顺序、产物、状态」三件事——
    真 MuseTalk 要显存，真实 TTS 要 Windows 语音包，都不适合放进单测。
    """
    import subprocess
    import time

    from app.digital_human import editor
    from app.digital_human import service as svc

    if not editor.probe()["available"]:
        pytest.skip("本机没有 ffmpeg")

    work = tmp_path / "digital_human"
    work.mkdir()
    monkeypatch.setattr(svc, "_work_dir", lambda: work)

    def fake_synthesize(text, out_path, **_kwargs):
        from pathlib import Path as _P

        _P(out_path).parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            [editor._ffmpeg(), "-y", "-hide_banner", "-loglevel", "error",
             "-f", "lavfi", "-i", "sine=frequency=330:duration=1.5",
             "-ar", "16000", "-ac", "1", out_path], check=True)
        return {"path": out_path, "duration": 1.5, "voice": "huihui", "chars": len(text)}

    monkeypatch.setattr(svc.tts, "synthesize", fake_synthesize)

    calls = []

    class FakeEngine:
        key = "local"
        label = "假引擎"

        def __init__(self, _config):
            pass

        def probe(self):
            return {"available": True, "reason": ""}

        def run(self, task, on_log=None, on_stage=None, should_stop=None):
            calls.append(task["id"])
            out = work / f"{task['id']}.mp4"
            subprocess.run(
                [editor._ffmpeg(), "-y", "-hide_banner", "-loglevel", "error",
                 "-f", "lavfi", "-i", "color=c=0x123456:s=320x240:d=1.5",
                 "-f", "lavfi", "-i", "sine=frequency=440:duration=1.5",
                 "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                 "-c:a", "aac", str(out)], check=True)
            return str(out)

    monkeypatch.setitem(svc.ENGINES, "local", FakeEngine)

    avatar = tmp_path / "a.mp4"
    avatar.write_bytes(b"fake")

    result = svc.submit(db, {
        "engine": "local", "avatarPath": str(avatar), "script": "这是一句用于测试的口播稿。",
        "post": {"enabled": True, "canvas": "9:16", "subtitles": True,
                 "fontSize": 30, "style": "default", "autoCut": False},
    })
    assert result["success"] is True
    task_id = result["task"]["id"]

    for _ in range(100):
        task = store.get(db, task_id)
        if task["status"] in ("done", "failed"):
            break
        time.sleep(0.1)

    task = store.get(db, task_id)
    assert task["status"] == "done", task.get("error")
    assert calls == [task_id]
    assert task["audio_path"].endswith(".wav")          # 配音产物落库
    assert task["output_path"].endswith(task_id + ".mp4")
    assert task["raw_path"].endswith(task_id + ".raw.mp4")  # 原片另存，剪辑不覆盖证据
    assert (work / f"{task_id}.raw.mp4").is_file()
    assert store.get(db, task_id)["progress"] == 100


def test_worker_runs_tts_then_edit(db, tmp_path, monkeypatch):
    """编排层：没有音频时先配音，再把引擎原片剪成成片。

    这里用假引擎 + 假配音，只验证「顺序、产物、状态」三件事——
    真 MuseTalk 要显存，真实 TTS 要 Windows 语音包，都不适合放进单测。
    """
    import subprocess
    import time

    from app.digital_human import editor
    from app.digital_human import service as svc

    if not editor.probe()["available"]:
        pytest.skip("本机没有 ffmpeg")

    work = tmp_path / "digital_human"
    work.mkdir()
    monkeypatch.setattr(svc, "_work_dir", lambda: work)

    def fake_synthesize(text, out_path, **_kwargs):
        from pathlib import Path as _P

        _P(out_path).parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            [editor._ffmpeg(), "-y", "-hide_banner", "-loglevel", "error",
             "-f", "lavfi", "-i", "sine=frequency=330:duration=1.5",
             "-ar", "16000", "-ac", "1", out_path], check=True)
        return {"path": out_path, "duration": 1.5, "voice": "huihui", "chars": len(text)}

    monkeypatch.setattr(svc.tts, "synthesize", fake_synthesize)

    calls = []

    class FakeEngine:
        key = "local"
        label = "假引擎"

        def __init__(self, _config):
            pass

        def probe(self):
            return {"available": True, "reason": ""}

        def run(self, task, on_log=None, on_stage=None, should_stop=None):
            calls.append(task["id"])
            out = work / f"{task['id']}.mp4"
            subprocess.run(
                [editor._ffmpeg(), "-y", "-hide_banner", "-loglevel", "error",
                 "-f", "lavfi", "-i", "color=c=0x123456:s=320x240:d=1.5",
                 "-f", "lavfi", "-i", "sine=frequency=440:duration=1.5",
                 "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                 "-c:a", "aac", str(out)], check=True)
            return str(out)

    monkeypatch.setitem(svc.ENGINES, "local", FakeEngine)

    avatar = tmp_path / "a.mp4"
    avatar.write_bytes(b"fake")

    result = svc.submit(db, {
        "engine": "local", "avatarPath": str(avatar), "script": "这是一句用于测试的口播稿。",
        "post": {"enabled": True, "canvas": "9:16", "subtitles": True,
                 "fontSize": 30, "style": "default", "autoCut": False},
    })
    assert result["success"] is True
    task_id = result["task"]["id"]

    for _ in range(100):
        task = store.get(db, task_id)
        if task["status"] in ("done", "failed"):
            break
        time.sleep(0.1)

    task = store.get(db, task_id)
    assert task["status"] == "done", task.get("error")
    assert calls == [task_id]
    assert task["audio_path"].endswith(".wav")          # 配音产物落库
    assert task["output_path"].endswith(task_id + ".mp4")
    assert task["raw_path"].endswith(task_id + ".raw.mp4")  # 原片另存，剪辑不覆盖证据
    assert (work / f"{task_id}.raw.mp4").is_file()
    assert store.get(db, task_id)["progress"] == 100
