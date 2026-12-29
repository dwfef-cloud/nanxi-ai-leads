"""AI 智能体（人设库）持久化 + 试跑配额：桥接契约与存储行为。

对应缺陷：页面点「保存配置」报「智能体未能写入本地数据库」——
save-ai-agents / delete-ai-agent 未接线的历史问题。
"""
from __future__ import annotations

import io
import json
import sqlite3

import pytest
from fastapi.testclient import TestClient

import bridge_server
from app import ai_personas
from app.api import ipc_bridge as bridge


@pytest.fixture()
def db(tmp_path):
    path = tmp_path / "lead_system.db"
    sqlite3.connect(path).close()
    return path


@pytest.fixture()
def client(tmp_path, monkeypatch):
    path = tmp_path / "bridge.db"
    sqlite3.connect(path).close()
    monkeypatch.setattr(bridge, "DB_PATH", path)
    with TestClient(bridge_server.app) as c:
        yield c, path


def _post(client, channel, args=None):
    resp = client.post(f"/ipc/{channel}", json={"args": args or []})
    assert resp.status_code == 200
    return resp.json()


def test_task_model_settings_persist_endpoint_without_returning_key(client):
    c, db = client
    result = _post(c, "save-task-model-settings", [{"base_url": "https://model.example/v1/",
                    "model": "model-one", "api_key": "fixture-private-key"}])
    assert result["data"]["success"]
    assert "fixture-private-key" not in str(result)
    assert ai_personas._llm_settings(db)["base_url"] == "https://model.example/v1"
    result = _post(c, "save-task-model-settings", [{"base_url": "https://model.example/v2",
                    "model": "model-two", "api_key": ""}])
    assert result["data"]["success"]
    assert ai_personas._llm_settings(db)["api_key"] == "fixture-private-key"
    public = _post(c, "get-task-model-settings")["data"]
    assert public["hasKey"] and public["model"] == "model-two"
    assert "api_key" not in public
    rejected = _post(c, "save-task-model-settings", [{"base_url": "https://secret@model.example/v1", "model": "m"}])
    assert not rejected["data"]["success"]


def test_task_model_settings_have_packaged_provider_defaults_without_a_key(db):
    settings = ai_personas.public_model_settings(db)

    assert settings["base_url"] == "https://sub.sailapi.top/v1"
    assert settings["model"] == "gpt-6.1-sol"
    assert settings["provider"] == "openai"
    assert settings["timeout"] == "180"
    assert settings["hasKey"] is False
    assert "api_key" not in settings


def test_model_fallback_settings_are_ordered_and_keys_stay_private(db):
    assert ai_personas.save_model_settings(db, {
        "base_url": "https://primary.example/v1", "model": "primary-model",
        "api_key": "primary-fixture-key"})["success"]
    saved = ai_personas.save_model_fallbacks(db, [
        {"label": "蚂蚁", "base_url": "https://ant.example/v1",
         "model": "ant-model", "api_key": "ant-fixture-key"},
        {"label": "百炼千问", "base_url": "https://qwen.example/v1",
         "model": "qwen-model", "api_key": "qwen-fixture-key"},
    ])

    chain = ai_personas.model_config_chain(db)
    public = ai_personas.public_model_settings(db)
    assert saved == {"success": True, "count": 2}
    assert [cfg["label"] for cfg in chain] == ["主模型", "蚂蚁", "百炼千问"]
    assert [cfg["model"] for cfg in chain] == ["primary-model", "ant-model", "qwen-model"]
    assert public["hasKey"] is True
    assert not any(secret in str(public) for secret in
                   ("primary-fixture-key", "ant-fixture-key", "qwen-fixture-key"))


def test_model_fallbacks_require_https_and_credentials(db):
    result = ai_personas.save_model_fallbacks(db, [
        {"base_url": "http://ant.example/v1", "model": "ant-model", "api_key": "fixture"},
        {"base_url": "https://qwen.example/v1", "model": "qwen-model", "api_key": "fixture"},
    ])
    assert result["success"] is False
    assert ai_personas.model_config_chain(db) == [{**ai_personas._llm_settings(db), "label": "主模型"}]


def test_model_fallbacks_public_metadata_hides_keys_and_supports_partial_update(db):
    ai_personas.save_model_settings(db, {
        "base_url": "https://primary.example/v1", "model": "primary-model",
        "api_key": "primary-fixture-key"})
    assert ai_personas.save_model_fallbacks(db, [
        {"label": "模型2", "base_url": "https://ant.example/v1", "model": "ant-model",
         "api_key": "ant-fixture-key"},
        {},
    ])["success"]
    public = ai_personas.public_model_settings(db)
    assert len(public["fallbacks"]) == 2
    assert public["fallbacks"][0]["model"] == "ant-model"
    assert public["fallbacks"][0]["hasKey"] is True
    assert public["fallbacks"][1]["model"] == ""
    assert not any(secret in str(public) for secret in
                   ("primary-fixture-key", "ant-fixture-key"))

    # 只更新模型3，模型2 与密钥保持不变
    assert ai_personas.save_model_fallbacks(db, [
        {},
        {"label": "模型3", "base_url": "https://qwen.example/v1", "model": "qwen-model",
         "api_key": "qwen-fixture-key"},
    ])["success"]
    chain = ai_personas.model_config_chain(db)
    assert [cfg["label"] for cfg in chain] == ["主模型", "模型2", "模型3"]
    assert [cfg["model"] for cfg in chain] == ["primary-model", "ant-model", "qwen-model"]
    assert chain[1]["api_key"] == "ant-fixture-key"

    # 清空模型2，模型3 仍在链中
    assert ai_personas.save_model_fallbacks(db, [{"clear": True}, {}])["success"]
    assert [cfg["label"] for cfg in ai_personas.model_config_chain(db)] == ["主模型", "模型3"]


def test_save_task_model_fallbacks_channel_is_wired(client):
    c, db_path = client
    result = _post(c, "save-task-model-fallbacks", [{
        "fallbacks": [
            {"label": "模型2", "base_url": "https://ant.example/v1", "model": "ant-model",
             "api_key": "ant-fixture-key"},
            {"label": "模型3", "base_url": "https://qwen.example/v1", "model": "qwen-model",
             "api_key": "qwen-fixture-key"},
        ]}])
    assert result["data"]["success"] is True
    public = _post(c, "get-task-model-settings")["data"]
    assert [s["model"] for s in public["fallbacks"]] == ["ant-model", "qwen-model"]
    assert "ant-fixture-key" not in str(public) and "qwen-fixture-key" not in str(public)


def test_persona_test_fails_over_across_model_chain(db, monkeypatch):
    from urllib.error import URLError
    ai_personas.save_model_settings(db, {
        "base_url": "https://primary.example/v1", "model": "primary-model",
        "api_key": "primary-key"})
    ai_personas.save_model_fallbacks(db, [
        {"label": "模型2", "base_url": "https://ant.example/v1", "model": "ant-model",
         "api_key": "ant-key"},
        {},
    ])
    calls = []

    def fake_urlopen(req, timeout):
        calls.append(req.full_url)
        if "primary.example" in req.full_url:
            raise URLError("connection refused")
        return io.BytesIO(json.dumps({
            "choices": [{"message": {"content": json.dumps(
                {"reply_content": "这条可以用备用模型生成", "should_reply": True},
                ensure_ascii=False)}}]}, ensure_ascii=False).encode("utf-8"))

    monkeypatch.setattr(ai_personas.request, "urlopen", fake_urlopen)
    result = ai_personas.run_persona_test(db, {"mode": "reply"}, {"isTrial": True})
    assert result["success"] is True
    assert result["fallbackUsed"] is True
    assert result["modelLabel"] == "模型2"
    assert result["data"][0]["replyContent"] == "这条可以用备用模型生成"
    assert len(calls) == 2


PERSONAS = [
    {"id": "p1", "name": "业务咨询助理", "role": "智能体开发",
     "goal": "我要找有真实需求的潜在客户", "prompt": "先听后说，别硬推"},
    {"id": "p2", "name": "内容助理", "role": "短视频运营", "goal": "涨粉"},
]


# ── 存储层 ─────────────────────────────────────────────────
def test_empty_db_returns_none_so_frontend_bootstraps(db):
    assert ai_personas.load_task_config(db) is None


def test_save_and_reload_personas(db):
    ok, count = ai_personas.save_personas(db, PERSONAS)
    assert ok and count == 2
    cfg = ai_personas.load_task_config(db)
    assert [p["id"] for p in cfg["personas"]] == ["p1", "p2"]
    assert cfg["personas"][0]["prompt"] == "先听后说，别硬推"


def test_persona_without_id_is_dropped(db):
    ok, count = ai_personas.save_personas(
        db, [{"name": "没人设id"}, {"id": "p1", "name": "正常"}])
    assert ok and count == 1


def test_task_config_merge_does_not_drop_personas(db):
    """前端后台自动保存的 task_config 不含 personas，合并时不能被抹掉。"""
    ai_personas.save_personas(db, PERSONAS)
    assert ai_personas.save_task_config(db, {"dmTemplates": ["你好"]})
    cfg = ai_personas.load_task_config(db)
    assert len(cfg["personas"]) == 2
    assert cfg["dmTemplates"] == ["你好"]


def test_delete_persona_clears_binding_and_sample(db):
    ai_personas.save_personas(db, PERSONAS)
    ai_personas.save_task_config(db, {
        "accountPersonas": {"acc-1": "p1", "acc-2": "p2"},
        "personaTestConfigs": {"p1": {"mode": "reply"}},
    })
    assert ai_personas.delete_persona(db, "p1")
    cfg = ai_personas.load_task_config(db)
    assert [p["id"] for p in cfg["personas"]] == ["p2"]
    assert cfg["accountPersonas"] == {"acc-2": "p2"}
    assert "p1" not in cfg["personaTestConfigs"]


def test_delete_unknown_persona_keeps_data(db):
    ai_personas.save_personas(db, PERSONAS)
    assert ai_personas.delete_persona(db, "nope")
    assert len(ai_personas.load_task_config(db)["personas"]) == 2


# ── 幽灵账号绑定：账号删了/重建 id 后，accountPersonas 里不能留旧 id ──
def _seed_accounts(db, ids):
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, name TEXT)")
    for aid in ids:
        con.execute("INSERT OR REPLACE INTO accounts(id, name) VALUES(?, ?)", (aid, aid))
    con.commit()
    con.close()


def test_load_prunes_ghost_account_bindings_and_persists(db):
    _seed_accounts(db, ["real-1", "real-2"])
    ai_personas.save_personas(db, PERSONAS)
    ai_personas.save_task_config(db, {
        "accountPersonas": {"real-1": "p1", "real-2": "p1", "ghost-old": "p1"},
    })
    cfg = ai_personas.load_task_config(db)
    assert cfg["accountPersonas"] == {"real-1": "p1", "real-2": "p1"}
    # 清理已写回库，后续读不再出现旧 id
    con = sqlite3.connect(db)
    raw = con.execute(
        "SELECT value FROM system_settings WHERE category='task_config' AND key='payload'"
    ).fetchone()[0]
    con.close()
    assert "ghost-old" not in json.loads(raw)["accountPersonas"]


def test_prune_skipped_when_accounts_table_missing(db):
    """没有 accounts 表的库（测试/首次引导）不做剪枝，避免误删配置。"""
    ai_personas.save_task_config(db, {"accountPersonas": {"acc-1": "p1"}})
    assert ai_personas.load_task_config(db)["accountPersonas"] == {"acc-1": "p1"}


def test_drop_account_bindings_clears_only_deleted_accounts(db):
    ai_personas.save_task_config(db, {
        "accountPersonas": {"a-1": "p1", "a-2": "p1", "a-3": "p2"},
        "personas": PERSONAS,
    })
    assert ai_personas.drop_account_bindings(db, ["a-1", "a-3"]) == 2
    cfg = ai_personas.load_task_config(db)
    assert cfg["accountPersonas"] == {"a-2": "p1"}
    assert len(cfg["personas"]) == 2
    # 已清过的再清是幂等的
    assert ai_personas.drop_account_bindings(db, ["a-1"]) == 0


# ── 行业方案库 → 设为IP人设：幂等 upsert，不覆盖已有人设 ────
PLAYBOOK_PERSONA = {
    "id": "persona_playbook_家装整装", "name": "家装整装·获客顾问",
    "subtitle": "本地生活/高客单", "role": "家装整装行业获客顾问",
    "goal": "装修公司、整装公司、工装公司；同城有明确预算、户型、开工时间的业主线索",
    "style": "", "prompt": "装修最怕的不是没咨询，是聊到最后发现需求不匹配。",
    "firstPostGoal": "", "firstPostStyle": "",
}


def test_upsert_persona_appends_without_touching_existing(db):
    ai_personas.save_personas(db, PERSONAS)
    ok, count, pid = ai_personas.upsert_persona(db, PLAYBOOK_PERSONA)
    assert ok and count == 3 and pid == PLAYBOOK_PERSONA["id"]
    cfg = ai_personas.load_task_config(db)
    assert [p["id"] for p in cfg["personas"]] == ["p1", "p2", pid]
    assert cfg["personas"][2]["goal"] == PLAYBOOK_PERSONA["goal"]
    # 原有配置字段不受影响
    ai_personas.save_task_config(db, {"dmTemplates": ["你好"]})
    assert ai_personas.load_task_config(db)["dmTemplates"] == ["你好"]


def test_upsert_persona_is_idempotent_by_id(db):
    ai_personas.upsert_persona(db, PLAYBOOK_PERSONA)
    ok, count, pid = ai_personas.upsert_persona(
        db, {**PLAYBOOK_PERSONA, "goal": "改过的目标"})
    assert ok and count == 1 and pid == PLAYBOOK_PERSONA["id"]
    cfg = ai_personas.load_task_config(db)
    assert len(cfg["personas"]) == 1
    assert cfg["personas"][0]["goal"] == "改过的目标"


def test_upsert_playbook_persona_channel(client):
    c, db_path = client
    _post(c, "save-ai-agents", [PERSONAS])
    result = _post(c, "upsert-playbook-persona", [PLAYBOOK_PERSONA])
    assert result["data"]["success"] is True
    assert result["data"]["count"] == 3
    assert result["data"]["id"] == PLAYBOOK_PERSONA["id"]
    assert [p["id"] for p in ai_personas.load_task_config(db_path)["personas"]] == [
        "p1", "p2", PLAYBOOK_PERSONA["id"]]


# ── 配额 ───────────────────────────────────────────────────
def test_quota_free_is_zero(db):
    q = ai_personas.persona_test_quota(db, {"isFree": True})
    assert q["limit"] == 0 and q["remaining"] == 0


def test_quota_trial_and_pro(db):
    assert ai_personas.persona_test_quota(db, {"isTrial": True})["limit"] == 20
    pro = ai_personas.persona_test_quota(db, {"isFree": False, "isTrial": False})
    assert pro["limit"] == 200 and pro["licenseType"] == "pro"
    # 授权信息缺失时按未激活处理（宁可不给次数，也不白送额度）
    assert ai_personas.persona_test_quota(db, {})["limit"] == 0


def test_quota_consume_decrements(db):
    q = ai_personas.persona_test_quota(db, {"isTrial": True})
    q2 = ai_personas._consume_quota(db, q)
    assert q2["used"] == 1 and q2["remaining"] == 19
    assert ai_personas.persona_test_quota(db, {"isTrial": True})["remaining"] == 19


# ── 试跑：无凭据必须如实失败，不伪造结果 ─────────────────────
def test_test_run_without_credentials_fails_honestly(db):
    res = ai_personas.run_persona_test(db, {"mode": "reply", "comment": "多少钱"},
                                       {"isTrial": True})
    assert res["success"] is False
    assert "模型凭据" in res["msg"]
    assert res["personaTestQuota"]["used"] == 0  # 失败不扣次数


@pytest.mark.parametrize(
    ("base_url", "reasoning_effort"),
    [
        ("http://127.0.0.1:11434/v1", "none"),
        ("http://localhost:11434/v1", "none"),
        ("https://model.example/v1", None),
    ],
)
def test_call_chat_disables_reasoning_only_for_local_models(
        monkeypatch, base_url, reasoning_effort):
    captured = []
    timeouts = []

    def fake_urlopen(req, timeout):
        captured.append(json.loads(req.data.decode("utf-8")))
        timeouts.append(timeout)
        return io.BytesIO(b'{"choices":[{"message":{"content":"ok"}}]}')

    monkeypatch.setattr(ai_personas.request, "urlopen", fake_urlopen)
    result = ai_personas._call_chat(
        {"base_url": base_url, "model": "qwen3.5:9b", "api_key": "ollama", "timeout": "180"},
        "generate a short comment", attempts=1)

    assert result == "ok"
    assert timeouts == [180]
    if reasoning_effort:
        assert captured[0]["reasoning_effort"] == reasoning_effort
        assert captured[0]["response_format"] == {"type": "json_object"}
    else:
        assert "reasoning_effort" not in captured[0]
        assert "response_format" not in captured[0]


# ── 桥接契约 ───────────────────────────────────────────────
def test_save_ai_agents_returns_strict_true(client):
    c, db_path = client
    packet = _post(c, "save-ai-agents", [PERSONAS])
    assert packet["data"] is True
    assert len(ai_personas.load_task_config(db_path)["personas"]) == 2


def test_delete_ai_agent_returns_strict_true(client):
    c, db_path = client
    _post(c, "save-ai-agents", [PERSONAS])
    assert _post(c, "delete-ai-agent", ["p1"])["data"] is True
    assert [p["id"] for p in ai_personas.load_task_config(db_path)["personas"]] == ["p2"]


def test_save_ai_agents_without_payload_does_not_write(client):
    c, db_path = client
    assert _post(c, "save-ai-agents", [])["data"] is False
    assert ai_personas.load_task_config(db_path) is None


def test_empty_task_config_does_not_pollute_db(client):
    c, db_path = client
    _post(c, "save-task-config", [])
    assert ai_personas.load_task_config(db_path) is None


def test_get_task_config_null_then_initialized(client):
    c, _ = client
    assert _post(c, "get-task-config", [{"includeStorageState": True}])["data"] is None
    _post(c, "save-ai-agents", [PERSONAS])
    data = _post(c, "get-task-config", [])["data"]
    assert data["aiInitialized"] is True
    assert len(data["config"]["personas"]) == 2


def test_persona_test_quota_channel_shape(client):
    c, _ = client
    data = _post(c, "get-persona-test-quota", [])["data"]
    assert data["success"] is True
    assert set(data["data"]) >= {"limit", "used", "remaining", "licenseType"}


# ── 人设 = 该行资深从业者：生成提示词口径（2026-12-27）────────────
def test_comment_prompt_frames_bound_persona_as_senior_practitioner():
    prompt = ai_personas._build_prompt({
        "mode": "post",
        "config": {"aiRole": "家装整装行业获客顾问", "aiGoal": "本地装修公司老板"},
        "videoTitle": "装修公司怎么获客",
    })
    assert "身份：家装整装行业获客顾问——你就是这个身份的资深从业者" in prompt
    assert "不是旁观者" in prompt and "不是营销号" in prompt
    assert "不是刚入行的新手" in prompt
    assert "像这一行的老手顺着话题聊天" in prompt


# ── 「你要找什么人？」AI 扩写 ────────────────────────────────
def test_expand_persona_goal_requires_some_draft(db):
    res = ai_personas.expand_persona_goal(db, {"goal": " ", "role": "家装公司老板"})
    assert res["success"] is False
    assert "先随便写几个字" in res["error"]


def test_expand_persona_goal_calls_model_and_returns_clean_text(db, monkeypatch):
    ai_personas.save_model_settings(db, {
        "base_url": "https://model.example/v1", "model": "m1", "api_key": "k"})
    sent = []
    reply = ("```\n目标人群：想做抖音但没客源的实体店老板；他们想要能落地的获客办法，"
             "最怕交了钱没效果；留言「获客/多少钱/求带/怎么弄/工具/111/没客户」也算。\n```")

    def fake_urlopen(req, timeout):
        sent.append(json.loads(req.data.decode("utf-8")))
        return io.BytesIO(json.dumps(
            {"choices": [{"message": {"content": reply}}]}, ensure_ascii=False).encode("utf-8"))

    monkeypatch.setattr(ai_personas.request, "urlopen", fake_urlopen)
    res = ai_personas.expand_persona_goal(db, {
        "goal": "想做抖音的老板", "role": "线上获客服务商", "name": "获客智能体"})
    assert res["success"] is True
    # 模型爱加的「目标人群：」标签前缀、代码块、换行都会被清掉，只留可直接回填的正文
    assert res["text"].startswith("想做抖音但没客源的实体店老板")
    assert "```" not in res["text"] and "\n" not in res["text"] and not res["text"].startswith("目标人群")
    prompt = sent[0]["messages"][0]["content"]
    assert "【人设身份】线上获客服务商" in prompt and "【用户草稿】想做抖音的老板" in prompt
    assert "只输出扩写后的这一段文字" in prompt


def test_expand_persona_goal_reports_model_failure_without_comment_suffix(db, monkeypatch):
    ai_personas.save_model_settings(db, {
        "base_url": "https://model.example/v1", "model": "m1", "api_key": "k"})
    from urllib.error import HTTPError

    def fake_urlopen(req, timeout):
        raise HTTPError(req.full_url, 401, "Unauthorized", {}, io.BytesIO(b'{"error":"INVALID_API_KEY"}'))

    monkeypatch.setattr(ai_personas.request, "urlopen", fake_urlopen)
    res = ai_personas.expand_persona_goal(db, {"goal": "想做抖音的老板", "role": "老板"})
    assert res["success"] is False
    assert res["error"].startswith("AI 扩写失败：")
    assert "未发表评论" not in res["error"]


def test_expand_persona_goal_channel_is_wired(client):
    c, _ = client
    out = _post(c, "expand-persona-goal", [{"goal": "", "role": "老板"}])
    data = out["data"]
    assert data["success"] is False
    assert "先随便写几个字" in data["error"]


# ── 免费令牌日限额 / 非标准 JSON 容错 ─────────────────────────
def test_daily_limit_429_is_permanent_and_actionable():
    from urllib.error import HTTPError

    body = ('{"error":{"message":"The free key has used up today\'s requests. '
            'It resets at 00:00 Beijing time","code":"free_token_daily_limit_reached"}}')
    exc = HTTPError("https://api-a6api.asia/v1/chat/completions", 429, "Too Many Requests",
                    {"Server": "nginx"}, io.BytesIO(body.encode("utf-8")))
    assert ai_personas._is_permanent_llm_error(429, body) is True
    msg = ai_personas._http_error_message_with_body(exc, body)
    assert "今日额度已用完" in msg and "0 点重置" in msg
    # 普通 429 仍然是可重试的瞬时限流
    assert ai_personas._is_permanent_llm_error(429, '{"error":"rate_limit"}') is False


def test_call_chat_daily_limit_does_not_retry(db, monkeypatch):
    from urllib.error import HTTPError

    calls = []
    body = b'{"error":{"code":"free_token_daily_limit_reached"}}'

    def fake_urlopen(req, timeout):
        calls.append(req.full_url)
        raise HTTPError(req.full_url, 429, "Too Many Requests", {}, io.BytesIO(body))

    monkeypatch.setattr(ai_personas.request, "urlopen", fake_urlopen)
    try:
        ai_personas._call_chat({"base_url": "https://m.example/v1", "model": "m", "api_key": "k"},
                               "hello", attempts=3)
    except RuntimeError as exc:
        assert getattr(exc, "permanent", False) is True
        assert "今日额度已用完" in str(exc)
    else:
        raise AssertionError("should raise")
    assert len(calls) == 1


def test_extract_json_object_tolerates_think_fence_and_prose():
    raw = ('<think>先分析一下用户意图，不要输出这一段。</think>\n'
           '好的，结果如下：\n```json\n{"matched":true,"reason":"怎么学？","intentLevel":"A"}\n```\n'
           '以上。')
    assert ai_personas.extract_json_object(raw) == {
        "matched": True, "reason": "怎么学？", "intentLevel": "A"}
    assert ai_personas.extract_json_object('解释：{"should_reply": false, "thought": "路过"} 完毕') == {
        "should_reply": False, "thought": "路过"}
    assert ai_personas.extract_json_object('{"matched": false, "reason": "感谢",}') == {
        "matched": False, "reason": "感谢"}


def test_403_insufficient_user_quota_is_provider_scoped():
    from urllib.error import HTTPError

    body = ('{"error":{"message":"当前可用额度不足。原因：您的可用额度（账户余额或订阅额度）不足，'
            '平台无法完成本次预扣或调用。","code":"insufficient_user_quota"}}')
    exc = HTTPError("https://api-a6api.asia/v1/chat/completions", 403, "Forbidden",
                    {"Server": "nginx"}, io.BytesIO(body.encode("utf-8")))
    assert ai_personas._is_permanent_llm_error(403, body) is True
    assert ai_personas._is_quota_error(body) is True
    msg = ai_personas._http_error_message_with_body(exc, body)
    assert "额度不足" in msg and "自动切换下一档" in msg
    # 普通 403（WAF/权限）仍按可重试处理
    assert ai_personas._is_permanent_llm_error(403, '{"error":"forbidden"}') is False


def test_call_chat_403_quota_continues_model_chain(db, monkeypatch):
    from urllib.error import HTTPError

    calls = []
    body = b'{"error":{"code":"insufficient_user_quota","message":"\xe5\xbd\x93\xe5\x89\x8d\xe5\x8f\xaf\xe7\x94\xa8\xe9\xa2\x9d\xe5\xba\xa6\xe4\xb8\x8d\xe8\xb6\xb3"}}'

    def fake_urlopen(req, timeout):
        calls.append(req.full_url)
        if "first.example" in req.full_url:
            raise HTTPError(req.full_url, 403, "Forbidden", {}, io.BytesIO(body))
        return _fake_response('{"ok":true}')

    monkeypatch.setattr(ai_personas.request, "urlopen", fake_urlopen)
    chain = [
        {"base_url": "https://first.example/v1", "model": "m", "api_key": "k", "label": "模型1"},
        {"base_url": "https://second.example/v1", "model": "m", "api_key": "k", "label": "模型2"},
    ]
    # 同一档只调用一次即快速失败，且标记为 provider_scoped 让上层继续试下一档
    try:
        ai_personas._call_chat(chain[0], "hello", attempts=3)
    except RuntimeError as exc:
        assert getattr(exc, "permanent", False) is True
        assert getattr(exc, "provider_scoped", False) is True
    else:
        raise AssertionError("should raise")
    assert len(calls) == 1
