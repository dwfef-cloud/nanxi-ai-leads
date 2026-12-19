"""收款码多图上传 / 删除 / 客户门户展示 + 熊猫余额令牌格式校验 测试。"""
from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.admin import auth as admin_auth
from app.platform import service, store, upstream
from app.platform.api import admin_router, router


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("PLATFORM_DB", str(tmp_path / "platform.db"))
    monkeypatch.setenv("PLATFORM_FILES_DIR", str(tmp_path / "platform_files"))
    monkeypatch.setenv("PLATFORM_UPSTREAM", "mock")
    store.reset_for_tests()
    upstream._MODELS_CACHE["items"] = []
    upstream._MODELS_CACHE["ts"] = 0.0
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


PNG = b"\x89PNG\r\n\x1a\n" + b"fake-png-bytes"


def test_multi_qr_upload_list_and_delete(client, ah):
    s0 = client.get("/api/platform/admin/settings", headers=ah).json()
    assert s0["qrs"] == [] and s0["hasQr"] is False

    urls = []
    for i in range(3):
        r = client.post(
            "/api/platform/admin/settings/qr",
            content=PNG + bytes([i]),
            headers={**ah, "Content-Type": "image/png"},
        )
        assert r.status_code == 200, r.text
        body = r.json()
        assert len(body["qrs"]) == i + 1
        urls.append(body["qrs"][-1]["url"])
    ids = [u.split("/qr/")[1].split("?")[0] for u in urls]
    assert len(set(ids)) == 3
    assert urls[0] != urls[1]

    # 每张图都能通过公开地址取到（无需登录），旧接口返回第一张
    for i, u in enumerate(urls):
        r = client.get(u.rsplit("?", 1)[0])
        assert r.status_code == 200, u
        assert r.content == PNG + bytes([i])
    legacy = client.get("/api/platform/recharge/qr")
    assert legacy.status_code == 200 and legacy.content == PNG + b"\x00"

    # 删除中间一张：列表减少，被删的 URL 404，其余仍可访问
    r = client.delete("/api/platform/admin/settings/qr/" + ids[1], headers=ah)
    assert r.status_code == 200, r.text
    body = r.json()
    assert [q["id"] for q in body["qrs"]] == [ids[0], ids[2]]
    assert client.get(urls[1].rsplit("?", 1)[0]).status_code == 404
    assert client.get(urls[0].rsplit("?", 1)[0]).status_code == 200
    assert client.get(urls[2].rsplit("?", 1)[0]).status_code == 200
    assert client.delete("/api/platform/admin/settings/qr/" + ids[1], headers=ah).status_code == 404

    # 公开配置 / 充值信息都带多图列表
    info = service.recharge_info("u-test")
    assert [q["url"] for q in info["qrs"]] == [urls[0], urls[2]]
    assert info["qrUrl"] == urls[0]


def test_qr_upload_limit_and_hidden_in_public_config(client, ah):
    for i in range(service.MAX_PAYMENT_QRS):
        r = client.post("/api/platform/admin/settings/qr", content=PNG, headers={**ah, "Content-Type": "image/png"})
        assert r.status_code == 200, r.text
    r = client.post("/api/platform/admin/settings/qr", content=PNG, headers={**ah, "Content-Type": "image/png"})
    assert r.status_code == 400 and "最多" in r.json()["detail"]
    # 未登录不能改设置
    assert client.post("/api/platform/admin/settings/qr", content=PNG).status_code == 401
    assert client.delete("/api/platform/admin/settings/qr/x").status_code == 401


def test_legacy_single_qr_migrates_to_list(client, ah, env):
    root = store.platform_root()
    root.mkdir(parents=True, exist_ok=True)
    (root / "payment_qr.jpg").write_bytes(b"legacy-qr")
    store.set_setting("payment_qr", "payment_qr.jpg")

    s = client.get("/api/platform/admin/settings", headers=ah).json()
    assert s["hasQr"] is True and len(s["qrs"]) == 1 and s["qrs"][0]["id"] == "legacy"
    assert client.get("/api/platform/recharge/qr").content == b"legacy-qr"
    assert client.get(s["qrs"][0]["url"].rsplit("?", 1)[0]).content == b"legacy-qr"

    # 再传一张：旧图保留
    r = client.post("/api/platform/admin/settings/qr", content=PNG, headers={**ah, "Content-Type": "image/png"})
    assert r.status_code == 200
    assert len(r.json()["qrs"]) == 2
    assert client.get("/api/platform/recharge/qr").content == b"legacy-qr"


def test_balance_rejects_api_key_as_session_token(client, ah, monkeypatch):
    monkeypatch.setattr(upstream, "mode", lambda: "panda")
    # 保存时直接拒绝 API Key（提示需要用网页登录 token）
    api_key = "sk_live_" + "a" * 43
    r = client.put("/api/platform/admin/upstream-account", json={"sessionToken": api_key}, headers=ah)
    assert r.status_code == 400
    assert "API Key" in r.json()["detail"]

    # 库里若已误存 API Key：不再打上游，直接返回 wrong_token 提示
    store.set_setting("panda_session_token", api_key)
    store.set_setting("upstream_balance_cache", "")
    calls = {"n": 0}
    import app.platform.upstream as up

    def _boom(tok):
        calls["n"] += 1
        raise AssertionError("不应拿 API Key 去请求余额接口")

    monkeypatch.setattr(up, "fetch_balance", _boom)
    acc = client.get("/api/platform/admin/upstream-account", headers=ah).json()
    assert calls["n"] == 0
    assert acc["balance"]["ok"] is False and acc["balance"]["code"] == "wrong_token"
    assert "API Key" in acc["balance"]["error"]
    assert acc["hasToken"] is True


def test_qr_title_upload_rename_and_public(client, ah):
    from urllib.parse import quote

    # 上传时可直接带标题（如「微信」）
    r = client.post(
        "/api/platform/admin/settings/qr?title=" + quote("微信"),
        content=PNG,
        headers={**ah, "Content-Type": "image/png"},
    )
    assert r.status_code == 200, r.text
    assert r.json()["qrs"][0]["title"] == "微信"

    # 再传一张不带标题 -> title 为空
    r = client.post("/api/platform/admin/settings/qr", content=PNG, headers={**ah, "Content-Type": "image/png"})
    body = r.json()
    assert len(body["qrs"]) == 2 and body["qrs"][1]["title"] == ""
    qid = body["qrs"][0]["id"]

    # 改标题，客户门户可见
    r = client.patch("/api/platform/admin/settings/qr/" + qid, json={"title": "支付宝"}, headers=ah)
    assert r.status_code == 200, r.text
    assert r.json()["qrs"][0]["title"] == "支付宝"
    info = service.recharge_info("u-test")
    assert info["qrs"][0]["title"] == "支付宝"

    # 超长截断到 20 字；可置空
    r = client.patch("/api/platform/admin/settings/qr/" + qid, json={"title": "字" * 30}, headers=ah)
    assert len(r.json()["qrs"][0]["title"]) == service.MAX_QR_TITLE_LEN
    r = client.patch("/api/platform/admin/settings/qr/" + qid, json={"title": "  "}, headers=ah)
    assert r.json()["qrs"][0]["title"] == ""

    # 不存在的图 / 未登录
    assert client.patch("/api/platform/admin/settings/qr/nope", json={"title": "x"}, headers=ah).status_code == 404
    assert client.patch("/api/platform/admin/settings/qr/" + qid, json={"title": "x"}).status_code == 401
