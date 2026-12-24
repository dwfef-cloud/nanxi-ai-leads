"""平台账户 / 充值 / 按次计费 / 作品隔离 测试（mock 上游，不连外网）。"""
from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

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


_TOKEN_MACHINE: dict[str, str] = {}
_MACHINE_SEQ = [0]


def _next_machine() -> str:
    _MACHINE_SEQ[0] += 1
    h = f"{_MACHINE_SEQ[0]:04X}"
    return f"MC-{h}-A1B2-C3D4-{h}"


def _new_user(client: TestClient, note: str = "t", machine: str | None = None) -> tuple[dict, str]:
    code = service.admin_create_codes(1, note=note)[0]["code"]
    machine = machine or _next_machine()
    r = client.post(
        "/api/platform/activate",
        json={"code": code, "name": "测试用户", "password": "secret123", "machineCode": machine},
    )
    assert r.status_code == 200, r.text
    data = r.json()
    tok = "Bearer " + data["token"]
    _TOKEN_MACHINE[tok] = machine
    return data, tok


def _recharge(user_id: str, amount_cents: int) -> None:
    """直接走运营调整入口给测试账号加余额。"""
    service.admin_adjust_balance(user_id, amount_cents, "测试充值")


def _headers(tok: str) -> dict[str, str]:
    h = {"Authorization": tok}
    machine = _TOKEN_MACHINE.get(tok)
    if machine:
        h["X-Platform-Machine"] = machine
    return h


def _upload(client: TestClient, tok: str, kind: str, name: str, data: bytes) -> dict:
    r = client.post(
        "/api/platform/upload",
        content=data,
        headers={**_headers(tok), "X-File-Kind": kind, "X-File-Name": name, "Content-Type": "application/octet-stream"},
    )
    assert r.status_code == 200, r.text
    return r.json()


def _poll(client: TestClient, tok: str, wid: str, times: int = 2) -> dict:
    work = {}
    for _ in range(times):
        r = client.get(f"/api/platform/works/{wid}", headers=_headers(tok))
        assert r.status_code == 200, r.text
        work = r.json()
    return work


def test_activate_login_and_duplicate(client):
    code = service.admin_create_codes(1, note="客户A")[0]["code"]
    m1 = _next_machine()
    r = client.post("/api/platform/activate", json={"code": code.lower(), "name": "张三", "password": "123456", "machineCode": m1})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["user"]["code"] == code
    assert body["user"]["machineCode"] == m1
    assert body["user"]["balanceCents"] == 0

    # 同一激活码不能再次激活
    r2 = client.post("/api/platform/activate", json={"code": code, "name": "李四", "password": "123456", "machineCode": _next_machine()})
    assert r2.status_code == 409

    # 错误密码
    assert client.post("/api/platform/login", json={"code": code, "password": "bad-pass", "machineCode": m1}).status_code == 401
    # 正确登录（绑定机器）
    r3 = client.post("/api/platform/login", json={"code": code, "password": "123456", "machineCode": m1})
    assert r3.status_code == 200
    tok = "Bearer " + r3.json()["token"]
    _TOKEN_MACHINE[tok] = m1
    me = client.get("/api/platform/me", headers=_headers(tok))
    assert me.status_code == 200 and me.json()["name"] == "张三"

    # 未激活的码登录失败
    unused = service.admin_create_codes(1)[0]["code"]
    assert client.post("/api/platform/login", json={"code": unused, "password": "123456", "machineCode": m1}).status_code == 401
    # 停用的激活码不能激活
    service.admin_disable_code(unused)
    assert client.post("/api/platform/activate", json={"code": unused, "name": "x", "password": "123456", "machineCode": _next_machine()}).status_code == 403


def test_machine_binding_and_device_auto_login(client):
    """机器码 + 激活码双重绑定：一机一码、令牌不能换机、申请解绑后换机重绑、本机免密自动进入。"""
    m1 = "MC-1111-AAAA-BBBB-CCCC"
    m2 = "MC-2222-AAAA-BBBB-CCCC"
    c1 = service.admin_create_codes(1, note="机绑1")[0]["code"]
    c2 = service.admin_create_codes(1, note="机绑2")[0]["code"]

    # 缺机器码不能激活
    r = client.post("/api/platform/activate", json={"code": c1, "name": "甲", "password": "123456"})
    assert r.status_code == 400 and "机器码" in r.json()["detail"]
    # 正常激活绑定 m1（小写也归一化）
    r = client.post("/api/platform/activate", json={"code": c1, "name": "甲", "password": "123456", "machineCode": m1.lower()})
    assert r.status_code == 200, r.text
    data = r.json()
    assert data["user"]["machineCode"] == m1
    uid = data["user"]["id"]
    h1 = {"Authorization": "Bearer " + data["token"], "X-Platform-Machine": m1}
    assert client.get("/api/platform/me", headers=h1).status_code == 200
    # 同一台电脑不能再激活第二个激活码（一机一码）
    r = client.post("/api/platform/activate", json={"code": c2, "name": "乙", "password": "123456", "machineCode": m1})
    assert r.status_code == 409 and "此电脑" in r.json()["detail"]
    # 令牌换到别的电脑不能用（带错机器码 / 不带机器码都拒绝）
    assert client.get("/api/platform/me", headers={"Authorization": "Bearer " + data["token"], "X-Platform-Machine": m2}).status_code == 401
    assert client.get("/api/platform/me", headers={"Authorization": "Bearer " + data["token"]}).status_code == 401
    # 另一台电脑用激活码+密码登录被拒
    r = client.post("/api/platform/login", json={"code": c1, "password": "123456", "machineCode": m2})
    assert r.status_code == 403 and "绑定其他电脑" in r.json()["detail"]
    # 绑定机器可正常登录
    r = client.post("/api/platform/login", json={"code": c1, "password": "123456", "machineCode": m1})
    assert r.status_code == 200
    # 本机免密自动登录（再次打开软件不再显示登录页）
    r = client.post("/api/platform/device-auth", json={"machineCode": m1})
    assert r.status_code == 200, r.text
    dev = r.json()
    assert dev["token"] and dev["user"]["code"] == c1 and dev["user"]["machineCode"] == m1
    assert client.get("/api/platform/me", headers={"Authorization": "Bearer " + dev["token"], "X-Platform-Machine": m1}).status_code == 200
    # 未激活的机器不能免密进入
    assert client.post("/api/platform/device-auth", json={"machineCode": m2}).status_code == 404

    # 运营解绑设备：旧会话失效、本机免密失效；新电脑用激活码+密码登录成功并绑定新机器
    admin_tok = admin_auth.issue_token()
    r = client.post(f"/api/platform/admin/users/{uid}/unbind", headers={"X-Admin-Token": admin_tok})
    assert r.status_code == 200
    assert client.post("/api/platform/device-auth", json={"machineCode": m1}).status_code == 404
    assert client.get("/api/platform/me", headers=h1).status_code == 401
    r = client.post("/api/platform/login", json={"code": c1, "password": "123456", "machineCode": m2})
    assert r.status_code == 200 and r.json()["user"]["machineCode"] == m2
    assert client.post("/api/platform/device-auth", json={"machineCode": m2}).status_code == 200
    assert client.post("/api/platform/device-auth", json={"machineCode": m1}).status_code == 404


def test_login_rate_limit(env):
    store.ensure_db()
    # 用内存限速直接验证：连续 5 次失败后锁定
    for _ in range(5):
        with pytest.raises(service.PlatformError) as ei:
            service.login("HS-NOPE-NOPE-NOPE", "wrongpw")
        assert ei.value.status == 401
    with pytest.raises(service.PlatformError) as ei2:
        service.login("HS-NOPE-NOPE-NOPE", "wrongpw")
    assert ei2.value.status == 429


def test_recharge_order_confirm_and_redeem(client):
    data, tok = _new_user(client)
    uid = data["user"]["id"]
    pkgs = client.get("/api/platform/packages", headers=_headers(tok)).json()
    pkg = [p for p in pkgs if p["id"] == "pkg_300"][0]
    assert pkg["amountCents"] == 30000 and pkg["bonusCents"] == 3000

    order = client.post("/api/platform/recharge/orders", json={"packageId": "pkg_300"}, headers=_headers(tok)).json()
    assert order["status"] == "pending"
    sub = client.post(f"/api/platform/recharge/orders/{order['id']}/submit", json={"memo": "微信转账 尾号1234"}, headers=_headers(tok))
    assert sub.status_code == 200 and sub.json()["status"] == "submitted"

    # 运营确认到账（幂等）
    service.confirm_order(order["id"], admin="admin")
    service.confirm_order(order["id"], admin="admin")
    me = client.get("/api/platform/me", headers=_headers(tok)).json()
    assert me["balanceCents"] == 33000
    assert me["totalRechargeCents"] == 33000

    # 卡密
    rc = service.admin_create_redeem_codes(1, amount_cents=5000, bonus_cents=500, note="活动")[0]["code"]
    r = client.post("/api/platform/recharge/redeem", json={"code": rc}, headers=_headers(tok))
    assert r.status_code == 200, r.text
    assert r.json()["balanceCents"] == 33000 + 5500
    # 卡密不能重复用
    assert client.post("/api/platform/recharge/redeem", json={"code": rc}, headers=_headers(tok)).status_code == 409

    # 账单流水
    led = client.get("/api/platform/ledger", headers=_headers(tok)).json()
    kinds = [x["kind"] for x in led]
    assert kinds.count("recharge") == 1 and kinds.count("redeem") == 1
    assert led[0]["balanceAfterCents"] == 38500


def test_generate_billing_success_and_failure_refund(client):
    data, tok = _new_user(client)
    uid = data["user"]["id"]
    _recharge(uid, 5000)

    # 报价（视频创作 · 视频 = 1500 分）
    q = client.post("/api/platform/quote", json={"module": "video", "modelId": "mock-video", "params": {"prompt": "x", "duration": 8}}, headers=_headers(tok)).json()
    assert q["amountCents"] == 1500 and q["ruleKey"] == "video:video"

    gen = client.post(
        "/api/platform/generate",
        json={"module": "video", "modelId": "mock-video", "params": {"prompt": "海边日落", "ratio": "16:9"}},
        headers=_headers(tok),
    )
    assert gen.status_code == 200, gen.text
    work = gen.json()["works"][0]
    assert work["status"] in ("queued", "running")
    assert work["amountCents"] == 1500
    me = client.get("/api/platform/me", headers=_headers(tok)).json()
    assert me["balanceCents"] == 3500  # 预扣成功

    w1 = _poll(client, tok, work["id"], 1)
    assert w1["status"] == "running"
    w2 = _poll(client, tok, work["id"], 1)
    assert w2["status"] == "succeeded", w2
    assert w2["files"] and w2["files"][0]["pending"] is False
    f = client.get(w2["files"][0]["url"], headers=_headers(tok))
    assert f.status_code == 200 and f.content.startswith(b"mock-media:")
    # 成功后余额保持预扣结果
    assert client.get("/api/platform/me", headers=_headers(tok)).json()["balanceCents"] == 3500

    # 失败：自动退回
    bad = client.post(
        "/api/platform/generate",
        json={"module": "video", "modelId": "mock-video", "params": {"prompt": "__fail__"}},
        headers=_headers(tok),
    ).json()["works"][0]
    assert client.get("/api/platform/me", headers=_headers(tok)).json()["balanceCents"] == 2000
    _poll(client, tok, bad["id"], 1)
    done = _poll(client, tok, bad["id"], 1)
    assert done["status"] == "failed" and "模拟上游生成失败" in done["error"]
    assert client.get("/api/platform/me", headers=_headers(tok)).json()["balanceCents"] == 3500
    led = client.get("/api/platform/ledger", headers=_headers(tok)).json()
    assert [x["kind"] for x in led][:3] == ["refund", "consume", "consume"]


def test_insufficient_balance(client):
    data, tok = _new_user(client)
    r = client.post(
        "/api/platform/generate",
        json={"module": "video", "modelId": "mock-video", "params": {"prompt": "没充值"}},
        headers=_headers(tok),
    )
    assert r.status_code == 402
    assert "余额不足" in r.json()["detail"]


def test_works_and_assets_isolated_between_users(client):
    a, tok_a = _new_user(client, "A")
    b, tok_b = _new_user(client, "B")
    _recharge(a["user"]["id"], 10000)
    _recharge(b["user"]["id"], 10000)

    asset = _upload(client, tok_a, "image", "store.png", b"\x89PNG fake image")
    # 预览素材仅本人可取（头部令牌 / 查询参数令牌均可，供 <img>/<video> 使用）
    assert client.get(asset["previewUrl"], headers=_headers(tok_a)).status_code == 200
    assert client.get(asset["previewUrl"] + "?t=" + tok_a.split(" ", 1)[1] + "&m=" + _TOKEN_MACHINE[tok_a]).status_code == 200
    assert client.get(asset["previewUrl"], headers=_headers(tok_b)).status_code == 404

    gen_a = client.post(
        "/api/platform/generate",
        json={"module": "video", "modelId": "mock-video", "params": {"prompt": "门店图", "images": ["asset:" + asset["id"]]}},
        headers=_headers(tok_a),
    ).json()["works"][0]
    assert gen_a["amountCents"] == 1500
    wa = _poll(client, tok_a, gen_a["id"], 2)
    assert wa["status"] == "succeeded"

    # B 看不到 A 的作品列表 / 详情 / 文件
    assert client.get("/api/platform/works", headers=_headers(tok_b)).json()["total"] == 0
    assert client.get(f"/api/platform/works/{gen_a['id']}", headers=_headers(tok_b)).status_code == 404
    assert client.get(f"/api/platform/works/{gen_a['id']}/file/0", headers=_headers(tok_b)).status_code == 404
    # B 不能引用 A 的素材
    r = client.post(
        "/api/platform/generate",
        json={"module": "video", "modelId": "mock-video", "params": {"prompt": "盗用", "images": ["asset:" + asset["id"]]}},
        headers=_headers(tok_b),
    )
    assert r.status_code == 400 and "无权使用" in r.json()["detail"]
    # 未登录 / 伪造 token
    assert client.get("/api/platform/works").status_code == 401
    assert client.get("/api/platform/works", headers=_headers("Bearer pt_fake")).status_code == 401


def test_avatar_priced_per_minute_and_requires_media(client):
    data, tok = _new_user(client)
    _recharge(data["user"]["id"], 5000)
    # 缺少素材被拒，且不扣费
    r = client.post("/api/platform/generate", json={"module": "avatar", "modelId": "mock-dh", "params": {"duration": 2}}, headers=_headers(tok))
    assert r.status_code == 400
    assert client.get("/api/platform/me", headers=_headers(tok)).json()["balanceCents"] == 5000

    video = _upload(client, tok, "video", "face.mp4", b"fake mp4")
    audio = _upload(client, tok, "audio", "voice.mp3", b"fake mp3")
    q = client.post(
        "/api/platform/quote",
        json={"module": "avatar", "modelId": "mock-dh", "params": {"duration": 2}},
        headers=_headers(tok),
    ).json()
    assert q["amountCents"] == 800 and q["units"] == 2
    gen = client.post(
        "/api/platform/generate",
        json={"module": "avatar", "modelId": "mock-dh", "params": {
            "source_video_url": "asset:" + video["id"], "source_audio_url": "asset:" + audio["id"], "duration": 2,
        }},
        headers=_headers(tok),
    )
    assert gen.status_code == 200, gen.text
    assert gen.json()["works"][0]["amountCents"] == 800
    assert client.get("/api/platform/me", headers=_headers(tok)).json()["balanceCents"] == 4200


def test_bokuan_segments_and_stitch_refund_on_bad_media(client):
    data, tok = _new_user(client)
    _recharge(data["user"]["id"], 10000)
    video = _upload(client, tok, "video", "ref.mp4", b"fake ref video")
    img = _upload(client, tok, "image", "new_face.png", b"fake face")
    gen = client.post(
        "/api/platform/generate",
        json={
            "module": "bokuan", "modelId": "mock-video", "segments": 2,
            "params": {"prompt": "新人物介绍这款产品", "videos": ["asset:" + video["id"]], "images": ["asset:" + img["id"]]},
        },
        headers=_headers(tok),
    )
    assert gen.status_code == 200, gen.text
    works = gen.json()["works"]
    assert len(works) == 2 and works[0]["batchId"] == works[1]["batchId"]
    assert gen.json()["quote"]["amountCents"] == 3600
    assert client.get("/api/platform/me", headers=_headers(tok)).json()["balanceCents"] == 6400

    # 未完成不能拼
    r = client.post("/api/platform/stitch", json={"workIds": [works[0]["id"], works[1]["id"]]}, headers=_headers(tok))
    assert r.status_code == 400

    done_ids = []
    for w in works:
        d = _poll(client, tok, w["id"], 2)
        assert d["status"] == "succeeded"
        done_ids.append(w["id"])

    # 占位文件不是真视频：拼接失败也要退回拼接费，余额不变
    st = client.post("/api/platform/stitch", json={"workIds": done_ids}, headers=_headers(tok))
    assert st.status_code == 200, st.text
    body = st.json()
    if body["status"] == "failed":
        assert client.get("/api/platform/me", headers=_headers(tok)).json()["balanceCents"] == 6400


def _make_mp4(ffmpeg: str, path: Path, color: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    cp = subprocess.run(
        [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", f"color=c={color}:s=160x120:d=0.4",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "10", str(path)],
        capture_output=True, timeout=60,
    )
    assert cp.returncode == 0 and path.is_file(), cp.stderr.decode("utf-8", "ignore")


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="需要 ffmpeg")
def test_stitch_real_segments_with_ffmpeg(client, env):
    data, tok = _new_user(client)
    uid = data["user"]["id"]
    _recharge(uid, 10000)
    ffmpeg = shutil.which("ffmpeg")
    ids = []
    # 直接构造两条已完成的爆款复刻分段（真实 mp4 文件）
    for i, color in enumerate(("red", "blue")):
        wid = f"w_test{i}"
        d = env / "platform_files" / "works" / uid / wid
        _make_mp4(ffmpeg, d / "0.mp4", color)
        with store.tx() as conn:
            conn.execute(
                "INSERT INTO works(id,user_id,module,kind,title,model_id,model_title,params_json,status,files_json,amount_cents,created_at,updated_at)"
                " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (wid, uid, "bokuan", "video", f"段{i+1}", "mock-video", "演示", "{}", "succeeded",
                 '[{"name":"成片1.mp4","file":"0.mp4","size":100,"pending":false}]', 1800, store.now_iso(), store.now_iso()),
            )
        ids.append(wid)
    r = client.post("/api/platform/stitch", json={"workIds": ids}, headers=_headers(tok))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["status"] == "succeeded", body
    assert body["files"][0]["name"] == "拼接成片.mp4"
    out = client.get(body["files"][0]["url"], headers=_headers(tok))
    assert out.status_code == 200 and len(out.content) > 1000
    assert client.get("/api/platform/me", headers=_headers(tok)).json()["balanceCents"] == 10000 - 100


def test_admin_endpoints_require_admin_token(client):
    assert client.get("/api/platform/admin/overview").status_code == 401
    token = admin_auth.issue_token()
    h = {"X-Admin-Token": token}
    ov = client.get("/api/platform/admin/overview", headers=h)
    assert ov.status_code == 200
    codes = client.post("/api/platform/admin/codes", json={"count": 3, "note": "批量"}, headers=h).json()["items"]
    assert len(codes) == 3 and all(c["code"].startswith("HS-") for c in codes)
    rules = client.get("/api/platform/admin/price-rules", headers=h).json()
    assert any(r["key"] == "video:video" and r["priceCents"] == 1500 for r in rules)
    # 新增模型级覆盖价并生效
    r = client.post("/api/platform/admin/price-rules", json={
        "key": "model:mock-video", "label": "演示视频（活动价）", "module": "video", "unit": "条", "priceCents": 999, "sort": 5,
    }, headers=h)
    assert r.status_code == 200
    data, tok = _new_user(client)
    q = client.post("/api/platform/quote", json={"module": "video", "modelId": "mock-video", "params": {"prompt": "hi"}}, headers=_headers(tok)).json()
    assert q["amountCents"] == 999 and q["ruleKey"] == "model:mock-video"
    # Key 列表脱敏
    client.post("/api/platform/admin/upstream-keys", json={"apiKey": "pk-live-1234567890abcdef", "label": "主账号"}, headers=h)
    keys = client.get("/api/platform/admin/upstream-keys", headers=h).json()
    assert keys and "1234567890" not in keys[0]["masked"] and keys[0]["masked"].endswith("cdef")


def test_bridge_server_mounts_platform_routes_and_exempts_guard():
    """bridge_server 已挂载平台路由，且远程访问守卫对 /api/platform、/ui/platform 放行。"""
    src = (Path(__file__).resolve().parents[1] / "bridge_server.py").read_text(encoding="utf-8")
    assert "app.include_router(platform_router)" in src
    assert "app.include_router(platform_admin_router)" in src
    assert 'path.startswith("/api/platform")' in src and 'path.startswith("/ui/platform")' in src
    assert os.path.exists(Path(__file__).resolve().parents[2] / "ui" / "platform")


def test_bridge_app_serves_portal_and_platform_api(client):
    """真实 bridge_server 应用（而非测试用精简 App）上，门户静态页与平台接口均可访问。"""
    import bridge_server
    from fastapi.testclient import TestClient

    c = TestClient(bridge_server.app)
    cfg = c.get("/api/platform/config")
    assert cfg.status_code == 200 and "modules" in cfg.json()
    page = c.get("/ui/platform/index.html")
    assert page.status_code == 200 and "portal.js" in page.text
    adm_page = c.get("/ui/platform/admin.html")
    assert adm_page.status_code == 200 and "admin.js" in adm_page.text
    red = c.get("/platform", follow_redirects=False)
    assert red.status_code == 307 and red.headers.get("location") == "/ui/platform/"
    # 平台接口已挂载（未带令牌 → 401 而不是 404）
    assert c.get("/api/platform/me").status_code == 401
    assert c.get("/api/platform/admin/overview").status_code == 401


def test_activation_code_plans_and_edit(client):
    """激活码支持四档版本（试用/基础/升级/旗舰）并可编辑版本与备注。"""
    token = admin_auth.issue_token()
    h = {"X-Admin-Token": token}
    expected = (("basic", "试用版"), ("standard", "基础版"), ("pro", "升级版"), ("ultimate", "旗舰版"))
    for plan, label in expected:
        items = client.post(
            "/api/platform/admin/codes", json={"count": 1, "plan": plan, "note": "客户" + label}, headers=h
        ).json()["items"]
        assert items[0]["plan"] == plan and items[0]["planLabel"] == label

    codes = client.get("/api/platform/admin/codes", params={"q": "客户"}, headers=h).json()
    row = next(c for c in codes if c["plan"] == "basic")
    assert row["planLabel"] == "试用版"

    r = client.patch(
        f"/api/platform/admin/codes/{row['code']}", json={"plan": "pro", "note": "改为升级版"}, headers=h
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["plan"] == "pro" and body["planLabel"] == "升级版" and body["note"] == "改为升级版"
    after = client.get("/api/platform/admin/codes", params={"q": "改为升级版"}, headers=h).json()
    assert after and after[0]["plan"] == "pro" and after[0]["planLabel"] == "升级版"

    # 兼容中文名直接提交
    cn = client.post("/api/platform/admin/codes", json={"count": 1, "plan": "旗舰版"}, headers=h).json()["items"]
    assert cn[0]["plan"] == "ultimate"

    # 非法版本拒绝
    assert client.post("/api/platform/admin/codes", json={"count": 1, "plan": "vip"}, headers=h).status_code == 400
    assert client.patch(
        f"/api/platform/admin/codes/{row['code']}", json={"plan": "vip"}, headers=h
    ).status_code == 400


def test_activation_codes_batch_update(client):
    """批量编辑激活码：统一改版本/备注；只改备注时保留各自版本；非法参数拒绝。"""
    h = {"X-Admin-Token": admin_auth.issue_token()}
    created = client.post(
        "/api/platform/admin/codes", json={"count": 3, "plan": "basic", "note": "渠道A"}, headers=h
    ).json()["items"]
    codes = [c["code"] for c in created]
    keep = client.post("/api/platform/admin/codes", json={"count": 1, "plan": "pro", "note": "保留"}, headers=h).json()["items"][0]

    # 批量改版本 + 备注；不存在的码自动跳过
    r = client.post(
        "/api/platform/admin/codes/batch",
        json={"action": "update", "codes": codes + ["HS-NOT-EXIST-0001"], "plan": "升级版", "note": "统一升级"},
        headers=h,
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["updated"] == 3 and body["skipped"] == ["HS-NOT-EXIST-0001"]
    assert body["plan"] == "pro" and body["planLabel"] == "升级版"

    listed = client.get("/api/platform/admin/codes", params={"q": "统一升级"}, headers=h).json()
    assert len(listed) == 3
    assert all(c["plan"] == "pro" and c["planLabel"] == "升级版" and c["note"] == "统一升级" for c in listed)

    # 未选中的码不受影响
    after_keep = client.get("/api/platform/admin/codes", params={"q": "保留"}, headers=h).json()
    assert after_keep[0]["plan"] == "pro" and after_keep[0]["note"] == "保留"

    # 只改备注（不传 plan）：各自版本保持不变
    c1 = client.post("/api/platform/admin/codes", json={"count": 1, "plan": "basic", "note": "x"}, headers=h).json()["items"][0]
    c2 = client.post("/api/platform/admin/codes", json={"count": 1, "plan": "ultimate", "note": "x"}, headers=h).json()["items"][0]
    r = client.post(
        "/api/platform/admin/codes/batch",
        json={"action": "update", "codes": [c1["code"], c2["code"]], "note": "只改备注"},
        headers=h,
    )
    assert r.status_code == 200, r.text
    rows = client.get("/api/platform/admin/codes", params={"q": "只改备注"}, headers=h).json()
    by_code = {c["code"]: c for c in rows}
    assert by_code[c1["code"]]["plan"] == "basic" and by_code[c2["code"]]["plan"] == "ultimate"

    # 只改版本（不传 note）：各自备注保持不变
    r = client.post(
        "/api/platform/admin/codes/batch",
        json={"action": "update", "codes": [c1["code"]], "plan": "standard"},
        headers=h,
    )
    assert r.status_code == 200
    row = client.get("/api/platform/admin/codes", params={"q": c1["code"]}, headers=h).json()[0]
    assert row["plan"] == "standard" and row["note"] == "只改备注"

    # 非法参数
    assert client.post("/api/platform/admin/codes/batch", json={"action": "update", "codes": []}, headers=h).status_code == 400
    assert client.post("/api/platform/admin/codes/batch", json={"action": "update", "codes": codes}, headers=h).status_code == 400
    assert client.post("/api/platform/admin/codes/batch", json={"action": "update", "codes": codes, "plan": "vip"}, headers=h).status_code == 400
    assert client.post("/api/platform/admin/codes/batch", json={"action": "bogus", "codes": codes}, headers=h).status_code == 400
    assert client.post("/api/platform/admin/codes/batch", json={"action": "update", "codes": "notalist", "plan": "pro"}, headers=h).status_code == 400
    assert client.post("/api/platform/admin/codes/batch", json={"action": "update", "codes": ["HS-NONE-0000-0000"], "plan": "pro"}, headers=h).status_code == 404


def test_activation_codes_batch_disable(client):
    """批量停用：只停用未使用的码，已激活/已停用的自动跳过。"""
    h = {"X-Admin-Token": admin_auth.issue_token()}
    items = client.post("/api/platform/admin/codes", json={"count": 3, "plan": "standard", "note": "批量停用"}, headers=h).json()["items"]
    codes = [c["code"] for c in items]
    # 激活其中一个，变成 used
    r = client.post(
        "/api/platform/activate",
        json={"code": codes[0], "name": "批量停用用户", "password": "secret123", "machineCode": _next_machine()},
    )
    assert r.status_code == 200, r.text

    r = client.post("/api/platform/admin/codes/batch", json={"action": "disable", "codes": codes}, headers=h)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["disabled"] == 2 and body["skipped"] == 1

    rows = client.get("/api/platform/admin/codes", params={"q": "批量停用"}, headers=h).json()
    st = {c["code"]: c["status"] for c in rows}
    assert st[codes[0]] == "used"
    assert st[codes[1]] == "disabled" and st[codes[2]] == "disabled"

    # 再来一次：全部跳过
    r = client.post("/api/platform/admin/codes/batch", json={"action": "disable", "codes": codes}, headers=h)
    assert r.status_code == 200 and r.json()["disabled"] == 0 and r.json()["skipped"] == 3
    assert client.post("/api/platform/admin/codes/batch", json={"action": "disable", "codes": []}, headers=h).status_code == 400
