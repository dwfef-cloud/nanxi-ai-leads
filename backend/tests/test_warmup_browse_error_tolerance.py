"""养号切屏失败容错：单轮 browseError 不再掐断整个长任务。

真机 2026-12-19 实锤：浏览 1 屏后页面脚本报
「切换后未检测到新视频，滚动恢复后仍未确认切换」，旧逻辑一次就
_fail + break，把 60 分钟养号在第 1 屏停掉。这里锁定新的容错语义。
"""
from __future__ import annotations

import sqlite3

import pytest

from app.api import task_store
from app.runtime import browser, registry, runners, store

SWITCH_ERR = "切换后未检测到新视频，滚动恢复后仍未确认切换，养号已停止"


@pytest.fixture()
def db(tmp_path):
    from app.db.init import init_db
    path = tmp_path / "lead_system.db"
    init_db(path)
    con = sqlite3.connect(str(path))
    con.execute("INSERT OR REPLACE INTO accounts(id,name,nickname,status,created_at,updated_at) "
                "VALUES('acct-real','主号','小马','active','2026-01-01','2026-01-01')")
    con.commit()
    con.close()
    registry.reset_for_tests()
    yield path
    registry.reset_for_tests()


@pytest.fixture()
def shell_online(monkeypatch):
    monkeypatch.setattr(browser, "status", lambda _db: {
        "shell": True, "playwright": False, "engine": "shell", "queued": 0})


def _warmup_task(db, task_id="warm_tol", *, cycles=2):
    task_store.save_task(db, "warmup", {
        "id": task_id, "name": "养号容错测试", "status": "ready",
        "createdAt": 1794581599881,
        "configSnapshot": {"cycles": cycles, "scrolls": 2, "dwellMs": 300,
                           "nurtureDurationMin": 1, "nurtureDurationMax": 1,
                           "likeMax": 0},
    })
    return task_id


def _last_run(db):
    runs = store.recent_runs(db)
    assert runs, "应有一条运行记录"
    return runs[0]


def _start_and_wait(db, task_id="warm_tol"):
    assert registry.start(db, "warmup", task_id)["success"]
    assert registry.wait_idle(db, timeout=20)


# ------------------------------------------------ 纯函数：错误分类
def test_切屏类错误判为可恢复():
    assert runners._recoverable_browse_error(SWITCH_ERR)
    assert runners._recoverable_browse_error("连续遇到直播内容且无法恢复视频流，养号已停止")
    assert runners._recoverable_browse_error("连续 3 屏都没确认视频在播放，停止本轮")


def test_致命错误不进可恢复白名单():
    for msg in ["抖音账号未登录（检测到登录墙）", "推荐流需要人工验证，养号已停止",
                "页面无法执行脚本：xxx", "等待壳回传超时：壳可能已被关闭"]:
        assert not runners._recoverable_browse_error(msg), msg


# ------------------------------------------------ 主循环：容错行为
def test_首轮浏览1屏后切屏失败不终止任务(db, shell_online, monkeypatch):
    """本次真机场景：第1轮浏览1屏+browseError，第2轮正常。整体应 completed。"""
    calls = {"n": 0}

    def fake_execute(cmd, **kw):
        calls["n"] += 1
        if calls["n"] == 1:
            return {"ok": True, "liked": 0,
                    "actions": [{"round": 1, "dwellMs": 300, "like": "", "caption": "视频A"}],
                    "browseError": SWITCH_ERR}
        return {"ok": True, "liked": 0,
                "actions": [{"round": 1, "dwellMs": 300, "like": "", "caption": "视频B"}]}

    monkeypatch.setattr(browser, "execute", fake_execute)
    _warmup_task(db, cycles=2)
    _start_and_wait(db)

    run = _last_run(db)
    assert run["status"] == "completed", "切屏失败一次不该把养号判成 failed"
    assert int(run["stats"].get("watched", 0)) == 2, "两轮各1屏都要计入"
    assert not run["stats"].get("failed")


def test_连续N轮0浏览切屏失败才判死(db, shell_online, monkeypatch):
    monkeypatch.setattr(browser, "execute", lambda cmd, **kw: {
        "ok": True, "liked": 0, "actions": [], "browseError": SWITCH_ERR})
    _warmup_task(db, cycles=50)
    _start_and_wait(db)
    run = _last_run(db)
    assert run["status"] == "failed", "连续多轮0浏览才允许判死"
    assert str(runners.BROWSE_FAIL_LIMIT) in str(run["stats"].get("lastError", ""))


def test_致命错误立即停止(db, shell_online, monkeypatch):
    monkeypatch.setattr(browser, "execute", lambda cmd, **kw: {
        "ok": False, "error": "抖音账号未登录（检测到登录墙）"})
    _warmup_task(db, cycles=50)
    _start_and_wait(db)
    run = _last_run(db)
    assert run["status"] == "failed"
    assert "登录墙" in str(run["stats"].get("lastError", ""))
