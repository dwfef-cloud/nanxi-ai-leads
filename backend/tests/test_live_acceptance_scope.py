from __future__ import annotations

import json
import time

import pytest

from app.execution import live_scope, live_leadgen
from app.runtime import browser

VIDEO = "https://www.douyin.com/video/7400000000000000001"


@pytest.fixture()
def scope(tmp_path, monkeypatch):
    config = {"scopeId": "acceptance-one", "secret": "x" * 40,
              "accountId": "account-one", "leadgenTaskId": "task-one", "nickname": "测试账号",
              "expiresAt": time.time() + 600, "keywords": ["智能体开发"],
              "videoUrls": [VIDEO], "actions": {"post-comment": 1}}
    path = tmp_path / "scope.json"
    path.write_text(json.dumps(config), encoding="utf-8")
    monkeypatch.setenv("LEADS_LIVE_ACCEPTANCE_SCOPE", str(path))
    return config, path


def test_default_closed_and_payload_flags_never_enable(monkeypatch):
    monkeypatch.delenv("LEADS_LIVE_ACCEPTANCE_SCOPE", raising=False)
    assert live_scope.load_scope() == {}
    assert not live_scope.command_allowed({"type": "post-comment", "allowWrite": True, "live": True})


def test_signed_commands_bind_account_task_video_text(scope):
    cmd = live_scope.signed_command("post-comment", account_id="account-one", task_id="task-one",
                                    video_url=VIDEO, text="智能体开发要先明确业务需求")
    assert live_scope.command_allowed(cmd, "account-one")
    assert not live_scope.command_allowed(cmd, "another-account")
    for key, value in (("text", "另一条评论"), ("leadgenTaskId", "other"),
                       ("videoUrl", VIDEO + "?wrong=1"), ("type", "send-dm"), ("scopeId", "other")):
        assert not live_scope.command_allowed({**cmd, key: value})


def test_expired_or_unapproved_actions_rejected(scope):
    config, path = scope
    with pytest.raises(ValueError):
        live_scope.signed_command("send-dm", account_id="account-one", task_id="task-one", video_url=VIDEO)
    config["expiresAt"] = time.time() - 1
    path.write_text(json.dumps(config), encoding="utf-8")
    assert live_scope.load_scope() == {}


@pytest.mark.parametrize("reviewed", [None, {}, [], [{"videoUrl": VIDEO, "text": "另一条评论"}]])
def test_reviewed_comment_scope_rejects_other_text(scope, reviewed):
    config, path = scope
    config["reviewedComments"] = reviewed
    path.write_text(json.dumps(config), encoding="utf-8")
    with pytest.raises(ValueError, match="已确认草稿"):
        live_scope.signed_command("post-comment", account_id="account-one", task_id="task-one",
                                  video_url=VIDEO, text="智能体开发要先明确业务需求")


@pytest.mark.parametrize("keyword,expected", [("智能体开发", 1), ("工作流搭建", 0)])
def test_reviewed_draft_is_reused_only_after_matching_keyword_search(scope, tmp_path, monkeypatch, keyword, expected):
    from app.api import task_runner as runner
    from app import leadgen_pools
    from app.runtime import store
    config, path = scope
    text = "定制开发时，固定工作流和自主规划应该如何选择？"
    config["reviewedComments"] = [{"videoUrl": VIDEO, "keyword": keyword, "text": text}]
    path.write_text(json.dumps(config), encoding="utf-8")
    db = tmp_path / "reviewed.db"
    leadgen_pools.save_task_record(db, {"id": "task-one", "name": "已确认草稿验收"})
    ctx = runner.RunCtx(task_id="automation-reviewed", leadgen_id="task-one", account_id="account-one",
                        payload={"keywords": "智能体开发"}, db_path=db)
    ctx.run_id = store.run_begin(db, "leadgen", ctx.task_id, "已确认草稿验收", ctx.account_id)
    monkeypatch.setattr(runner.event_bus, "publish", lambda *a: None)
    monkeypatch.setattr(browser, "execute", lambda *a, **k:
                        {"ok": True, "items": [{"url": VIDEO, "title": "智能体定制开发"}]})
    monkeypatch.setattr(live_leadgen, "generate", lambda *a: pytest.fail("不能重新生成已确认的评论"))
    attempts = []
    monkeypatch.setattr(live_leadgen, "perform", lambda db, action, **kwargs:
                        attempts.append((action, kwargs)) or {"ok": True, "status": "sent_ok"})
    live_leadgen.run(ctx)
    assert len(attempts) == expected
    record = leadgen_pools.load_records(db)["task-one"]
    assert record["status"] == ("completed" if expected else "failed")
    if attempts:
        assert attempts[0][1]["text"] == text
        assert attempts[0][1]["video_url"] == VIDEO
        assert record["stats"]["published"] == 1


@pytest.mark.parametrize("field,value", [("expiresAt", float("nan")), ("expiresAt", True),
    ("expiresAt", "later"), ("actions", []), ("videoUrls", VIDEO)])
def test_malformed_scope_fails_closed(scope, field, value):
    config, path = scope
    config[field] = value
    path.write_text(json.dumps(config), encoding="utf-8")
    assert live_scope.load_scope() == {}


def test_comment_like_signature_binds_author_and_exact_comment(scope):
    config, path = scope
    config["actions"] = {"like-comment": 1}
    config["commentTargets"] = [{"videoUrl": VIDEO, "commentId": "123456789",
                                "authorName": "作者", "content": "需要工作流"}]
    path.write_text(json.dumps(config), encoding="utf-8")
    cmd = live_scope.signed_command("like-comment", account_id="account-one", task_id="task-one",
        video_url=VIDEO, comment_id="123456789", comment_author="作者", text="需要工作流")
    assert live_scope.command_allowed(cmd, "account-one")
    for field in ("commentAuthor", "commentId", "text", "accountId"):
        assert not live_scope.command_allowed({**cmd, field: "changed"})


def test_native_comment_scope_is_separate_and_missing_scope_cannot_fall_back(scope, tmp_path, monkeypatch):
    config, path = scope
    native = {**config, "scopeId":"native-only", "actions":{"like-comment":1},
              "commentTargets":[{"videoUrl":VIDEO,"commentId":"123456789","authorName":"作者","content":"工作流"}]}
    selected = tmp_path / "native.json"
    monkeypatch.setenv("LEADS_COMMENT_LIKE_SCOPE", str(selected))
    assert live_scope.load_scope("like-comment") == {}
    assert live_scope.load_scope()["scopeId"] == config["scopeId"]
    selected.write_text(json.dumps(native), encoding="utf-8")
    cmd = live_scope.signed_command("like-comment", account_id="account-one",task_id="task-one",
        video_url=VIDEO,comment_id="123456789",comment_author="作者",text="工作流")
    assert cmd["scopeId"] == "native-only"
    assert live_scope.command_allowed(cmd)
    assert live_scope.signed_command("post-comment",account_id="account-one",task_id="task-one",
        video_url=VIDEO,text="原评论授权")['scopeId'] == config["scopeId"]


def test_uncertain_receipt_blocks_second_command_across_gate_instances(scope, tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr(browser, "execute", lambda *a, **k: calls.append(a) or
                        {"ok": False, "status": "uncertain", "code": "receipt_missing"})
    kwargs = dict(account_id="account-one", task_id="task-one", video_url=VIDEO, text="需要先明确业务需求")
    first = live_leadgen.perform(tmp_path / "live.db", "post-comment", **kwargs)
    second = live_leadgen.perform(tmp_path / "live.db", "post-comment", **kwargs)
    assert first["status"] == "uncertain"
    assert second["code"] == "uncertain_pending_manual"
    assert len(calls) == 1


def test_platform_failure_codes_survive_in_history_without_raw_response(scope, tmp_path, monkeypatch):
    import sqlite3
    monkeypatch.setattr(browser, "execute", lambda *a, **k: {
        "ok": False, "status": "sent_fail", "code": "comment_receipt_failed",
        "platformHttp": 200, "platformCode": 2105, "rawResponse": "private-response"})
    db = tmp_path / "failure.db"
    result = live_leadgen.perform(db, "post-comment", account_id="account-one",
        task_id="task-one", video_url=VIDEO, text="需要先明确业务需求")
    assert result["status"] == "sent_fail"
    with sqlite3.connect(db) as con:
        details = json.loads(con.execute("SELECT body FROM live_action_details").fetchone()[0])
    assert details == {"platformHttp": 200, "platformCode": 2105}


def test_readback_reconciliation_rejects_mismatch_and_keeps_dedup(scope, tmp_path, monkeypatch):
    from app.execution.persistent_gate import PersistentWriteSafetyGate
    db = tmp_path / "review.db"
    monkeypatch.setattr(browser, "execute", lambda *a, **k: {"ok": False, "status": "uncertain"})
    text = "工具调用与工作流需要明确权限边界"
    live_leadgen.perform(db, "post-comment", account_id="account-one", task_id="task-one", video_url=VIDEO, text=text)
    confirmation = {"http": 200, "platform_code": 0, "video_id": VIDEO.split("/")[-1],
                    "comment_id": "123456789", "text": text, "nickname": "测试账号"}
    assert not live_leadgen.reconcile_readback(db, 1, {**confirmation, "nickname": "别的账号"})
    assert not live_leadgen.reconcile_readback(db, 1, {**confirmation, "text": "别的正文"})
    assert live_leadgen.reconcile_readback(db, 1, confirmation)
    key = json.dumps(["account-one", "post-comment", VIDEO, ""], separators=(",", ":"))
    assert PersistentWriteSafetyGate(db, namespace="live").can_attempt(key) == (False, "already_sent")
    assert not live_leadgen.reconcile_readback(db, 1, confirmation)


def test_generated_text_uses_actual_title_and_no_template_fallback(monkeypatch):
    prompts = []
    monkeypatch.setattr(live_leadgen.ai_personas, "_llm_settings", lambda _: {})
    monkeypatch.setattr(live_leadgen.ai_personas, "_call_chat", lambda cfg, prompt, **kwargs:
                        prompts.append(prompt) or json.dumps({"should_reply": True,
                        "reply_content": "工具调用和记忆模块分开设计，排查工作流会清楚一些。", "thought": "回应架构内容"}))
    result = live_leadgen.generate("unused", {}, {"title": "智能体工具调用和记忆架构"})
    assert result["ok"]
    assert "智能体工具调用和记忆架构" in prompts[0]
    assert "5-60字" in prompts[0]
    assert "不要只写泛泛夸奖" in prompts[0]
    assert "不要为了互动强行提问" in prompts[0]
    assert "少用抽象总结和报告腔" in prompts[0]
    assert "表情符号不是必需" in prompts[0]
    assert "评论正文末尾不要加句号" in prompts[0]
    assert "不得编造个人经历" in prompts[0]
    assert "正文严禁出现“评论”二字" in prompts[0]
    monkeypatch.setattr(live_leadgen.ai_personas, "_call_chat", lambda *a, **kwargs: '{"should_reply": false}')
    assert not live_leadgen.generate("unused", {}, {"title": "无关内容"})["ok"]


def test_generated_comment_rejects_meta_reference_and_allows_direct_reply(monkeypatch):
    monkeypatch.setattr(live_leadgen.ai_personas, "_llm_settings", lambda _: {})
    monkeypatch.setattr(live_leadgen.time, "sleep", lambda _: None)
    monkeypatch.setattr(live_leadgen.ai_personas, "model_config_chain", lambda _: [
        {"label": "主模型"}, {"label": "备用模型"}])
    calls = []

    def respond(cfg, prompt, **kwargs):
        calls.append(cfg["label"])
        text = ("评论里提到舞蹈动作拆不细，这类复刻确实不只是画面像"
                if cfg["label"] == "主模型" else "舞蹈复刻确实不只是画面像，动作节奏和镜头切换拆开看更清楚")
        return json.dumps({"should_reply": True, "reply_content": text})

    monkeypatch.setattr(live_leadgen.ai_personas, "_call_chat", respond)
    result = live_leadgen.generate("unused", {}, {
        "title": "舞蹈复刻", "discussionContext": "舞蹈动作拆不细",
    })
    assert result["ok"] and result["fallbackUsed"]
    assert calls == ["主模型"] * 3 + ["备用模型"]

    monkeypatch.setattr(live_leadgen.ai_personas, "_call_chat", lambda *a, **kwargs: json.dumps({
        "should_reply": True,
        "reply_content": "舞蹈复刻确实不只是画面像，动作节奏和镜头切换拆开看更清楚",
    }))
    result = live_leadgen.generate("unused", {}, {
        "title": "舞蹈复刻", "discussionContext": "舞蹈动作拆不细",
    })
    assert result["ok"]


@pytest.mark.parametrize("response,code", [
    ({"should_reply": False, "thought": "内容与当前业务无关"}, "not_suitable"),
    ({"should_reply": "true", "reply_content": "这是长度合格的正文"}, "invalid_decision"),
    ({"should_reply": True, "reply_content": []}, "empty_content"),
    ({"should_reply": True, "reply_content": ""}, "empty_content"),
    ({"should_reply": True, "reply_content": "文" * 4}, "invalid_length"),
    ({"should_reply": True, "reply_content": "文" * 61}, "invalid_length"),
])
def test_generation_explains_rejection_without_coercing_model_output(monkeypatch, response, code):
    monkeypatch.setattr(live_leadgen.ai_personas, "_llm_settings", lambda _: {})
    monkeypatch.setattr(live_leadgen.time, "sleep", lambda _: None)
    calls = []
    monkeypatch.setattr(live_leadgen.ai_personas, "_call_chat",
                        lambda *a, **kwargs: calls.append(1) or json.dumps(response))
    if code == "not_suitable":
        result = live_leadgen.generate("unused", {}, {"title": "智能体教程"})
        assert not result["ok"] and result["code"] == code
        assert response["thought"] in result["reason"]
        assert len(calls) == 1
    else:
        with pytest.raises(live_leadgen.GenerationError):
            live_leadgen.generate("unused", {}, {"title": "智能体教程"})
        assert len(calls) == 3


def test_comment_generation_stops_after_three_attempts_per_provider(monkeypatch):
    monkeypatch.setattr(live_leadgen.ai_personas, "_llm_settings", lambda _: {})
    monkeypatch.setattr(live_leadgen.ai_personas, "model_config_chain", lambda _: [
        {"label": "主模型"}, {"label": "蚂蚁"}, {"label": "百炼千问"}])
    monkeypatch.setattr(live_leadgen.time, "sleep", lambda _: None)
    calls = []

    def fail(cfg, prompt, **kwargs):
        calls.append(cfg["label"])
        raise RuntimeError("temporary provider failure")

    monkeypatch.setattr(live_leadgen.ai_personas, "_call_chat", fail)
    with pytest.raises(live_leadgen.GenerationError) as caught:
        live_leadgen.generate("unused", {}, {"title": "智能体教程"})

    assert caught.value.terminal is True
    assert caught.value.recoverable is False
    assert calls == ["主模型"] * 3 + ["蚂蚁"] * 3 + ["百炼千问"] * 3
    assert "主模型连续失败3次" in str(caught.value)
    assert "蚂蚁连续失败3次" in str(caught.value)
    assert "百炼千问连续失败3次" in str(caught.value)


def test_intent_classification_fails_over_after_three_primary_attempts(monkeypatch):
    monkeypatch.setattr(live_leadgen.ai_personas, "model_config_chain", lambda _: [
        {"label": "主模型"}, {"label": "蚂蚁"}, {"label": "百炼千问"}])
    monkeypatch.setattr(live_leadgen.time, "sleep", lambda _: None)
    calls = []

    def respond(cfg, prompt, **kwargs):
        calls.append(cfg["label"])
        if cfg["label"] == "主模型":
            raise RuntimeError("temporary provider failure")
        return json.dumps({"matched": True, "reason": "评论表达了具体咨询需求"})

    monkeypatch.setattr(live_leadgen.ai_personas, "_call_chat", respond)
    result = live_leadgen.classify_intent("unused", {}, {"text": "想了解工作流怎么搭建"})

    assert result["matched"] is True
    assert result["fallbackUsed"] is True
    assert result["modelLabel"] == "蚂蚁"
    assert result["failedModels"] == ["主模型"]
    assert calls == ["主模型"] * 3 + ["蚂蚁"]


def test_intent_classification_reports_terminal_failure_after_fallback_chain(monkeypatch):
    monkeypatch.setattr(live_leadgen.ai_personas, "model_config_chain", lambda _: [
        {"label": "主模型"}, {"label": "蚂蚁"}, {"label": "百炼千问"}])
    monkeypatch.setattr(live_leadgen.time, "sleep", lambda _: None)
    calls = []

    def fail(cfg, prompt, **kwargs):
        calls.append(cfg["label"])
        raise RuntimeError("temporary provider failure")

    monkeypatch.setattr(live_leadgen.ai_personas, "_call_chat", fail)
    with pytest.raises(live_leadgen.GenerationError) as caught:
        live_leadgen.classify_intent("unused", {}, {"text": "想了解工作流怎么搭建"})

    assert caught.value.terminal is True
    assert caught.value.recoverable is False
    assert calls == ["主模型"] * 3 + ["蚂蚁"] * 3 + ["百炼千问"] * 3
    assert "主模型连续失败3次" in str(caught.value)
    assert "蚂蚁连续失败3次" in str(caught.value)
    assert "百炼千问连续失败3次" in str(caught.value)


@pytest.mark.parametrize("length", [5, 60])
def test_generation_accepts_comment_length_boundaries(monkeypatch, length):
    monkeypatch.setattr(live_leadgen.ai_personas, "_llm_settings", lambda _: {})
    monkeypatch.setattr(live_leadgen.ai_personas, "_call_chat", lambda *a, **kwargs: json.dumps({
        "should_reply": True, "reply_content": "文" * length}))
    assert live_leadgen.generate("unused", {}, {"title": "智能体教程"})["ok"]


def test_main_comment_and_reply_use_distinct_model_scenes(monkeypatch):
    prompts = []
    monkeypatch.setattr(live_leadgen.ai_personas, "_llm_settings", lambda _: {})
    monkeypatch.setattr(live_leadgen.ai_personas, "_call_chat", lambda cfg, prompt, **kwargs:
                        prompts.append(prompt) or '{"should_reply":false}')
    live_leadgen.generate("unused", {"aiGoal": "寻找有需求的潜客"}, {"title": "智能体教程"})
    live_leadgen.generate("unused", {}, {"title": "智能体教程", "nickname": "用户甲", "comment": "节点报错怎么办"})
    assert "潜客需求在评论区另行识别" in prompts[0]
    assert "评论内容：节点报错怎么办" in prompts[1]
    assert "评论者昵称：用户甲" in prompts[1]
    assert "当前生成的是视频公开主评" not in prompts[1]


def test_model_auth_error_is_safe_and_task_leaves_running_state(scope, tmp_path, monkeypatch):
    from urllib.error import HTTPError
    from app.api import task_runner as runner
    from app import leadgen_pools
    from app.runtime import store
    db = tmp_path / "failed.db"
    leadgen_pools.save_task_record(db, {"id": "task-one", "name": "验收任务"})
    ctx = runner.RunCtx(task_id="automation-one", leadgen_id="task-one", account_id="account-one",
                        payload={"keywords": "智能体开发"}, db_path=db)
    ctx.run_id = store.run_begin(db, "leadgen", ctx.task_id, "验收任务", ctx.account_id)
    runner._RUNS[ctx.task_id] = ctx
    events = []
    monkeypatch.setattr(runner.event_bus, "publish", lambda channel, data: events.append((channel, data)))
    monkeypatch.setattr(browser, "execute", lambda *a, **k: {"ok": True, "items": [{"url": VIDEO, "title": "智能体开发"}]})
    monkeypatch.setattr(live_leadgen.ai_personas, "_llm_settings", lambda _: {})
    def failed(*args, **kwargs):
        try:
            raise HTTPError("https://model.invalid", 401, "secret response", {}, None)
        except HTTPError as exc:
            raise RuntimeError("secret response body") from exc
    monkeypatch.setattr(live_leadgen.ai_personas, "_call_chat", failed)
    live_leadgen.run(ctx)
    assert ctx.task_id not in runner.active_ids()
    record = leadgen_pools.load_records(db)["task-one"]
    assert record["status"] == "failed"
    assert record["endReason"] == "ai_critical_failure"
    assert "HTTP 401" in record["lastMessage"]
    assert "secret" not in json.dumps(events)
    finished = [data for ch, data in events if ch == "leadgen-task-finished"]
    assert len(finished) == 1
    assert finished[0]["reason"] == "ai_critical_failure"
    assert finished[0]["progress"]["interactions"]["done"] == 0


def test_generation_error_explains_safe_model_configuration_and_format_failures():
    from app.execution.live_leadgen import generation_error

    missing_key = RuntimeError("未配置模型凭据（system_settings.ai.api_key 为空）")
    assert "未配置 AI 模型密钥" in generation_error(missing_key)

    response_format = RuntimeError("模型返回格式异常，无法解析内容")
    assert "AI 服务响应格式异常" in generation_error(response_format)

    invalid_json = json.JSONDecodeError("bad response", "not-json", 0)
    assert "不是有效的 JSON 格式" in generation_error(invalid_json)

    assert "响应超时" in generation_error(TimeoutError("model response timed out"))

    provider_body = RuntimeError("secret provider response")
    provider_body.safe_reason = "AI 模型接口 HTTP 403：权限校验失败；未发表评论"
    assert generation_error(provider_body) == provider_body.safe_reason
    assert "secret" not in generation_error(provider_body)
