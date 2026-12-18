"""壳指令队列：长指令执行期间不能被判定为「执行器掉线」。

真机现象（2026-11-14）：养号一条 warmup-watch 执行 44 秒（打开详情页 + 停留 + 点赞），
壳在这期间不轮询，30 秒存活窗口一过，后端就判 engine=none，
后面连续 6 轮全部报「桌面壳未加载采集执行器」，直到这条指令跑完才恢复。
"""
from __future__ import annotations

import time

from app.api import desktop_commands as dc


def setup_function():
    dc.reset_for_tests()


def teardown_function():
    dc.reset_for_tests()


def test_inflight_command_keeps_agent_alive():
    cmd_id = dc.publish({"type": "warmup-watch", "scrolls": 2})
    # 模拟：壳 60 秒没轮询（正在执行这条指令），已超出 30 秒存活窗口
    dc._LAST_POLL = time.time() - 60  # noqa: SLF001 测试直接摆状态

    assert dc.agent_alive() is True, "指令还在执行，不能判掉线"
    assert dc.stats()["inflight"] == 1

    dc.submit_result(cmd_id, {"ok": True})
    assert dc.agent_alive() is False, "结果回来后，超窗就该判掉线"
    assert dc.stats()["inflight"] == 0


def test_wait_timeout_clears_inflight():
    cmd_id = dc.publish({"type": "warmup-watch"})
    assert dc.wait_result(cmd_id, timeout=0.1) is None
    assert dc.stats()["inflight"] == 0, "超时要清掉在飞标记，否则永远 alive"


def test_stale_inflight_is_dropped():
    dc.publish({"type": "warmup-watch"})
    # 伪造一条 10 分钟前的在飞指令（壳崩溃没回传）
    with dc._LOCK:  # noqa: SLF001
        for key in list(dc._INFLIGHT):  # noqa: SLF001
            dc._INFLIGHT[key] = time.time() - 600  # noqa: SLF001
    dc._LAST_POLL = time.time() - 60  # noqa: SLF001
    assert dc.agent_alive() is False, "超过最长容忍时间的在飞指令要作废"


def test_long_configured_watch_stays_alive_but_expires_after_its_own_deadline():
    cmd_id = dc.publish({"type": "watch-video", "seconds": 3600})
    dc._LAST_POLL = time.time() - 60
    with dc._LOCK:
        dc._INFLIGHT[cmd_id] = time.time() - 1800
    assert dc.agent_alive()
    with dc._LOCK:
        dc._INFLIGHT[cmd_id] = time.time() - (8 * 60 * 60 + 1)
    assert not dc.agent_alive()
    assert cmd_id not in dc._INFLIGHT_TIMEOUTS


def test_video_verification_commands_keep_their_account_slot_during_manual_wait():
    for kind in ("inspect-video", "watch-video"):
        cmd_id = dc.publish({"type": kind, "seconds": 5})
        assert dc._INFLIGHT_TIMEOUTS[cmd_id] == 8 * 60 * 60


def test_stop_cancels_taken_command_and_ignores_late_success():
    cmd_id = dc.publish({"type": "warmup-watch", "accountId": "a"})
    assert dc.next_command("shell")["id"] == cmd_id
    assert dc.wait_result(cmd_id, stop_check=lambda: True) is None
    assert dc.command_status(cmd_id) == {"cancelled": True, "reason": "manual_stop"}
    dc.submit_result(cmd_id, {"ok": True, "actions": [{"round": 1}]})
    assert dc.stats()["results"] == 0
    assert dc.stats()["inflight"] == 0


def test_timeout_is_delivered_to_desktop_without_cancelling_other_command():
    first = dc.publish({"type": "warmup-watch", "accountId": "a"})
    other = dc.publish({"type": "warmup-watch", "accountId": "b"})
    assert dc.wait_result(first, timeout=0.01) is None
    assert dc.command_status(first) == {"cancelled": True, "reason": "timeout"}
    assert dc.command_status(other)["cancelled"] is False
    assert [c["id"] for c in dc.peek_queue()] == [other]


def test_video_progress_cannot_update_another_or_stopped_command():
    cid = dc.publish({"type": "warmup-watch", "accountId": "account-a",
                      "taskId": "task-a", "runId": "run-a", "watchedBefore": 4})
    assert dc.warmup_progress_account(cid) == ""
    dc.next_command()
    assert dc.warmup_progress_account(cid) == "account-a"
    assert dc.record_warmup_progress(cid) == {
        "accountId": "account-a", "taskId": "task-a", "runId": "run-a", "videosWatched": 5}
    assert dc.record_warmup_progress(cid)["videosWatched"] == 6
    assert dc.warmup_progress_account("another") == ""
    dc.wait_result(cid, stop_check=lambda: True)
    assert dc.warmup_progress_account(cid) == ""
    assert dc.record_warmup_progress(cid) == {}


def test_warmup_progress_writes_a_safe_live_log(monkeypatch):
    from app.api import ipc_bridge, task_logs
    from app.api import event_bus

    cid = dc.publish({"type": "warmup-watch", "accountId": "account-a",
                      "taskId": "task-a", "runId": "run-a"})
    dc.next_command()
    logged = []
    published = []
    monkeypatch.setattr(task_logs, "append", lambda *args, **kwargs: logged.append((args, kwargs)))
    monkeypatch.setattr(event_bus, "publish", lambda *args, **kwargs: published.append((args, kwargs)))

    result = ipc_bridge.desktop_warmup_progress({"id": cid, "videoId": "123456789"})

    assert result == {"success": True}
    assert (logged[0][0][1], logged[0][0][3], logged[0][0][4]) == (
        "task-a", "account-a", "养号进度：已确认浏览 1 屏，继续浏览推荐流")
    assert all("123456789" not in str(item) for item in logged + published)


def test_warmup_judge_reads_only_dispatched_persona_and_rejects_duplicates(monkeypatch):
    from app.api import ipc_bridge
    from app.execution import live_leadgen

    persona = {"aiRole": "测试人设"}
    cid = dc.publish({"type": "warmup-watch", "accountId": "account-a",
                      "deadlineMs": int(time.time() * 1000) + 10_000, "persona": persona, "scrolls": 2})
    payload = {"id": cid, "videoId": "123456789", "title": "工作流教程",
               "persona": {"aiRole": "不得使用请求中的人设"}}
    calls = []
    def classify(db_path, profile, video, **settings):
        calls.append((profile, video, settings))
        return {"matched": True}
    monkeypatch.setattr(live_leadgen, "classify_intent", classify)
    assert ipc_bridge.desktop_warmup_judge(payload) == {"matched": None}
    dc.next_command()
    assert ipc_bridge.desktop_warmup_judge(payload) == {"matched": True}
    assert ipc_bridge.desktop_warmup_judge(payload) == {"matched": None}
    dc.wait_result(cid, stop_check=lambda: True)
    assert ipc_bridge.desktop_warmup_judge({**payload, "videoId": "123456790"}) == {"matched": None}
    assert calls == [(persona, {"title": "工作流教程"}, {"video_only": True, "quick": True})]


# --------------------------------------------------------------------------
# 并发派发（2026-11-18）：同账号串行、跨账号并行、shell-task 独占
# 背景：壳侧执行循环改成并发槽位后，队列必须按账号过滤，否则同一账号的
# 两条指令会在两个窗口里同时跑（同一个 Cookie 却被两处操作）。
# --------------------------------------------------------------------------
def test_same_account_commands_are_serialized():
    first = dc.publish({"type": "read-comments", "accountId": "a"})
    second = dc.publish({"type": "read-comments", "accountId": "a"})

    assert dc.next_command("shell").get("id") == first
    assert dc.next_command("shell") is None, "同账号上一条还在跑，第二条不能派发"

    dc.submit_result(first, {"ok": True})
    assert dc.next_command("shell").get("id") == second


def test_different_accounts_run_in_parallel():
    a = dc.publish({"type": "read-comments", "accountId": "a"})
    b = dc.publish({"type": "read-comments", "accountId": "b"})
    got = {dc.next_command("shell")["id"], dc.next_command("shell")["id"]}
    assert got == {a, b}
    assert dc.stats()["running"] == 2


def test_shell_task_waits_until_nothing_is_running():
    busy = dc.publish({"type": "read-comments", "accountId": "a"})
    shell = dc.publish({"type": "shell-task", "op": "clear-cache"})

    assert dc.next_command("shell")["id"] == busy
    assert dc.next_command("shell") is None, "系统任务独占：还有账号指令在跑就不能派发"

    dc.submit_result(busy, {"ok": True})
    assert dc.next_command("shell")["id"] == shell


def test_account_command_waits_while_shell_task_runs():
    shell = dc.publish({"type": "shell-task", "op": "clear-cache"})
    other = dc.publish({"type": "read-comments", "accountId": "a"})

    assert dc.next_command("shell")["id"] == shell
    assert dc.next_command("shell") is None, "系统任务在跑时，账号指令也不能插进来"

    dc.submit_result(shell, {"ok": True})
    assert dc.next_command("shell")["id"] == other


def test_requeue_puts_command_back_without_losing_it():
    cid = dc.publish({"type": "read-comments", "accountId": "a"})
    assert dc.next_command("shell")["id"] == cid
    assert dc.requeue_command(cid) is True
    assert dc.stats()["running"] == 0
    assert dc.next_command("shell")["id"] == cid, "回队后必须能重新派发"
    assert dc.requeue_command("not-taken") is False


def test_long_unfiltered_warmup_keeps_inflight_slot_for_whole_round():
    """停留 60s × 6 屏的一轮 ≈ 8 分钟，在飞占位不能被默认 420s 提前回收（否则同账号窗口会被并发下发）。"""
    cid = dc.publish({"type": "warmup-watch", "accountId": "a", "scrolls": 6,
                      "dwellMs": 60000, "deadlineMs": int(time.time() * 1000) + 3600_000})
    assert dc._INFLIGHT_TIMEOUTS[cid] >= 500
    dc._INFLIGHT_TIMEOUTS.pop(cid, None)  # 兜底清理，不影响其它用例


def test_stale_running_command_is_reaped():
    cid = dc.publish({"type": "read-comments", "accountId": "a"})
    assert dc.next_command("shell")["id"] == cid
    with dc._LOCK:  # noqa: SLF001 伪造壳崩溃：占位很久没回传
        dc._RUNNING_AT[cid] = time.time() - 3600  # noqa: SLF001
    assert dc.stats()["running"] == 0
    again = dc.publish({"type": "read-comments", "accountId": "a"})
    assert dc.next_command("shell")["id"] == again, "超时占位要回收，否则该账号永远派不出指令"


# ------------------------------------------------ 养号进度心跳续期
# 真机 2026-12-19：8 账号并发，单轮从 344s 拖到 519s，壳一直在回进度心跳，
# 后端却按固定 timeout 把指令 cancel 并误报「等待壳回传超时」，整批失败。
def _taken_warmup(dwell_ms=30000, deadline_s=600):
    cid = dc.publish({"type": "warmup-watch", "accountId": "a", "scrolls": 6,
                      "dwellMs": dwell_ms, "deadlineMs": int(time.time() * 1000) + deadline_s * 1000})
    assert dc.next_command("shell")["id"] == cid  # 壳取走，进入 _RUNNING/_TAKEN
    return cid


import threading as _threading


def test_progress_heartbeat_renews_wait_until_result():
    """心跳持续推进时，超过初始 timeout 仍继续等，直到结果回来。"""
    cid = _taken_warmup()

    def feed():
        # 每 0.08s 一次心跳，喂到超过初始 timeout=0.15s，然后回传成功。
        # 若没有续期，wait_result 会在 0.15s 就 cancel 并返回 None。
        for _ in range(5):
            _threading.Event().wait(0.08)
            dc.record_warmup_progress(cid)
        dc.submit_result(cid, {"ok": True, "actions": [{"round": 1}]})

    t = _threading.Thread(target=feed)
    t.start()
    res = dc.wait_result(cid, timeout=0.15, heartbeat_slack=0.5)
    t.join()
    assert res and res.get("ok"), "心跳持续推进时不能超时，应该等到结果"
    assert cid not in dc._CANCELLED  # noqa: SLF001 没被误判超时


def test_progress_heartbeat_stops_then_times_out():
    """心跳彻底停了（壳卡死）仍要在 slack 后超时，不能无限等。"""
    cid = _taken_warmup()
    dc.record_warmup_progress(cid)  # 一次心跳后停住

    res = dc.wait_result(cid, timeout=0.15, heartbeat_slack=0.3)
    assert res is None, "心跳停滞超过 slack 必须超时"
    assert dc._CANCELLED.get(cid) == "timeout"  # noqa: SLF001


def test_heartbeat_never_exceeds_hard_deadline():
    """任务预算截止是硬上限：心跳再密也不能越过 deadlineMs。"""
    cid = _taken_warmup(deadline_s=1)
    hard_ms = (time.time() + 0.35) * 1000

    def feed():
        for _ in range(20):
            _threading.Event().wait(0.04)
            dc.record_warmup_progress(cid)

    t = _threading.Thread(target=feed)
    t.start()
    res = dc.wait_result(cid, timeout=1.0, heartbeat_slack=2.0, hard_deadline_ms=hard_ms)
    t.join()
    assert res is None, "心跳也不能越过任务总预算硬截止"
    assert dc._CANCELLED.get(cid) == "timeout"  # noqa: SLF001
