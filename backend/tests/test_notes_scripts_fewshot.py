# -*- coding: utf-8 -*-
"""截流笔记优秀话术接入 AI 生成的回归测试（2026-12-27）。

2026-12-27 第二轮：真机两条获客回复「谢谢捧场…🙂」「…具体指哪项设置？…😊」
证明旧版把「观点输出 + 私信承接结构（先回应→建议→提问收尾）」塞进回复
prompt 是错的；改为按场景分池，回复池只放普通观众口吻、直接给信息的句子。
"""
from __future__ import annotations

import json

import pytest

from app import ai_personas, playbook_library
from app.execution import comment_voice, live_leadgen


def test_notes_scripts_compliance_and_structure():
    data = playbook_library.load_notes_scripts()
    assert data["version"] == "2026-12-27.4"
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
        # 注入 prompt 的每一条都必须是「能过校验的成品句」：回复池按回复口径验，
        # 主评池按主评口径验，否则模型照着参考句抄回去反被自己打回。
        replying = row.get("scene") == "回复"
        assert comment_voice.reply_violation(
            text, replying=replying, own_video=False) is None, (row["kind"], text)
    assert len([s for s in scripts if s.get("directUse")]) >= 4
    assert len(data["excluded"]) >= 4
    # 两起真机事故句必须留在 excluded 里当反例，并且给出 safeAlt
    excluded_texts = " ".join(e["text"] for e in data["excluded"])
    assert "谢谢捧场" in excluded_texts and "具体指哪项设置" in excluded_texts
    assert all(e.get("safeAlt") for e in data["excluded"])


def test_notes_pool_split_by_scene():
    reply_block = playbook_library.notes_fewshot_block("这个投下来大概多少钱？", replying=True)
    assert "截流笔记优秀话术参考" in reply_block
    # 回复池不再混入观点输出/主评类样板，也不再有「承接结构」反问模板
    assert "观点输出" not in reply_block
    assert "钩子·" not in reply_block
    assert "回复承接结构参考" not in reply_block
    assert "质量红线" in reply_block
    # 注入的样板句本身不能带指路词/表情（红线那行是禁令说明，不算样板句）
    sample_lines = [l for l in reply_block.splitlines() if l.startswith("- [")]
    assert sample_lines
    for line in sample_lines:
        assert "主页" not in line and "私信" not in line and "私我" not in line, line
    post_block = playbook_library.notes_fewshot_block("这个怎么避坑啊？", replying=False)
    assert "截流笔记优秀话术参考" in post_block
    assert "可直用" in post_block


def test_framework_payload_for_knowledge_ui():
    """知识库「话术结构」页的只读数据：三步骤 + 分级话术，且不混进行业。"""
    fw = playbook_library.framework_payload()
    assert fw["name"] == "一捧二秀三钩"
    assert fw["charLimit"] == 50
    assert [s["name"] for s in fw["steps"]] == ["一捧", "二秀", "三钩"]
    assert all(s.get("sub") and s.get("desc") for s in fw["steps"])
    assert len(fw["rules"]) >= 4
    assert {s["grade"] for s in fw["scripts"]} == {"S", "A", "B", "C"}
    assert len(fw["scripts"]) == len(playbook_library.load_notes_scripts()["gradedScripts"])


def test_graded_framework_connected_to_post_fewshot():
    data = playbook_library.load_notes_scripts()
    fw = data["framework"]
    assert fw["name"] == "一捧二秀三钩"
    assert fw["charLimit"] == 50
    assert set(fw["grades"]) == {"S", "A", "B", "C"}
    graded = data["gradedScripts"]
    counts = {g: len([r for r in graded if r["grade"] == g]) for g in "SABC"}
    assert counts == {"S": 1, "A": 5, "B": 4, "C": 3}
    s_row = [r for r in graded if r["grade"] == "S"][0]
    assert s_row["text"] == "博主讲的已经很干了。如果有更完整流程就更好了，我补充了一下，给朋友，朋友说非常完整。"
    assert s_row["chars"] <= 50 and s_row["promptSample"] is True
    # 收益表述的 A 级与 B/C 级只留档，不进生成样本
    assert all(r["promptSample"] is False for r in graded
               if r["grade"] in ("B", "C") or any(w in r["text"] for w in ("1K", "回本", "破千")))

    post = playbook_library.notes_fewshot_block("女装陈列怎么避坑", replying=False)
    assert "一捧二秀三钩框架" in post
    assert s_row["text"] in post
    assert "昨天进账1K" not in post
    assert "[分级标杆·C" not in post
    # 回复场景不注入主评框架，避免把「一捧二秀三钩」带进回复引发博主口吻/反问
    reply = playbook_library.notes_fewshot_block("这个怎么做", replying=True)
    assert "一捧二秀三钩框架" not in reply
    assert s_row["text"] not in reply


def test_reply_prompt_forbids_author_voice_and_rhetorical_question():
    seen = comment_voice.voice_block(replying=True, own_video=False)
    assert "不是你发的，你不是作者" in seen
    assert "谢谢捧场" in seen  # 作为反例出现
    assert "任何问号都不要出现" in seen
    assert "表情符号" in seen
    host = comment_voice.voice_block(replying=True, own_video=True)
    assert "你是作者本人" in host
    assert "不是你发的" not in host


@pytest.mark.parametrize("bad", [
    "谢谢捧场，来客配置确实得结合门店目标看，先把线索承接和转化路径理顺",
    "你说的“深度自采”具体指哪项设置？发一条演示视频会更容易看明白",
    "先看交付边界再谈报价更稳 🙂",
    "想要的话我主页里有整理好的步骤",
    "这个我私信你",
    "先把线索承接和转化路径跑通再看数据",
])
def test_guest_reply_validation_rejects_known_bad_styles(bad):
    assert comment_voice.reply_violation(bad, replying=True, own_video=False)


def test_host_reply_may_thank_but_still_no_emoji():
    assert comment_voice.reply_violation("谢谢支持，后面那步最容易做反，做之前可以回来看一眼",
                                         replying=True, own_video=True) is None
    assert comment_voice.reply_violation("谢谢支持，后面那步最容易做反 🙂",
                                         replying=True, own_video=True)


def test_generate_prompt_uses_notes_scripts_and_retries_with_feedback(monkeypatch, tmp_path):
    db = str(tmp_path / "gen.db")
    prompts: list[str] = []
    replies = iter([
        # 第一次：博主口吻 + 报告腔 → 应当被打回并把原因回注
        json.dumps({"should_reply": True, "thought": "回应夸赞",
                    "reply_content": "谢谢捧场，线索承接和转化路径理顺就好"}, ensure_ascii=False),
        json.dumps({"should_reply": True, "thought": "回应夸赞",
                    "reply_content": "能一条条看完的才是真想落地的，中间那两步别做反就行"},
                   ensure_ascii=False),
    ])

    def fake_call(cfg, prompt, attempts=1):
        prompts.append(prompt)
        return next(replies)

    monkeypatch.setattr(ai_personas, "model_config_chain", lambda _db: [{"label": "测试模型"}])
    monkeypatch.setattr(ai_personas, "_call_chat", fake_call)

    result = live_leadgen.generate(
        db, {"aiRole": "线上获客服务商", "aiGoal": "想创业的小店老板"},
        {"title": "小店怎么做抖音获客", "nickname": "大舅子", "comment": "看了你很多视频。全是干货。"})
    assert result["ok"] is True
    assert result["text"] == "能一条条看完的才是真想落地的，中间那两步别做反就行"
    first, second = prompts[0], prompts[1]
    assert "截流笔记优秀话术参考" in first
    assert "回复承接结构参考" not in first
    assert "不是你发的，你不是作者" in first
    assert "上一次输出不合格" not in first
    # 打回时把具体原因（博主口吻）写在第二轮 prompt 里，让模型知道改哪儿
    assert "上一次输出不合格" in second and "视频作者的口吻" in second


def test_generate_gives_up_when_all_attempts_violate(monkeypatch, tmp_path):
    db = str(tmp_path / "gen.db")

    def fake_call(cfg, prompt, attempts=1):
        return json.dumps({"should_reply": True, "thought": "x",
                           "reply_content": "谢谢捧场，这个我主页有写"}, ensure_ascii=False)

    monkeypatch.setattr(ai_personas, "model_config_chain", lambda _db: [{"label": "测试模型"}])
    monkeypatch.setattr(ai_personas, "_call_chat", fake_call)
    with pytest.raises(live_leadgen.GenerationError):
        live_leadgen.generate(db, {"aiRole": "x"}, {"title": "t", "comment": "全是干货"})
