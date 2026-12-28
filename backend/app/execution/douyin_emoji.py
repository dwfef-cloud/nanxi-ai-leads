# -*- coding: utf-8 -*-
"""抖音原生表情（文字码）池与随机表情尾缀（2026-12-27）。

抖音评论区/私信里发的表情不是 unicode emoji，而是平台自己的文字码：`[赞]` `[捂脸]`
`[玫瑰]` …… 前端提交后由抖音渲染成官方表情图。之前随机表情只有 🙂 👍 😊 三个通用
unicode 表情，既不是抖音表情，发多了也一眼看出是同一张脸循环。

这里统一维护一份抖音原生正向表情池，全系统（评论获客 / 自动回复 / 私信 / 批量）
共用，取表情走「洗牌袋」：一轮内每个表情先用一次再重复，换轮不连撞，不会出现
连续两条都是同一个表情；并保留一部分「不加表情」与中文语气词，别每条都挂表情。
"""
from __future__ import annotations

import random

# 抖音原生表情文字码（正向/中性，评论区高频）。
POSITIVE_EMOJI: tuple[str, ...] = (
    "[赞]", "[玫瑰]", "[比心]", "[鼓掌]", "[666]", "[大笑]", "[捂脸]", "[笑哭]",
    "[思考]", "[呲牙]", "[偷笑]", "[害羞]", "[加油]", "[抱拳]", "[狗头]", "[送心]",
    "[耶]", "[憨笑]", "[强壮]", "[胜利]", "[太阳]", "[爱心]", "[烟花]", "[握手]",
)

_CJK_TAILS: tuple[str, ...] = (" 哈", "～", " 呢", " 呀", " 吧")

# 评论/回复尾缀：空串与语气词占约四成，其余为抖音原生表情（不是每条都带表情）。
COMMENT_SUFFIXES: tuple[str, ...] = (
    "", "", "", "", "", "", " 哈", " 哈", "～", "～", " 呢", " 呢", " 呀", " 呀", " 吧", " 吧",
    *POSITIVE_EMOJI,
)
# 私信尾缀：空串少量，主要给抖音原生表情（开关本来就叫「随机表情」）。
DM_SUFFIXES: tuple[str, ...] = ("", "", "", *POSITIVE_EMOJI)

_last: dict[str, str] = {}
_bag: list[str] = []


def _no_repeat(name: str, pool: tuple[str, ...]) -> str:
    """从池里取一个，尽量不与上一次相同（池子只有 1 项时直接返回）。"""
    item = pool[0]
    for _ in range(6):
        item = random.choice(pool)
        if item != _last.get(name):
            break
    _last[name] = item
    return item


def comment_suffix() -> str:
    """评论/回复的随机尾缀（可能为空串或语气词）。"""
    return _no_repeat("comment", COMMENT_SUFFIXES)


def dm_suffix() -> str:
    """私信的随机表情尾缀（可能为空串）。"""
    return _no_repeat("dm", DM_SUFFIXES)


def native_emoji() -> str:
    """固定取一个抖音原生表情（洗牌袋轮换：一轮内不重复，轮末不与下轮开头撞）。"""
    global _bag
    if not _bag:
        bag = list(POSITIVE_EMOJI)
        random.shuffle(bag)
        if len(bag) > 1 and bag[-1] == _last.get("native"):
            bag[0], bag[-1] = bag[-1], bag[0]
        _bag = bag
    item = _bag.pop()
    _last["native"] = item
    return item


def tail(text: str, suffix: str, *, maximum: int | None = None) -> str:
    """把尾缀挂到正文后面；给了 maximum 就保证总长不超（超了不挂）。"""
    body = str(text or "")
    if not body or not suffix:
        return body
    if maximum is not None and len(body) + len(suffix) > maximum:
        return body
    return body + suffix
