# -*- coding: utf-8 -*-
"""截流笔记优秀话术接入 AI 生成的回归测试（2026-12-27）。"""
from __future__ import annotations

import json

from app import playbook_library
from app.execution import live_leadgen
from app import ai_personas


def test_notes_scripts_compliance_and_structure():
    data = playbook_library.load_notes_scripts()
    assert data["version"] == "2026-12-27.1"
    scripts = data["scripts"]
    assert len(scripts) >= 25
    banned = ("加微信", "加V", "私信我", "戳主页", "主页有惊喜", "看置顶",
              "主页有", "绿色软件", "薇❤", "亲测有效")
    for row in scripts:
        text = row["text"]
        if row.get("kind") == "质量红线":
            continue
        for word in banned:
            assert word not in text, (row["kind"], word, text)
    assert len([s for s in scripts if s.get("directUse")]) >= 4
    assert len(data["excluded"]) >= 4


def test_fewshot_block_includes_notes_and_redlines():
    block = playbook_library.fewshot_block("这个怎么避坑啊？")
    assert "截流笔记优秀话术参考" in block
    assert "质量红线" in block
    assert "可直用" in block
    reply_block = playbook_library.fewshot_block("多少钱？", replying=True)
    assert "回复承接结构参考" in reply_block


def test_generate_prompt_uses_notes_scripts(monkeypatch, tmp_path):
    db = str(tmp_path / "gen.db")
    captured: dict = {}

    def fake_call(cfg, prompt, attempts=1):
        captured["prompt"] = prompt
        return json.dumps({"should_reply": True, "reply_content": "先看交付边界再谈报价更稳",
                           "thought": "顺着报价问题给判断依据"}, ensure_ascii=False)

    monkeypatch.setattr(ai_personas, "model_config_chain", lambda _db: [{"label": "测试模型"}])
    monkeypatch.setattr(ai_personas, "_call_chat", fake_call)

    result = live_leadgen.generate(
        db, {"aiRole": "线上获客服务商", "aiGoal": "想创业的小店老板"},
        {"title": "小店怎么做抖音获客", "comment": "这个投下来大概多少钱？"})
    assert result["ok"] is True
    assert "截流笔记优秀话术参考" in captured["prompt"]
    assert "回复承接结构参考" in captured["prompt"]
