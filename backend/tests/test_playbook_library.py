"""行业话术库接入系统：数据完整性、幂等落库、不覆盖用户资产、IPC 通道。

对应 2026-12-08 改动：方案库从前端静态 data.js 升级为系统后端数据层，
并支持按行业幂等接入 scripts / script_variants / script_templates。
"""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import bridge_server
from app import playbook_library as pl
from app.api import ipc_bridge as bridge

SCHEMA = Path(__file__).resolve().parents[1] / "app" / "db" / "schema.sql"


@pytest.fixture()
def db(tmp_path):
    path = tmp_path / "lead_system.db"
    con = sqlite3.connect(path)
    con.executescript(SCHEMA.read_text(encoding="utf-8"))
    con.close()
    return path


@pytest.fixture()
def client(db, monkeypatch):
    monkeypatch.setattr(bridge, "DB_PATH", db)
    with TestClient(bridge_server.app) as c:
        yield c


def _post(client, channel, args=None):
    resp = client.post(f"/ipc/{channel}", json={"args": args or []})
    assert resp.status_code == 200
    return resp.json()


# --------------------------------------------------------------------------
# 数据资产
# --------------------------------------------------------------------------
def test_library_stats_complete():
    s = pl.stats()
    assert (s["industries"], s["keywords"], s["comments"]) == (34, 204, 1236)
    assert (s["delivery"], s["compliance"], s["sources"]) == (34, 7, 20)
    assert (s["personaPresets"], s["scriptPresets"]) == (4, 36)
    assert len(s["industryNames"]) == 34
    assert "痛点共鸣" in s["commentTypes"]


def test_query_comments_filters():
    hit = pl.query_comments(industry="口腔牙科", kind="避坑提醒")
    assert hit["total"] >= 2
    assert all(c["行业"] == "口腔牙科" and c["话术类型"] == "避坑提醒"
               for c in hit["items"])
    assert pl.query_comments(q="种植牙多少钱一颗")["total"] >= 1
    assert pl.query_comments(industry="不存在的行业")["total"] == 0


def test_library_payload_shape():
    payload = pl.library_payload()
    for key in ("industries", "keywords", "comments", "delivery", "compliance", "sources"):
        assert isinstance(payload[key], list) and payload[key]
    assert payload["stats"]["comments"] == 1236


# --------------------------------------------------------------------------
# 幂等落库
# --------------------------------------------------------------------------
def test_sync_all_writes_all_industries_and_is_idempotent(db):
    con = sqlite3.connect(db)
    con.execute(
        "INSERT INTO scripts(id,name,industry,category,is_main,active,intro,welcome_msg,"
        "created_at,updated_at) VALUES('user-script','我的话术','通用','comment',0,1,'','',"
        "'2026-01-01','2026-01-01')")
    con.commit()
    con.close()

    first = pl.sync_all(db)
    assert first["success"] is True and first["skipped"] is False
    assert (first["industries"], first["variants"], first["templates"]) == (34, 1236, 34)
    assert first["presets"]["scripts"]["variants"] == 36
    assert set(first["presets"]["personas"]["written"]) >= {"口腔牙科", "招商加盟"}

    con = sqlite3.connect(db)
    assert con.execute("SELECT 1 FROM scripts WHERE id='user-script'").fetchone()
    assert con.execute("SELECT COUNT(*) FROM scripts").fetchone()[0] == 38
    assert con.execute("SELECT COUNT(*) FROM script_variants").fetchone()[0] == 1272
    version = con.execute(
        "SELECT value FROM system_settings WHERE category='playbook' AND key='asset_version'"
    ).fetchone()[0]
    con.close()

    second = pl.sync_all(db)
    assert second["skipped"] is True and second["reason"] == "已是最新版本"
    assert version == pl.ASSET_VERSION

    con = sqlite3.connect(db)
    assert con.execute("SELECT COUNT(*) FROM scripts").fetchone()[0] == 38
    con.close()


def test_install_single_industry_does_not_duplicate(db):
    pl.sync_all(db)
    before = sqlite3.connect(db).execute("SELECT COUNT(*) FROM scripts").fetchone()[0]
    result = pl.install_industries(db, ["家装整装"])
    assert result["success"] is True and result["industries"] == 1
    after = sqlite3.connect(db).execute("SELECT COUNT(*) FROM scripts").fetchone()[0]
    assert after == before


def test_sync_preserves_variant_stats(db):
    pl.sync_all(db)
    con = sqlite3.connect(db)
    sid, vid = con.execute(
        "SELECT script_id, id FROM script_variants WHERE variant_id='P001' "
        "AND script_id IN (SELECT id FROM scripts WHERE name LIKE '【方案库】%') LIMIT 1"
    ).fetchone()
    con.execute("UPDATE script_variants SET sent=17, replied=4 WHERE id=?", (vid,))
    con.commit()
    con.close()

    pl.install_industries(db)
    con = sqlite3.connect(db)
    row = con.execute("SELECT sent, replied FROM script_variants WHERE id=?", (vid,)).fetchone()
    con.close()
    assert row == (17, 4)


def test_preset_personas_keeps_complete_existing_card(db):
    from app import ai_personas

    existing = [{
        "id": "persona_custom_1", "category": "custom", "name": "智能体获客",
        "role": "自定义角色", "goal": "我自己填的目标", "style": "",
        "prompt": "这是一段用户自己写的、内容相当完整的人设提示词，长度足够长，" * 3,
        "firstPostGoal": "", "firstPostStyle": "",
    }]
    assert ai_personas.save_personas(db, existing)[0] is True
    result = pl.preset_personas(db)
    assert "智能体获客" in result["skipped"]
    con = sqlite3.connect(db)
    cfg = json.loads(con.execute(
        "SELECT value FROM system_settings WHERE category='task_config' AND key='payload'"
    ).fetchone()[0])
    con.close()
    card = next(p for p in cfg["personas"] if p["name"] == "智能体获客")
    assert card["id"] == "persona_custom_1"
    assert card["role"] == "自定义角色"


# --------------------------------------------------------------------------
# IPC 通道
# --------------------------------------------------------------------------
def test_ipc_channels_registered(client):
    for name in ("get-playbook-library", "get-playbook-status", "sync-playbook-library",
                 "query-playbook-comments", "install-playbook-industry", "get-playbook-presets"):
        assert name in bridge.EXPLICIT


def test_ipc_status_and_query(client):
    packet = _post(client, "get-playbook-status", [{}])
    assert packet["success"] is True
    data = packet["data"]
    assert data["stats"]["comments"] == 1236
    assert data["installed"]["success"] is True

    packet = _post(client, "query-playbook-comments",
                   [{"industry": "家装整装", "kind": "痛点共鸣", "limit": 5}])
    assert packet["success"] is True
    assert packet["data"]["total"] >= 2
    assert len(packet["data"]["items"]) <= 5


def test_ipc_sync_and_install(client, db):
    packet = _post(client, "sync-playbook-library", [{}])
    assert packet["success"] is True
    assert packet["data"]["success"] is True
    con = sqlite3.connect(db)
    assert con.execute("SELECT COUNT(*) FROM scripts").fetchone()[0] >= 36
    con.close()

    packet = _post(client, "install-playbook-industry", [{"industry": "口腔牙科"}])
    assert packet["data"]["success"] is True
    assert packet["data"]["industries"] == 1


def test_ipc_library_payload(client):
    packet = _post(client, "get-playbook-library", [{}])
    assert packet["success"] is True
    data = packet["data"]
    assert data["dataOrigin"] == "system"
    assert len(data["comments"]) == 1236
    assert len(data["industries"]) == 34


# ── 生成链路参照话术库（2026-12-08 用户约定）──────────────────
def test_infer_industry_and_kind():
    assert pl.infer_kind("旧房翻新大概多少钱") == "价格判断"
    assert pl.infer_kind("coze和workbuddy有什么区别") == "场景提问"
    assert pl.infer_kind("可以自动订票?") == "场景提问"
    assert pl.infer_industry("旧房翻新大概多少钱") == "家装整装"
    assert pl.infer_industry("coze也能干活吧") == "AI工具/智能体"


def test_fewshot_block_references_playbook():
    block = pl.fewshot_block("coze和workbuddy有什么区别")
    assert "系统话术库同类场景参考" in block
    assert "禁止照抄原文" in block
    assert "[场景提问]" in block
    assert "AI工具" in block
    rows = pl.fewshot_for_comment("旧房翻新大概多少钱")
    assert rows and all(r["行业"] == "家装整装" for r in rows)


def test_ai_personas_prompt_includes_playbook_examples():
    from app.ai_personas import _build_prompt
    prompt = _build_prompt({
        "mode": "reply",
        "config": {"aiRole": "测试人设",
                   "playbookExamples": pl.fewshot_block("coze和workbuddy有什么区别")},
        "videoTitle": "AI工具对比", "nickname": "甲",
        "comment": "coze和workbuddy有什么区别",
    })
    assert "系统话术库同类场景参考" in prompt
    assert "[场景提问]" in prompt


def test_ai_comment_prompt_includes_examples_and_video_title():
    import json
    import os
    from app.engagement.ai_comment import AICommentGenerator
    from app.execution.scorer import Provider
    captured: dict = {}
    os.environ["PB_KEY"] = "k"

    def transport(endpoint, payload, headers, timeout):
        captured["body"] = json.loads(payload["body"])
        return ('{"choices":[{"message":{"content":'
                '"{\\"text\\": \\"这个思路讲得很细，收藏了\\"}"}}]}')

    gen = AICommentGenerator(
        providers=(Provider("test", "http://unit.test", "m", "PB_KEY"),),
        transport=transport)
    result = gen.generate(comment_text="coze和workbuddy有什么区别",
                          video_title="AI工具对比")
    assert result is not None
    prompt = captured["body"]["messages"][0]["content"]
    assert "系统话术库同类场景参考" in prompt
    assert "视频标题：AI工具对比" in prompt
    assert "[场景提问]" in prompt
    assert captured["body"]["temperature"] == 0.7
