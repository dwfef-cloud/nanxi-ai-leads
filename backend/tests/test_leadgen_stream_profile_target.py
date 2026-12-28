import threading
from pathlib import Path
from types import SimpleNamespace

from app.api import task_runner
from app.execution import leadgen_plan, leadgen_stream, live_workflow
from app.runtime import browser


def test_stream_executes_profile_action_against_its_work_video(monkeypatch, tmp_path):
    source_url = "https://www.douyin.com/video/7400000000000000001"
    work_url = "https://www.douyin.com/video/7400000000000000099"
    config = {
        "videoSources": ["search"], "keywords": ["智能体开发"], "videoMax": 1,
        "interactionLimit": 1, "stayMin": 0, "stayMax": 0,
        "intervalMin": 0, "intervalMax": 0, "dmLimit": 0,
        "followLimit": 0, "profileShareLimit": 0, "skipAdVideos": False,
    }
    performed = []
    ctx = SimpleNamespace(
        task_id="run", leadgen_id="task", account_id="account", payload={},
        db_path=tmp_path / "lead.db", stop=threading.Event(), pause=threading.Event(),
        stats=dict(task_runner.EMPTY_STATS), run_id="", started_at=0,
    )

    def execute(command, **_kwargs):
        if command["type"] == "search-videos":
            return {"ok": True, "items": [{
                "url": source_url, "title": "搜索结果视频", "publishedAt": "2026-11-29T10:00:00+08:00",
            }]}
        if command["type"] == "open-video":
            return {"ok": True, "mode": "clicked-card"}
        if command["type"] == "read-comments":
            return {"ok": True, "comments": [{"commentId": "123456789", "text": "评论上下文"}]}
        raise AssertionError(command["type"])

    monkeypatch.setattr(browser, "execute", execute)
    monkeypatch.setattr(leadgen_stream, "already_processed", lambda *_args: False)
    monkeypatch.setattr(leadgen_stream.settings, "normalize", lambda *_args, **_kwargs: config)
    monkeypatch.setattr(live_workflow, "_account", lambda *_args: {"id": "account", "nickname": "测试号"})
    monkeypatch.setattr(live_workflow, "_boundary", lambda *_args: True)
    monkeypatch.setattr(live_workflow, "_watch", lambda *_args, **_kwargs: {"ok": True})
    monkeypatch.setattr(leadgen_plan, "build", lambda *_args, **_kwargs: {
        "actions": [{"type": "post-comment", "videoUrl": work_url,
                     "profileTarget": "1", "text": "已确认的首作评论"}],
        "planStats": {"selectedVideos": 1},
    })
    monkeypatch.setattr("app.execution.live_leadgen.perform", lambda *_args, **kwargs:
                        performed.append(kwargs["video_url"]) or {"ok": True, "status": "sent_ok"})
    monkeypatch.setattr(task_runner, "_log", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(task_runner, "_action", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(task_runner, "_finish", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(task_runner, "_emit", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(task_runner, "_emit_task", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(task_runner.event_bus, "publish", lambda *_args, **_kwargs: None)

    leadgen_stream.run(ctx, {
        "mode": "stream", "runTaskId": "run", "keywords": ["智能体开发"],
        "effectiveConfig": config,
    })

    assert performed == [work_url]
