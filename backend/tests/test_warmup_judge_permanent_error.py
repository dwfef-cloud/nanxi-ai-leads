"""养号研判：永久错误（欠费/密钥无效）快速失败 + 真相透传。

对应 2026-12-19 真机问题：中转账户欠费 INSUFFICIENT_BALANCE，403 被当成可重试，
classify_intent 重试 3 次(~6.3s)超过壳侧 3.5s 窗口，日志记成 timeout-3.5s，
研判结果永远 matched=null → 每条视频被跳过 → 账号空转、0 浏览 0 互动。

修复契约：
1. 永久错误（欠费/401/404/密钥无效）一次就失败，带 permanent=True，不再重试；
2. 错误文案明确说「余额不足/凭据无效，重试不会成功」，不再只是「核对密钥」；
3. classify_intent 遇永久错误立即停止遍历模型链（不 sleep、不换模型）；
4. /desktop/warmup-judge 把研判不可用原因透传给壳侧（serviceUnavailable + reason）。
"""
from __future__ import annotations

import json
import time
import urllib.error

import pytest

from app import ai_personas
from app.execution import live_leadgen


def _http_error(code: int, body: str) -> urllib.error.HTTPError:
    import io
    return urllib.error.HTTPError(
        "http://x", code, "err", {}, io.BytesIO(body.encode("utf-8")))


# --- 1. 永久错误识别 ------------------------------------------------------
def test_insufficient_balance_403_is_permanent():
    exc = _http_error(403, '{"code":"INSUFFICIENT_BALANCE","message":"Insufficient account balance"}')
    body = ai_personas._read_error_body(exc)
    assert ai_personas._is_permanent_llm_error(403, body) is True


def test_cloudflare_403_is_not_permanent():
    # 没有永久码的 403（如 Cloudflare/WAF 拦截）仍视为可重试。
    assert ai_personas._is_permanent_llm_error(403, "") is False


def test_401_and_404_are_permanent():
    assert ai_personas._is_permanent_llm_error(401, "") is True
    assert ai_personas._is_permanent_llm_error(404, "") is True


def test_insufficient_balance_message_names_the_root_cause():
    exc = _http_error(403, '{"code":"INSUFFICIENT_BALANCE"}')
    msg = ai_personas._http_error_message_with_body(exc, '{"code":"INSUFFICIENT_BALANCE"}')
    assert "余额不足" in msg
    assert "重试不会成功" in msg


# --- 2. 快速失败：不重试 --------------------------------------------------
def test_call_chat_does_not_retry_on_permanent_error(monkeypatch):
    calls = []

    def fake_urlopen(req, timeout=None):  # noqa: ARG001
        calls.append(1)
        raise _http_error(403, '{"code":"INSUFFICIENT_BALANCE"}')
    monkeypatch.setattr(ai_personas.request, "urlopen", fake_urlopen)

    cfg = {"api_key": "sk-test", "base_url": "https://x/v1", "model": "m", "timeout": 4}
    with pytest.raises(RuntimeError) as ei:
        ai_personas._call_chat(cfg, "hi", attempts=3)
    assert getattr(ei.value, "permanent", False) is True
    assert len(calls) == 1, "永久错误只应调用一次，不得重试"


# --- 3. classify_intent 遇永久错误立即停（不遍历后续模型、不 sleep）-------
def test_classify_intent_stops_on_permanent_error(monkeypatch):
    slept = []

    def fake_sleep(sec):
        slept.append(sec)

    monkeypatch.setattr(live_leadgen.time, "sleep", fake_sleep)
    monkeypatch.setattr(ai_personas, "model_config_chain", lambda db: [
        {"label": "M1", "api_key": "k", "base_url": "https://x/v1", "model": "m"},
        {"label": "M2", "api_key": "k", "base_url": "https://y/v1", "model": "m"},
    ])

    def fake_call(cfg, prompt, *, attempts=1):  # noqa: ARG001
        err = RuntimeError("AI 模型账户余额不足（INSUFFICIENT_BALANCE）")
        err.permanent = True
        raise err
    monkeypatch.setattr(ai_personas, "_call_chat", fake_call)

    t0 = time.time()
    with pytest.raises(live_leadgen.GenerationError) as ei:
        live_leadgen.classify_intent("fake.db", {"aiRole": "r"}, {"title": "t"},
                                     video_only=True, quick=True)
    assert time.time() - t0 < 1, "永久错误应立即失败"
    assert "余额不足" in str(ei.value)
    assert slept == [], "永久错误不应 sleep 重试"
    assert len(str(ei.value)) < 300


# --- 4. 接口透传 serviceUnavailable 与 reason ----------------------------
def test_warmup_judge_transmits_service_unavailable(monkeypatch):
    from app.api import ipc_bridge
    from app.execution import live_leadgen
    import app.api.desktop_commands as dc

    persona = {"aiRole": "测试人设"}
    cid = dc.publish({"type": "warmup-watch", "accountId": "a",
                      "deadlineMs": int(time.time() * 1000) + 10_000,
                      "persona": persona, "scrolls": 2})
    payload = {"id": cid, "videoId": "123456789", "title": "教程"}

    def boom(*a, **k):
        raise live_leadgen.GenerationError("AI 模型账户余额不足（INSUFFICIENT_BALANCE）")
    monkeypatch.setattr(live_leadgen, "classify_intent", boom)

    dc.next_command()  # 让指令进入 running，claim_warmup_judgment 才放行
    result = ipc_bridge.desktop_warmup_judge(payload)
    assert result["matched"] is None
    assert result["serviceUnavailable"] is True
    assert "余额不足" in result["reason"]
    dc.wait_result(cid, stop_check=lambda: True)
