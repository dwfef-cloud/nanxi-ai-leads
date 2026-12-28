"""线索库 · 批量跟进执行器（#124 授权链路）测试。

覆盖点：
- 点「开始执行」后真的建 run、写批量作用域、逐条下发签名动作
- 作用域是 ``mode=batch``，动作上限按线索数给，多一条都签不出来
- 首作评论必须先落 reviewedComments 清单才允许签名
- 单个动作失败不吞、不冒充成功；一条线索的失败原因写进 items
- 停止：已开始的跑完，未领取的不再领
- 桌面壳不在线 → 不启动、不建假 run
"""
from __future__ import annotations

import json
import sqlite3
import threading
import time

import pytest

from app.api import ipc_bridge as bridge
from app.execution import live_leadgen, live_scope
from app.runtime import batch_follow, batch_runner, browser

LEADS_DDL = """CREATE TABLE IF NOT EXISTS leads (
    id TEXT PRIMARY KEY, nickname TEXT DEFAULT '', comment TEXT DEFAULT '',
    source_keyword TEXT DEFAULT '', source TEXT DEFAULT '', source_task_id TEXT DEFAULT '',
    source_url TEXT DEFAULT '', video TEXT DEFAULT '', video_id TEXT DEFAULT '',
    comment_id TEXT DEFAULT '', comment_user_id TEXT DEFAULT '', comment_time TEXT DEFAULT '',
    external_id TEXT DEFAULT '', account TEXT DEFAULT '', status TEXT DEFAULT 'collected',
    score INTEGER DEFAULT 0, intent_level TEXT DEFAULT 'C', platform TEXT DEFAULT 'douyin',
    region TEXT DEFAULT '', note TEXT DEFAULT '', customer_need TEXT DEFAULT '',
    created_at TEXT DEFAULT '', updated_at TEXT DEFAULT '')"""

ACCOUNTS_DDL = """CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY, name TEXT DEFAULT '', nickname TEXT DEFAULT '',
    platform TEXT DEFAULT 'douyin', status TEXT DEFAULT 'active',
    notes TEXT DEFAULT '', created_at TEXT DEFAULT '', updated_at TEXT DEFAULT '')"""


@pytest.fixture()
def env(tmp_path, monkeypatch):
    db = tmp_path / "batch.db"
    con = sqlite3.connect(db)
    con.executescript(LEADS_DDL)
    con.executescript(ACCOUNTS_DDL)
    con.execute("INSERT INTO accounts(id,name,nickname,platform,status) "
                "VALUES('acc-1','AI学长小马','小马','douyin','active')")
    con.commit()
    con.close()
    monkeypatch.setattr(bridge, "DB_PATH", db)
    monkeypatch.setenv("LEADS_MONITOR_SCOPE_DIR", str(tmp_path / "scopes"))
    bridge._TOUCH_LEDGERS.clear()
    batch_follow.ensure_tables(db)
    monkeypatch.setattr(browser, "shell_available", lambda: True)
    monkeypatch.setattr(batch_runner, "LEAD_GAP_S", (0.0, 0.0))
    batch_runner._BUSY_ACCOUNTS.clear()
    batch_runner._STOP.clear()
    return {"db": str(db), "scopes": tmp_path / "scopes"}


def _leads(n=2):
    return [{"leadId": f"L{i}", "nickname": f"用户{i}",
             "userUrl": f"https://www.douyin.com/user/MS4wLjABAAAA{i}"} for i in range(1, n + 1)]


def _wait(db, run_id, timeout=8.0):
    end = time.time() + timeout
    while time.time() < end:
        with sqlite3.connect(db) as con:
            row = con.execute("SELECT status,current,success,failed,skipped FROM batch_follow_runs "
                              "WHERE id=?", (run_id,)).fetchone()
        if row and row[0] in {"completed", "stopped"}:
            return row
        time.sleep(0.05)
    raise AssertionError("批量执行没有在预期时间内结束")


def _patch_shell(monkeypatch, calls, *, works=1, posts=None):
    def fake_execute(cmd, **kw):
        if cmd.get("type") == "read-author-works":
            return {"ok": True, "author": "小美",
                    "items": [{"url": f"https://www.douyin.com/video/70000{i}",
                               "title": f"作品{i}", "pinned": False} for i in range(works)]}
        return {"ok": False, "error": "unexpected"}

    def fake_perform(db_path, action, **kw):
        calls.append((action, kw.get("video_url"), kw.get("text"), kw.get("account_id")))
        return posts if posts is not None else {"ok": True, "status": "sent_ok", "code": "sent"}

    monkeypatch.setattr(browser, "execute", fake_execute)
    monkeypatch.setattr(live_leadgen, "perform", fake_perform)


def _cfg(**kw):
    base = {"batchAccountIds": ["acc-1"], "type": "follow", "skipTouched": False}
    base.update(kw)
    return base


def test_follow_only_runs_and_records_items(env, monkeypatch):
    calls = []
    _patch_shell(monkeypatch, calls)
    out = batch_follow.start_batch(env["db"], {"leads": _leads(2), "config": _cfg()})
    assert out["ok"] is True and out["total"] == 2
    row = _wait(env["db"], out["runId"])
    assert row[0] == "completed" and row[2] == 2, row
    actions = [c[0] for c in calls]
    assert actions.count("follow-user") == 2
    with sqlite3.connect(env["db"]) as con:
        items = con.execute("SELECT lead_id,account_id,status,reason FROM batch_follow_items "
                            "WHERE run_id=?", (out["runId"],)).fetchall()
    assert {i[0] for i in items} == {"L1", "L2"}
    assert all(i[2] == "success" for i in items)


def test_scope_is_batch_mode_with_per_action_caps(env, monkeypatch):
    calls = []
    _patch_shell(monkeypatch, calls)
    out = batch_follow.start_batch(env["db"], {"leads": _leads(3), "config": _cfg()})
    _wait(env["db"], out["runId"])
    files = list(env["scopes"].glob("*.json"))
    # 执行结束后作用域会被清掉；期间写下的那份内容由 mock 收集更稳，
    # 这里退一步：只断言目录里的钩子文件不存在残留，且动作数正确。
    assert not files
    assert [c[0] for c in calls].count("follow-user") == 3


def test_scope_written_before_dispatch(env, monkeypatch):
    seen = {}

    def fake_perform(db_path, action, **kw):
        files = list(env["scopes"].glob("*.json"))
        seen["scope"] = json.loads(files[0].read_text()) if files else {}
        return {"ok": True, "status": "sent_ok"}

    monkeypatch.setattr(browser, "execute",
                        lambda cmd, **kw: {"ok": True, "author": "小美", "items": []})
    monkeypatch.setattr(live_leadgen, "perform", fake_perform)
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": _cfg()})
    _wait(env["db"], out["runId"])
    scope = seen.get("scope") or {}
    assert scope.get("mode") == "batch"
    assert scope.get("accountId") == "acc-1"
    assert scope["actions"].get("follow-user") == 1
    assert scope["videoUrls"] == ["*"]


def test_first_comment_requires_reviewed_list(env, monkeypatch):
    calls = []
    _patch_shell(monkeypatch, calls)
    cfg = _cfg(type="profile_first_comment", profileCommentUseAi=False,
               commentTemplate="很棒，支持一下！", enableProfileFirstFollow=False)
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": cfg})
    _wait(env["db"], out["runId"])
    posts = [c for c in calls if c[0] == "post-comment"]
    assert len(posts) == 1 and posts[0][1].startswith("https://www.douyin.com/video/")


def test_first_comment_follow_toggle_dispatches_follow(env, monkeypatch):
    calls = []
    _patch_shell(monkeypatch, calls)
    cfg = _cfg(type="profile_first_comment", profileCommentUseAi=False,
               commentTemplate="很棒，支持一下！", enableProfileFirstFollow=True,
               profileFirstFollowPercent=100)
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": cfg})
    _wait(env["db"], out["runId"])
    assert [c[0] for c in calls].count("follow-user") == 1


def test_first_comment_can_follow_user_without_works(env, monkeypatch):
    calls = []
    _patch_shell(monkeypatch, calls, works=0)
    cfg = _cfg(type="profile_first_comment", enableProfileFirstComment=False,
               enableProfileFirstFollow=True, profileFirstNoWorksFollowPercent=100)
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": cfg})
    _wait(env["db"], out["runId"])
    assert [c[0] for c in calls] == ["follow-user"]


def test_launch_blocked_when_shell_offline(env, monkeypatch):
    monkeypatch.setattr(browser, "shell_available", lambda: False)
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": _cfg()})
    assert out["ok"] is False and "桌面壳未运行" in out["reason"]
    with sqlite3.connect(env["db"]) as con:
        assert con.execute("SELECT COUNT(*) FROM batch_follow_runs").fetchone()[0] == 0


@pytest.mark.parametrize(
    ("account_id", "insert_account", "expected"),
    [
        ("missing-account", False, "执行账号未同步到本地账号池"),
        ("empty-identity", True, "账号名称和登录昵称都为空"),
    ],
)
def test_start_reports_account_sync_and_nickname_errors(env, account_id, insert_account, expected):
    if insert_account:
        with sqlite3.connect(env["db"]) as con:
            con.execute("INSERT INTO accounts(id,name,nickname) VALUES(?,?,?)",
                        (account_id, "", ""))
    out = batch_runner.start(env["db"], {
        "leads": _leads(1), "config": _cfg(batchAccountIds=[account_id]),
    })
    assert out["ok"] is False and expected in out["reason"]


def test_start_uses_account_name_when_platform_nickname_is_empty(env, monkeypatch):
    with sqlite3.connect(env["db"]) as con:
        con.execute("UPDATE accounts SET nickname='' WHERE id='acc-1'")
    _patch_shell(monkeypatch, [])

    out = batch_runner.start(env["db"], {
        "leads": _leads(1), "config": _cfg(type="follow"),
    })

    assert out["ok"] is True
    assert _wait(env["db"], out["runId"])[0] == "completed"


def test_failed_action_recorded_not_faked(env, monkeypatch):
    _patch_shell(monkeypatch, [], posts={"ok": False, "status": "skipped",
                                         "code": "follow_control_not_verified"})
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": _cfg()})
    row = _wait(env["db"], out["runId"])
    # 壳侧「没验到关注按钮」是跳过，不是成功，也不是我们编出来的失败
    assert row[2] == 0 and row[4] == 1
    with sqlite3.connect(env["db"]) as con:
        status, reason = con.execute("SELECT status,reason FROM batch_follow_items WHERE run_id=?",
                                    (out["runId"],)).fetchone()
    assert status == "skipped" and "follow_control_not_verified" in reason


def test_stop_stops_remaining_leads(env, monkeypatch):
    calls = []

    def fake_perform(db_path, action, **kw):
        calls.append(action)
        batch_runner.stop(_STOP_RUN_ID[0])
        return {"ok": True, "status": "sent_ok"}

    monkeypatch.setattr(browser, "execute",
                        lambda cmd, **kw: {"ok": True, "author": "小美", "items": []})
    monkeypatch.setattr(live_leadgen, "perform", fake_perform)
    out = batch_follow.start_batch(env["db"], {"leads": _leads(5), "config": _cfg()})
    _STOP_RUN_ID[0] = out["runId"]
    row = _wait(env["db"], out["runId"], timeout=10)
    assert row[0] == "stopped"
    assert len(calls) < 5


def test_stop_all_reconciles_persisted_runs_without_run_ids(env):
    live_id, stale_id = "bfr_live", "bfr_stale"
    live_event = threading.Event()
    batch_runner._STOP[live_id] = live_event
    with sqlite3.connect(env["db"]) as con:
        con.executemany(
            "INSERT INTO batch_follow_runs(id,task_name,kind,status,started_ms,total) "
            "VALUES(?,?,'manual','running',?,1)",
            [(live_id, "live", int(time.time() * 1000)),
             (stale_id, "stale", int(time.time() * 1000) - 60_000)],
        )

    result = batch_follow.stop_batch(env["db"], {})

    assert result["ok"] is True and result["stopped"] == 2
    assert live_id in result["requested"]
    assert stale_id in result["reconciled"]
    assert live_event.is_set()
    with sqlite3.connect(env["db"]) as con:
        rows = dict(con.execute(
            "SELECT id,status FROM batch_follow_runs WHERE id IN (?,?)", (live_id, stale_id)))
        ended = con.execute("SELECT ended_ms FROM batch_follow_runs WHERE id=?", (stale_id,)).fetchone()[0]
    assert rows == {live_id: "stopping", stale_id: "stopped"}
    assert ended


def test_runtime_state_reaps_abandoned_run_after_restart(env):
    run_id = "bfr_previous_process"
    with sqlite3.connect(env["db"]) as con:
        con.execute(
            "INSERT INTO batch_follow_runs(id,task_name,kind,status,started_ms,total,current) "
            "VALUES(?,'old run','manual','running',?,10,4)",
            (run_id, int(time.time() * 1000) - 60_000),
        )

    state = batch_follow.runtime_state(env["db"])

    assert state["active"] is False
    with sqlite3.connect(env["db"]) as con:
        status, ended = con.execute(
            "SELECT status,ended_ms FROM batch_follow_runs WHERE id=?", (run_id,)).fetchone()
    assert status == "stopped" and ended


_STOP_RUN_ID = [""]


# ------------------------------------------------------------ 作用域单元
def test_batch_scope_signs_only_listed_actions(env):
    path = live_scope.write_batch_scope(run_id="run-1", account_id="acc-1",
                                        actions={"follow-user": 2}, hours=1, nickname="小马")
    cmd = live_scope.signed_command("follow-user", account_id="acc-1", task_id="run-1",
                                    video_url="https://www.douyin.com/user/MS4wLjABAAAA1",
                                    comment_author="小美", recipient_id="MS4wLjABAAAA1")
    assert cmd["scopeId"] and cmd["acceptanceSignature"]
    with pytest.raises(ValueError):
        live_scope.signed_command("send-dm", account_id="acc-1", task_id="run-1",
                                  video_url="https://www.douyin.com/user/MS4wLjABAAAA1",
                                  text="你好呀朋友", comment_author="小美",
                                  recipient_id="MS4wLjABAAAA1")
    path.unlink()


def test_batch_comment_needs_reviewed_list(env):
    live_scope.write_batch_scope(run_id="run-2", account_id="acc-1",
                                 actions={"post-comment": 1}, hours=1, nickname="小马")
    with pytest.raises(ValueError):
        live_scope.signed_command("post-comment", account_id="acc-1", task_id="run-2",
                                  video_url="https://www.douyin.com/video/700000000001",
                                  text="很棒，支持一下！")
    batch_runner._append_reviewed_comment(
        live_scope.monitor_scope_file("run-2", "acc-1"),
        "https://www.douyin.com/video/700000000001", "很棒，支持一下！")
    cmd = live_scope.signed_command("post-comment", account_id="acc-1", task_id="run-2",
                                   video_url="https://www.douyin.com/video/700000000001",
                                   text="很棒，支持一下！")
    assert cmd["type"] == "post-comment"


# ------------------------------------------------------------ 养号恢复
def test_resume_nurture_safety_is_idempotent(env):
    from app.runtime import nurture_safety

    first = bridge.dispatch("resume-nurture-safety",
                            [{"taskId": "t1", "accountId": "acc-1"}])
    assert first["ok"] is True and first["resumed"] is False
    nurture_safety.mark_paused(env["db"], account_id="acc-1", task_id="t1", reason="疑似限流")
    state = bridge.dispatch("get-nurture-safety", [{}])
    assert state["items"] and state["items"][0]["accountId"] == "acc-1"
    again = bridge.dispatch("resume-nurture-safety", [{"taskId": "t1", "accountId": "acc-1"}])
    assert again["ok"] is True and again["resumed"] is True
    assert bridge.dispatch("get-nurture-safety", [{}])["items"] == []


# ------------------------------------------------------------ 仅私信并行与排队可见性
def test_dm_parallel_limit_and_queued_account_state(env):
    assert batch_runner.MAX_PARALLEL_ACCOUNTS == 2
    assert batch_runner.MAX_PARALLEL_DM_ACCOUNTS == 30
    batch_runner._ACTIVE_ACCOUNT_KEYS.clear()
    try:
        with sqlite3.connect(env["db"]) as con:
            con.execute(
                "INSERT INTO batch_follow_runs(id,task_id,task_name,kind,status,started_ms,total,"
                "account_ids,selection) VALUES('bfr_q','','','manual','running',?,4,?,?)",
                (int(time.time() * 1000), json.dumps(["acc-1", "acc-2", "acc-3", "acc-4"]), "{}"),
            )
        batch_runner.mark_account_active("bfr_q", "acc-1")
        batch_runner.mark_account_active("bfr_q", "acc-2")
        assert batch_runner.active_account_ids("bfr_q") == {"acc-1", "acc-2"}
        state = batch_follow.runtime_state(env["db"])
        run = next(r for r in state["runs"] if r["runId"] == "bfr_q")
        assert set(run["queuedAccounts"]) == {"acc-3", "acc-4"}
        assert "douyin_acc-1" in state["runningViewKeys"]
        assert "douyin_acc-3" not in state["runningViewKeys"]
        batch_runner.unmark_account_active("bfr_q", "acc-1")
        batch_runner.unmark_account_active("bfr_q", "acc-2")
        assert batch_runner.active_account_ids("bfr_q") == set()
    finally:
        batch_runner._ACTIVE_ACCOUNT_KEYS.clear()


# ------------------------------------------------------------ 仅私信并行与排队可见性
def test_dm_parallel_limit_and_queued_account_state(env):
    assert batch_runner.MAX_PARALLEL_ACCOUNTS == 2
    assert batch_runner.MAX_PARALLEL_DM_ACCOUNTS == 30
    batch_runner._ACTIVE_ACCOUNT_KEYS.clear()
    try:
        with sqlite3.connect(env["db"]) as con:
            con.execute(
                "INSERT INTO batch_follow_runs(id,task_id,task_name,kind,status,started_ms,total,"
                "account_ids,selection) VALUES('bfr_q','','','manual','running',?,4,?,?)",
                (int(time.time() * 1000), json.dumps(["acc-1", "acc-2", "acc-3", "acc-4"]), "{}"),
            )
        batch_runner.mark_account_active("bfr_q", "acc-1")
        batch_runner.mark_account_active("bfr_q", "acc-2")
        assert batch_runner.active_account_ids("bfr_q") == {"acc-1", "acc-2"}
        state = batch_follow.runtime_state(env["db"])
        run = next(r for r in state["runs"] if r["runId"] == "bfr_q")
        assert set(run["queuedAccounts"]) == {"acc-3", "acc-4"}
        assert "douyin_acc-1" in state["runningViewKeys"]
        assert "douyin_acc-3" not in state["runningViewKeys"]
        batch_runner.unmark_account_active("bfr_q", "acc-1")
        batch_runner.unmark_account_active("bfr_q", "acc-2")
        assert batch_runner.active_account_ids("bfr_q") == set()
    finally:
        batch_runner._ACTIVE_ACCOUNT_KEYS.clear()


# ------------------------------------------------------------ 批量跟进并行上限按卡密版本
def test_parallel_limit_follows_license_plan(monkeypatch):
    from app.api import license_local

    for code, expected in [
        ("ALS-B2PB-9LQ2S67C-H4X6", 2),    # 试用版
        ("ALS-S2PB-9LQ2S67C-H4X6", 10),   # 专业档（S 码）
        ("ALS-PZZZ-CGN4A8Q8-NYLA", 20),   # 高级档（P 码）
        ("ALS-UZZZ-WX74UU5J-PFJR", 30),   # 旗舰版（U 码）
        ("", 2),                          # 未激活 / 演示码
    ]:
        monkeypatch.setattr(license_local, "load_state", lambda c=code: {"active_code": c})
        assert batch_runner.license_parallel_limit() == expected


def test_delete_failed_leads_config_removes_lead_after_failure(env, monkeypatch):
    with sqlite3.connect(env["db"]) as con:
        con.execute("INSERT INTO leads(id,nickname,source,created_at) VALUES('L1','用户1','keyword_comment','2026-12-27')")
        con.commit()
    _patch_shell(monkeypatch, [], posts={"ok": False, "code": "follow_failed"})
    cfg = _cfg(type="follow", deleteFailedLeads=True)
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": cfg})
    row = _wait(env["db"], out["runId"])
    assert row[3] == 1  # failed
    with sqlite3.connect(env["db"]) as con:
        assert con.execute("SELECT COUNT(*) FROM leads WHERE id='L1'").fetchone()[0] == 0
        assert con.execute("SELECT COUNT(*) FROM batch_follow_items WHERE run_id=?",
                           (out["runId"],)).fetchone()[0] == 1


def test_peer_lead_is_skipped_before_actions(env, monkeypatch):
    monkeypatch.setattr(browser, "execute",
                        lambda cmd, **kw: {"ok": True, "author": "AI获客工具", "items": []})
    called = []
    monkeypatch.setattr(live_leadgen, "perform",
                        lambda *a, **kw: called.append(a) or {"ok": True, "status": "sent_ok"})
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": _cfg(type="follow")})
    row = _wait(env["db"], out["runId"])
    assert row[4] == 1 and not called
    with sqlite3.connect(env["db"]) as con:
        status, reason = con.execute("SELECT status,reason FROM batch_follow_items WHERE run_id=?",
                                     (out["runId"],)).fetchone()
    assert status == "skipped" and "同行" in reason


# ------------------------------------------------------------ 批量弹窗配置接入
def test_comment_image_attachment_and_suffix(env, tmp_path, monkeypatch):
    img = tmp_path / "comment.png"
    img.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 32)
    calls = []

    def fake_execute(cmd, **kw):
        assert cmd.get("type") == "read-author-works"
        return {"ok": True, "author": "小美",
                "items": [{"url": "https://www.douyin.com/video/700001",
                           "title": "作品", "pinned": False}]}

    def fake_perform(db_path, action, **kw):
        calls.append((action, kw.get("text"), kw.get("extras")))
        return {"ok": True, "status": "sent_ok"}

    monkeypatch.setattr(browser, "execute", fake_execute)
    monkeypatch.setattr(live_leadgen, "perform", fake_perform)
    cfg = _cfg(type="profile_first_comment", profileCommentUseAi=False,
               commentTemplate="写得不错，支持一下", profileFirstWorkLikePercent=0,
               profileFirstWorkCollectPercent=0, enableCommentImage=True,
               commentImagePaths=[str(img)], commentAttachmentPercent=100)
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": cfg})
    assert _wait(env["db"], out["runId"])[0] == "completed"
    assert len(calls) == 1 and calls[0][0] == "post-comment"
    extras = calls[0][2] or {}
    assert extras.get("attachmentPath") == str(img)
    assert extras.get("attachmentName") == "comment.png"
    assert extras.get("attachmentSha256") and extras.get("attachmentSize")


def test_comment_attachment_probability_zero_sends_plain_text(env, monkeypatch):
    calls = []

    def fake_execute(cmd, **kw):
        if cmd.get("type") == "inspect-comment-extras":
            raise AssertionError("概率 0 时不该读取附件")
        return {"ok": True, "author": "小美",
                "items": [{"url": "https://www.douyin.com/video/700001",
                           "title": "作品", "pinned": False}]}

    def fake_perform(db_path, action, **kw):
        calls.append((action, kw.get("text"), kw.get("extras")))
        return {"ok": True, "status": "sent_ok"}

    monkeypatch.setattr(browser, "execute", fake_execute)
    monkeypatch.setattr(live_leadgen, "perform", fake_perform)
    cfg = _cfg(type="profile_first_comment", profileCommentUseAi=False,
               commentTemplate="写得不错，支持一下", profileFirstWorkLikePercent=0,
               profileFirstWorkCollectPercent=0, enableCommentExpression=True,
               commentAttachmentPercent=0, enableCommentMention=True,
               commentMentionNicknames="老友", commentMentionPercent=0)
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": cfg})
    assert _wait(env["db"], out["runId"])[0] == "completed"
    assert calls and not calls[0][2]


def test_comment_gif_and_mention_extras(env, monkeypatch):
    calls = []
    seen_cmd = {}

    def fake_execute(cmd, **kw):
        if cmd.get("type") == "read-author-works":
            return {"ok": True, "author": "小美",
                    "items": [{"url": "https://www.douyin.com/video/700001",
                               "title": "作品", "pinned": False}]}
        assert cmd.get("type") == "inspect-comment-extras"
        seen_cmd.update(cmd)
        return {"ok": True,
                "stickers": [{"id": "s1", "name": "笑", "url": "https://img/1"},
                             {"id": "s2", "name": "赞", "url": "https://img/2"}],
                "mentions": [{"query": "老友", "id": "MS4wLjABAAAAzzz", "name": "老友"}]}

    def fake_perform(db_path, action, **kw):
        calls.append((action, kw.get("text"), kw.get("extras")))
        return {"ok": True, "status": "sent_ok"}

    monkeypatch.setattr(browser, "execute", fake_execute)
    monkeypatch.setattr(live_leadgen, "perform", fake_perform)
    cfg = _cfg(type="profile_first_comment", profileCommentUseAi=False,
               commentTemplate="写得不错，支持一下", profileFirstWorkLikePercent=0,
               profileFirstWorkCollectPercent=0, enableCommentExpression=True,
               commentAttachmentPercent=100, commentExpressionCount=2,
               enableCommentMention=True, commentMentionNicknames="@老友",
               commentMentionPosition="after", commentMentionPercent=100)
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": cfg})
    assert _wait(env["db"], out["runId"])[0] == "completed"
    assert seen_cmd.get("stickerCount") == 2 and seen_cmd.get("mentionQueries") == ["老友"]
    assert len(calls) == 1
    text, extras = calls[0][1], calls[0][2] or {}
    assert text == "写得不错，支持一下 @老友"
    assert extras.get("stickerId") == "s1" and extras.get("stickerName") == "笑"
    assert extras.get("mentionPosition") == "after"
    assert extras.get("commentBody") == "写得不错，支持一下"
    assert json.loads(extras["mentionTargets"]) == [{"id": "MS4wLjABAAAAzzz", "name": "老友", "query": "老友"}]


def test_comment_mention_missing_fails_without_sending(env, monkeypatch):
    called = []

    def fake_execute(cmd, **kw):
        if cmd.get("type") == "read-author-works":
            return {"ok": True, "author": "小美",
                    "items": [{"url": "https://www.douyin.com/video/700001",
                               "title": "作品", "pinned": False}]}
        return {"ok": True, "stickers": [], "mentions": []}

    monkeypatch.setattr(browser, "execute", fake_execute)
    monkeypatch.setattr(live_leadgen, "perform",
                        lambda *a, **kw: called.append(a) or {"ok": True, "status": "sent_ok"})
    cfg = _cfg(type="profile_first_comment", profileCommentUseAi=False,
               commentTemplate="写得不错，支持一下", profileFirstWorkLikePercent=0,
               profileFirstWorkCollectPercent=0, enableCommentMention=True,
               commentMentionNicknames="不存在", commentMentionPercent=100)
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": cfg})
    row = _wait(env["db"], out["runId"])
    assert row[3] == 1 and not called
    with sqlite3.connect(env["db"]) as con:
        status, reason = con.execute("SELECT status,reason FROM batch_follow_items WHERE run_id=?",
                                     (out["runId"],)).fetchone()
    assert status == "failed" and "未找到唯一" in reason


@pytest.mark.parametrize(("cfg_extra", "expect_called", "expect_reason"), [
    ({"genderFilter": "male"}, False, "性别不符合筛选条件"),
    ({"genderFilter": "female"}, True, ""),
    ({"genderFilter": "female_unknown"}, True, ""),
    ({"genderFilter": "all", "ageFilterEnabled": True, "ageMin": 20, "ageMax": 30}, True, ""),
    ({"genderFilter": "all", "ageFilterEnabled": True, "ageMin": 40, "ageMax": 50}, False, "年龄不符合筛选条件"),
])
def test_gender_and_age_gate(env, monkeypatch, cfg_extra, expect_called, expect_reason):
    called = []

    def fake_execute(cmd, **kw):
        if cmd.get("type") == "inspect-profile":
            assert cmd.get("recipientId") == "MS4wLjABAAAA1"
            assert cmd.get("commentAuthor") == "小美" and cmd.get("nickname") == "小马"
            return {"ok": True, "item": {"userId": cmd["recipientId"], "nickname": "小美",
                                         "gender": "female", "age": 25, "private": False}}
        return {"ok": True, "author": "小美", "items": []}

    monkeypatch.setattr(browser, "execute", fake_execute)
    monkeypatch.setattr(live_leadgen, "perform",
                        lambda *a, **kw: called.append(a) or {"ok": True, "status": "sent_ok"})
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": _cfg(type="follow", **cfg_extra)})
    row = _wait(env["db"], out["runId"])
    assert bool(called) is expect_called
    if expect_called:
        assert row[2] == 1
    else:
        assert row[4] == 1
        with sqlite3.connect(env["db"]) as con:
            reason = con.execute("SELECT reason FROM batch_follow_items WHERE run_id=?",
                                 (out["runId"],)).fetchone()[0]
        assert expect_reason in reason


def test_gender_filter_age_unknown_needs_allow(env, monkeypatch):
    def fake_execute(cmd, **kw):
        if cmd.get("type") == "inspect-profile":
            return {"ok": True, "item": {"userId": cmd["recipientId"], "nickname": "小美",
                                         "gender": "female", "age": None, "private": False}}
        return {"ok": True, "author": "小美", "items": []}

    monkeypatch.setattr(browser, "execute", fake_execute)
    monkeypatch.setattr(live_leadgen, "perform",
                        lambda *a, **kw: {"ok": True, "status": "sent_ok"})
    denied = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": _cfg(
        type="follow", ageFilterEnabled=True, ageMin=20, ageMax=30)})
    row = _wait(env["db"], denied["runId"])
    assert row[4] == 1
    allowed = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": _cfg(
        type="follow", ageFilterEnabled=True, ageMin=20, ageMax=30, ageAllowUnknown=True)})
    assert _wait(env["db"], allowed["runId"])[2] == 1


def test_dm_target_followed_only_skips_when_follow_fails(env, monkeypatch):
    calls = []

    def fake_execute(cmd, **kw):
        return {"ok": True, "author": "小美", "items": []}

    def fake_perform(db_path, action, **kw):
        calls.append(action)
        if action == "follow-user":
            return {"ok": False, "status": "sent_fail", "code": "follow_failed"}
        return {"ok": True, "status": "sent_ok"}

    monkeypatch.setattr(browser, "execute", fake_execute)
    monkeypatch.setattr(live_leadgen, "perform", fake_perform)
    cfg = _cfg(type="follow_dm", template="你好 {nickname}，想和你聊聊",
               dmTarget="followed_only", followDmDelayMin=1, followDmDelayMax=1)
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": cfg})
    row = _wait(env["db"], out["runId"])
    assert calls == ["follow-user"]
    assert row[3] == 1 and row[4] == 0
    with sqlite3.connect(env["db"]) as con:
        reason = con.execute("SELECT reason FROM batch_follow_items WHERE run_id=?",
                             (out["runId"],)).fetchone()[0]
    assert "仅关注成功" in reason


def test_follow_dm_wait_uses_config_and_random_suffix(env, monkeypatch):
    calls = []
    sleeps = []

    def fake_execute(cmd, **kw):
        return {"ok": True, "author": "小美", "items": []}

    def fake_perform(db_path, action, **kw):
        calls.append((action, kw.get("text")))
        return {"ok": True, "status": "sent_ok"}

    def fake_sleep(deadline, stopped):
        sleeps.append(deadline - time.monotonic())
        return True

    monkeypatch.setattr(browser, "execute", fake_execute)
    monkeypatch.setattr(live_leadgen, "perform", fake_perform)
    monkeypatch.setattr(batch_runner, "_sleep_until", fake_sleep)
    monkeypatch.setattr(batch_runner.douyin_emoji, "dm_suffix", lambda: "[比心]")
    cfg = _cfg(type="follow_dm", template="你好 {nickname}，想和你聊聊",
               dmTarget="followed_only", followDmDelayMin=1, followDmDelayMax=1,
               useRandomSuffix=True)
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": cfg})
    row = _wait(env["db"], out["runId"])
    assert row[0] == "completed" and row[2] == 1
    assert [c[0] for c in calls] == ["follow-user", "send-dm"]
    assert calls[1][1].endswith("[比心]")
    assert sleeps and 0.5 <= sleeps[0] <= 1.5


def test_dm_text_random_suffix_applies_to_ai_result(env, monkeypatch):
    monkeypatch.setattr(batch_runner.douyin_emoji, "dm_suffix", lambda: "[玫瑰]")
    text, why = batch_runner._dm_text(env["db"], {"dmUseAi": False,
                                                  "template": "你好 {nickname}，想和你聊聊",
                                                  "useRandomSuffix": True},
                                      "acc-1", nickname="小美")
    assert why == "" and text == "你好 小美，想和你聊聊[玫瑰]"


def test_custom_comment_random_suffix(env, monkeypatch):
    monkeypatch.setattr(batch_runner.douyin_emoji, "comment_suffix", lambda: "[赞]")
    text, why, code = batch_runner._comment_text(
        env["db"], {"profileCommentUseAi": False, "commentTemplate": "写得不错，支持一下",
                    "commentUseRandomSuffix": True}, "acc-1", nickname="小美", works_title="")
    assert code == "" and text == "写得不错，支持一下[赞]"


def test_lead_gap_uses_delay_config(env, monkeypatch):
    calls = []

    def fake_execute(cmd, **kw):
        return {"ok": True, "author": "小美", "items": []}

    def fake_perform(db_path, action, **kw):
        calls.append(action)
        return {"ok": True, "status": "sent_ok"}

    monkeypatch.setattr(browser, "execute", fake_execute)
    monkeypatch.setattr(live_leadgen, "perform", fake_perform)
    started = time.time()
    out = batch_follow.start_batch(env["db"], {"leads": _leads(2), "config": _cfg(
        type="follow", delayMin=1, delayMax=1)})
    assert _wait(env["db"], out["runId"], timeout=8)[2] == 2
    assert time.time() - started >= 0.9
    assert calls == ["follow-user", "follow-user"]


# ------------------------------------------------------------ 领取规则接入执行
def test_claim_prefilter_marks_processing_and_releases(tmp_path, env, monkeypatch):
    called = []

    def fake_execute(cmd, **kw):
        return {"ok": True, "author": "小美", "items": []}

    def fake_perform(db_path, action, **kw):
        called.append(kw.get("recipient_id"))
        return {"ok": True, "status": "sent_ok"}

    monkeypatch.setattr(browser, "execute", fake_execute)
    monkeypatch.setattr(live_leadgen, "perform", fake_perform)
    with sqlite3.connect(env["db"]) as con:
        con.execute("INSERT INTO batch_follow_runs(id,task_name,kind,status,started_ms,total) "
                    "VALUES('bfr_other','other','manual','running',1,1)")
        con.execute("INSERT INTO batch_follow_claims(lead_id,run_id,account_id,created_ms) "
                    "VALUES('L1','bfr_other','acc-9',1)")
    out = batch_follow.start_batch(env["db"], {"leads": _leads(2), "config": _cfg(type="follow")})
    row = _wait(env["db"], out["runId"])
    assert row[2] == 1 and row[4] == 1 and out["total"] == 2
    assert called == ["MS4wLjABAAAA2"]
    with sqlite3.connect(env["db"]) as con:
        items = {r[0]: r[1] for r in con.execute(
            "SELECT lead_id,reason FROM batch_follow_items WHERE run_id=?", (out["runId"],)).fetchall()}
        assert "正在处理" in items["L1"]
        claims = con.execute("SELECT run_id,lead_id FROM batch_follow_claims").fetchall()
    assert claims == [("bfr_other", "L1")]


def test_claim_prefilter_duplicate_and_recent_failed(env, monkeypatch):
    called = []
    monkeypatch.setattr(browser, "execute",
                        lambda cmd, **kw: {"ok": True, "author": "小美", "items": []})
    monkeypatch.setattr(live_leadgen, "perform",
                        lambda *a, **kw: called.append(a) or {"ok": True, "status": "sent_ok"})
    leads = [{"leadId": "L1", "nickname": "用户1", "userUrl": "https://www.douyin.com/user/MS4wLjABAAAA1"},
             {"leadId": "L1", "nickname": "用户1", "userUrl": "https://www.douyin.com/user/MS4wLjABAAAA1"}]
    out = batch_follow.start_batch(env["db"], {"leads": leads, "config": _cfg(type="follow")})
    row = _wait(env["db"], out["runId"])
    assert row[1] == 2 and row[2] == 1 and row[4] == 1 and len(called) == 1
    with sqlite3.connect(env["db"]) as con:
        reasons = [r[0] for r in con.execute(
            "SELECT reason FROM batch_follow_items WHERE run_id=? ORDER BY id", (out["runId"],)).fetchall()]
    assert any("本轮重复" in r for r in reasons)

    with sqlite3.connect(env["db"]) as con:
        con.execute("INSERT INTO batch_follow_items(run_id,lead_id,nickname,account_id,action,status,reason,created_ms) "
                    "VALUES('old','L2','用户2','acc-1','follow-user','failed','x',?)", (int(time.time() * 1000),))
        con.commit()
    called.clear()
    out2 = batch_follow.start_batch(env["db"], {"leads": _leads(2)[1:], "config": _cfg(type="follow")})
    row2 = _wait(env["db"], out2["runId"])
    assert row2[0] == "completed" and row2[4] == 1 and not called
    with sqlite3.connect(env["db"]) as con:
        reason = con.execute("SELECT reason FROM batch_follow_items WHERE run_id=?",
                             (out2["runId"],)).fetchone()[0]
    assert "最近已尝试且失败" in reason


def test_claims_marked_while_running_and_released_after(env, monkeypatch):
    started = threading.Event()
    release = threading.Event()

    def fake_execute(cmd, **kw):
        return {"ok": True, "author": "小美", "items": []}

    def fake_perform(db_path, action, **kw):
        started.set()
        release.wait(5)
        return {"ok": True, "status": "sent_ok"}

    monkeypatch.setattr(browser, "execute", fake_execute)
    monkeypatch.setattr(live_leadgen, "perform", fake_perform)
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": _cfg(type="follow")})
    assert started.wait(5)
    with sqlite3.connect(env["db"]) as con:
        claims = con.execute("SELECT lead_id,run_id,account_id FROM batch_follow_claims").fetchall()
    assert claims == [("L1", out["runId"], "acc-1")]
    release.set()
    assert _wait(env["db"], out["runId"])[0] == "completed"
    with sqlite3.connect(env["db"]) as con:
        assert con.execute("SELECT COUNT(*) FROM batch_follow_claims").fetchone()[0] == 0


def test_stale_run_cleanup_releases_claims(env):
    with sqlite3.connect(env["db"]) as con:
        con.execute("INSERT INTO batch_follow_runs(id,task_name,kind,status,started_ms,total) "
                    "VALUES('bfr_stale','old','manual','running',1,1)")
        con.execute("INSERT INTO batch_follow_claims(lead_id,run_id,account_id,created_ms) "
                    "VALUES('L1','bfr_stale','acc-1',1)")
        con.commit()
    assert batch_runner.mark_stale_stopped(env["db"], "bfr_stale") is True
    with sqlite3.connect(env["db"]) as con:
        assert con.execute("SELECT COUNT(*) FROM batch_follow_claims WHERE run_id='bfr_stale'").fetchone()[0] == 0


# ------------------------------------------------------------ 每日时段到点强制停止
def test_daily_end_ms_same_day_and_overnight():
    lt = time.localtime()
    day = time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 10, 0, 0, 0, 0, -1))
    end = batch_follow.daily_end_ms({"type": "daily", "startHm": "09:00", "endHm": "18:00"},
                                    int(day * 1000))
    expected = time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 18, 0, 0, 0, 0, -1))
    assert end == int(expected * 1000)
    night = time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 23, 0, 0, 0, 0, -1))
    end_night = batch_follow.daily_end_ms({"type": "daily", "startHm": "22:00", "endHm": "06:00"},
                                          int(night * 1000))
    expected_night = time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday + 1, 6, 0, 0, 0, 0, -1))
    assert end_night == int(expected_night * 1000)


def test_deadline_reached_stops_before_first_action(env, monkeypatch):
    called = []
    monkeypatch.setattr(browser, "execute",
                        lambda cmd, **kw: {"ok": True, "author": "小美", "items": []})
    monkeypatch.setattr(live_leadgen, "perform",
                        lambda *a, **kw: called.append(a) or {"ok": True, "status": "sent_ok"})
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": _cfg(
        type="follow", _dailyEndAt=int(time.time() * 1000) - 1000)})
    row = _wait(env["db"], out["runId"])
    assert row[0] == "stopped" and row[1] == 0 and not called
    with sqlite3.connect(env["db"]) as con:
        logs = [r[0] for r in con.execute("SELECT message FROM batch_follow_logs WHERE run_id=?",
                                          (out["runId"],)).fetchall()]
    assert any("每日执行时段结束时间" in m for m in logs)


def test_deadline_stops_between_actions(env, monkeypatch):
    calls = []
    cfg = _cfg(type="follow_dm", template="你好 {nickname}，想和你聊聊")

    def fake_perform(db_path, action, **kw):
        calls.append(action)
        return {"ok": True, "status": "sent_ok"}

    monkeypatch.setattr(browser, "execute",
                        lambda cmd, **kw: {"ok": True, "author": "小美", "items": []})
    monkeypatch.setattr(live_leadgen, "perform", fake_perform)
    # 第一个动作（关注）发出后到点：后续私信不再执行，本条按已发动作记成功
    monkeypatch.setattr(batch_runner, "_deadline_reached", lambda ms: bool(calls))
    out = batch_follow.start_batch(env["db"], {"leads": _leads(1), "config": cfg})
    row = _wait(env["db"], out["runId"])
    assert calls == ["follow-user"]
    assert row[0] == "stopped" and row[2] == 1
    with sqlite3.connect(env["db"]) as con:
        reason = con.execute("SELECT reason FROM batch_follow_items WHERE run_id=?",
                             (out["runId"],)).fetchone()[0]
    assert "每日执行结束时间" in reason
