# -*- coding: utf-8 -*-
"""轻引导钩子池（2026-12-27 改写）回归：不许再出现「放主页了 / 评论区说说」这类空钩。
206 条轻引导必须是可直接用的成品句：能过主评/回复两套硬校验，不带指路词，
改写后还能正常被 fewshot_for_comment 抽到（不再被 _POINTER_HINTS 过滤掉）。
"""
from __future__ import annotations

from app import playbook_library as pl
from app.execution import comment_voice


def _light_rows() -> list[dict]:
    return [c for c in pl.load_library()["comments"] if c.get("话术类型") == "轻引导"]


def test_light_hooks_all_pass_validator_and_have_no_pointer_words():
    rows = _light_rows()
    assert len(rows) == 206
    soft = 0
    for row in rows:
        text = row["评论内容"]
        assert 8 <= len(text) <= 60, (len(text), text)
        assert "？" not in text and "?" not in text, text
        assert not any(w in text.lower() for w in pl._POINTER_HINTS), text
        assert comment_voice.reply_violation(text, replying=False) is None, text
        assert comment_voice.reply_violation(text, replying=True) is None, text
        if "软钩" in row.get("适用场景", ""):
            soft += 1
    # 两种钩子都要有：观点钩（纯价值） + 软钩（引个人页，但不带敏感字眼）
    assert soft >= 60
    assert len(rows) - soft >= 60


def test_light_hooks_reach_fewshot_after_rewrite():
    rows = pl.fewshot_for_comment("看了你很多视频。全是干货。", industry="口腔牙科", limit=3)
    assert rows and all(r["话术类型"] == "轻引导" for r in rows)
    assert all(r["行业"] == "口腔牙科" for r in rows)
    # 新钩子确实进了参考池（而不是被过滤后退回别的类型）
    pool = {c["评论内容"] for c in _light_rows() if c["行业"] == "口腔牙科"}
    assert all(r["评论内容"] in pool for r in rows)
    block = pl.fewshot_block("看了你很多视频。全是干货。", industry="口腔牙科")
    assert "系统话术库同类场景参考" in block
    assert "- [轻引导]" in block
