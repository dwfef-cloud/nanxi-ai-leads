"""吞评检测前端链路所需后端通道测试（按前端 bundle 的调用契约）。

覆盖：
1. 前端保存的 sourceTypes=["comment_visibility"] 必须被识别为吞评检测任务
   （is_visibility_config / run_entity 分流 / registry 启动前校验）；
2. update-entity-leadgen-task 配置与状态更新；
3. prepare-comment-like-selection（吞评明细 leadIds / 主评记录 mainKeys 两种入参）；
4. show/hide-entity-leadgen-monitor + 实况窗口键通道；
5. pick/read-comment-image、remove-video-main-comments；
6. update-monitor-task；
7. get-entity-leadgen-task 能从记录仓读回实体任务详情。
"""
from __future__ import annotations

import base64
import json
import sqlite3

import pytest

from app import comment_likes, leadgen_pools
from app.api import ipc_bridge as ib
from app.api import task_store
from app.runtime import store
from app.runtime import runners
from app.runtime import visibility as vis

ACCOUNT = "acc_target_1"
OTHER = "acc_other_1"
VIDEO_A = "https://www.douyin.com/video/7301234567890123456"
VIDEO_B = "https://www.douyin.com/video/7301234567890999999"
NICK = {"acc_target_1": "被检甲", "acc_other_1": "互检号"}


def _make_db(tmp_path):
    db = tmp_path / "leads.db"
    con = sqlite3.connect(db)
    con.execute("""CREATE TABLE leads (
        id TEXT PRIMARY KEY, nickname TEXT DEFAULT '', comment TEXT DEFAULT '',
        source_keyword TEXT DEFAULT '', source TEXT DEFAULT '', source_task_id TEXT DEFAULT '',
        source_url TEXT DEFAULT '', video TEXT DEFAULT '', video_id TEXT DEFAULT '',
        comment_id TEXT DEFAULT '', comment_user_id TEXT DEFAULT '', comment_time TEXT DEFAULT '',
        account TEXT DEFAULT '', status TEXT DEFAULT 'collected', score INTEGER DEFAULT 0,
        intent_level TEXT DEFAULT 'C', platform TEXT DEFAULT 'douyin',
        created_at TEXT DEFAULT '', updated_at TEXT DEFAULT '')""")
    con.execute("""CREATE TABLE accounts (
        id TEXT PRIMARY KEY, name TEXT DEFAULT '', nickname TEXT DEFAULT '',
        platform TEXT DEFAULT 'douyin', status TEXT DEFAULT 'active')""")
    for aid, nick in NICK.items():
        con.execute("INSERT OR IGNORE INTO accounts(id, name, nickname) VALUES(?,?,?)", (aid, aid, nick))
    con.execute("""CREATE TABLE live_action_results (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT DEFAULT '',
        account_id TEXT DEFAULT '', action TEXT DEFAULT '', status TEXT DEFAULT '',
        url TEXT DEFAULT '', text TEXT DEFAULT '', keyword TEXT DEFAULT '',
        title TEXT DEFAULT '', note TEXT DEFAULT '', actions TEXT DEFAULT '',
        created_ms INTEGER DEFAULT 0)""")
    con.execute("""CREATE TABLE system_settings (
        category TEXT, key TEXT, value TEXT, updated_at TEXT,
        PRIMARY KEY(category, key))""")
    con.commit()
    con.close()
    return str(db)


def _seed_comment(db, *, account=ACCOUNT, action="post-comment", status="sent_ok",
                  url=VIDEO_A, text="样本正文", keyword="", created_ms=1700000000000):
    con = sqlite3.connect(db)
    con.execute(
        "INSERT INTO live_action_results(account_id, action, status, url, text, keyword, created_ms) "
        "VALUES(?,?,?,?,?,?,?)", (account, action, status, url, text, keyword, created_ms))
    con.commit()
    con.close()


def _seed_lead(db, *, task_id="vis_t1", target=ACCOUNT, kind="main", content="样本正文",
               url=VIDEO_A, status="visible", cleanup="", lead_id=""):
    lid = store.insert_visibility_lead(
        db, task_id=task_id, target_account=target, target_name=NICK.get(target, target),
        sample_kind=kind, sample_content=content, video_url=url, status=status,
        reason="测试", account=OTHER)
    if cleanup:
        con = sqlite3.connect(db)
        con.execute("UPDATE leads SET visibility_cleanup=? WHERE id=?", (cleanup, lid))
        con.commit()
        con.close()
    return lead_id or lid


@pytest.fixture
def db(tmp_path, monkeypatch):
    path = _make_db(tmp_path)
    from pathlib import Path as _Path
    monkeypatch.setattr(ib, "DB_PATH", _Path(path))
    events = []
    monkeypatch.setattr(ib.event_bus, "publish",
                        lambda channel, payload: events.append((channel, payload)))
    return path, events


# --------------------------------------------------------------------------
# 源类型兼容
# --------------------------------------------------------------------------
def test_frontend_visibility_source_type_is_recognized_and_dispatched(tmp_path, monkeypatch):
    cfg = {"sourceTypes": ["comment_visibility"],
           "selectedAccounts": [ACCOUNT, OTHER],
           "visibilityDetectionMethod": "window",
           "visibilitySampleSource": "local",
           "visibilityLocalSampleIds": {ACCOUNT: ["dummy"]},
           "visibilityLocalSampleKinds": ["main", "profile"]}
    assert vis.is_visibility_config(cfg)
    assert vis.is_visibility_config({**cfg, "sourceTypes": ["entity_comment_visibility"]})
    assert not vis.is_visibility_config({**cfg, "sourceTypes": ["video_search"]})
    assert vis.config_problem(cfg) is None
    # 前端默认 kind 缺省是 main + profile
    assert vis.sample_kinds({}) == ["main", "profile"]
    assert vis.sample_kinds({"visibilityLocalSampleKinds": ["reply", "profile"]}) == ["reply", "profile"]

    db = _make_db(tmp_path)
    called = []
    monkeypatch.setattr(vis, "run_visibility", lambda ctx, rec, c: called.append((rec, c)))
    ctx = runners.Ctx(kind="entity", db_path=db, task_id="t1", name="吞评检测",
                      account_id=ACCOUNT, run_id="r1")
    runners.run_entity(db, {"id": "t1", "name": "吞评检测", "configSnapshot": cfg}, ctx)
    assert len(called) == 1 and called[0][1]["sourceTypes"] == ["comment_visibility"]


def test_registry_start_validates_frontend_visibility_source(tmp_path, monkeypatch):
    from app.runtime import registry

    db = _make_db(tmp_path)
    task_id = "vis_task_registry"
    record = {"id": task_id, "name": "吞评检测", "entityKind": "entity",
              "configSnapshot": {"sourceTypes": ["comment_visibility"],
                                 "selectedAccounts": [ACCOUNT],
                                 "visibilityDetectionMethod": "window",
                                 "visibilitySampleSource": "local",
                                 "visibilityLocalSampleKinds": ["main"],
                                 "visibilityLocalSampleIds": {}}}
    leadgen_pools.save_task_record(db, record)
    res = registry.start(db, "entity", task_id)
    # 账号不足 2 个：启动前拦截为吞评配置问题，而不是落进通用线索采集
    assert res["success"] is False and res["code"] == "visibility_engine_unavailable"
    assert "2 个账号" in res["error"]

    record["configSnapshot"]["selectedAccounts"] = [OTHER, ACCOUNT]
    record["configSnapshot"]["visibilityProxyMode"] = "dynamic"
    record["configSnapshot"]["visibilityProxyExtractUrl"] = "http://127.0.0.1:7890/extract"
    leadgen_pools.save_task_record(db, record)
    from app.runtime import browser
    monkeypatch.setattr(browser, "status", lambda _db: {"engine": "none"})
    res = registry.start(db, "entity", task_id)
    assert res["success"] is False and res.get("noEngine") is True


# --------------------------------------------------------------------------
# update-entity-leadgen-task / get-entity-leadgen-task 详情
# --------------------------------------------------------------------------
def test_update_entity_leadgen_task_and_detail(db):
    path, _ = db
    rec = {"id": "ent_1", "name": "旧名", "status": "stopped", "entityKind": "entity",
           "configSnapshot": {"sourceTypes": ["comment_visibility"], "selectedAccounts": [ACCOUNT]},
           "runs": [], "stats": {}}
    leadgen_pools.save_task_record(path, rec)
    res = ib.dispatch("update-entity-leadgen-task", [{
        "id": "ent_1",
        "patch": {"name": "新名", "configSnapshot": {
            "sourceTypes": ["comment_visibility"], "selectedAccounts": [OTHER, ACCOUNT],
            "visibilityDetectionMethod": "window", "visibilityLocalSampleKinds": ["main", "profile"],
            "visibilityLocalSampleIds": {ACCOUNT: ["x"]}}},
    }])
    assert res["success"] is True
    saved = leadgen_pools.load_records(path)["ent_1"]
    assert saved["name"] == "新名"
    assert saved["configSnapshot"]["selectedAccounts"] == [OTHER, ACCOUNT]
    # 状态回写（停止链路）也走同一通道
    res2 = ib._update_entity_leadgen_task({"id": "ent_1", "patch": {"status": "stopped", "endReason": "manual_stop"}})
    assert res2["success"] is True
    assert leadgen_pools.load_records(path)["ent_1"]["endReason"] == "manual_stop"
    # 不存在的任务明确失败，不创建幽灵记录
    missing = ib._update_entity_leadgen_task({"id": "nope", "patch": {"name": "x"}})
    assert missing["success"] is False and "nope" not in leadgen_pools.load_records(path)

    # 详情：实体任务从记录仓读取，不落到别的任务
    leadgen_pools.save_task_record(path, {"id": "ent_2", "name": "吞评检测", "status": "completed",
                                          "entityKind": "entity", "configSnapshot": rec["configSnapshot"],
                                          "runs": [], "stats": {"visibilitySampleCounts": {}}})
    detail = ib._task_detail({"id": "ent_1"})
    assert detail["task"]["id"] == "ent_1" and detail["task"]["name"] == "新名"
    assert ib._task_detail({"id": "unknown_id"})["task"] is None
    assert ib.dispatch("get-entity-leadgen-task", [{"id": "ent_2"}])["name"] == "吞评检测"


# --------------------------------------------------------------------------
# prepare-comment-like-selection
# --------------------------------------------------------------------------
def test_prepare_comment_like_selection_from_visibility_leads(db):
    path, _ = db
    _seed_comment(path, action="post-comment", url=VIDEO_A, text="主评样本")
    _seed_comment(path, action="reply-comment", url=VIDEO_A, text="回复样本")
    _seed_comment(path, action="post-comment", url=VIDEO_B, text="首作样本", keyword="主页首作")
    l_main = _seed_lead(path, kind="main", content="主评样本", url=VIDEO_A)
    l_reply = _seed_lead(path, kind="reply", content="回复样本", url=VIDEO_A)
    l_profile = _seed_lead(path, kind="profile", content="首作样本", url=VIDEO_B)
    l_deleted = _seed_lead(path, kind="main", content="待删样本", url=VIDEO_A, cleanup="deleted")
    l_other_task = _seed_lead(path, task_id="other_task", kind="main", content="主评样本", url=VIDEO_A)

    res = ib.dispatch("prepare-comment-like-selection", [{
        "visibilityTaskId": "vis_t1",
        "leadIds": [l_main, l_reply, l_profile, l_deleted, l_other_task, "missing"]}])
    assert res["success"] is True
    assert res["count"] == 3
    assert res["kinds"] == ["main", "reply", "profile"]
    assert list(res["ids"].keys()) == [ACCOUNT]
    assert len(res["ids"][ACCOUNT]) == 3
    # 带入评论点赞页后的勾选能通过评论点赞校验（后端解析同一套候选 key）
    like_record = {"id": "like_from_vis", "configSnapshot": {
        "sourceTypes": ["comment_like"], "selectedAccounts": [OTHER],
        "commentLikeSource": "local", "visibilityLocalSampleIds": res["ids"],
        "visibilityLocalSampleKinds": res["kinds"], "commentLikeLimit": 5}}
    plan = comment_likes.service(path).validate(like_record)
    assert len(plan["targets"]) == 3
    assert {t["kind"] for t in plan["targets"]} == {"main", "reply", "profile"}

    # 没有任何可用明细时返回前端约定的错误文案
    bad = ib._prepare_comment_like_selection({"visibilityTaskId": "vis_t1", "leadIds": [l_deleted]})
    assert bad["success"] is False and "已删除或变更" in bad["error"]
    assert bad["count"] == 0


def test_prepare_comment_like_selection_from_main_keys(db):
    path, _ = db
    _seed_comment(path, action="post-comment", url=VIDEO_A, text="主评一")
    _seed_comment(path, action="post-comment", url=VIDEO_A, text="主评二", created_ms=1700000000001)
    _seed_comment(path, account=OTHER, action="post-comment", url=VIDEO_A, text="别人的")
    key = f"{ACCOUNT}::7301234567890123456"
    res = ib.dispatch("prepare-comment-like-selection", [{"mainKeys": [key]}])
    assert res["success"] is True and res["count"] == 2 and res["kinds"] == ["main"]
    like_record = {"id": "like_main", "configSnapshot": {
        "sourceTypes": ["comment_like"], "selectedAccounts": [OTHER],
        "commentLikeSource": "local", "visibilityLocalSampleIds": res["ids"],
        "visibilityLocalSampleKinds": res["kinds"], "commentLikeLimit": 5}}
    assert len(comment_likes.service(path).validate(like_record)["targets"]) == 2
    bad = ib._prepare_comment_like_selection({"mainKeys": [f"{ACCOUNT}::999999999999"]})
    assert bad["success"] is False and "主评缺少有效内容" in bad["error"]


# --------------------------------------------------------------------------
# 实况画面开关 / 窗口键 / 预览
# --------------------------------------------------------------------------
def test_show_hide_monitor_and_view_keys(db, monkeypatch):
    path, events = db
    # 无运行任务时如实返回失败
    res = ib.dispatch("show-entity-leadgen-monitor", [{}])
    assert res["success"] is False and res["error"] == "暂无运行窗口可查看"
    res_acc = ib._show_entity_leadgen_monitor({"accountId": ACCOUNT})
    assert res_acc["success"] is False and "账号窗口准备中" in res_acc["error"]
    assert ib.dispatch("get-entity-leadgen-monitor-view-keys", [{}]) == []

    monkeypatch.setattr(ib.task_runner, "active_records",
                        lambda: [{"accountId": ACCOUNT, "taskId": "t_vis"}])
    keys = ib.dispatch("get-entity-leadgen-monitor-view-keys", [{}])
    assert keys == [f"entity_{ACCOUNT}"]
    preview = ib.dispatch("consume-entity-leadgen-live-preview", [{}])
    assert preview["viewKeys"] == [f"entity_{ACCOUNT}"] and preview["taskIds"] == ["t_vis"]

    events.clear()
    shown = ib.dispatch("show-entity-leadgen-monitor", [{}])
    assert shown["success"] is True and shown["viewKeys"] == [f"entity_{ACCOUNT}"]
    payload_by_channel = dict(events)
    assert payload_by_channel["entity-leadgen-monitor-windows-changed"] == [f"entity_{ACCOUNT}"]
    assert payload_by_channel["entity-leadgen-open-live-preview"]["viewKeys"] == [f"entity_{ACCOUNT}"]

    events.clear()
    hidden = ib.dispatch("hide-entity-leadgen-monitor", [{}])
    assert hidden["success"] is True
    channels = [c for c, _ in events]
    assert "entity-leadgen-monitor-hidden" in channels
    assert "entity-leadgen-close-live-preview" in channels


# --------------------------------------------------------------------------
# 图片选择/读取、主评删除、监控任务更新
# --------------------------------------------------------------------------
def test_read_comment_image_raw_arg_and_limits(db, tmp_path):
    path, _ = db
    img = tmp_path / "pic.png"
    data = b"\x89PNG\r\n\x1a\nfake"
    img.write_bytes(data)
    res = ib.dispatch("read-comment-image", [str(img)])
    assert res["success"] is True and res["mime"] == "image/png"
    assert base64.b64decode(res["base64"]) == data
    txt = tmp_path / "note.txt"
    txt.write_text("x", encoding="utf-8")
    assert ib._read_comment_image(str(txt))["success"] is False
    assert ib._read_comment_image(str(tmp_path / "nope.png"))["success"] is False
    assert ib._read_comment_image("")["success"] is False


def test_pick_comment_image_shell_and_native_fallback(db, tmp_path, monkeypatch):
    path, _ = db
    img = tmp_path / "a.jpg"
    img.write_bytes(b"jpg")
    monkeypatch.setattr(ib.desktop_commands, "stats",
                        lambda: {"alive": True, "inflight": 0, "queued": 0})
    monkeypatch.setattr(ib, "_shell_task", lambda *a, **k: {
        "success": True, "files": [{"filePath": str(img)}]})
    res = ib._pick_comment_image({})
    assert res["success"] is True and res["paths"] == [str(img.resolve())]
    assert res["path"] == str(img.resolve())

    monkeypatch.setattr(ib, "_shell_task", lambda *a, **k: {"success": False, "canceled": True})
    assert ib._pick_comment_image({})["canceled"] is True

    monkeypatch.setattr(ib.desktop_commands, "stats", lambda: {"alive": False})
    monkeypatch.setattr(ib, "_native_pick_images", lambda: [str(img), str(tmp_path / "x.txt")])
    res = ib._pick_comment_image({})
    assert res["success"] is True and res["paths"] == [str(img.resolve())]
    monkeypatch.setattr(ib, "_native_pick_images", lambda: [])
    assert ib._pick_comment_image({})["canceled"] is True
    monkeypatch.setattr(ib, "_native_pick_images", lambda: None)
    assert ib._pick_comment_image({})["success"] is False


def test_remove_video_main_comments_scoped(db):
    path, _ = db
    _seed_comment(path, account=ACCOUNT, action="post-comment", url=VIDEO_A, text="a")
    _seed_comment(path, account=ACCOUNT, action="post-comment-readback", url=VIDEO_A, text="a")
    _seed_comment(path, account=OTHER, action="post-comment", url=VIDEO_A, text="b")
    res = ib.dispatch("remove-video-main-comments", [{"keys": [f"{ACCOUNT}::7301234567890123456"]}])
    assert res == {"success": True, "removed": 2}
    con = sqlite3.connect(path)
    remaining = con.execute("SELECT account_id FROM live_action_results").fetchall()
    con.close()
    assert remaining == [(OTHER,)]
    bad = ib._remove_video_main_comments({"keys": []})
    assert bad["success"] is False


def test_update_monitor_task_roundtrip(db):
    path, _ = db
    saved = task_store.save_task(path, "monitor", {
        "id": "mon_1", "name": "监控", "status": "running",
        "configSnapshot": {"targets": ["a"], "selectedAccounts": [ACCOUNT]}})
    assert saved["success"] is True
    res = ib.dispatch("update-monitor-task", [{
        "id": "mon_1", "patch": {"configSnapshot": {"targets": ["b"], "selectedAccounts": [ACCOUNT]}}}])
    assert res["success"] is True and res["id"] == "mon_1"
    assert res["configSnapshot"]["targets"] == ["b"]
    stored = task_store.get_task(path, "monitor", "mon_1")
    assert stored["configSnapshot"]["targets"] == ["b"]
    stopped = ib._update_monitor_task({"id": "mon_1", "patch": {"status": "stopped", "endReason": "manual_stop"}})
    assert stopped["status"] == "stopped"
    assert ib._update_monitor_task({"id": "missing", "patch": {"status": "stopped"}})["success"] is False


def test_all_frontend_visibility_channels_registered():
    channels = [
        "update-entity-leadgen-task", "prepare-comment-like-selection",
        "show-entity-leadgen-monitor", "hide-entity-leadgen-monitor",
        "pick-comment-image", "read-comment-image", "remove-video-main-comments",
        "update-monitor-task", "start-comment-like-real",
    ]
    for channel in channels:
        assert channel in ib.EXPLICIT, channel
        assert channel != "read-comment-image" or channel in ib._RAW_ARGS_CHANNELS
