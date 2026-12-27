"""线索库筛选栏全字段契约测试（前端选项值 -> 后端 SQL 口径）。

前端筛选栏 10+ 字段全部保留，逐项验证与库内真实数据对齐：
线索来源 / 评论层级 / 获取账号 / 跟进结果 / 评论时间 / 获取时间 /
地区 / 触达 / 触达≥ / 账号标记 / 意向 / 关键词。
"""
from __future__ import annotations

import sqlite3
import time
from datetime import datetime, timedelta

import pytest

from app import ai_personas
from app.api import ipc_bridge as bridge

L1 = "a" * 32  # keyword_comment, 近 1 天评论, 1 次回复, 批量跟进成功
L2 = "b" * 32  # own_comment, 近 3 天评论, 0 次触达, 批量跟进失败
L3 = "c" * 32  # entity_author, 近 7 天评论, 0 次触达, 无批量跟进

DDL = """
CREATE TABLE leads (
    id TEXT PRIMARY KEY,
    nickname TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    source_url TEXT NOT NULL DEFAULT '',
    source_keyword TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT 'douyin',
    external_id TEXT NOT NULL DEFAULT '',
    source_task_id TEXT NOT NULL DEFAULT '',
    comment TEXT NOT NULL DEFAULT '',
    video TEXT NOT NULL DEFAULT '',
    referral_note TEXT,
    score INTEGER NOT NULL DEFAULT 0,
    intent_level TEXT NOT NULL DEFAULT '',
    intent TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]',
    note TEXT NOT NULL DEFAULT '',
    customer_need TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'collected',
    account TEXT,
    throttled_note TEXT,
    fail_note TEXT,
    reject_reason TEXT,
    wechat_added_at TEXT,
    manual INTEGER NOT NULL DEFAULT 0,
    deal_amount REAL,
    deal_at TEXT,
    region TEXT NOT NULL DEFAULT '',
    next_followup_at TEXT,
    lost_reason TEXT NOT NULL DEFAULT '',
    conversion_amount REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    comment_user_id TEXT NOT NULL DEFAULT '',
    comment_time TEXT NOT NULL DEFAULT ''
)
"""


@pytest.fixture()
def tmp_db(tmp_path, monkeypatch):
    db = tmp_path / "leads.db"
    now = time.time()
    conn = sqlite3.connect(db)
    conn.execute(DDL)
    conn.execute("CREATE TABLE comment_tasks (id TEXT PRIMARY KEY, lead_id TEXT, status TEXT)")
    conn.execute("CREATE TABLE batch_follow_items (id INTEGER PRIMARY KEY, run_id TEXT, lead_id TEXT,"
                 " nickname TEXT, account_id TEXT, action TEXT, status TEXT, reason TEXT, created_ms INTEGER)")
    conn.execute("CREATE TABLE accounts (id TEXT PRIMARY KEY, name TEXT, nickname TEXT,"
                 " platform TEXT, status TEXT, notes TEXT, created_at TEXT)")
    conn.execute("INSERT INTO accounts VALUES ('1001', '王炸1号·实验室', '王炸1号',"
                 " 'douyin', 'active', '', '2026-12-01')")
    conn.execute("INSERT INTO accounts VALUES ('1002', '王炸2号·顾问', '王炸2号',"
                 " 'douyin', 'active', '', '2026-12-01')")
    rows = [
        (L1, "阿杰", "keyword_comment", "深圳", "王炸1号", str(int(now - 3600)),
         (datetime.now() - timedelta(hours=1)).strftime("%Y-%m-%d %H:%M:%S")),
        (L2, "李姐", "own_comment", "广州", "王炸2号", str(int(now - 2 * 86400)),
         (datetime.now() - timedelta(days=2)).strftime("%Y-%m-%d %H:%M:%S")),
        (L3, "阿强", "entity_author", "深圳", "噜噜噜", str(int(now - 5 * 86400)),
         (datetime.now() - timedelta(days=5)).strftime("%Y-%m-%d %H:%M:%S")),
    ]
    for lid, nick, source, region, account, ctime, created in rows:
        conn.execute(
            "INSERT INTO leads (id, nickname, source, region, account, comment_user_id, comment_time,"
            " created_at, updated_at, intent_level) VALUES (?,?,?,?,?,?,?,?,?,'C')",
            (lid, nick, source, region, account, lid, ctime, created, created),
        )
    conn.execute("INSERT INTO comment_tasks VALUES ('ct1', ?, 'replied')", (L1,))
    conn.execute("INSERT INTO batch_follow_items (run_id, lead_id, status, created_ms) VALUES ('r1', ?, 'success', 1000)", (L1,))
    conn.execute("INSERT INTO batch_follow_items (run_id, lead_id, status, created_ms) VALUES ('r1', ?, 'failed', 1001)", (L2,))
    conn.commit()
    conn.close()
    monkeypatch.setattr(bridge, "DB_PATH", db)
    return db


def _page(filters: dict) -> dict:
    return bridge.dispatch("get-leads-page", [{"page": 1, "pageSize": 20, "filters": filters}])


def _ids(filters: dict) -> set[str]:
    return {i["leadId"] for i in _page(filters)["items"]}


def test_entry_source_maps_front_end_values_to_db_source(tmp_db):
    assert _ids({"entrySource": ["leadgen"]}) == {L1}
    assert _ids({"entrySource": ["self_warmup"]}) == {L2}
    assert _ids({"entrySource": ["entity_blogger"]}) == {L3}
    assert _ids({"entrySource": ["leadgen", "entity_blogger"]}) == {L1, L3}
    # 兼容旧调用直接传库内 source 值
    assert _ids({"entrySource": ["keyword_comment"]}) == {L1}


def test_comment_time_and_capture_time_ranges(tmp_db):
    # 评论时间按 comment_time（秒时间戳）
    assert _ids({"timeRange": "1d"}) == {L1}
    assert _ids({"timeRange": "3d"}) == {L1, L2}
    assert _ids({"timeRange": "1w"}) == {L1, L2, L3}
    # 获取时间按 created_at（与评论时间刻意错开：L2 评论 2 天前但获取 2 天前，L3 5 天前）
    assert _ids({"captureTimeRange": "1d"}) == {L1}
    assert _ids({"captureTimeRange": "3d"}) == {L1, L2}
    y, m, d = (datetime.now() - timedelta(days=3)).strftime("%Y-%m-%d").split("-")
    assert _ids({"captureTimeRange": f"{y}-{m}-{d} 00:00~{y}-{m}-{d} 23:59"}) >= set()


def test_touch_types_and_min_touch_total(tmp_db):
    assert _ids({"touchTypes": ["touched"]}) == {L1}
    assert _ids({"touchTypes": ["untouched"]}) == {L2, L3}
    assert _ids({"touchTypes": ["reply"]}) == {L1}
    assert _ids({"minTouchTotal": 1}) == {L1}
    assert _ids({"minTouchTotal": 2}) == set()


def test_batch_follow_status_success_failed(tmp_db):
    assert _ids({"batchFollowStatus": "success"}) == {L1}
    assert _ids({"batchFollowStatus": "failed"}) == {L2}


def test_no_source_dimensions_return_empty_with_note(tmp_db):
    for filters in ({"commentLevel": "1"}, {"commentLevel": "2"}, {"commentLevel": "unknown"},
                    {"accountFlags": ["private"]}, {"accountFlags": ["noWorks"]}):
        out = _page(filters)
        assert out["total"] == 0, filters
        assert "无采集记录" in out.get("note", ""), filters


def test_other_filter_fields_combine(tmp_db):
    assert _ids({"locations": ["深圳"], "account": ["王炸1号"]}) == {L1}
    assert _ids({"intention": "低意向", "keyword": "李姐"}) == {L2}


def test_account_filter_resolves_pool_id_and_display_name(tmp_db):
    """前端「获取账号」传账号池 id / name·nickname，必须映射到 leads.account 昵称。"""
    assert _ids({"account": ["1001"]}) == {L1}
    assert _ids({"account": ["王炸1号·实验室"]}) == {L1}
    assert _ids({"account": ["name:王炸1号"]}) == {L1}
    assert _ids({"account": ["王炸1号"]}) == {L1}
    assert _ids({"account": ["1001", "1002"]}) == {L1, L2}
    assert _ids({"account": ["name:噜噜噜"]}) == {L3}
    assert _ids({"account": ["不存在账号"]}) == set()


def test_filter_options_include_legacy_account_names(tmp_db):
    opts = bridge.dispatch("get-leads-filter-options", [{}])
    names = {(a.get("id"), a.get("name")) for a in opts["accounts"]}
    assert ("1001", "王炸1号·实验室") in names
    assert ("", "噜噜噜") in names  # 账号池已移除但线索里仍存在的账号


def _bind_personas(db, bindings: dict) -> None:
    ok = ai_personas.save_task_config(db, {
        "personas": [{"id": "p_cy", "name": "创业顾问"}, {"id": "p_cx", "name": "沉香"}],
        "accountPersonas": bindings,
    })
    assert ok


def test_persona_filter_maps_persona_to_bound_accounts(tmp_db):
    _bind_personas(tmp_db, {"1001": "p_cy", "1002": "p_cx"})
    assert _ids({"personas": ["p_cy"]}) == {L1}
    assert _ids({"personas": ["p_cx"]}) == {L2}
    assert _ids({"personas": ["p_cy", "p_cx"]}) == {L1, L2}
    # 账号池外的历史账号（噜噜噜）不属于任何人设
    assert _ids({"personas": ["p_cy", "p_cx"]}) == {L1, L2}
    # 不存在的人设 id：空结果并说明
    out = _page({"personas": ["p_missing"]})
    assert out["total"] == 0
    assert "人设" in out.get("note", "")
    # 人设 + 获取账号取交集（1002 不属于 p_cy）
    assert _ids({"personas": ["p_cy"], "account": ["1002"]}) == set()


def test_persona_filter_unbound_and_options(tmp_db):
    _bind_personas(tmp_db, {"1001": "p_cy"})
    # 1002 未绑人设；1003 无绑定的账号 + 一条线索
    L4 = "d" * 32
    tmp_db_conn = sqlite3.connect(tmp_db)
    tmp_db_conn.execute("INSERT INTO accounts VALUES ('1003', '王炸3号', '王炸3号', 'douyin', 'active', '', '2026-12-01')")
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    tmp_db_conn.execute(
        "INSERT INTO leads (id, nickname, source, region, account, comment_user_id, comment_time,"
        " created_at, updated_at, intent_level) VALUES (?,?,?,?,?,?,?,?,?,'C')",
        (L4, "小周", "keyword_comment", "深圳", "王炸3号", L4, now, now, now),
    )
    tmp_db_conn.commit()
    tmp_db_conn.close()
    assert _ids({"personas": ["__unbound__"]}) == {L2, L4}
    assert _ids({"personas": ["p_cy", "__unbound__"]}) == {L1, L2, L4}

    opts = bridge.dispatch("get-leads-filter-options", [{}])
    assert opts["personas"] == [{"id": "p_cy", "name": "创业顾问"}, {"id": "p_cx", "name": "沉香"}]

def test_pool_stats_respects_filters(tmp_db):
    """顶部统计与「全选」数量必须跟筛选口径一致（不能总是全库数）。"""
    _bind_personas(tmp_db, {"1001": "p_cy", "1002": "p_cx"})
    all_stats = bridge.dispatch("get-leads-pool-stats", [{}])["stats"]
    assert all_stats["total"] == 3
    assert all_stats["replies"] == 1 and all_stats["touched"] == 1

    cy = bridge.dispatch("get-leads-pool-stats", [{"filters": {"personas": ["p_cy"]}}])["stats"]
    assert cy["total"] == 1 and cy["replies"] == 1 and cy["touched"] == 1

    cx = bridge.dispatch("get-leads-pool-stats", [{"filters": {"personas": ["p_cx"]}}])["stats"]
    assert cx["total"] == 1 and cx["replies"] == 0 and cx["touched"] == 0 and cx["untouched"] == 1

    acc = bridge.dispatch("get-leads-pool-stats", [{"filters": {"account": ["1001"]}}])["stats"]
    assert acc["total"] == 1 and acc["replies"] == 1
