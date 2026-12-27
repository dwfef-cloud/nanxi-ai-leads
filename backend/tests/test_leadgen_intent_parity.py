# -*- coding: utf-8 -*-
"""评论获客线索的 AI 意向返回口径与线索采集一致（2026-12-25 / 12-27 回归）。

12-25 修复：annotate_intent 不再把规则字段覆盖成 high/normal + 整段原因句。
12-27 修复 P0-2：只写 insight_json.leadgenIntent 会造成任务日志判「未命中」、
列表「AI意向」仍显示入库规则分（A 级 75 分）。现在同步回写
insight_json.aiIntentAnalysis + intent_level/score，使列表与研判结论一致；
tags / intent_category 仍保留规则层结果供复盘。
"""
from __future__ import annotations

import json
import sqlite3

from app import collector
from app.api import ipc_bridge

COLS = ("id,nickname,comment,source_keyword,source,source_task_id,source_url,video,"
        "video_id,comment_id,comment_user_id,comment_time,account,note,region,score,"
        "intent_level,intent,tags,matched_keywords,intent_category,sentiment,risk_level,"
        "customer_need,insight_json,status,created_at,updated_at")


def _db(tmp_path):
    p = tmp_path / "parity.db"
    with sqlite3.connect(str(p)) as con:
        con.execute(
            "CREATE TABLE leads (id TEXT PRIMARY KEY,nickname TEXT,comment TEXT,"
            "source_keyword TEXT,source TEXT,source_task_id TEXT,source_url TEXT,video TEXT,"
            "video_id TEXT,comment_id TEXT,comment_user_id TEXT,comment_time TEXT,"
            "account TEXT,note TEXT,region TEXT,score INTEGER,intent_level TEXT,intent TEXT,"
            "tags TEXT,matched_keywords TEXT,intent_category TEXT,sentiment TEXT,"
            "risk_level TEXT,customer_need TEXT,insight_json TEXT,status TEXT,"
            "created_at TEXT,updated_at TEXT)")
    return str(p)


def _row(db, lid):
    con = sqlite3.connect(db)
    con.row_factory = sqlite3.Row
    try:
        return dict(con.execute("SELECT * FROM leads WHERE id=?", (lid,)).fetchone())
    finally:
        con.close()


def test_annotate_intent_keeps_rule_fields_and_records_leadgen_decision(tmp_path):
    db = _db(tmp_path)
    text = "想请教工作流怎么搭建？"
    comment = {"commentId": "cid-1", "nickname": "用户A", "text": text,
               "userId": "MS4wLjAB_u1", "videoUrl": "https://www.douyin.com/video/7300000000000000001",
               "publishedText": "1小时前 · 广东"}
    collector.ingest_comments(db, [comment], "智能体开发", task_id="leadgen_1", account="账号甲")
    lid = collector.lead_id_of(comment)
    fields = collector.intent_fields(text)

    collector.annotate_intent(db, {**comment, "intentMatched": True, "intentReason": "命中：想了解搭建方法"})

    row = _row(db, lid)
    assert row["status"] == "pending_outreach"
    # AI 结论回写意向等级/分数，与任务日志「命中」一致
    assert row["intent_level"] == "A" and row["score"] >= 80
    # 规则层标签与类目保留，便于按需求复盘
    assert json.loads(row["tags"]) == fields["tags"]
    assert row["intent_category"] == fields["intent_category"]
    # AI 判定结果另存，且优先作为「AI意向」列展示
    insight = json.loads(row["insight_json"])
    assert insight["leadgenIntent"]["matched"] is True
    assert insight["leadgenIntent"]["reason"] == "命中：想了解搭建方法"
    analysis = insight["aiIntentAnalysis"]
    assert analysis["status"] == "completed" and analysis["intentLevel"] == "A"
    assert "命中意向" in analysis["reason"]
    public = ipc_bridge._lead_public(row)
    assert public["aiIntentAnalysis"]["source"] == "leadgen_ai"
    assert public["aiIntentAnalysis"]["intentLevel"] == "A"
    assert public["intention"] == "高意向"


def test_annotate_intent_downgrades_unmatched_to_low(tmp_path):
    db = _db(tmp_path)
    comment = {"commentId": "cid-low", "nickname": "用户D", "text": "多少钱", "userId": "u4"}
    collector.ingest_comments(db, [comment], "智能体开发", task_id="leadgen_3", account="账号甲")
    lid = collector.lead_id_of(comment)
    collector.annotate_intent(db, {**comment, "intentMatched": False,
                                   "intentReason": "疑似同行：昵称自带同行业务词"})
    row = _row(db, lid)
    assert row["status"] == "collected"
    assert row["intent_level"] == "C" and row["score"] <= 20
    insight = json.loads(row["insight_json"])
    assert insight["aiIntentAnalysis"]["intentLevel"] == "C"
    assert insight["aiIntentAnalysis"]["status"] == "completed"


def test_annotate_intent_note_is_kept_and_manual_leads_untouched(tmp_path):
    db = _db(tmp_path)
    comment = {"commentId": "cid-2", "nickname": "用户B", "text": "这个怎么卖", "userId": "u2"}
    collector.ingest_comments(db, [comment], "智能体开发", task_id="leadgen_2", account="账号甲")
    lid = collector.lead_id_of(comment)
    con = sqlite3.connect(db)
    con.execute("UPDATE leads SET status='contacted', note='人工跟进', score=99 WHERE id=?", (lid,))
    con.commit()
    con.close()
    collector.annotate_intent(db, {**comment, "intentMatched": False, "intentReason": "未命中"})
    row = _row(db, lid)
    assert (row["status"], row["note"], row["score"]) == ("contacted", "人工跟进", 99)


def test_legacy_high_normal_leadgen_rows_display_rule_intent(tmp_path):
    db = _db(tmp_path)
    text = "我最喜欢的是美国睡美人，不过好像不用盘"
    comment = {"commentId": "cid-legacy", "nickname": "用户C", "text": text, "userId": "u3"}
    collector.ingest_comments(db, [comment], "沉香", task_id="leadgen_old", account="账号甲")
    lid = collector.lead_id_of(comment)
    # 模拟旧版 annotate_intent 覆盖后的历史行
    con = sqlite3.connect(db)
    con.execute("UPDATE leads SET intent_level='high', score=80, tags=?, intent_category='' WHERE id=?",
                (json.dumps(["评论仅提到文玩品类，未表达购买需求"], ensure_ascii=False), lid))
    con.commit()
    con.close()
    fields = collector.intent_fields(text)
    for level, score in (("high", 80), ("normal", 0)):
        con = sqlite3.connect(db)
        con.execute("UPDATE leads SET intent_level=?, score=? WHERE id=?", (level, score, lid))
        con.commit()
        con.close()
        row = _row(db, lid)
        analysis = ipc_bridge._rule_intent_analysis(row)
        assert analysis and analysis["status"] == "completed"
        assert analysis["intentLevel"] == fields["intent_level"]
        assert analysis["reason"].startswith(f"意向度 {fields['score']} 分 · {fields['intent_level']} 级")


def test_non_leadgen_legacy_normal_still_unknown(tmp_path):
    row = {"id": "x", "source": "monitor_group", "comment": "怎么收费", "intent_level": "normal",
           "score": 0, "intent_category": "", "tags": "[]", "customer_need": ""}
    assert ipc_bridge._rule_intent_analysis(row) is None
