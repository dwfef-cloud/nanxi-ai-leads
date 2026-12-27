# -*- coding: utf-8 -*-
"""P0 意向研判三处修复的回归测试（2026-12-27）。

P0-1：AI prompt 显式分区我方角色与评论者资料，同行排除只认评论者自身证据；
P0-2：AI 结论回写 intent_level / aiIntentAnalysis（见 test_leadgen_intent_parity）；
P0-3：线索采集链路执行用户设置的意向词与 AI 研判，而非固定通用词典。
"""
from __future__ import annotations

import json
import sqlite3

from app import ai_personas
from app.execution import live_leadgen
from app.runtime import runners


def test_classify_intent_prompt_isolated_and_returns_level(monkeypatch, tmp_path):
    db = str(tmp_path / "intent.db")
    with sqlite3.connect(db) as con:
        con.execute("CREATE TABLE leads (id TEXT, nickname TEXT, comment TEXT, video_id TEXT, created_at TEXT)")

    captured: dict = {}

    def fake_call(cfg, prompt, attempts=1):
        captured["prompt"] = prompt
        return json.dumps({"matched": True, "reason": "评论原文「给我发个看看怎么个事」表达索取方案意愿",
                           "intentLevel": "A", "customerNeed": "想了解方案"}, ensure_ascii=False)

    monkeypatch.setattr(ai_personas, "model_config_chain", lambda _db: [{"label": "测试模型"}])
    monkeypatch.setattr(ai_personas, "_call_chat", fake_call)

    payload = {"aiRole": "线上获客服务商，帮创业者做抖音精准引流",
               "aiGoal": "正在找项目、想创业、准备开实体店的人",
               "intentionKeywords": "多少钱，怎么做，怎么联系"}
    verdict = live_leadgen.classify_intent(
        db, payload,
        {"nickname": "想开店的小王", "text": "给我发个看看怎么个事，谢谢",
         "title": "创业项目拆解"})

    assert verdict["matched"] is True and verdict["intentLevel"] == "A"
    prompt = captured["prompt"]
    assert "【我方业务设定" in prompt and "【待研判评论者资料" in prompt
    assert "严禁把【我方业务设定】里的角色" in prompt
    assert "不得据此写「疑似同行」" in prompt
    assert "多少钱，怎么做，怎么联系" in prompt
    assert "线上获客服务商" in prompt.split("【待研判评论者资料")[0]


def test_peer_hard_rules_do_not_kill_buyer_phrases():
    assert live_leadgen.peer_block_reason(
        {"nickname": "想创业的小王", "text": "带带我，想学习一下，怎么合作？"}) is None
    assert live_leadgen.peer_block_reason(
        {"nickname": "给我发个看看", "text": "1.想要，谢谢"}) is None
    blocked = live_leadgen.peer_block_reason(
        {"nickname": "XX获客软件", "text": "你好"})
    assert blocked and "疑似同行" in blocked


def test_entity_intent_config_and_judge_use_user_settings(tmp_path):
    db = str(tmp_path / "entity.db")
    with sqlite3.connect(db) as con:
        con.execute("CREATE TABLE system_settings (category TEXT, key TEXT, value TEXT)")
        con.execute("INSERT INTO system_settings VALUES (?,?,?)",
                    ("task_config", "payload", json.dumps({
                        "aiRole": "线上获客服务商", "aiGoal": "想创业的人",
                        "aiReplyMode": "ai", "commentIntentMatchMode": "ai",
                        "intentionKeywords": "多少钱，怎么做，怎么联系",
                    }, ensure_ascii=False)))

    cfg = runners._entity_intent_config(db, {})
    assert cfg and cfg["mode"] == "ai" and cfg["aiEnabled"] is True
    assert "多少钱" in cfg["keywords"]

    # 命中用户设置的意向词（而非固定词典）
    yes = runners._judge_entity_comment(db, cfg, {"nickname": "小店老板", "text": "这个多少钱啊"})
    assert yes and yes["intentMatched"] is True and "多少钱" in yes["intentReason"]

    # 同行硬规则仍优先排除
    no = runners._judge_entity_comment(db, cfg, {"nickname": "某某AI获客软件", "text": "多少钱"})
    assert no and no["intentMatched"] is False and "疑似同行" in no["intentReason"]

    # 没有意向设置时保持原全量采集行为
    blank_db = str(tmp_path / "blank.db")
    with sqlite3.connect(blank_db) as con:
        con.execute("CREATE TABLE system_settings (category TEXT, key TEXT, value TEXT)")
    assert runners._entity_intent_config(blank_db, {}) is None
