"""平台上游（熊猫）成本 / 毛利统计 / 余额预警 测试（mock 上游，不连外网）。"""
from __future__ import annotations

import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.admin import auth as admin_auth
from app.platform import service, store, upstream
from app.platform.api import admin_router, router
from app.platform.upstream import UpstreamError


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("PLATFORM_DB", str(tmp_path / "platform.db"))
    monkeypatch.setenv("PLATFORM_FILES_DIR", str(tmp_path / "platform_files"))
    monkeypatch.setenv("PLATFORM_UPSTREAM", "mock")
    store.reset_for_tests()
    upstream._MODELS_CACHE["items"] = []
    upstream._MODELS_CACHE["ts"] = 0.0
    with service._FAIL_LOCK:
        service._FAILS.clear()
    yield tmp_path
    store.reset_for_tests()


@pytest.fixture()
def client(env):
    app = FastAPI()
    app.include_router(router)
    app.include_router(admin_router)
    return TestClient(app)


@pytest.fixture()
def ah():
    return {"X-Admin-Token": admin_auth.issue_token()}


def _user(client: TestClient) -> tuple[dict, dict]:
    code = service.admin_create_codes(1, note="成本测试")[0]["code"]
    machine = "MC-9001-AAAA-BBBB-0001"
    r = client.post("/api/platform/activate", json={"code": code, "name": "测试", "password": "secret123", "machineCode": machine})
    assert r.status_code == 200, r.text
    data = r.json()
    uid = data["user"]["id"]
    service.admin_adjust_balance(uid, 5000, "测试充值")
    return data, {"Authorization": "Bearer " + data["token"], "X-Platform-Machine": machine}


def _run_video(client: TestClient, h: dict) -> dict:
    gen = client.post(
        "/api/platform/generate",
        json={"module": "video", "modelId": "mock-video", "params": {"prompt": "海边日落", "ratio": "16:9"}},
        headers=h,
    )
    assert gen.status_code == 200, gen.text
    wid = gen.json()["works"][0]["id"]
    work = {}
    for _ in range(3):
        r = client.get(f"/api/platform/works/{wid}", headers=h)
        assert r.status_code == 200, r.text
        work = r.json()
        if work["status"] in ("succeeded", "failed"):
            break
    return work


def test_cost_recorded_and_overview_margin(client, ah):
    r = client.put("/api/platform/admin/upstream-account", json={"pointPrice": 10, "lowBalancePoints": 5000}, headers=ah)
    assert r.status_code == 200, r.text
    acc = r.json()
    assert acc["pointPrice"] == 10 and acc["lowBalancePoints"] == 5000
    # mock 上游余额固定 10000 分
    assert acc["balance"]["ok"] is True and acc["balance"]["points"] == 10000
    assert acc["lowBalance"] is False

    data, h = _user(client)
    work = _run_video(client, h)
    assert work["status"] == "succeeded", work
    # mock 任务 chargePoints=1；单价 10 元/100 积分 → 成本 10 分
    with store.read() as conn:
        row = conn.execute("SELECT cost_points, cost_cents FROM works WHERE id=?", (work["id"],)).fetchone()
    assert float(row["cost_points"]) == 1.0 and int(row["cost_cents"]) == 10

    ov = client.get("/api/platform/admin/overview", headers=ah).json()
    assert ov["totalConsumedCents"] == 1500
    assert ov["upstreamCostPoints"] == 1.0
    assert ov["upstreamCostCents"] == 10
    assert ov["grossProfitCents"] == 1490
    assert ov["succeededWorks"] == 1 and ov["costedWorks"] == 1
    assert ov["pointPrice"] == 10

    # 改积分单价 → 历史作品成本自动重算
    r2 = client.put("/api/platform/admin/upstream-account", json={"pointPrice": 20}, headers=ah)
    assert r2.status_code == 200
    ov2 = client.get("/api/platform/admin/overview", headers=ah).json()
    assert ov2["upstreamCostCents"] == 20 and ov2["grossProfitCents"] == 1480

    # 阈值高于余额 → 低余额预警
    r3 = client.put("/api/platform/admin/upstream-account", json={"lowBalancePoints": 20000}, headers=ah)
    assert r3.json()["lowBalance"] is True
    ov3 = client.get("/api/platform/admin/overview", headers=ah).json()
    assert ov3["lowBalance"] is True


def test_unconfigured_price_keeps_cost_zero(client, ah):
    data, h = _user(client)
    work = _run_video(client, h)
    assert work["status"] == "succeeded"
    ov = client.get("/api/platform/admin/overview", headers=ah).json()
    assert ov["pointPrice"] == 0
    assert ov["upstreamCostPoints"] == 1.0
    assert ov["upstreamCostCents"] == 0
    assert ov["grossProfitCents"] == 1500
    assert ov["costedWorks"] == 1


def test_panda_mode_token_flow_and_errors(client, ah, monkeypatch):
    monkeypatch.setattr(upstream, "mode", lambda: "panda")
    # 未配置令牌：不报错，明确提示
    acc = client.get("/api/platform/admin/upstream-account", headers=ah).json()
    assert acc["balance"]["ok"] is False and acc["balance"]["code"] == "no_token"
    assert acc["hasToken"] is False and acc["tokenMasked"] == ""
    assert acc["lowBalance"] is False

    # 令牌太短被拒
    assert client.put("/api/platform/admin/upstream-account", json={"sessionToken": "short"}, headers=ah).status_code == 400

    raw_token = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.SIGNATURE-abcdef123456"
    seen: dict = {}

    def _boom(tok):
        seen["tok"] = tok
        raise UpstreamError("熊猫登录令牌已失效，请重新登录 ggai.quantv.com 后粘贴新的令牌", 401)

    monkeypatch.setattr(upstream, "fetch_balance", _boom)
    r = client.put("/api/platform/admin/upstream-account", json={"sessionToken": "Bearer " + raw_token, "lowBalancePoints": 800}, headers=ah)
    assert r.status_code == 200, r.text
    body = r.json()
    assert seen["tok"] == raw_token  # 去掉 Bearer 前缀后传给上游
    assert body["hasToken"] is True
    assert body["balance"]["ok"] is False and body["balance"]["code"] == "auth"
    assert "失效" in body["balance"]["error"]
    # 令牌脱敏、不回显
    assert body["tokenMasked"] != raw_token and "SIGNATURE" not in body["tokenMasked"]
    assert raw_token not in json.dumps(body, ensure_ascii=False)
    assert raw_token not in json.dumps(client.get("/api/platform/admin/overview", headers=ah).json(), ensure_ascii=False)

    # 换成有效令牌：余额 500 < 阈值 800 → 低余额
    monkeypatch.setattr(upstream, "fetch_balance", lambda tok: 500.0)
    r2 = client.post("/api/platform/admin/upstream-account/refresh", headers=ah)
    assert r2.status_code == 200
    b2 = r2.json()
    assert b2["balance"]["ok"] is True and b2["balance"]["points"] == 500.0
    assert b2["lowBalance"] is True

    # 成功结果走缓存：再次 GET 不再打上游
    calls = {"n": 0}

    def _count(tok):
        calls["n"] += 1
        return 9999.0

    monkeypatch.setattr(upstream, "fetch_balance", _count)
    assert client.get("/api/platform/admin/upstream-account", headers=ah).json()["balance"]["points"] == 500.0
    assert calls["n"] == 0
    # 强制刷新才打上游
    assert client.post("/api/platform/admin/upstream-account/refresh", headers=ah).json()["balance"]["points"] == 9999.0
    assert calls["n"] == 1

    # 清除令牌
    r3 = client.put("/api/platform/admin/upstream-account", json={"clearToken": True}, headers=ah)
    assert r3.json()["hasToken"] is False and r3.json()["balance"]["code"] == "no_token"


def test_upstream_account_requires_admin(client):
    assert client.get("/api/platform/admin/upstream-account").status_code == 401
    assert client.put("/api/platform/admin/upstream-account", json={"pointPrice": 1}).status_code == 401
    assert client.post("/api/platform/admin/upstream-account/refresh").status_code == 401


def test_cost_recalc_on_price_change_and_validation(client, ah):
    assert client.put("/api/platform/admin/upstream-account", json={"pointPrice": "abc"}, headers=ah).status_code == 400
    assert client.put("/api/platform/admin/upstream-account", json={"lowBalancePoints": -5}, headers=ah).status_code == 400
