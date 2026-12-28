# -*- coding: utf-8 -*-
"""评论获客 · 意向词按「账号绑定人设在知识库评论意向词里选中的词」命中（2026-12-28）。

- 知识库 intentWords.ips[] 以人设分组；只有 isIntent=True 的词算「选中的意向词」。
- 账号 → accountPersonas[账号] → 人设：
  ① 先取该人设自己的分组（含「设为人设」迁入的词），② 按人设名找同名分组，
  ③ 都没有时退回该人设关联行业方案（playbookIndustry）的汇总意向词（与 IP 人设页一致）。
- leadgen_config.normalize(account_id=...) 把结果写进 intentionKeywords（source=kb_persona）；
  未绑定人设或人设没有知识库意向词时，保留任务里填的 intentionKeywords 兜底。
"""
from __future__ import annotations

import json
import sqlite3

import pytest

from app import intent_words as kw
from app.api import ipc_bridge, task_runner
from app.execution import leadgen_config as cfg
from app.execution import live_workflow as flow
from app.runtime import browser

VIDEO = "https://www.douyin.com/video/7400000000000000001"
COMMENT = {"commentId": "123456789", "nickname": "潜客", "userId": "MS4wLjAB_target"}

KB = {
    "industries": [
        {"name": "获客截流（自用）", "intentWords": {"ips": [
            {"key": "persona_custom_cx", "name": "沉香", "words": [
                {"text": "多少钱", "isIntent": True, "level": "S", "type": "价格询问", "hits": 9, "high": 5},
                {"text": "AI", "isIntent": True, "level": "A", "type": "购买信号", "hits": 3, "high": 1},
                {"text": "随便看看", "isIntent": False, "level": "C", "type": "非意向", "hits": 5},
                {"text": "待定词", "isIntent": None, "level": "", "type": ""},
            ]},
            {"key": "__unbound__", "name": "未绑定人设", "words": [
                {"text": "发我", "isIntent": True, "level": "A", "type": "资料/工具索取"},
            ]},
        ]}},
        {"name": "沉香", "intentWords": {"ips": [
            {"key": "persona_custom_cx", "name": "沉香", "words": [
                {"text": "多少钱", "isIntent": True, "level": "S", "type": "价格询问"},
                {"text": "链接", "isIntent": True, "level": "A", "type": "资料/工具索取"},
            ]},
        ]}},
        {"name": "家装整装", "intentWords": {"ips": [
            {"key": "persona_other", "name": "别的人设", "words": [
                {"text": "报价", "isIntent": True, "level": "S", "type": "价格询问"},
            ]},
        ]}},
    ],
    "compliance": [],
}


@pytest.fixture
def kb_store(tmp_path, monkeypatch):
    path = tmp_path / "knowledge_base.json"
    path.write_text(json.dumps(KB, ensure_ascii=False), encoding="utf-8")
    monkeypatch.setenv("KB_STORE_FILE", str(path))
    return path


def _payload(**extra):
    payload = {"keywords": "智能体开发", "enableVideoComment": True, "videoCommentMode": "custom",
               "videoCommentContent": "请问如何选择工作流的触发方式？",
               "intentionKeywords": "怎么做，怎么联系"}
    payload.update(extra)
    return payload


def test_kb_intent_words_follow_persona_group_name_and_industry_fallback(kb_store):
    own = kw.kb_persona_intent_words("persona_custom_cx", "沉香", "")
    assert [w["text"] for w in own] == ["多少钱", "AI", "链接"]
    assert [w["level"] for w in own] == ["S", "A", "A"]
    # isIntent=False / None 不算选中
    assert all(w["text"] not in {"随便看看", "待定词"} for w in own)

    # 没有人设 id 分组时按同名分组匹配（与 IP 人设页 buildIw 的 byName 一致）
    by_name = kw.kb_persona_intent_words("persona_unknown", "沉香", "")
    assert {w["text"] for w in by_name} == {"多少钱", "AI", "链接"}

    # 方案库人设（persona_playbook_*，无自己的分组）退回关联行业的汇总意向词
    fallback = kw.kb_persona_intent_words("persona_playbook_获客截流（自用）", "获客截流（自用）", "获客截流（自用）")
    texts = [w["text"] for w in fallback]
    assert texts[0] == "多少钱" and {"AI", "发我"} <= set(texts)
    assert "随便看看" not in texts and "报价" not in texts
    assert kw.kb_persona_intent_words("persona_none", "查无此人", "查无此行业") == []


def test_match_text_uses_word_boundary_for_ascii_and_digits():
    assert kw.match_text("这个多少钱呀", ["怎么做", "多少钱"]) == "多少钱"
    assert kw.match_text("想用AI做号", ["AI"]) == "AI"
    assert kw.match_text("said hello", ["AI"]) == ""
    assert kw.match_text("11", ["1"]) == ""
    assert kw.match_text("1", ["1"]) == "1"
    assert kw.match_text("没词", []) == ""


def test_persona_selected_words_read_from_goal_description():
    goal = ('获客话题下的老板；留言「工具 / 软件 / 求带 / 1」也算。'
            '留言"工具"也算。')
    assert kw.persona_selected_words(goal) == ["工具", "软件", "求带", "1"]
    assert kw.persona_selected_words("沉香文玩爱好者") == []
    assert kw.persona_selected_words("") == []


def test_normalize_prefers_persona_selected_words_then_kb_group_then_task(kb_store):
    payload = _payload(
        accountPersonas={"acc1": "persona_custom_cx", "acc_playbook": "persona_playbook_获客截流（自用）"},
        personas=[
            {"id": "persona_custom_cx", "name": "沉香",
             "goal": "沉香文玩爱好者、香道玩家"},
            {"id": "persona_playbook_获客截流（自用）", "name": "获客截流（自用）",
             "playbookIndustry": "获客截流（自用）",
             "goal": '获客话题下的老板；留言「工具 / 软件 / 求带 / 1」也算。'},
        ],
    )
    # 人设页没点选评论意向词：退回该人设在知识库评论意向词里判为意向词的词
    own = cfg.normalize(payload, account_id="acc1", sample=False)
    assert own["intentionKeywords"] == ["多少钱", "AI", "链接"]
    assert own["intentionKeywordsSource"] == "kb_persona"
    assert own["intentionKeywordsPersona"] == "沉香"
    assert own["intentionKeywordsPersonaId"] == "persona_custom_cx"

    # 人设页选中了评论意向词（goal 里「留言「a / b」也算」）：直接按选中的词命中，
    # 不再用知识库分组里的全部意向词
    picked = cfg.normalize(payload, account_id="acc_playbook", sample=False)
    assert picked["intentionKeywords"] == ["工具", "软件", "求带", "1"]
    assert picked["intentionKeywordsSource"] == "persona_selected"
    assert picked["intentionKeywordsPersona"] == "获客截流（自用）"

    # 未绑定人设的账号：沿用任务里填的意向词
    fallback = cfg.normalize(payload, account_id="acc2", sample=False)
    assert fallback["intentionKeywords"] == ["怎么做", "怎么联系"]
    assert fallback["intentionKeywordsSource"] == "task"

    report = cfg.inspect(payload, account_id="acc1")
    assert report["success"]
    assert any("按账号绑定人设「沉香」" in line and "知识库评论意向词 3 个" in line for line in report["summary"])
    picked_report = cfg.inspect(payload, account_id="acc_playbook")
    assert any("按账号绑定人设「获客截流（自用）」选中的评论意向词 4 个" in line
               for line in picked_report["summary"])
    no_account = cfg.inspect(payload)
    assert any("评论意向词将按账号绑定人设" in w for w in no_account["warnings"])


def _preview_env(tmp_path, monkeypatch, comment_text):
    db = tmp_path / "preview.db"
    with sqlite3.connect(db) as con:
        con.execute("CREATE TABLE accounts (id TEXT PRIMARY KEY,name TEXT,nickname TEXT,platform TEXT,status TEXT)")
        con.execute("INSERT INTO accounts VALUES ('acc1','执行账号','执行账号','douyin','active')")

    def execute(command, **kwargs):
        if command["type"] == "search-videos":
            return {"ok": True, "items": [{"url": VIDEO, "title": "沉香怎么选"}]}
        if command["type"] == "read-comments":
            return {"ok": True, "comments": [{**COMMENT, "text": comment_text}]}
        pytest.fail("preview must never send: " + command["type"])

    monkeypatch.setattr(browser, "status", lambda _: {"engine": "shell"})
    monkeypatch.setattr(browser, "execute", execute)
    monkeypatch.setattr(task_runner.event_bus, "publish", lambda *a: None)
    monkeypatch.delenv("LEADS_LEADGEN_SCOPE", raising=False)
    monkeypatch.delenv("LEADS_LIVE_ACCEPTANCE_SCOPE", raising=False)
    monkeypatch.setattr(ipc_bridge, "DB_PATH", db)
    return db


def test_preview_matches_by_persona_selected_words_not_task_words(tmp_path, monkeypatch, kb_store):
    db = _preview_env(tmp_path, monkeypatch, "这个沉香多少钱呀")
    payload = {
        "taskId": "run-kb", "leadgenTaskId": "task-kb", "accountId": "acc1", "keywords": "沉香",
        "accountPersonas": {"acc1": "persona_custom_cx"},
        "personas": [{"id": "persona_custom_cx", "name": "沉香",
                      "goal": '沉香买家；留言「多少钱 / 链接」也算。'}],
        "intentionKeywords": "怎么做",
        "commentIntentMatchMode": "keyword",
        "enableVideoComment": False, "enableComment": True, "commentReplyMode": "custom",
        "commentContent": "可以私信看看我们的沉香。", "enableDM": False, "enableFollow": False,
        "enableWarmup": False, "commentOnProfileFirstWork": False,
        "interactionLimit": 2, "stayMin": 0, "stayMax": 0, "intervalMin": 0, "intervalMax": 0,
    }
    result = flow.preview(db, payload)
    assert result["success"]
    # 任务词是「怎么做」；命中靠的是绑定人设页选中的评论意向词「多少钱 / 链接」
    assert [a["type"] for a in result["actions"]] == ["reply-comment"]
    assert result["actions"][0]["sourceText"] == "这个沉香多少钱呀"
    assert any("按账号绑定人设「沉香」选中的评论意向词 2 个" in line for line in result["configSummary"])
    with sqlite3.connect(db) as con:
        row = con.execute("SELECT action,code FROM live_action_results WHERE action='classify-comment'").fetchone()
    assert row == ("classify-comment", "意向词「多少钱」")


def test_preview_falls_back_to_task_words_when_account_unbound(tmp_path, monkeypatch, kb_store):
    db = _preview_env(tmp_path, monkeypatch, "这个沉香多少钱呀")
    payload = {
        "taskId": "run-kb2", "leadgenTaskId": "task-kb2", "accountId": "acc1", "keywords": "沉香",
        "intentionKeywords": "怎么做",
        "commentIntentMatchMode": "keyword",
        "enableVideoComment": False, "enableComment": True, "commentReplyMode": "custom",
        "commentContent": "可以私信看看我们的沉香。", "enableDM": False, "enableFollow": False,
        "enableWarmup": False, "commentOnProfileFirstWork": False,
        "interactionLimit": 2, "stayMin": 0, "stayMax": 0, "intervalMin": 0, "intervalMax": 0,
    }
    with pytest.raises(ValueError, match="没有符合意向"):
        flow.preview(db, payload)
    with sqlite3.connect(db) as con:
        row = con.execute("SELECT code FROM live_action_results WHERE action='classify-comment'").fetchone()
    assert row == ("未命中意向词",)
