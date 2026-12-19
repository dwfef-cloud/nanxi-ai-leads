"""养号每轮日志的「对口 M/N」精简文案。

2026-12-19 定稿：把啰嗦的「浏览 X 屏，完播 X 条，未命中跳过 X 条，
人设研判未确认 X 条」精简成一句「对口 M/N」——
  N = 本轮真实刷到的条数（看过的 + 被筛掉的）
  M = 其中确认对口的条数（排除研判服务不可用时只浏览不互动的兜底条目）
欠费兜底刷 6 条 0 对口 → 「对口 0/6」，一眼看出在空刷。
"""
from __future__ import annotations

import sqlite3

import pytest

from app.api import task_logs, task_store
from app.runtime import browser, registry, runners, store


@pytest.fixture()
def db(tmp_path):
    from app.db.init import init_db
    path = tmp_path / "lead_system.db"
    init_db(path)
    con = sqlite3.connect(str(path))
    con.execute("INSERT OR REPLACE INTO accounts(id,name,nickname,status,created_at,updated_at) "
                "VALUES('acct-dk','主号','小马','active','2026-01-01','2026-01-01')")
    con.commit()
    con.close()
    registry.reset_for_tests()
    yield path
    registry.reset_for_tests()


@pytest.fixture()
def shell_online(monkeypatch):
    monkeypatch.setattr(browser, "status", lambda _db: {
        "shell": True, "playwright": False, "engine": "shell", "queued": 0})


def _task(db, task_id="warm_dk", *, keywords=None):
    cfg = {
        "cycles": 1, "scrolls": 8, "nurtureDurationMin": 1, "nurtureDurationMax": 1,
        "likeMax": 0,
    }
    if keywords is not None:
        cfg["nurtureTitleKeywords"] = keywords
    task_store.save_task(db, "warmup", {
        "id": task_id, "name": "对口日志测试", "status": "ready",
        "createdAt": 1794581599881,
        "configSnapshot": cfg,
    })
    return task_id


KW = ["装修", "获客"]


def _run(db, execute_impl, monkeypatch, task_id="warm_dk", *, keywords=None):
    monkeypatch.setattr(browser, "execute", execute_impl)
    _task(db, task_id, keywords=keywords)
    assert registry.start(db, "warmup", task_id)["success"]
    assert registry.wait_idle(db, timeout=20)
    logs = task_logs.list_for(db, task_id)
    return "\n".join(str(x.get("message") or "") for x in logs)


def test_欠费兜底刷6条0对口_日志为对口0比6(db, shell_online, monkeypatch):
    """研判服务不可用：6 条被强制放行（like=judge-unavailable），0 条确认对口。"""
    def execute(cmd, **kw):
        return {"ok": True, "liked": 0, "filteredOut": 0,
                "actions": [
                    {"round": i, "dwellMs": 300, "like": "judge-unavailable", "caption": "视频"}
                    for i in range(1, 7)]}
    text = _run(db, execute, monkeypatch, keywords=KW)
    assert "对口 0/6" in text, text
    assert "浏览 6 屏" not in text
    assert "人设研判未确认" not in text


def test_正常6条全对口_日志为对口6比6(db, shell_online, monkeypatch):
    def execute(cmd, **kw):
        return {"ok": True, "liked": 1, "filteredOut": 0,
                "actions": [
                    {"round": i, "dwellMs": 300,
                     "like": "liked" if i == 1 else "skip-by-probability", "caption": "视频"}
                    for i in range(1, 7)]}
    text = _run(db, execute, monkeypatch, keywords=KW)
    assert "对口 6/6" in text, text


def test_混合3对口3兜底2筛掉_日志为对口3比8(db, shell_online, monkeypatch):
    def execute(cmd, **kw):
        return {"ok": True, "liked": 0, "filteredOut": 2,
                "actions": [
                    {"round": i, "dwellMs": 300, "like": "skip-by-probability", "caption": "对口"}
                    for i in range(1, 4)
                ] + [
                    {"round": i, "dwellMs": 300, "like": "judge-unavailable", "caption": "兜底"}
                    for i in range(4, 7)]}
    text = _run(db, execute, monkeypatch, keywords=KW)
    assert "对口 3/8" in text, text  # 分母 3+3+2=8，分子 3


def test_未设关键词人设_用浏览N条口径(db, shell_online, monkeypatch):
    """没设筛选时没有「对口」概念，退回「浏览 N 条」，每轮日志行不再出现计数「屏」字。"""
    def execute(cmd, **kw):
        return {"ok": True, "liked": 0, "filteredOut": 0,
                "actions": [{"round": i, "dwellMs": 300, "like": "", "caption": "视频"}
                            for i in range(1, 4)]}
    text = _run(db, execute, monkeypatch)
    round_line = next(l for l in text.splitlines() if l.startswith("第 1 轮："))
    assert "浏览 3 条" in round_line, round_line
    assert "对口" not in round_line
    assert "屏" not in round_line
