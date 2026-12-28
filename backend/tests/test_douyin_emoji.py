# -*- coding: utf-8 -*-
"""抖音原生表情池与随机尾缀（2026-12-27）。

旧版随机表情只有 🙂/👍/😊 或 😊/🙌/✨ 三个通用 emoji，既不是抖音表情也很单调；
改为抖音原生文字码（[赞] [捂脸] [玫瑰] …）并洗牌轮换。
"""
from __future__ import annotations

from app.execution import comment_voice, douyin_emoji


def test_pool_is_douyin_native_and_varied():
    pool = douyin_emoji.POSITIVE_EMOJI
    assert len(pool) >= 20
    assert len(set(pool)) == len(pool)
    assert all(x.startswith("[") and x.endswith("]") and len(x) >= 3 for x in pool)
    # 不混入旧的三个通用 emoji
    assert not any(x in "".join(pool) for x in ("🙂", "👍", "😊", "🙌", "✨"))


def test_native_emoji_draws_cover_pool_before_repeat():
    pool = set(douyin_emoji.POSITIVE_EMOJI)
    draws = [douyin_emoji.native_emoji() for _ in range(len(pool))]
    assert set(draws) == pool          # 一轮内 24 个表情每个恰好一次
    more = draws + [douyin_emoji.native_emoji() for _ in range(len(pool))]
    assert all(a != b for a, b in zip(more, more[1:]))   # 相邻不撞


def test_comment_suffix_has_blanks_tones_and_native_emoji():
    pool = douyin_emoji.COMMENT_SUFFIXES
    assert "" in pool
    assert " 哈" in pool and "～" in pool
    assert all(e in pool for e in douyin_emoji.POSITIVE_EMOJI)
    draws = {douyin_emoji.comment_suffix() for _ in range(200)}
    assert "" in draws
    assert any(d.startswith("[") for d in draws)


def test_tail_respects_maximum_and_empty():
    assert douyin_emoji.tail("", "[赞]") == ""
    long_text = "字" * 58
    assert douyin_emoji.tail(long_text, "[玫瑰]", maximum=60) == long_text   # 58+4>60 不挂
    assert douyin_emoji.tail("短句", "[玫瑰]", maximum=60) == "短句[玫瑰]"


def test_comment_voice_counts_native_emoji_as_emoji():
    assert comment_voice.has_emoji("这个方法好用[赞]")
    assert not comment_voice.has_emoji("这个方法好用")
    assert comment_voice.reply_violation("这个方法好用[捂脸]", replying=False) == "带了表情符号"


def test_runtime_suffix_helpers_use_native_codes():
    from app.runtime import batch_runner, monitor_engine

    assert batch_runner._COMMENT_SUFFIXES == douyin_emoji.COMMENT_SUFFIXES
    assert batch_runner._DM_SUFFIXES == douyin_emoji.DM_SUFFIXES
    assert monitor_engine.RANDOM_SUFFIX == douyin_emoji.COMMENT_SUFFIXES
    for _ in range(30):
        body = batch_runner._apply_dm_suffix({"useRandomSuffix": True}, "私信正文")
        assert body.startswith("私信正文")
        tail = body[len("私信正文"):]
        assert tail == "" or tail in douyin_emoji.POSITIVE_EMOJI
        assert len(body) <= 200
