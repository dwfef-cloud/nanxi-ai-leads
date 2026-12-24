"""平台业务规则：账号（激活码）、余额账本、充值、按次计费、四模块作品与拼接。"""
from __future__ import annotations

import hashlib
import hmac
import json
import mimetypes
import os
import re
import secrets
import shutil
import sqlite3
import subprocess
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx

from app.platform import store, upstream
from app.platform.upstream import UpstreamError


class PlatformError(Exception):
    def __init__(self, status: int, message: str, code: str = "") -> None:
        super().__init__(message)
        self.status = status
        self.message = message
        self.code = code


MODULES = {"video": "视频创作", "store": "探店视频", "avatar": "数字人", "bokuan": "爆款复刻"}
MODULE_ORDER = ("bokuan", "video", "store", "avatar")
PBKDF2_ITERATIONS = 120_000
SESSION_DAYS = int(os.getenv("PLATFORM_SESSION_DAYS", "7") or "7")
MAX_UPLOAD_BYTES = 100 * 1024 * 1024
CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

_ASSET_EXT = {
    "image": {".jpg", ".jpeg", ".png", ".webp", ".gif"},
    "video": {".mp4", ".mov", ".webm", ".m4v"},
    "audio": {".mp3", ".wav", ".m4a", ".aac", ".ogg"},
}
_ASSET_MIME = {"image": "image/", "video": "video/", "audio": "audio/"}

_FAIL_LOCK = threading.RLock()
_FAILS: dict[str, tuple[int, float]] = {}
_MAX_FAILS = 5
_LOCK_SECONDS = 60.0


# ======================================================================
# 基础工具
# ======================================================================
def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="seconds")


def _parse_iso(ts: str) -> float:
    try:
        return datetime.fromisoformat(str(ts)).timestamp()
    except (ValueError, TypeError):
        return 0.0


def _hash_password(password: str, salt_hex: str) -> str:
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt_hex), PBKDF2_ITERATIONS).hex()


def _normalize_code(raw: Any) -> str:
    return str(raw or "").strip().upper().replace(" ", "")


_MACHINE_RE = re.compile(r"^[A-Z0-9][A-Z0-9-]{7,47}$")


def _normalize_machine(raw: Any) -> str:
    """机器码归一化：大写、去空白。桌面壳生成 MC-XXXX-XXXX-XXXX-XXXX，浏览器兜底 WEB-..."""
    return re.sub(r"\s+", "", str(raw or "").upper())


def _valid_machine(machine: str) -> bool:
    return bool(machine and _MACHINE_RE.match(machine))


def _check_login_rate(key: str) -> None:
    now = time.time()
    with _FAIL_LOCK:
        rec = _FAILS.get(key)
        if rec and rec[0] >= _MAX_FAILS and now < rec[1]:
            raise PlatformError(429, f"尝试次数过多，请 {int(rec[1] - now) + 1} 秒后再试")


def _record_login_fail(key: str) -> None:
    now = time.time()
    with _FAIL_LOCK:
        cnt, until = _FAILS.get(key, (0, 0.0))
        if until and now >= until:
            cnt, until = 0, 0.0
        cnt += 1
        if cnt >= _MAX_FAILS:
            until = now + _LOCK_SECONDS
        _FAILS[key] = (cnt, until)


def _clear_login_fail(key: str) -> None:
    with _FAIL_LOCK:
        _FAILS.pop(key, None)


def _upload_asset_dir(user_id: str) -> Path:
    d = store.platform_root() / "assets" / user_id
    d.mkdir(parents=True, exist_ok=True)
    return d


def _works_root() -> Path:
    return store.platform_root() / "works"


def _balance(conn: Any, user_id: str) -> int:
    row = conn.execute(
        "SELECT balance_after_cents FROM ledger WHERE user_id=? ORDER BY id DESC LIMIT 1", (user_id,)
    ).fetchone()
    return int(row[0]) if row is not None else 0


def _append_ledger(conn: Any, user_id: str, kind: str, amount_cents: int, ref: str = "", memo: str = "") -> int:
    bal = _balance(conn, user_id)
    new_bal = bal + int(amount_cents)
    if new_bal < 0:
        raise PlatformError(402, "余额不足，请先充值")
    conn.execute(
        "INSERT INTO ledger(user_id,kind,amount_cents,balance_after_cents,ref,memo,created_at) VALUES(?,?,?,?,?,?,?)",
        (user_id, kind, int(amount_cents), new_bal, ref, memo[:200], store.now_iso()),
    )
    return new_bal


def money(cents: int) -> str:
    return f"¥{int(cents) / 100:.2f}"


def _point_price_per_100() -> float:
    """平台积分成本单价：元 / 100 积分（按运营方 VIP 实付价折算）。未配置返回 0。"""
    try:
        v = float(str(store.get_setting("upstream_point_price", "") or "").strip())
    except (ValueError, TypeError):
        v = 0.0
    return v if v > 0 else 0.0


def _cost_cents_for(points: float, price_per_100: float | None = None) -> int:
    """积分成本 → 分。price 为 元/100 积分；1 元 = 100 分，故成本(分) = 积分 × price。"""
    p = _point_price_per_100() if price_per_100 is None else price_per_100
    if points <= 0 or p <= 0:
        return 0
    return int(round(points * p))


# ======================================================================
# 账号 / 会话
# ======================================================================
def _user_public(row: Any, conn: Any = None) -> dict[str, Any]:
    data = {
        "id": row["id"],
        "code": row["code"],
        "name": row["name"],
        "status": row["status"],
        "machineCode": (row["machine_code"] or "") if "machine_code" in row.keys() else "",
        "createdAt": row["created_at"],
        "lastLoginAt": row["last_login_at"],
    }
    return data


def _new_session(conn: Any, user_id: str) -> str:
    token = "pt_" + secrets.token_urlsafe(32)
    now = _now()
    conn.execute(
        "INSERT INTO sessions(token,user_id,created_at,expires_at) VALUES(?,?,?,?)",
        (token, user_id, _iso(now), _iso(now + timedelta(days=SESSION_DAYS))),
    )
    return token


def activate(code: Any, name: Any, password: Any, machine_code: Any = "") -> dict[str, Any]:
    store.ensure_db()
    c = _normalize_code(code)
    pw = str(password or "")
    nm = str(name or "").strip()
    machine = _normalize_machine(machine_code)
    if len(c) < 6:
        raise PlatformError(400, "请输入正确的激活码")
    if len(pw) < 6 or len(pw) > 64:
        raise PlatformError(400, "密码长度需为 6~64 位")
    if len(nm) > 24:
        raise PlatformError(400, "昵称最多 24 个字")
    if not _valid_machine(machine):
        raise PlatformError(400, "未获取到有效的本机机器码，请在桌面软件内激活")
    if not nm:
        nm = "用户" + c[-4:]
    with store.tx() as conn:
        ac = conn.execute("SELECT * FROM activation_codes WHERE code=?", (c,)).fetchone()
        if ac is None:
            raise PlatformError(404, "激活码不存在，请核对后重试")
        if ac["status"] == "disabled":
            raise PlatformError(403, "该激活码已停用，请联系平台运营")
        if ac["status"] == "used" or conn.execute("SELECT 1 FROM users WHERE code=?", (c,)).fetchone():
            raise PlatformError(409, "该激活码已激活过账号，请直接登录（忘记密码请联系平台运营）")
        # 一台电脑只能绑定一个激活码：机器码在所有账号中唯一
        if conn.execute("SELECT 1 FROM users WHERE machine_code=? AND machine_code<>''", (machine,)).fetchone():
            raise PlatformError(409, "此电脑已绑定其他激活码，一台电脑只能激活一个账号")
        uid = "u_" + secrets.token_hex(8)
        salt = secrets.token_hex(16)
        now = store.now_iso()
        try:
            conn.execute(
                "INSERT INTO users(id,code,name,salt,password_hash,status,machine_code,created_at,last_login_at) VALUES(?,?,?,?,?,?,?,?,?)",
                (uid, c, nm, salt, _hash_password(pw, salt), "active", machine, now, now),
            )
        except sqlite3.IntegrityError:
            raise PlatformError(409, "此电脑或激活码已绑定，请勿重复激活") from None
        conn.execute("UPDATE activation_codes SET status='used', used_by=?, used_at=? WHERE code=?", (uid, now, c))
        token = _new_session(conn, uid)
        row = conn.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
        return {"token": token, "user": _profile(conn, row)}


def login(code: Any, password: Any, machine_code: Any = "") -> dict[str, Any]:
    store.ensure_db()
    c = _normalize_code(code)
    pw = str(password or "")
    if not c or not pw:
        raise PlatformError(400, "请输入激活码和密码")
    _check_login_rate(c)
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM users WHERE code=?", (c,)).fetchone()
        ok = False
        if row is not None:
            ok = hmac.compare_digest(str(row["password_hash"]), _hash_password(pw, str(row["salt"])))
        if row is None or not ok:
            _record_login_fail(c)
            raise PlatformError(401, "激活码或密码不正确")
        if row["status"] != "active":
            raise PlatformError(403, "账号已停用，请联系平台运营")
        machine = _normalize_machine(machine_code)
        if not _valid_machine(machine):
            raise PlatformError(400, "未获取到有效的本机机器码，请在桌面软件内登录")
        bound = _normalize_machine(row["machine_code"])
        if bound:
            if not hmac.compare_digest(bound, machine):
                raise PlatformError(403, "该激活码已绑定其他电脑，无法在本机登录；如需换机请联系平台运营解绑")
        else:
            clash = conn.execute(
                "SELECT 1 FROM users WHERE machine_code=? AND machine_code<>'' AND id<>?", (machine, row["id"])
            ).fetchone()
            if clash:
                raise PlatformError(409, "此电脑已绑定其他激活码，一台电脑只能激活一个账号")
            try:
                conn.execute("UPDATE users SET machine_code=? WHERE id=?", (machine, row["id"]))
            except sqlite3.IntegrityError:
                raise PlatformError(409, "此电脑已绑定其他激活码，一台电脑只能激活一个账号") from None
        _clear_login_fail(c)
        now = store.now_iso()
        conn.execute("UPDATE users SET last_login_at=? WHERE id=?", (now, row["id"]))
        token = _new_session(conn, row["id"])
        row = conn.execute("SELECT * FROM users WHERE id=?", (row["id"],)).fetchone()
        return {"token": token, "user": _profile(conn, row)}


def device_login(machine_code: Any) -> dict[str, Any]:
    """机器码免密进入：已在本机激活过的电脑再次打开软件时自动登录，不再弹登录页。"""
    store.ensure_db()
    machine = _normalize_machine(machine_code)
    if not _valid_machine(machine):
        raise PlatformError(400, "未获取到有效的本机机器码")
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM users WHERE machine_code=? LIMIT 1", (machine,)).fetchone()
        if row is None:
            raise PlatformError(404, "本机尚未激活，请输入激活码激活")
        if row["status"] != "active":
            raise PlatformError(403, "账号已停用，请联系平台运营")
        now = store.now_iso()
        conn.execute("UPDATE users SET last_login_at=? WHERE id=?", (now, row["id"]))
        token = _new_session(conn, row["id"])
        row = conn.execute("SELECT * FROM users WHERE id=?", (row["id"],)).fetchone()
        return {"token": token, "user": _profile(conn, row)}


def logout(token: str) -> None:
    if not token:
        return
    store.ensure_db()
    with store.tx() as conn:
        conn.execute("DELETE FROM sessions WHERE token=?", (token,))


def user_by_token(token: str | None, machine_code: Any = None) -> dict[str, Any] | None:
    """令牌换用户。

    machine_code 传入 None 表示只校验令牌（API 内部二次取用户，外层守卫已校验过机器码）；
    传入字符串（含空串）时同时校验机器码：已绑定机器的账号必须从绑定机器访问。
    """
    if not token:
        return None
    store.ensure_db()
    with store.read() as conn:
        row = conn.execute(
            "SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?", (token,)
        ).fetchone()
    if row is None:
        return None
    if str(row["status"]) != "active":
        return None
    bound = _normalize_machine(row["machine_code"]) if "machine_code" in row.keys() else ""
    if bound and machine_code is not None:
        given = _normalize_machine(machine_code)
        if not given or not hmac.compare_digest(bound, given):
            return None
    return _user_public(row)


def _profile(conn: Any, row: Any) -> dict[str, Any]:
    data = _user_public(row)
    data["balanceCents"] = _balance(conn, row["id"])
    stats = conn.execute(
        "SELECT COALESCE(SUM(CASE WHEN kind IN ('recharge','bonus','redeem') THEN amount_cents ELSE 0 END),0) AS recharged,"
        " COALESCE(SUM(CASE WHEN kind IN ('consume','refund') THEN -amount_cents ELSE 0 END),0) AS consumed"
        " FROM ledger WHERE user_id=?",
        (row["id"],),
    ).fetchone()
    data["totalRechargeCents"] = int(stats["recharged"] or 0)
    data["totalConsumedCents"] = int(stats["consumed"] or 0)
    wc = conn.execute("SELECT COUNT(*) FROM works WHERE user_id=?", (row["id"],)).fetchone()[0]
    data["worksCount"] = int(wc or 0)
    return data


def me(user_id: str) -> dict[str, Any]:
    store.ensure_db()
    with store.read() as conn:
        row = conn.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
        if row is None:
            raise PlatformError(404, "账号不存在")
        return _profile(conn, row)


# ======================================================================
# 充值 / 账本
# ======================================================================
def list_packages(include_disabled: bool = False) -> list[dict[str, Any]]:
    store.ensure_db()
    with store.read() as conn:
        sql = "SELECT * FROM recharge_packages" + ("" if include_disabled else " WHERE enabled=1") + " ORDER BY sort ASC, amount_cents ASC"
        rows = conn.execute(sql).fetchall()
    return [
        {"id": r["id"], "title": r["title"], "amountCents": r["amount_cents"], "bonusCents": r["bonus_cents"],
         "enabled": bool(r["enabled"]), "sort": r["sort"]}
        for r in rows
    ]


def _order_public(r: Any) -> dict[str, Any]:
    return {
        "id": r["id"], "packageId": r["package_id"], "title": r["title"],
        "amountCents": r["amount_cents"], "bonusCents": r["bonus_cents"], "totalCents": r["amount_cents"] + r["bonus_cents"],
        "status": r["status"], "memo": r["memo"], "paidAt": r["paid_at"], "paidBy": r["paid_by"], "createdAt": r["created_at"],
    }


def create_order(user_id: str, package_id: Any) -> dict[str, Any]:
    store.ensure_db()
    pid = str(package_id or "").strip()
    with store.tx() as conn:
        pkg = conn.execute("SELECT * FROM recharge_packages WHERE id=? AND enabled=1", (pid,)).fetchone()
        if pkg is None:
            raise PlatformError(404, "充值套餐不存在或已下架")
        oid = "ro_" + secrets.token_hex(8)
        conn.execute(
            "INSERT INTO recharge_orders(id,user_id,package_id,title,amount_cents,bonus_cents,status,method,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (oid, user_id, pkg["id"], pkg["title"], pkg["amount_cents"], pkg["bonus_cents"], "pending", "manual", store.now_iso()),
        )
        row = conn.execute("SELECT * FROM recharge_orders WHERE id=?", (oid,)).fetchone()
        return _order_public(row)


def list_orders(user_id: str, limit: int = 20) -> list[dict[str, Any]]:
    store.ensure_db()
    with store.read() as conn:
        rows = conn.execute(
            "SELECT * FROM recharge_orders WHERE user_id=? ORDER BY created_at DESC LIMIT ?", (user_id, max(1, min(limit, 100)))
        ).fetchall()
    return [_order_public(r) for r in rows]


def submit_order(user_id: str, order_id: str, memo: Any) -> dict[str, Any]:
    store.ensure_db()
    note = str(memo or "").strip()
    if len(note) > 200:
        raise PlatformError(400, "备注最多 200 字")
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM recharge_orders WHERE id=? AND user_id=?", (order_id, user_id)).fetchone()
        if row is None:
            raise PlatformError(404, "订单不存在")
        if row["status"] == "paid":
            return _order_public(row)
        if row["status"] == "cancelled":
            raise PlatformError(400, "订单已取消，请重新下单")
        conn.execute("UPDATE recharge_orders SET status='submitted', memo=? WHERE id=?", (note, order_id))
        return _order_public(conn.execute("SELECT * FROM recharge_orders WHERE id=?", (order_id,)).fetchone())


def cancel_order(user_id: str, order_id: str) -> dict[str, Any]:
    store.ensure_db()
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM recharge_orders WHERE id=? AND user_id=?", (order_id, user_id)).fetchone()
        if row is None:
            raise PlatformError(404, "订单不存在")
        if row["status"] == "paid":
            raise PlatformError(400, "订单已到账，不能取消")
        conn.execute("UPDATE recharge_orders SET status='cancelled' WHERE id=?", (order_id,))
        return _order_public(conn.execute("SELECT * FROM recharge_orders WHERE id=?", (order_id,)).fetchone())


def confirm_order(order_id: str, admin: str = "admin") -> dict[str, Any]:
    """运营确认到账：入账（套餐金额 + 赠送）。幂等。"""
    store.ensure_db()
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM recharge_orders WHERE id=?", (order_id,)).fetchone()
        if row is None:
            raise PlatformError(404, "订单不存在")
        if row["status"] == "paid":
            return _order_public(row)
        if row["status"] == "cancelled":
            raise PlatformError(400, "订单已取消，不能确认到账")
        total = int(row["amount_cents"]) + int(row["bonus_cents"])
        memo = f"充值 {money(row['amount_cents'])}" + (f"（含赠送 {money(row['bonus_cents'])}）" if row["bonus_cents"] else "") + f" 订单 {order_id}"
        _append_ledger(conn, row["user_id"], "recharge", total, ref=order_id, memo=memo)
        conn.execute("UPDATE recharge_orders SET status='paid', paid_at=?, paid_by=? WHERE id=?", (store.now_iso(), admin, order_id))
        return _order_public(conn.execute("SELECT * FROM recharge_orders WHERE id=?", (order_id,)).fetchone())


def reject_order(order_id: str, admin: str = "admin") -> dict[str, Any]:
    store.ensure_db()
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM recharge_orders WHERE id=?", (order_id,)).fetchone()
        if row is None:
            raise PlatformError(404, "订单不存在")
        if row["status"] == "paid":
            raise PlatformError(400, "订单已到账，不能退回待确认")
        conn.execute("UPDATE recharge_orders SET status='pending', memo='' WHERE id=?", (order_id,))
        return _order_public(conn.execute("SELECT * FROM recharge_orders WHERE id=?", (order_id,)).fetchone())


def redeem(user_id: str, code: Any) -> dict[str, Any]:
    store.ensure_db()
    c = _normalize_code(code)
    if not c:
        raise PlatformError(400, "请输入充值卡密")
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM redeem_codes WHERE code=?", (c,)).fetchone()
        if row is None:
            raise PlatformError(404, "卡密不存在")
        if row["status"] != "unused":
            raise PlatformError(409, "卡密已被使用或已作废")
        total = int(row["amount_cents"]) + int(row["bonus_cents"])
        memo = f"卡密充值 {money(total)}" + ("（卡密 " + c[:3] + "…" + c[-3:] + "）")
        new_bal = _append_ledger(conn, user_id, "redeem", total, ref=c, memo=memo)
        conn.execute("UPDATE redeem_codes SET status='used', used_by=?, used_at=? WHERE code=?", (user_id, store.now_iso(), c))
        return {"balanceCents": new_bal, "amountCents": total}


def ledger(user_id: str, limit: int = 50, before_id: int | None = None) -> list[dict[str, Any]]:
    store.ensure_db()
    limit = max(1, min(int(limit or 50), 200))
    with store.read() as conn:
        if before_id:
            rows = conn.execute(
                "SELECT * FROM ledger WHERE user_id=? AND id<? ORDER BY id DESC LIMIT ?", (user_id, int(before_id), limit)
            ).fetchall()
        else:
            rows = conn.execute("SELECT * FROM ledger WHERE user_id=? ORDER BY id DESC LIMIT ?", (user_id, limit)).fetchall()
    return [
        {"id": r["id"], "kind": r["kind"], "amountCents": r["amount_cents"], "balanceAfterCents": r["balance_after_cents"],
         "ref": r["ref"], "memo": r["memo"], "createdAt": r["created_at"]}
        for r in rows
    ]


# ======================================================================
# 模型目录 / 定价
# ======================================================================
def _schema_keys_unique(schema: list[dict[str, Any]]) -> bool:
    """首尾帧类模型把两个不同语义字段都叫 images（真实上游数据），表单无法区分，暂不开放。"""
    seen: set[str] = set()
    for p in schema:
        k = p.get("key")
        if not k or k in seen:
            return False
        seen.add(k)
    return True


def model_supported(module: str, model: dict[str, Any]) -> bool:
    schema = model.get("schema") or []
    keys = {p.get("key") for p in schema}
    types = {p.get("type") for p in schema}
    if "voiceClone" in types:
        return False
    if not _schema_keys_unique(schema):
        return False
    if module == "video":
        # 数字人专用模型（需要形象视频 + 音频）只归「数字人」模块，不混进通用视频创作
        if "source_video_url" in keys or "source_audio_url" in keys:
            return False
        # 视频创作同时收「生视频」和「生成图片」两类模型：图片模型产出图片作品（kind 由 kind_for 判定为 image）；
        # 必须有 prompt 字段，视频增强/去字幕/画质增强/去背景这类无 prompt 的工具模型不进列表
        if "prompt" not in keys or "prompt" not in types:
            return False
        return model.get("type") in ("image", "video")
    if module == "store":
        # 探店靠「门店信息+口播文案」拼成 prompt，模型必须带 prompt 字段才能提交
        return model.get("type") == "video" and "referenceImages" in types and "prompt" in types and "prompt" in keys
    if module == "avatar":
        return model.get("type") == "video" and "source_video_url" in keys and "source_audio_url" in keys
    if module == "bokuan":
        return (model.get("type") == "video" and "referenceVideo" in types
                and "referenceImages" in types and "prompt" in keys)
    return False


def kind_for(module: str, model: dict[str, Any]) -> str:
    if module == "video":
        return "image" if model.get("type") == "image" else "video"
    return "video"


_PUBLIC_PARAM_KEYS = ("key", "type", "label", "placeholder", "options", "multiple", "maxSize", "description")


def public_model(model: dict[str, Any]) -> dict[str, Any]:
    schema = []
    for p in model.get("schema") or []:
        item = {k: p.get(k) for k in _PUBLIC_PARAM_KEYS if p.get(k) is not None}
        if p.get("type") == "select":
            item["options"] = [{"label": o.get("label", str(o.get("value"))), "value": o.get("value")} for o in (p.get("options") or [])]
        elif p.get("type") == "prompt":
            item.pop("options", None)
        schema.append(item)
    return {
        "id": model["id"], "title": model["title"], "type": model["type"],
        "description": model.get("description", ""), "icon": model.get("icon", ""),
        "priceUnit": model.get("priceUnit", ""), "schema": schema,
    }


def models_for_module(module: str) -> list[dict[str, Any]]:
    if module not in MODULES:
        raise PlatformError(400, "未知模块")
    try:
        items = upstream.get_models()
    except UpstreamError as exc:
        raise PlatformError(503 if exc.status in (0, 502, 503) else 502, exc.message or "模型服务暂不可用") from exc
    out = [public_model(m) for m in items if model_supported(module, m)]
    if module == "video":
        # 生视频模型排在前、生成图片模型排在后（稳定排序，组内保持上游顺序）
        out.sort(key=lambda m: 0 if m.get("type") == "video" else 1)
    return out


def _apply_select_defaults(model: dict[str, Any], params: dict[str, Any]) -> dict[str, Any]:
    out = dict(params or {})
    for p in model.get("schema") or []:
        if p.get("type") == "select" and p.get("key") not in out:
            opts = p.get("options") or []
            if opts:
                out[p["key"]] = opts[0].get("value")
    return out


def _rule_row(conn: Any, module: str, kind: str, model_id: str) -> Any:
    candidates = ([f"model:{model_id}"] if model_id else []) + [f"{module}:{kind}"]
    for key in candidates:
        row = conn.execute("SELECT * FROM price_rules WHERE key=? AND enabled=1", (key,)).fetchone()
        if row is not None:
            return row
    raise PlatformError(400, "该功能暂未配置价格，请联系平台运营")


def _quote_row(rule: Any, clean_params: dict[str, Any], segments: int = 1) -> dict[str, Any]:
    unit_field = str(rule["unit_field"] or "").strip()
    units = 1.0
    if unit_field:
        raw = clean_params.get(unit_field)
        try:
            units = float(raw)
        except (TypeError, ValueError):
            units = 1.0
        if units <= 0:
            units = 1.0
        units = min(units, 600.0)
    price = int(rule["price_cents"])
    per_work = max(1, int(round(price * units)))
    seg = max(1, int(segments or 1))
    return {
        "ruleKey": rule["key"],
        "label": rule["label"],
        "unit": rule["unit"],
        "unitPriceCents": price,
        "units": units,
        "perWorkCents": per_work,
        "segments": seg,
        "amountCents": per_work * seg,
    }


def quote(module: str, model_id: str, params: dict[str, Any], segments: int = 1) -> dict[str, Any]:
    store.ensure_db()
    if module not in MODULES:
        raise PlatformError(400, "未知模块")
    try:
        model = upstream.find_model(str(model_id or ""))
    except UpstreamError as exc:
        raise PlatformError(404 if exc.status == 404 else 503, exc.message) from exc
    if not model_supported(module, model):
        raise PlatformError(400, "所选模型不支持当前功能")
    kind = kind_for(module, model)
    merged = _apply_select_defaults(model, params if isinstance(params, dict) else {})
    with store.read() as conn:
        rule = _rule_row(conn, module, kind, model["id"])
    return _quote_row(rule, merged, segments if module == "bokuan" else 1)


# ======================================================================
# 素材上传
# ======================================================================
def save_upload(user_id: str, kind: str, filename: str, content_type: str, data: bytes) -> dict[str, Any]:
    store.ensure_db()
    if kind not in _ASSET_EXT:
        raise PlatformError(400, "素材类型仅支持 image / video / audio")
    if not data:
        raise PlatformError(400, "文件内容为空")
    if len(data) > MAX_UPLOAD_BYTES:
        raise PlatformError(413, "文件过大：单个文件不能超过 100MB")
    name = os.path.basename(str(filename or "file").replace("\\", "/"))[:120] or "file"
    ext = os.path.splitext(name)[1].lower()
    if ext not in _ASSET_EXT[kind]:
        raise PlatformError(400, f"不支持的{ {'image':'图片','video':'视频','audio':'音频'}[kind] }格式：{ext or '未知'}")
    mime = content_type or mimetypes.guess_type(name)[0] or "application/octet-stream"
    if not mime.startswith(_ASSET_MIME[kind]) and mime != "application/octet-stream":
        mime = mimetypes.guess_type(name)[0] or mime
    aid = "as_" + secrets.token_hex(8)
    folder = _upload_asset_dir(user_id)
    local = folder / (aid + ext)
    local.write_bytes(data)
    try:
        upstream_url = upstream.upload_media(data, name, mime)
    except UpstreamError as exc:
        try:
            local.unlink()
        except OSError:
            pass
        raise PlatformError(502, exc.message or "素材上传到生成服务失败，请稍后重试") from exc
    store.ensure_db()
    with store.tx() as conn:
        conn.execute(
            "INSERT INTO assets(id,user_id,kind,name,mime,size,local_path,upstream_url,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (aid, user_id, kind, name, mime, len(data), str(local), upstream_url, store.now_iso()),
        )
    return {"id": aid, "kind": kind, "name": name, "size": len(data), "mime": mime, "previewUrl": f"/api/platform/assets/{aid}"}


def asset_file(user_id: str, asset_id: str) -> tuple[Path, str]:
    store.ensure_db()
    with store.read() as conn:
        row = conn.execute("SELECT * FROM assets WHERE id=?", (asset_id,)).fetchone()
    if row is None or row["user_id"] != user_id:
        raise PlatformError(404, "素材不存在")
    p = Path(row["local_path"])
    if not p.is_file():
        raise PlatformError(404, "素材文件已不存在")
    return p, str(row["mime"] or "application/octet-stream")


# ======================================================================
# 参数校验（隔离核心：只能引用自己的素材）
# ======================================================================
def _kind_of_param(t: str) -> str:
    return {"referenceImages": "image", "referenceVideo": "video", "referenceAudio": "audio"}.get(t, "")


def _validate_params(conn: Any, user_id: str, model: dict[str, Any], params: Any, module: str) -> tuple[dict[str, Any], dict[str, Any]]:
    if not isinstance(params, dict):
        raise PlatformError(400, "参数格式不正确")
    merged = _apply_select_defaults(model, params)
    schema = model.get("schema") or []
    by_key = {p.get("key"): p for p in schema}
    clean: dict[str, Any] = {}
    resolved: dict[str, Any] = {}
    for k, v in merged.items():
        p = by_key.get(k)
        if p is None:
            raise PlatformError(400, f"该模型不支持参数：{k}")
        t = p.get("type")
        label = p.get("label") or k
        if t == "prompt":
            if v is None:
                v = ""
            if not isinstance(v, str):
                raise PlatformError(400, f"{label} 必须是文字")
            s = v.strip()
            if len(s) > 4000:
                raise PlatformError(400, f"{label} 最多 4000 字")
            clean[k] = s
            resolved[k] = s
        elif t == "select":
            opts = p.get("options") or []
            chosen = None
            for o in opts:
                if str(o.get("value")) == str(v):
                    chosen = o.get("value")
                    break
            if chosen is None:
                raise PlatformError(400, f"{label} 的取值不合法")
            clean[k] = chosen
            resolved[k] = chosen
        elif t in ("referenceImages", "referenceVideo", "referenceAudio"):
            want = _kind_of_param(str(t))
            multiple = p.get("multiple") is not False
            raw_items = v if isinstance(v, list) else [v]
            items = [x for x in raw_items if x not in (None, "")]
            if not items:
                continue
            if not multiple and len(items) > 1:
                raise PlatformError(400, f"{label} 只能上传 1 个")
            max_size = int(p.get("maxSize") or 0)
            if max_size and len(items) > max_size:
                raise PlatformError(400, f"{label} 最多上传 {max_size} 个")
            c_list: list[str] = []
            u_list: list[str] = []
            for it in items:
                if not isinstance(it, str) or not it.startswith("asset:"):
                    raise PlatformError(400, f"{label} 素材请先通过平台上传")
                aid = it[6:]
                arow = conn.execute("SELECT * FROM assets WHERE id=?", (aid,)).fetchone()
                if arow is None or arow["user_id"] != user_id:
                    raise PlatformError(400, f"{label} 素材不存在或无权使用，请重新上传")
                if arow["kind"] != want:
                    raise PlatformError(400, f"{label} 素材类型不符")
                if not arow["upstream_url"]:
                    raise PlatformError(400, f"{label} 素材尚未就绪，请重新上传")
                c_list.append("asset:" + aid)
                u_list.append(str(arow["upstream_url"]))
            clean[k] = c_list if multiple else c_list[0]
            resolved[k] = u_list if multiple else u_list[0]
        elif t == "custom":
            s = str(v if v is not None else "").strip()
            if len(s) > 200:
                raise PlatformError(400, f"{label} 最多 200 字")
            clean[k] = s
            resolved[k] = s
        elif t == "voiceClone":
            raise PlatformError(400, "该模型需要音色克隆配置，暂不支持自助使用，请换用其他模型")
        else:
            if isinstance(v, (str, int, float, bool)):
                clean[k] = v
                resolved[k] = v
            else:
                raise PlatformError(400, f"{label} 参数格式不支持")
    _check_required(module, model, resolved)
    return clean, resolved


def _check_required(module: str, model: dict[str, Any], resolved: dict[str, Any]) -> None:
    prompt = str(resolved.get("prompt") or resolved.get("text") or "").strip()
    if module == "avatar":
        if not resolved.get("source_video_url"):
            raise PlatformError(400, "请上传数字人形象视频")
        if not resolved.get("source_audio_url"):
            raise PlatformError(400, "请上传口播音频")
        return
    if module == "bokuan":
        if not resolved.get("videos"):
            raise PlatformError(400, "请上传参考视频（要复刻的爆款视频）")
        if not prompt:
            raise PlatformError(400, "请填写口播文案 / 复刻要求")
        return
    if module == "store":
        if not resolved.get("images"):
            raise PlatformError(400, "请上传门店 / 菜品参考图")
        if not prompt:
            raise PlatformError(400, "请填写探店口播文案")
        return
    has_media = any(resolved.get(k) for k in ("images", "image_url", "image_urls", "videos", "video_url"))
    if not prompt and not has_media:
        raise PlatformError(400, "请填写画面描述或上传参考素材")


def _resolve_for_submit(conn: Any, user_id: str, model: dict[str, Any], clean_params: dict[str, Any], module: str) -> dict[str, Any]:
    _, resolved = _validate_params(conn, user_id, model, clean_params, module)
    return resolved


# ======================================================================
# 计费：预扣 / 结算 / 退回
# ======================================================================
def _hold(conn: Any, user_id: str, module: str, action: str, rule: Any, q: dict[str, Any], work_id: str) -> str:
    usage_id = "us_" + secrets.token_hex(8)
    labels = {"consume": ""}
    _ = labels
    amount = int(q["perWorkCents"])
    conn.execute(
        "INSERT INTO usage_records(id,user_id,module,action,rule_key,label,units,unit_price_cents,amount_cents,status,work_id,created_at)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        (usage_id, user_id, module, action, rule["key"], rule["label"], q["units"], q["unitPriceCents"], amount, "held", work_id, store.now_iso()),
    )
    _append_ledger(conn, user_id, "consume", -amount, ref=usage_id, memo=f"{rule['label']} × {q['units']:g}{rule['unit']}")
    return usage_id


def _settle_usage(conn: Any, usage_id: str) -> None:
    if usage_id:
        conn.execute("UPDATE usage_records SET status='settled', settled_at=? WHERE id=? AND status='held'", (store.now_iso(), usage_id))


def _refund_usage(conn: Any, usage_id: str, memo: str) -> bool:
    if not usage_id:
        return False
    row = conn.execute("SELECT * FROM usage_records WHERE id=?", (usage_id,)).fetchone()
    if row is None or row["status"] != "held":
        return False
    conn.execute("UPDATE usage_records SET status='refunded', settled_at=? WHERE id=?", (store.now_iso(), usage_id))
    _append_ledger(conn, row["user_id"], "refund", int(row["amount_cents"]), ref=usage_id, memo=memo[:200])
    return True


# ======================================================================
# AI 辅助能力（超级编导 / 探店AI分析 / 生成脚本 / 爆款文案 / 标题标签关键词 / 云端配音）
# 全部经平台上游 Key 池调用上游平台 /models-api，按平台价目表（ai:*）预扣，失败自动退回。
# ======================================================================
PANDA_TTS_MODEL_ID = "cmp6k3hqn0000f215msp92ry5"
_AI_TASK_LOCK = threading.RLock()
_AI_TASKS: dict[str, dict[str, Any]] = {}
_AI_VOICES_CACHE: dict[str, Any] = {"ts": 0.0, "data": None}
_AI_VOICES_TTL = 600.0
_AI_KEYWORDS_DEFAULT = ["重点词/成语词", "描述词", "行动词", "情感词"]


def _ai_rule(conn: Any, rule_key: str) -> Any:
    row = conn.execute("SELECT * FROM price_rules WHERE key=? AND enabled=1", (rule_key,)).fetchone()
    if row is None:
        raise PlatformError(400, "平台未配置该 AI 功能的计费规则，请联系运营")
    return row


def _ai_hold(user_id: str, rule_key: str) -> tuple[str, int]:
    """校验余额并预扣一次 AI 调用费用，返回 (usage_id, 扣费分)。"""
    store.ensure_db()
    with store.tx() as conn:
        rule = _ai_rule(conn, rule_key)
        price = int(rule["price_cents"] or 0)
        if price <= 0:
            raise PlatformError(400, "该 AI 功能的计费规则价格无效，请联系运营")
        bal = _balance(conn, user_id)
        if bal < price:
            raise PlatformError(402, f"余额不足：本次需 {money(price)}，当前余额 {money(bal)}，请先到「账户充值」充值")
        usage_id = "us_" + secrets.token_hex(8)
        conn.execute(
            "INSERT INTO usage_records(id,user_id,module,action,rule_key,label,units,unit_price_cents,amount_cents,status,work_id,created_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (usage_id, user_id, "ai", "ai", rule_key, rule["label"], 1.0, price, price, "held", "", store.now_iso()),
        )
        _append_ledger(conn, user_id, "consume", -price, ref=usage_id, memo=f"{rule['label']} × 1{rule['unit']}")
    return usage_id, price


def _ai_refund(usage_id: str, memo: str) -> None:
    try:
        with store.tx() as conn:
            _refund_usage(conn, usage_id, "退回：" + (memo or "AI 调用失败")[:80])
    except Exception:  # noqa: BLE001
        pass


def _ai_settle(usage_id: str) -> None:
    try:
        with store.tx() as conn:
            _settle_usage(conn, usage_id)
    except Exception:  # noqa: BLE001
        pass


def _ai_upstream_err(exc: UpstreamError, default: str) -> PlatformError:
    status = exc.status if 400 <= int(exc.status or 0) < 600 else 502
    if status in (401, 403):
        status = 502
    return PlatformError(status, exc.message or default)


def _ai_asset_ids(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for x in raw:
        s = str(x or "").strip()
        if s.startswith("asset:"):
            s = s[6:]
        if s:
            out.append(s)
    return out


def _ai_asset_urls(conn: Any, user_id: str, raw_ids: Any, kind: str = "image", max_n: int = 9) -> list[str]:
    ids = _ai_asset_ids(raw_ids)
    if len(ids) > max_n:
        raise PlatformError(400, f"参考素材最多 {max_n} 个")
    urls: list[str] = []
    for aid in ids:
        arow = conn.execute("SELECT * FROM assets WHERE id=?", (aid,)).fetchone()
        if arow is None or arow["user_id"] != user_id:
            raise PlatformError(400, "参考素材不存在或无权使用，请重新上传")
        if arow["kind"] != kind:
            raise PlatformError(400, "参考素材类型不符")
        if not arow["upstream_url"]:
            raise PlatformError(400, "参考素材尚未就绪，请重新上传")
        urls.append(str(arow["upstream_url"]))
    return urls


def _ai_text(payload: dict[str, Any], key: str, max_len: int = 4000) -> str:
    s = str(payload.get(key) or "").strip()
    if len(s) > max_len:
        raise PlatformError(400, f"{key} 最多 {max_len} 字")
    return s


def ai_prices() -> dict[str, Any]:
    """公开 AI 辅助能力的当前价目（分），供门户按钮展示价格。"""
    store.ensure_db()
    with store.read() as conn:
        rows = conn.execute("SELECT key, price_cents FROM price_rules WHERE module='ai' AND enabled=1").fetchall()
    return {"prices": {str(r["key"]): int(r["price_cents"] or 0) for r in rows}}


def ai_video_script(user_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    """视频创作 · 超级编导：调上游平台 /ai-video/script-generate（按创作方向预设 + 参考图 + 语言/时长生成完整脚本）。"""
    payload = payload if isinstance(payload, dict) else {}
    prompt = _ai_text(payload, "prompt", 4000)
    ids = _ai_asset_ids(payload.get("assetIds"))
    if not prompt and not ids:
        raise PlatformError(400, "请先输入脚本描述或上传参考图")
    with store.read() as conn:
        urls = _ai_asset_urls(conn, user_id, ids, "image", 6)
    lang = str(payload.get("language") or "").strip()
    if lang not in ("中文", "英文"):
        lang = "中文"
    usage_id, price = _ai_hold(user_id, "ai:video_script")
    body: dict[str, Any] = {"prompt": prompt, "mode": "config", "bill": True, "language": lang}
    if urls:
        body["images"] = urls
    wpid = str(payload.get("writePresetId") or "").strip()
    if wpid and re.fullmatch(r"[A-Za-z0-9_-]{4,64}", wpid):
        body["writePresetId"] = wpid
    try:
        dur = int(payload.get("durationSeconds") or 0)
    except (TypeError, ValueError):
        dur = 0
    if dur > 0:
        body["durationSeconds"] = dur
    try:
        data = upstream.ai_post("/ai-video/script-generate", body, timeout=180.0)
        script = str((data or {}).get("script") or "").strip() if isinstance(data, dict) else ""
        if not script:
            raise UpstreamError("AI 未返回脚本内容，请重试", 502)
    except UpstreamError as exc:
        _ai_refund(usage_id, exc.message)
        raise _ai_upstream_err(exc, "AI 脚本生成失败，请稍后重试") from exc
    except Exception as exc:  # noqa: BLE001
        _ai_refund(usage_id, "脚本生成异常")
        raise PlatformError(502, "AI 脚本生成失败，请稍后重试") from exc
    _ai_settle(usage_id)
    out: dict[str, Any] = {"script": script, "chargedCents": price}
    if isinstance(data, dict) and data.get("costPoints") is not None:
        out["costPoints"] = data.get("costPoints")
    return out


def ai_store_analyze(user_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    """探店视频 · AI分析：调上游平台 /store-visit-video/analyze-product（需先上传门店参考图）。"""
    payload = payload if isinstance(payload, dict) else {}
    ids = _ai_asset_ids(payload.get("assetIds"))
    if not ids:
        raise PlatformError(400, "请先上传门店 / 菜品参考图，再使用 AI 分析")
    with store.read() as conn:
        urls = _ai_asset_urls(conn, user_id, ids, "image", 9)
    usage_id, price = _ai_hold(user_id, "ai:store_analyze")
    try:
        data = upstream.ai_post("/store-visit-video/analyze-product", {"images": urls, "bill": True}, timeout=180.0)
        result = str((data or {}).get("result") or "").strip() if isinstance(data, dict) else ""
        if not result:
            raise UpstreamError("AI 未返回分析结果，请重试", 502)
    except UpstreamError as exc:
        _ai_refund(usage_id, exc.message)
        raise _ai_upstream_err(exc, "AI 分析失败，请稍后重试") from exc
    except Exception as exc:  # noqa: BLE001
        _ai_refund(usage_id, "AI 分析异常")
        raise PlatformError(502, "AI 分析失败，请稍后重试") from exc
    _ai_settle(usage_id)
    out: dict[str, Any] = {"result": result, "chargedCents": price}
    if isinstance(data, dict) and data.get("costPoints") is not None:
        out["costPoints"] = data.get("costPoints")
    return out


def ai_store_script(user_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    """探店视频 · 生成脚本：调上游平台 /store-visit-video/script-generate。"""
    payload = payload if isinstance(payload, dict) else {}
    prompt = _ai_text(payload, "prompt", 6000)
    if not prompt:
        raise PlatformError(400, "请先完成 AI 分析或填写门店信息 / 补充说明，再生成脚本")
    ids = _ai_asset_ids(payload.get("assetIds"))
    with store.read() as conn:
        urls = _ai_asset_urls(conn, user_id, ids, "image", 9)
    usage_id, price = _ai_hold(user_id, "ai:store_script")
    body: dict[str, Any] = {"prompt": prompt, "bill": True}
    if urls:
        body["images"] = urls
    try:
        data = upstream.ai_post("/store-visit-video/script-generate", body, timeout=180.0)
        script = str((data or {}).get("script") or "").strip() if isinstance(data, dict) else ""
        if not script:
            raise UpstreamError("AI 未返回脚本内容，请重试", 502)
    except UpstreamError as exc:
        _ai_refund(usage_id, exc.message)
        raise _ai_upstream_err(exc, "脚本生成失败，请稍后重试") from exc
    except Exception as exc:  # noqa: BLE001
        _ai_refund(usage_id, "脚本生成异常")
        raise PlatformError(502, "脚本生成失败，请稍后重试") from exc
    _ai_settle(usage_id)
    out: dict[str, Any] = {"script": script, "chargedCents": price}
    if isinstance(data, dict) and data.get("costPoints") is not None:
        out["costPoints"] = data.get("costPoints")
    return out


def _ai_avatar_profile(payload: dict[str, Any]) -> dict[str, str]:
    def pick(k: str, max_len: int = 600) -> str:
        return str(payload.get(k) or "").strip()[:max_len]
    return {
        "videoType": pick("videoType", 40) or "口播文案",
        "copyType": pick("copyType", 40) or "人设型",
        "language": pick("language", 40) or "中文（普通话）",
        "industryPersona": pick("industryPersona"),
        "productBusiness": pick("productBusiness"),
        "sellingPoint": pick("sellingPoint"),
        "otherRequirements": pick("otherRequirements"),
    }


def ai_avatar_copy(user_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    """数字人 · 生成爆款文案：调上游平台 /digital-human/ai-generate（异步任务）。"""
    payload = payload if isinstance(payload, dict) else {}
    prof = _ai_avatar_profile(payload)
    try:
        tw = int(payload.get("targetWords") or 0)
    except (TypeError, ValueError):
        tw = 0
    if 60 <= tw <= 3000:
        extra = f"目标字数：约 {tw} 字"
        prof["otherRequirements"] = (prof["otherRequirements"] + "；" + extra).strip("；")[:600]
    if not (prof["industryPersona"] or prof["productBusiness"] or prof["sellingPoint"] or prof["otherRequirements"]):
        raise PlatformError(400, "请先填写「行业+人设」「产品/业务」或「卖点+价格」")
    usage_id, price = _ai_hold(user_id, "ai:avatar_copy")
    try:
        data = upstream.ai_post("/digital-human/ai-generate", prof, timeout=60.0)
        tid = str((data or {}).get("taskId") or "").strip() if isinstance(data, dict) else ""
        if not tid:
            raise UpstreamError("AI 未返回任务编号，请重试", 502)
    except UpstreamError as exc:
        _ai_refund(usage_id, exc.message)
        raise _ai_upstream_err(exc, "文案生成失败，请稍后重试") from exc
    except Exception as exc:  # noqa: BLE001
        _ai_refund(usage_id, "文案生成异常")
        raise PlatformError(502, "文案生成失败，请稍后重试") from exc
    with _AI_TASK_LOCK:
        _AI_TASKS[tid] = {"usage_id": usage_id, "user_id": user_id, "kind": "copy"}
    return {"taskId": tid, "chargedCents": price}


def ai_avatar_meta(user_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    """数字人 · 标题标签关键词：调上游平台 /digital-human/ai-title-tags-keywords（异步任务）。"""
    payload = payload if isinstance(payload, dict) else {}
    source = _ai_text(payload, "sourceText", 6000)
    if not source:
        raise PlatformError(400, "请先在视频文案编辑中填写口播文案")
    prof = _ai_avatar_profile(payload)
    cats_raw = payload.get("keywordCategories")
    cats: list[dict[str, str]] = []
    if isinstance(cats_raw, list):
        for c in cats_raw[:12]:
            if isinstance(c, dict):
                label = str(c.get("label") or c.get("value") or "").strip()[:30]
                val = str(c.get("value") or c.get("label") or "").strip()[:30]
                if label and val:
                    cats.append({"label": label, "value": val})
    if not cats:
        cats = [{"label": k, "value": k} for k in _AI_KEYWORDS_DEFAULT]
    body = dict(prof)
    body.update({"sourceText": source, "keywordCategories": cats})
    usage_id, price = _ai_hold(user_id, "ai:avatar_meta")
    try:
        data = upstream.ai_post("/digital-human/ai-title-tags-keywords", body, timeout=60.0)
        tid = str((data or {}).get("taskId") or "").strip() if isinstance(data, dict) else ""
        if not tid:
            raise UpstreamError("AI 未返回任务编号，请重试", 502)
    except UpstreamError as exc:
        _ai_refund(usage_id, exc.message)
        raise _ai_upstream_err(exc, "标题标签关键词生成失败，请稍后重试") from exc
    except Exception as exc:  # noqa: BLE001
        _ai_refund(usage_id, "标题标签关键词生成异常")
        raise PlatformError(502, "标题标签关键词生成失败，请稍后重试") from exc
    with _AI_TASK_LOCK:
        _AI_TASKS[tid] = {"usage_id": usage_id, "user_id": user_id, "kind": "meta"}
    return {"taskId": tid, "chargedCents": price}


def ai_task(user_id: str, task_id: str) -> dict[str, Any]:
    """轮询数字人 AI 任务（文案 / 标题标签关键词）：完成结算，失败退回。"""
    tid = str(task_id or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{2,80}", tid):
        raise PlatformError(400, "任务编号不正确")
    with _AI_TASK_LOCK:
        ent = _AI_TASKS.get(tid)
    if ent and ent.get("user_id") != user_id:
        raise PlatformError(404, "任务不存在")
    try:
        data = upstream.ai_get("/digital-human/ai-tasks/" + tid, timeout=30.0)
    except UpstreamError as exc:
        raise _ai_upstream_err(exc, "查询 AI 任务失败，请稍后重试") from exc
    if not isinstance(data, dict):
        raise PlatformError(502, "上游任务返回异常")
    status = str(data.get("status") or "").strip().lower()
    result = data.get("result")
    err = str(data.get("errorMsg") or data.get("error") or "").strip()
    if status in ("failed", "error", "canceled", "cancelled"):
        status = "failed"
    elif status in ("completed", "succeeded", "success"):
        status = "completed"
    if ent and status in ("completed", "failed"):
        with _AI_TASK_LOCK:
            _AI_TASKS.pop(tid, None)
        if status == "completed":
            _ai_settle(str(ent.get("usage_id") or ""))
        else:
            _ai_refund(str(ent.get("usage_id") or ""), err or "AI 生成失败")
    return {"taskId": tid, "status": status, "result": result if result is not None else "", "errorMsg": err}


def ai_tts_voices() -> dict[str, Any]:
    """官方音色列表（KFish 语音模型，只读）。"""
    now = time.time()
    cached = _AI_VOICES_CACHE.get("data")
    if cached is not None and now - float(_AI_VOICES_CACHE.get("ts") or 0) < _AI_VOICES_TTL:
        return cached
    try:
        raw = upstream.ai_get("/voice-library?modelId=" + PANDA_TTS_MODEL_ID + "&isOfficial=true", timeout=30.0)
    except UpstreamError as exc:
        raise _ai_upstream_err(exc, "获取音色列表失败，请稍后重试") from exc
    items = raw if isinstance(raw, list) else ((raw or {}).get("items") if isinstance(raw, dict) else []) or []
    voices: list[dict[str, Any]] = []
    for v in items:
        if not isinstance(v, dict):
            continue
        ref = str(v.get("referenceId") or "").strip()
        if not ref:
            continue
        voices.append({
            "id": str(v.get("id") or ""),
            "key": ref,
            "label": str(v.get("name") or ref),
            "name": str(v.get("name") or ref),
            "referenceId": ref,
            "audioUrl": str(v.get("audioUrl") or ""),
        })
    data = {"modelId": PANDA_TTS_MODEL_ID, "voices": voices}
    if voices:
        _AI_VOICES_CACHE.update({"ts": now, "data": data})
    return data


def ai_avatar_tts(user_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    """数字人 · 云端配音：调上游平台 /digital-human/generate-tts（KFish 语音），完成后转存为平台音频素材。"""
    payload = payload if isinstance(payload, dict) else {}
    text = str(payload.get("text") or "").strip()
    if not text:
        raise PlatformError(400, "请先填写或生成视频文案，再生成语音")
    if len(text) > 6000:
        raise PlatformError(400, "配音文案不能超过 6000 字")
    voice = str(payload.get("voice") or "").strip()
    if not voice:
        raise PlatformError(400, "请选择音色")
    try:
        rate = int(payload.get("rate") or 100)
    except (TypeError, ValueError):
        rate = 100
    speed = 0.5 if rate <= 85 else (2 if rate >= 115 else 1)
    try:
        vol = int(payload.get("volume") or 100)
    except (TypeError, ValueError):
        vol = 100
    volume = 1 if vol >= 110 else (-1 if vol <= 90 else 0)
    usage_id, price = _ai_hold(user_id, "ai:avatar_tts")
    tid = ""
    try:
        data = upstream.ai_post(
            "/digital-human/generate-tts",
            {"modelId": PANDA_TTS_MODEL_ID, "params": {"reference_id": voice, "text": text, "speed": speed, "volume": volume}},
            timeout=60.0,
        )
        if not isinstance(data, dict):
            raise UpstreamError("上游未返回配音任务", 502)
        tid = str(data.get("id") or data.get("taskId") or "").strip()
        if not tid:
            raise UpstreamError(str(data.get("message") or data.get("error") or "上游未返回配音任务"), 502)
        url = ""
        task = data
        for i in range(60):
            status = str(task.get("status") or "").strip().lower()
            if status in ("completed", "succeeded", "success"):
                urls = _extract_urls(task)
                url = urls[0] if urls else ""
                break
            if status in ("failed", "error", "canceled", "cancelled", "refunded"):
                raise UpstreamError(str(task.get("errorMsg") or "云端配音生成失败"), 502)
            if status in ("pending", "processing", "queued", "running", "") and i == 0 and data.get("results") and _extract_urls(data):
                url = _extract_urls(data)[0]
                break
            time.sleep(1.5)
            task = upstream.get_task(tid)
        if not url:
            raise UpstreamError("云端配音超时或未返回音频地址，请重试", 502)
        if url.startswith("mock://"):
            raw_bytes = b"ID3mock-audio"
        else:
            try:
                r = httpx.get(url, timeout=httpx.Timeout(90.0, connect=10.0), follow_redirects=True)
            except Exception as exc:  # noqa: BLE001
                raise UpstreamError(f"下载合成音频失败：{exc}", 502) from exc
            if r.status_code >= 400 or not r.content:
                raise UpstreamError("下载合成音频失败（HTTP %s）" % r.status_code, 502)
            raw_bytes = r.content
        asset = save_upload(user_id, "audio", f"云端配音_{int(time.time())}.mp3", "audio/mpeg", raw_bytes)
    except UpstreamError as exc:
        _ai_refund(usage_id, exc.message)
        raise _ai_upstream_err(exc, "云端配音失败，请稍后重试") from exc
    except PlatformError as exc:
        _ai_refund(usage_id, exc.message)
        raise
    except Exception as exc:  # noqa: BLE001
        _ai_refund(usage_id, "云端配音异常")
        raise PlatformError(502, "云端配音失败，请稍后重试") from exc
    _ai_settle(usage_id)
    return {"asset": asset, "taskId": tid, "chargedCents": price}


# ======================================================================
# 作品（生成 / 查询 / 转存 / 拼接）
# ======================================================================
def _work_row(work_id: str) -> Any:
    with store.read() as conn:
        return conn.execute("SELECT * FROM works WHERE id=?", (work_id,)).fetchone()


def _extract_urls(task: dict[str, Any]) -> list[str]:
    out: list[str] = []

    def walk(v: Any) -> None:
        if isinstance(v, str):
            s = v.strip()
            if not s:
                return
            if s[:1] in "[{":
                try:
                    walk(json.loads(s))
                    return
                except ValueError:
                    pass
            if re.match(r"^(https?://|mock://)", s):
                out.append(s)
        elif isinstance(v, list):
            for x in v:
                walk(x)
        elif isinstance(v, dict):
            for key in ("url", "image_url", "imageUrl", "video_url", "videoUrl", "src", "output", "file"):
                if key in v:
                    walk(v[key])
            for key in ("results", "result", "outputs", "data", "items"):
                if key in v:
                    walk(v[key])

    for key in ("urls", "results", "result", "outputs", "output"):
        if key in task:
            walk(task[key])
    seen: set[str] = set()
    uniq: list[str] = []
    for u in out:
        if u not in seen:
            seen.add(u)
            uniq.append(u)
    return uniq


def _guess_ext(url: str, kind: str) -> str:
    path = url.split("?", 1)[0]
    ext = os.path.splitext(path)[1].lower()
    if ext in (".mp4", ".webm", ".mov", ".m4v", ".jpg", ".jpeg", ".png", ".webp", ".gif", ".mp3", ".wav"):
        return ext
    return ".png" if kind == "image" else ".mp4"


def _display_name(kind: str, idx: int, ext: str) -> str:
    return (f"图片{idx + 1}" if kind == "image" else f"成片{idx + 1}") + ext


def _download_to(url: str, target: Path) -> bool:
    if url.startswith("mock://"):
        try:
            target.write_bytes(b"mock-media:" + url.encode("utf-8"))
            return True
        except OSError:
            return False
    tmp = target.with_suffix(target.suffix + ".part")
    try:
        with httpx.stream("GET", url, timeout=httpx.Timeout(120.0, connect=10.0), follow_redirects=True) as r:
            if r.status_code != 200:
                return False
            total = 0
            with open(tmp, "wb") as fh:
                for chunk in r.iter_bytes(1024 * 1024):
                    total += len(chunk)
                    if total > 600 * 1024 * 1024:
                        raise ValueError("文件过大")
                    fh.write(chunk)
        os.replace(tmp, target)
        return True
    except Exception:  # noqa: BLE001
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass
        return False


def _files_dir(user_id: str, work_id: str) -> Path:
    d = _works_root() / user_id / work_id
    d.mkdir(parents=True, exist_ok=True)
    return d


def _mirror_files(work: Any, urls: list[str]) -> list[dict[str, Any]]:
    folder = _files_dir(work["user_id"], work["id"])
    files: list[dict[str, Any]] = []
    for i, u in enumerate(urls):
        ext = _guess_ext(u, work["kind"])
        fname = f"{i}{ext}"
        target = folder / fname
        ok = target.is_file() and target.stat().st_size > 0
        if not ok:
            ok = _download_to(u, target)
        item: dict[str, Any] = {"name": _display_name(work["kind"], i, ext), "file": fname, "size": 0, "pending": True}
        if ok and target.is_file():
            item["pending"] = False
            item["size"] = target.stat().st_size
        files.append(item)
    return files


def _retry_pending_files(row: Any) -> Any:
    try:
        files = json.loads(row["files_json"] or "[]")
        result = json.loads(row["result_json"] or "{}")
    except ValueError:
        return row
    urls = result.get("urls") or []
    if not any(f.get("pending") for f in files):
        return row
    folder = _files_dir(row["user_id"], row["id"])
    changed = False
    for i, f in enumerate(files):
        if not f.get("pending") or i >= len(urls):
            continue
        target = folder / f["file"]
        if _download_to(urls[i], target) and target.is_file():
            f["pending"] = False
            f["size"] = target.stat().st_size
            changed = True
    if changed:
        with store.tx() as conn:
            conn.execute("UPDATE works SET files_json=?, updated_at=? WHERE id=?", (json.dumps(files, ensure_ascii=False), store.now_iso(), row["id"]))
        return _work_row(row["id"])
    return row


def _fail_work(work_id: str, error: str) -> None:
    store.ensure_db()
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM works WHERE id=?", (work_id,)).fetchone()
        if row is None or row["status"] in ("succeeded", "failed"):
            return
        conn.execute(
            "UPDATE works SET status='failed', error=?, updated_at=? WHERE id=?",
            (str(error or "生成失败")[:500], store.now_iso(), work_id),
        )
        if row["usage_id"]:
            _refund_usage(conn, row["usage_id"], f"退回：{str(error or '生成失败')[:80]}")


def _submit_work(work_id: str) -> None:
    row = _work_row(work_id)
    if row is None or row["status"] != "queued":
        return
    user_id = row["user_id"]
    module = row["module"]
    try:
        model = upstream.find_model(row["model_id"])
        clean = json.loads(row["params_json"] or "{}")
        with store.read() as conn:
            resolved = _resolve_for_submit(conn, user_id, model, clean, module)
        task = upstream.generate(model["id"], resolved, source=f"platform-{module}")
    except UpstreamError as exc:
        _fail_work(work_id, exc.message or "提交上游失败")
        return
    except PlatformError as exc:
        _fail_work(work_id, exc.message)
        return
    except Exception:  # noqa: BLE001
        _fail_work(work_id, "提交上游失败，请稍后重试")
        return
    tid = str(task.get("id") or task.get("taskId") or "")
    if not tid:
        _fail_work(work_id, "上游未返回任务编号，请稍后重试")
        return
    st_raw = str(task.get("status") or "").lower()
    new_status = "running" if st_raw not in ("completed", "succeeded", "success", "failed", "error") else "running"
    with store.tx() as conn:
        conn.execute(
            "UPDATE works SET upstream_task_id=?, status=?, updated_at=? WHERE id=? AND status='queued'",
            (tid, new_status, store.now_iso(), work_id),
        )
    if st_raw in ("completed", "succeeded", "success", "failed", "error"):
        refresh_work(work_id)


def _serialize_work(row: Any) -> dict[str, Any]:
    try:
        files_raw = json.loads(row["files_json"] or "[]")
    except ValueError:
        files_raw = []
    try:
        params = json.loads(row["params_json"] or "{}")
    except ValueError:
        params = {}
    files = [
        {
            "name": f.get("name") or f"文件{i + 1}",
            "size": int(f.get("size") or 0),
            "pending": bool(f.get("pending")),
            "url": f"/api/platform/works/{row['id']}/file/{i}",
        }
        for i, f in enumerate(files_raw)
    ]
    return {
        "id": row["id"], "module": row["module"], "kind": row["kind"], "title": row["title"],
        "modelId": row["model_id"], "modelTitle": row["model_title"], "prompt": row["prompt"],
        "params": params, "status": row["status"], "error": row["error"],
        "amountCents": row["amount_cents"], "files": files, "batchId": row["batch_id"], "seq": row["seq"],
        "createdAt": row["created_at"], "updatedAt": row["updated_at"],
    }


def refresh_work(work_id: str, user_id: str | None = None) -> dict[str, Any]:
    store.ensure_db()
    w = _work_row(work_id)
    if w is None or (user_id is not None and w["user_id"] != user_id):
        raise PlatformError(404, "作品不存在")
    if w["status"] == "succeeded":
        if any(f.get("pending") for f in json.loads(w["files_json"] or "[]")):
            w = _retry_pending_files(w)
        return _serialize_work(w)
    if w["status"] == "failed" or w["kind"] == "stitch":
        return _serialize_work(w)
    if not w["upstream_task_id"]:
        if time.time() - _parse_iso(w["created_at"]) > 45:
            _fail_work(work_id, "提交上游超时，费用已退回")
            return _serialize_work(_work_row(work_id))
        return _serialize_work(w)
    try:
        task = upstream.get_task(w["upstream_task_id"])
    except UpstreamError:
        return _serialize_work(w)
    except Exception:  # noqa: BLE001
        return _serialize_work(w)
    st = str(task.get("status") or "").lower()
    if st in ("completed", "succeeded", "success"):
        urls = _extract_urls(task)
        if not urls:
            _fail_work(work_id, "上游任务完成但未返回成片地址，费用已退回")
            return _serialize_work(_work_row(work_id))
        files = _mirror_files(w, urls)
        try:
            cost_points = max(0.0, float(task.get("chargePoints") or 0))
        except (TypeError, ValueError):
            cost_points = 0.0
        cost_cents = _cost_cents_for(cost_points)
        with store.tx() as conn:
            cur = conn.execute("SELECT status FROM works WHERE id=?", (work_id,)).fetchone()
            if cur is not None and cur["status"] in ("queued", "running"):
                conn.execute(
                    "UPDATE works SET status='succeeded', files_json=?, result_json=?, cost_points=?, cost_cents=?, updated_at=? WHERE id=?",
                    (
                        json.dumps(files, ensure_ascii=False),
                        json.dumps({"urls": urls, "chargePoints": task.get("chargePoints")}, ensure_ascii=False),
                        cost_points, cost_cents, store.now_iso(), work_id,
                    ),
                )
                _settle_usage(conn, w["usage_id"])
    elif st in ("failed", "error", "canceled", "cancelled"):
        _fail_work(work_id, str(task.get("errorMsg") or task.get("error") or "上游生成失败"))
    else:
        with store.tx() as conn:
            conn.execute("UPDATE works SET status='running', updated_at=? WHERE id=? AND status='queued'", (store.now_iso(), work_id))
    return _serialize_work(_work_row(work_id))


def create_generation(user_id: str, module: str, model_id: str, params: Any, title: str = "", segments: int = 1) -> dict[str, Any]:
    store.ensure_db()
    if module not in MODULES:
        raise PlatformError(400, "未知模块")
    try:
        model = upstream.find_model(str(model_id or ""))
    except UpstreamError as exc:
        raise PlatformError(404 if exc.status == 404 else 503, exc.message) from exc
    if not model_supported(module, model):
        raise PlatformError(400, "所选模型不支持当前功能")
    kind = kind_for(module, model)
    try:
        seg = int(segments or 1)
    except (TypeError, ValueError):
        seg = 1
    seg = max(1, min(seg, 4)) if module == "bokuan" else 1
    created: list[str] = []
    batch = ""
    with store.tx() as conn:
        clean, _resolved = _validate_params(conn, user_id, model, params, module)
        rule = _rule_row(conn, module, kind, model["id"])
        q = _quote_row(rule, clean, seg)
        total = int(q["amountCents"])
        bal = _balance(conn, user_id)
        if bal < total:
            raise PlatformError(402, f"余额不足：本次需 {money(total)}，当前余额 {money(bal)}，请先到「账户充值」充值")
        now = store.now_iso()
        if seg > 1:
            batch = "b_" + secrets.token_hex(6)
        prompt_text = str(clean.get("prompt") or clean.get("text") or "").strip()
        base_title = str(title or "").strip()[:80] or f"{MODULES[module]} · {model['title']}"
        for i in range(seg):
            wid = "w_" + secrets.token_hex(8)
            usage_id = _hold(conn, user_id, module, kind, rule, q, wid)
            t = base_title + (f"（第{i + 1}段）" if seg > 1 else "")
            conn.execute(
                "INSERT INTO works(id,user_id,module,kind,title,model_id,model_title,prompt,params_json,status,amount_cents,usage_id,batch_id,seq,created_at,updated_at)"
                " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (wid, user_id, module, kind, t, model["id"], model["title"], prompt_text[:2000],
                 json.dumps(clean, ensure_ascii=False), "queued", int(q["perWorkCents"]), usage_id, batch, i + 1, now, now),
            )
            created.append(wid)
    for wid in created:
        _submit_work(wid)
    return {
        "works": [_serialize_work(_work_row(wid)) for wid in created],
        "batchId": batch,
        "quote": q,
    }


def get_work(user_id: str, work_id: str) -> dict[str, Any]:
    return refresh_work(work_id, user_id)


def list_works(user_id: str, module: str | None = None, limit: int = 30, offset: int = 0) -> dict[str, Any]:
    store.ensure_db()
    limit = max(1, min(int(limit or 30), 100))
    offset = max(0, int(offset or 0))
    with store.read() as conn:
        pend = conn.execute(
            "SELECT id FROM works WHERE user_id=? AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 4",
            (user_id,),
        ).fetchall()
    for p in pend:
        try:
            refresh_work(p["id"], user_id)
        except Exception:  # noqa: BLE001
            pass
    with store.read() as conn:
        if module:
            rows = conn.execute(
                "SELECT * FROM works WHERE user_id=? AND module=? ORDER BY created_at DESC, seq ASC LIMIT ? OFFSET ?",
                (user_id, module, limit, offset),
            ).fetchall()
            total = conn.execute("SELECT COUNT(*) FROM works WHERE user_id=? AND module=?", (user_id, module)).fetchone()[0]
        else:
            rows = conn.execute(
                "SELECT * FROM works WHERE user_id=? ORDER BY created_at DESC, seq ASC LIMIT ? OFFSET ?",
                (user_id, limit, offset),
            ).fetchall()
            total = conn.execute("SELECT COUNT(*) FROM works WHERE user_id=?", (user_id,)).fetchone()[0]
    return {"items": [_serialize_work(r) for r in rows], "total": int(total or 0)}


def work_file(user_id: str, work_id: str, index: int) -> tuple[Path, str]:
    store.ensure_db()
    w = _work_row(work_id)
    if w is None or w["user_id"] != user_id:
        raise PlatformError(404, "作品不存在")
    if any(f.get("pending") for f in json.loads(w["files_json"] or "[]")):
        w = _retry_pending_files(w)
    files = json.loads(w["files_json"] or "[]")
    if index < 0 or index >= len(files):
        raise PlatformError(404, "文件不存在")
    f = files[index]
    if f.get("pending"):
        raise PlatformError(404, "成片正在转存，请稍后刷新")
    p = _files_dir(w["user_id"], w["id"]) / str(f.get("file") or "")
    if not p.is_file():
        raise PlatformError(404, "文件不存在或已清理")
    mime = mimetypes.guess_type(p.name)[0] or "application/octet-stream"
    return p, mime


def delete_work(user_id: str, work_id: str) -> dict[str, Any]:
    store.ensure_db()
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM works WHERE id=? AND user_id=?", (work_id, user_id)).fetchone()
        if row is None:
            raise PlatformError(404, "作品不存在")
        if row["status"] in ("queued", "running"):
            raise PlatformError(400, "任务进行中，暂时不能删除")
        conn.execute("DELETE FROM works WHERE id=?", (work_id,))
    shutil.rmtree(_works_root() / user_id / work_id, ignore_errors=True)
    return {"ok": True}


def stitch_works(user_id: str, work_ids: list[Any]) -> dict[str, Any]:
    """把多个爆款复刻分段按顺序拼成一条成片（ffmpeg concat）。"""
    store.ensure_db()
    ids: list[str] = []
    for x in work_ids or []:
        s = str(x or "").strip()
        if s and s not in ids:
            ids.append(s)
    if len(ids) < 2 or len(ids) > 8:
        raise PlatformError(400, "请选择 2~8 个已完成的爆款复刻分段再拼接")
    inputs: list[Path] = []
    for wid in ids:
        w = _work_row(wid)
        if w is None or w["user_id"] != user_id:
            raise PlatformError(404, "所选分段不存在")
        if w["module"] != "bokuan" or w["kind"] != "video":
            raise PlatformError(400, "只有爆款复刻的分段可以拼接")
        if w["status"] != "succeeded":
            raise PlatformError(400, "所选分段还没全部生成完成，请等全部成功后再拼")
        files = json.loads(w["files_json"] or "[]")
        if not files or files[0].get("pending"):
            raise PlatformError(400, "所选分段的成片文件还没转存完成，请稍后重试")
        fp = _files_dir(user_id, w["id"]) / str(files[0]["file"])
        if not fp.is_file():
            raise PlatformError(400, "所选分段的成片文件不存在，请重新生成")
        inputs.append(fp)
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise PlatformError(503, "服务器未安装 ffmpeg，暂时无法拼接，请联系平台运营")
    with store.read() as conn:
        rule = conn.execute("SELECT * FROM price_rules WHERE key='bokuan:stitch' AND enabled=1").fetchone()
    if rule is None:
        raise PlatformError(400, "拼接功能暂未配置价格，请联系平台运营")
    q = _quote_row(rule, {}, 1)
    amount = int(q["perWorkCents"])
    wid = "w_" + secrets.token_hex(8)
    with store.tx() as conn:
        bal = _balance(conn, user_id)
        if bal < amount:
            raise PlatformError(402, f"余额不足：拼接需 {money(amount)}，当前余额 {money(bal)}，请先充值")
        usage_id = _hold(conn, user_id, "bokuan", "stitch", rule, q, wid)
        now = store.now_iso()
        conn.execute(
            "INSERT INTO works(id,user_id,module,kind,title,model_id,model_title,prompt,params_json,status,amount_cents,usage_id,created_at,updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (wid, user_id, "bokuan", "stitch", f"爆款复刻拼接成片（{len(inputs)}段）", "", "拼接成片", "",
             json.dumps({"workIds": ids}, ensure_ascii=False), "running", amount, usage_id, now, now),
        )
    folder = _files_dir(user_id, wid)
    listfile = folder / "concat.txt"
    out = folder / "merged.mp4"
    try:
        lines = []
        for p in inputs:
            sp = str(p.resolve()).replace("\\", "/").replace("'", "'\\''")
            lines.append(f"file '{sp}'")
        listfile.write_text("\n".join(lines) + "\n", encoding="utf-8")
        cmds = [
            [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(listfile), "-c", "copy", str(out)],
            [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(listfile),
             "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", str(out)],
        ]
        ok = False
        last_err = ""
        for cmd in cmds:
            try:
                cp = subprocess.run(cmd, capture_output=True, timeout=600, check=False)
            except subprocess.TimeoutExpired:
                last_err = "拼接超时"
                continue
            if cp.returncode == 0 and out.is_file() and out.stat().st_size > 0:
                ok = True
                break
            last_err = (cp.stderr or b"").decode("utf-8", "ignore").strip()[-200:] or f"ffmpeg 返回码 {cp.returncode}"
        if not ok:
            raise RuntimeError(last_err or "拼接失败")
    except Exception as exc:  # noqa: BLE001
        try:
            listfile.unlink()
        except OSError:
            pass
        _fail_work(wid, f"拼接失败：{exc}")
        return _serialize_work(_work_row(wid))
    files = [{"name": "拼接成片.mp4", "file": "merged.mp4", "size": out.stat().st_size, "pending": False}]
    with store.tx() as conn:
        conn.execute(
            "UPDATE works SET status='succeeded', files_json=?, updated_at=? WHERE id=?",
            (json.dumps(files, ensure_ascii=False), store.now_iso(), wid),
        )
        _settle_usage(conn, usage_id)
    try:
        listfile.unlink()
    except OSError:
        pass
    return _serialize_work(_work_row(wid))


# ======================================================================
# 运营后台
# ======================================================================
def _gen_code() -> str:
    def blk(n: int) -> str:
        return "".join(secrets.choice(CODE_ALPHABET) for _ in range(n))
    return f"HS-{blk(4)}-{blk(4)}-{blk(4)}"


def admin_overview() -> dict[str, Any]:
    store.ensure_db()
    with store.read() as conn:
        users = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
        active_users = conn.execute("SELECT COUNT(*) FROM users WHERE status='active'").fetchone()[0]
        total_bal = conn.execute(
            "SELECT COALESCE(SUM(l.balance_after_cents),0) FROM ledger l"
            " JOIN (SELECT user_id, MAX(id) AS mid FROM ledger GROUP BY user_id) x ON x.mid=l.id"
        ).fetchone()[0]
        recharged = conn.execute(
            "SELECT COALESCE(SUM(amount_cents),0) FROM ledger WHERE kind IN ('recharge','redeem')"
        ).fetchone()[0]
        consumed = conn.execute(
            "SELECT COALESCE(SUM(-amount_cents),0) FROM ledger WHERE kind IN ('consume','refund')"
        ).fetchone()[0]
        pending_orders = conn.execute("SELECT COUNT(*) FROM recharge_orders WHERE status IN ('pending','submitted')").fetchone()[0]
        pending_amount = conn.execute(
            "SELECT COALESCE(SUM(amount_cents + bonus_cents),0) FROM recharge_orders WHERE status IN ('pending','submitted')"
        ).fetchone()[0]
        recharge_order = conn.execute(
            "SELECT COALESCE(SUM(amount_cents),0) FROM ledger WHERE kind='recharge'"
        ).fetchone()[0]
        recharge_redeem = conn.execute(
            "SELECT COALESCE(SUM(amount_cents),0) FROM ledger WHERE kind='redeem'"
        ).fetchone()[0]
        works = conn.execute("SELECT COUNT(*) FROM works").fetchone()[0]
        unused_codes = conn.execute("SELECT COUNT(*) FROM activation_codes WHERE status='unused'").fetchone()[0]
        unused_redeem = conn.execute("SELECT COUNT(*) FROM redeem_codes WHERE status='unused'").fetchone()[0]
        cost_row = conn.execute(
            "SELECT COALESCE(SUM(cost_cents),0) AS c, COALESCE(SUM(cost_points),0) AS p FROM works WHERE status='succeeded'"
        ).fetchone()
        succeeded_works = conn.execute("SELECT COUNT(*) FROM works WHERE status='succeeded'").fetchone()[0]
        costed_works = conn.execute("SELECT COUNT(*) FROM works WHERE status='succeeded' AND cost_points>0").fetchone()[0]
    cost_cents = int(cost_row["c"])
    consumed_cents = int(consumed)
    acc = admin_upstream_account()
    return {
        "users": int(users), "activeUsers": int(active_users), "totalBalanceCents": int(total_bal),
        "totalRechargedCents": int(recharged), "totalConsumedCents": consumed_cents,
        # 充值来源拆分（订单 / 卡密）与待确认订单涉及金额，供运营后台概览展示
        "rechargeOrderCents": int(recharge_order), "rechargeRedeemCents": int(recharge_redeem),
        "pendingOrders": int(pending_orders), "pendingAmountCents": int(pending_amount), "works": int(works),
        "unusedActivationCodes": int(unused_codes), "unusedRedeemCodes": int(unused_redeem),
        # 上游成本 / 毛利（差价模式）
        "upstreamCostCents": cost_cents,
        "upstreamCostPoints": round(float(cost_row["p"]), 4),
        "grossProfitCents": consumed_cents - cost_cents,
        "succeededWorks": int(succeeded_works),
        "costedWorks": int(costed_works),
        "pointPrice": acc["pointPrice"],
        "upstreamBalance": acc["balance"],
        "lowBalance": acc["lowBalance"],
        "lowBalancePoints": acc["lowBalancePoints"],
    }


# ======================================================================
# 上游账户（平台积分余额 / 成本单价 / 低余额预警）
# ======================================================================
_BALANCE_TTL = 120.0


def _low_balance_threshold() -> float:
    try:
        v = float(str(store.get_setting("upstream_low_balance", "") or "").strip())
    except (ValueError, TypeError):
        v = 0.0
    return v if v > 0 else 0.0


def _mask_token(tok: str) -> str:
    t = str(tok or "").strip()
    if not t:
        return ""
    if len(t) <= 12:
        return t[:2] + "****"
    return t[:6] + "****" + t[-4:]


def _balance_now(force: bool = False) -> dict[str, Any]:
    """查平台积分余额（带 120s 缓存；失败结果也缓存，避免后台页每次都等待超时）。"""
    now = time.time()
    if not force:
        raw = store.get_setting("upstream_balance_cache", "")
        if raw:
            try:
                c = json.loads(raw)
                if isinstance(c, dict) and now - float(c.get("_ts") or 0) < _BALANCE_TTL:
                    c = dict(c)
                    c.pop("_ts", None)
                    return c
            except (ValueError, TypeError):
                pass
    if upstream.mode() == "mock":
        res: dict[str, Any] = {"ok": True, "points": 10000.0, "fetchedAt": store.now_iso(), "error": "", "code": ""}
    else:
        tok = store.get_setting("panda_session_token", "").strip()
        if not tok:
            res = {"ok": False, "points": None, "fetchedAt": "", "error": "未配置上游网页登录令牌", "code": "no_token"}
        elif tok.lower().startswith(("sk_", "sk-", "bearer sk_", "bearer sk-")):
            res = {
                "ok": False, "points": None, "fetchedAt": store.now_iso(),
                "error": "当前保存的是上游 API Key（sk_ 开头），只能用于生成、不能查余额；请在 ggai.quantv.com 登录后复制 localStorage 里的 token（eyJ 开头）粘贴到「余额查询令牌」",
                "code": "wrong_token",
            }
        else:
            try:
                pts = upstream.fetch_balance(tok)
                res = {"ok": True, "points": pts, "fetchedAt": store.now_iso(), "error": "", "code": ""}
            except UpstreamError as exc:
                res = {
                    "ok": False, "points": None, "fetchedAt": store.now_iso(),
                    "error": exc.message or "查询余额失败",
                    "code": "auth" if exc.status in (401, 403) else "error",
                }
            except Exception:  # noqa: BLE001
                res = {"ok": False, "points": None, "fetchedAt": store.now_iso(), "error": "查询余额失败，请稍后重试", "code": "error"}
    cache = dict(res)
    cache["_ts"] = now
    try:
        store.set_setting("upstream_balance_cache", json.dumps(cache, ensure_ascii=False))
    except Exception:  # noqa: BLE001
        pass
    return res


def admin_upstream_account(force_balance: bool = False) -> dict[str, Any]:
    store.ensure_db()
    bal = _balance_now(force=force_balance)
    threshold = _low_balance_threshold()
    tok = store.get_setting("panda_session_token", "").strip()
    try:
        low = bool(bal.get("ok") and bal.get("points") is not None and threshold > 0 and float(bal["points"]) < threshold)
    except (TypeError, ValueError):
        low = False
    return {
        "balance": bal,
        "lowBalance": low,
        "lowBalancePoints": threshold,
        "pointPrice": _point_price_per_100(),
        "hasToken": bool(tok),
        "tokenMasked": _mask_token(tok),
        "upstreamMode": upstream.mode(),
    }


def _recalc_works_cost() -> None:
    price = _point_price_per_100()
    with store.tx() as conn:
        conn.execute(
            "UPDATE works SET cost_cents = CAST(ROUND(cost_points * ?) AS INTEGER) WHERE cost_points > 0",
            (price,),
        )


def admin_save_upstream_account(data: dict[str, Any]) -> dict[str, Any]:
    store.ensure_db()
    changed_cost = False
    if "pointPrice" in data:
        try:
            price = float(data.get("pointPrice") or 0)
        except (ValueError, TypeError) as exc:
            raise PlatformError(400, "积分成本单价必须是数字") from exc
        if price < 0 or price > 100000:
            raise PlatformError(400, "积分成本单价不合法")
        store.set_setting("upstream_point_price", "" if price == 0 else ("%g" % price))
        changed_cost = True
    if "lowBalancePoints" in data:
        try:
            th = float(data.get("lowBalancePoints") or 0)
        except (ValueError, TypeError) as exc:
            raise PlatformError(400, "预警阈值必须是数字") from exc
        if th < 0:
            raise PlatformError(400, "预警阈值不能为负数")
        store.set_setting("upstream_low_balance", "%g" % th)
    if data.get("clearToken"):
        store.set_setting("panda_session_token", "")
        store.set_setting("upstream_balance_cache", "")
    elif str(data.get("sessionToken") or "").strip():
        tok = str(data.get("sessionToken")).strip()
        if tok.lower().startswith("bearer "):
            tok = tok[7:].strip()
        if tok.lower().startswith(("sk_", "sk-")):
            raise PlatformError(400, "这是上游 API Key（sk_ 开头），只能用于生成、不能查余额；请填网页登录后的 token（eyJ 开头，在 ggai.quantv.com 登录后从 localStorage 的 token 复制）")
        if len(tok) < 20:
            raise PlatformError(400, "登录令牌看起来不完整，请粘贴完整令牌")
        store.set_setting("panda_session_token", tok)
        store.set_setting("upstream_balance_cache", "")
    if changed_cost:
        _recalc_works_cost()
    return admin_upstream_account()


# 四档版本（与客户端授权中心「版本权益对比」表一致）：
# 内部码与发行方后台一致，旧数据默认 standard → 基础版。
PLAN_LABELS = {"basic": "试用版", "standard": "基础版", "pro": "升级版", "ultimate": "旗舰版"}
PLAN_ORDER = ("basic", "standard", "pro", "ultimate")


def _normalize_plan(plan: Any) -> str:
    p = str(plan or "").strip()
    if not p:
        return "standard"
    if p in PLAN_LABELS:
        return p
    for code, label in PLAN_LABELS.items():
        if p == label:
            return code
    if p.lower() in PLAN_LABELS:
        return p.lower()
    raise PlatformError(400, "未知版本类型，可选：试用版 / 基础版 / 升级版 / 旗舰版")


def admin_create_codes(count: int = 1, plan: str = "standard", note: str = "", created_by: str = "admin") -> list[dict[str, Any]]:
    store.ensure_db()
    plan = _normalize_plan(plan)
    note = str(note or "")[:100]
    try:
        n = max(1, min(int(count or 1), 200))
    except (TypeError, ValueError):
        n = 1
    out: list[dict[str, Any]] = []
    with store.tx() as conn:
        now = store.now_iso()
        for _ in range(n):
            for _try in range(20):
                code = _gen_code()
                if not conn.execute("SELECT 1 FROM activation_codes WHERE code=?", (code,)).fetchone():
                    break
            else:
                raise PlatformError(500, "生成激活码失败，请重试")
            conn.execute(
                "INSERT INTO activation_codes(code,plan,status,note,created_by,created_at) VALUES(?,?,?,?,?,?)",
                (code, plan, "unused", note, created_by, now),
            )
            out.append({"code": code, "plan": plan, "planLabel": PLAN_LABELS[plan], "status": "unused", "note": note, "createdAt": now})
    return out


def admin_list_codes(status: str | None = None, q: str = "", limit: int = 200) -> list[dict[str, Any]]:
    store.ensure_db()
    sql = (
        "SELECT c.*, u.name AS user_name, u.id AS user_id FROM activation_codes c"
        " LEFT JOIN users u ON u.code=c.code WHERE 1=1"
    )
    args: list[Any] = []
    if status:
        sql += " AND c.status=?"
        args.append(status)
    if q:
        sql += " AND (c.code LIKE ? OR c.note LIKE ? OR IFNULL(u.name,'') LIKE ?)"
        like = f"%{q}%"
        args += [like, like, like]
    sql += " ORDER BY c.created_at DESC LIMIT ?"
    args.append(max(1, min(int(limit or 200), 500)))
    with store.read() as conn:
        rows = conn.execute(sql, args).fetchall()
    return [
        {"code": r["code"], "plan": r["plan"],
         "planLabel": PLAN_LABELS.get(str(r["plan"] or ""), str(r["plan"] or "")),
         "status": r["status"], "note": r["note"],
         "createdAt": r["created_at"], "usedAt": r["used_at"], "userId": r["user_id"] or "",
         "userName": r["user_name"] or ""}
        for r in rows
    ]


def admin_update_code(code: str, plan: str | None = None, note: str | None = None) -> dict[str, Any]:
    """编辑激活码的版本 / 备注（不改激活码本身，已使用的码也允许修正版本）。"""
    store.ensure_db()
    c = _normalize_code(code)
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM activation_codes WHERE code=?", (c,)).fetchone()
        if row is None:
            raise PlatformError(404, "激活码不存在")
        new_plan = _normalize_plan(plan) if plan is not None else str(row["plan"] or "standard")
        new_note = str(note)[:100] if note is not None else str(row["note"] or "")
        conn.execute("UPDATE activation_codes SET plan=?, note=? WHERE code=?", (new_plan, new_note, c))
    return {"ok": True, "code": c, "plan": new_plan, "planLabel": PLAN_LABELS.get(new_plan, new_plan), "note": new_note}


def admin_disable_code(code: str) -> dict[str, Any]:
    store.ensure_db()
    c = _normalize_code(code)
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM activation_codes WHERE code=?", (c,)).fetchone()
        if row is None:
            raise PlatformError(404, "激活码不存在")
        if row["status"] == "used":
            raise PlatformError(400, "激活码已被使用，不能停用（可停用对应账号）")
        conn.execute("UPDATE activation_codes SET status='disabled' WHERE code=?", (c,))
    return {"ok": True}


def _normalize_code_list(codes: Any, limit: int = 500) -> list[str]:
    """批量操作的激活码归一化：去重、去空白；拒绝空列表与超量。"""
    if not isinstance(codes, (list, tuple)):
        raise PlatformError(400, "codes 必须是激活码列表")
    out: list[str] = []
    seen: set[str] = set()
    for raw in codes:
        c = _normalize_code(raw)
        if not c or c in seen:
            continue
        seen.add(c)
        out.append(c)
    if not out:
        raise PlatformError(400, "请先选择至少一个激活码")
    if len(out) > limit:
        raise PlatformError(400, f"一次最多批量处理 {limit} 个激活码")
    return out


def admin_batch_update_codes(codes: Any, plan: Any = None, note: Any = None) -> dict[str, Any]:
    """批量修改激活码的版本 / 备注（同一事务；已使用的码也允许修正版本）。

    plan=None 表示不改版本；note=None 表示不改备注（note="" 表示清空备注）。
    """
    store.ensure_db()
    norm = _normalize_code_list(codes)
    if plan is None and note is None:
        raise PlatformError(400, "没有需要修改的内容")
    new_plan = _normalize_plan(plan) if plan is not None else None
    new_note = str(note)[:100] if note is not None else None
    sets: list[str] = []
    params: list[Any] = []
    if new_plan is not None:
        sets.append("plan=?")
        params.append(new_plan)
    if new_note is not None:
        sets.append("note=?")
        params.append(new_note)
    ph = ",".join("?" for _ in norm)
    with store.tx() as conn:
        rows = conn.execute(f"SELECT code FROM activation_codes WHERE code IN ({ph})", norm).fetchall()
        existing = [str(r["code"]) for r in rows]
        if not existing:
            raise PlatformError(404, "激活码不存在")
        found = set(existing)
        skipped = [c for c in norm if c not in found]
        conn.execute(
            f"UPDATE activation_codes SET {', '.join(sets)} WHERE code IN ({','.join('?' for _ in existing)})",
            params + existing,
        )
    out: dict[str, Any] = {"ok": True, "updated": len(existing), "skipped": skipped}
    if new_plan is not None:
        out["plan"] = new_plan
        out["planLabel"] = PLAN_LABELS.get(new_plan, new_plan)
    if new_note is not None:
        out["note"] = new_note
    return out


def admin_batch_disable_codes(codes: Any) -> dict[str, Any]:
    """批量停用激活码：仅未使用（unused）的码会被停用，已激活/已停用的自动跳过。"""
    store.ensure_db()
    norm = _normalize_code_list(codes)
    ph = ",".join("?" for _ in norm)
    with store.tx() as conn:
        rows = conn.execute(f"SELECT code, status FROM activation_codes WHERE code IN ({ph})", norm).fetchall()
        status_by_code = {str(r["code"]): str(r["status"]) for r in rows}
        can = [c for c in norm if status_by_code.get(c) == "unused"]
        if can:
            conn.execute(
                f"UPDATE activation_codes SET status='disabled' WHERE code IN ({','.join('?' for _ in can)})",
                can,
            )
    return {
        "ok": True,
        "disabled": len(can),
        "skipped": len(norm) - len(can),
        "missing": [c for c in norm if c not in status_by_code],
    }


def admin_list_users(q: str = "", limit: int = 200) -> list[dict[str, Any]]:
    store.ensure_db()
    sql = "SELECT * FROM users WHERE 1=1"
    args: list[Any] = []
    if q:
        like = f"%{q}%"
        sql += " AND (code LIKE ? OR name LIKE ?)"
        args += [like, like]
    sql += " ORDER BY created_at DESC LIMIT ?"
    args.append(max(1, min(int(limit or 200), 500)))
    with store.read() as conn:
        rows = conn.execute(sql, args).fetchall()
        out = []
        for r in rows:
            d = _profile(conn, r)
            out.append(d)
        return out


def admin_adjust_balance(user_id: str, amount_cents: int, memo: str = "", admin: str = "admin") -> dict[str, Any]:
    store.ensure_db()
    try:
        amt = int(amount_cents)
    except (TypeError, ValueError):
        raise PlatformError(400, "金额必须是整数（分）") from None
    if amt == 0:
        raise PlatformError(400, "调整金额不能为 0")
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
        if row is None:
            raise PlatformError(404, "账号不存在")
        new_bal = _append_ledger(conn, user_id, "adjust", amt, ref=admin, memo=str(memo or "运营调整")[:100])
    return {"ok": True, "balanceCents": new_bal}


def admin_set_user_status(user_id: str, status: str) -> dict[str, Any]:
    store.ensure_db()
    if status not in ("active", "disabled"):
        raise PlatformError(400, "状态不合法")
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
        if row is None:
            raise PlatformError(404, "账号不存在")
        conn.execute("UPDATE users SET status=? WHERE id=?", (status, user_id))
        if status == "disabled":
            conn.execute("DELETE FROM sessions WHERE user_id=?", (user_id,))
    return {"ok": True}


def admin_unbind_machine(user_id: str) -> dict[str, Any]:
    """运营解绑设备：清空机器码并注销全部会话，客户换机后可用激活码+密码重新绑定。"""
    store.ensure_db()
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
        if row is None:
            raise PlatformError(404, "账号不存在")
        conn.execute("UPDATE users SET machine_code='' WHERE id=?", (user_id,))
        conn.execute("DELETE FROM sessions WHERE user_id=?", (user_id,))
    return {"ok": True}


def admin_reset_password(user_id: str, new_password: str) -> dict[str, Any]:
    store.ensure_db()
    pw = str(new_password or "")
    if len(pw) < 6 or len(pw) > 64:
        raise PlatformError(400, "密码长度需为 6~64 位")
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
        if row is None:
            raise PlatformError(404, "账号不存在")
        salt = secrets.token_hex(16)
        conn.execute("UPDATE users SET salt=?, password_hash=? WHERE id=?", (salt, _hash_password(pw, salt), user_id))
        conn.execute("DELETE FROM sessions WHERE user_id=?", (user_id,))
    return {"ok": True}


def admin_list_orders(status: str | None = None, limit: int = 100) -> list[dict[str, Any]]:
    store.ensure_db()
    sql = (
        "SELECT o.*, u.name AS user_name, u.code AS user_code FROM recharge_orders o"
        " LEFT JOIN users u ON u.id=o.user_id WHERE 1=1"
    )
    args: list[Any] = []
    if status:
        sql += " AND o.status=?"
        args.append(status)
    sql += " ORDER BY o.created_at DESC LIMIT ?"
    args.append(max(1, min(int(limit or 100), 300)))
    with store.read() as conn:
        rows = conn.execute(sql, args).fetchall()
    out = []
    for r in rows:
        d = _order_public(r)
        d["userId"] = r["user_id"]
        d["userName"] = r["user_name"] or ""
        d["userCode"] = r["user_code"] or ""
        out.append(d)
    return out


def admin_upsert_package(data: dict[str, Any]) -> dict[str, Any]:
    store.ensure_db()
    pid = str(data.get("id") or "").strip() or ("pkg_" + secrets.token_hex(4))
    title = str(data.get("title") or "").strip()
    try:
        amount = int(data.get("amountCents") or 0)
        bonus = int(data.get("bonusCents") or 0)
        sort = int(data.get("sort") or 100)
    except (TypeError, ValueError):
        raise PlatformError(400, "金额/排序必须是整数") from None
    if not title or amount <= 0 or bonus < 0:
        raise PlatformError(400, "套餐名称必填，金额需大于 0，赠送不能为负")
    enabled = 1 if data.get("enabled", True) else 0
    if not re.fullmatch(r"[A-Za-z0-9_-]{2,32}", pid):
        raise PlatformError(400, "套餐编号只能包含字母、数字、下划线和短横线")
    with store.tx() as conn:
        conn.execute(
            "INSERT INTO recharge_packages(id,title,amount_cents,bonus_cents,enabled,sort) VALUES(?,?,?,?,?,?)"
            " ON CONFLICT(id) DO UPDATE SET title=excluded.title, amount_cents=excluded.amount_cents,"
            " bonus_cents=excluded.bonus_cents, enabled=excluded.enabled, sort=excluded.sort",
            (pid, title[:40], amount, bonus, enabled, sort),
        )
    return {"ok": True, "id": pid}


def admin_delete_package(pid: str) -> dict[str, Any]:
    store.ensure_db()
    with store.tx() as conn:
        conn.execute("DELETE FROM recharge_packages WHERE id=?", (pid,))
    return {"ok": True}


def admin_create_redeem_codes(count: int = 1, amount_cents: int = 0, bonus_cents: int = 0, note: str = "", created_by: str = "admin") -> list[dict[str, Any]]:
    store.ensure_db()
    try:
        n = max(1, min(int(count or 1), 200))
        amt = int(amount_cents or 0)
        bonus = int(bonus_cents or 0)
    except (TypeError, ValueError):
        raise PlatformError(400, "数量/金额必须是整数") from None
    if amt <= 0 or bonus < 0:
        raise PlatformError(400, "卡密面额需大于 0")
    batch = "rc_" + secrets.token_hex(4)
    out: list[dict[str, Any]] = []
    with store.tx() as conn:
        now = store.now_iso()
        for _ in range(n):
            for _try in range(20):
                code = "RC-" + "".join(secrets.choice(CODE_ALPHABET) for _ in range(12))
                code = code[:4] + "-" + code[4:8] + "-" + code[8:12] + "-" + code[12:]
                if not conn.execute("SELECT 1 FROM redeem_codes WHERE code=?", (code,)).fetchone():
                    break
            else:
                raise PlatformError(500, "生成卡密失败，请重试")
            conn.execute(
                "INSERT INTO redeem_codes(code,amount_cents,bonus_cents,status,batch,note,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)",
                (code, amt, bonus, "unused", batch, str(note or "")[:100], created_by, now),
            )
            out.append({"code": code, "amountCents": amt, "bonusCents": bonus, "status": "unused", "batch": batch, "createdAt": now})
    return out


def admin_list_redeem_codes(status: str | None = None, limit: int = 200) -> list[dict[str, Any]]:
    store.ensure_db()
    sql = "SELECT r.*, u.name AS user_name FROM redeem_codes r LEFT JOIN users u ON u.id=r.used_by WHERE 1=1"
    args: list[Any] = []
    if status:
        sql += " AND r.status=?"
        args.append(status)
    sql += " ORDER BY r.created_at DESC LIMIT ?"
    args.append(max(1, min(int(limit or 200), 500)))
    with store.read() as conn:
        rows = conn.execute(sql, args).fetchall()
    return [
        {"code": r["code"], "amountCents": r["amount_cents"], "bonusCents": r["bonus_cents"], "status": r["status"],
         "batch": r["batch"], "note": r["note"], "createdAt": r["created_at"], "usedAt": r["used_at"],
         "usedByName": r["user_name"] or ""}
        for r in rows
    ]


def admin_disable_redeem_code(code: str) -> dict[str, Any]:
    store.ensure_db()
    c = _normalize_code(code)
    with store.tx() as conn:
        row = conn.execute("SELECT * FROM redeem_codes WHERE code=?", (c,)).fetchone()
        if row is None:
            raise PlatformError(404, "卡密不存在")
        if row["status"] == "used":
            raise PlatformError(400, "卡密已使用，不能作废")
        conn.execute("UPDATE redeem_codes SET status='disabled' WHERE code=?", (c,))
    return {"ok": True}


def admin_list_price_rules() -> list[dict[str, Any]]:
    store.ensure_db()
    with store.read() as conn:
        rows = conn.execute("SELECT * FROM price_rules ORDER BY sort ASC, key ASC").fetchall()
    return [
        {"key": r["key"], "label": r["label"], "module": r["module"], "unit": r["unit"],
         "unitField": r["unit_field"], "priceCents": r["price_cents"], "enabled": bool(r["enabled"]),
         "sort": r["sort"], "updatedAt": r["updated_at"]}
        for r in rows
    ]


def admin_upsert_price_rule(data: dict[str, Any]) -> dict[str, Any]:
    store.ensure_db()
    key = str(data.get("key") or "").strip()
    label = str(data.get("label") or "").strip()
    if not re.fullmatch(r"(model:[A-Za-z0-9_-]{2,80}|[a-z]+:[a-z_]+)", key):
        raise PlatformError(400, "规则键格式应为 模块:类型（如 video:video）或 model:<模型ID>")
    if not label:
        raise PlatformError(400, "名称必填")
    try:
        price = int(data.get("priceCents") or 0)
        sort = int(data.get("sort") or 100)
    except (TypeError, ValueError):
        raise PlatformError(400, "价格/排序必须是整数（分）") from None
    if price <= 0:
        raise PlatformError(400, "单价必须大于 0")
    module = str(data.get("module") or (key.split(":", 1)[0] if not key.startswith("model:") else ""))[:20]
    unit = str(data.get("unit") or "次")[:10]
    unit_field = str(data.get("unitField") or "")[:40]
    enabled = 1 if data.get("enabled", True) else 0
    with store.tx() as conn:
        conn.execute(
            "INSERT INTO price_rules(key,label,module,unit,unit_field,price_cents,enabled,sort,updated_at) VALUES(?,?,?,?,?,?,?,?,?)"
            " ON CONFLICT(key) DO UPDATE SET label=excluded.label, module=excluded.module, unit=excluded.unit,"
            " unit_field=excluded.unit_field, price_cents=excluded.price_cents, enabled=excluded.enabled,"
            " sort=excluded.sort, updated_at=excluded.updated_at",
            (key, label[:60], module, unit, unit_field, price, enabled, sort, store.now_iso()),
        )
    return {"ok": True, "key": key}


def admin_delete_price_rule(key: str) -> dict[str, Any]:
    store.ensure_db()
    with store.tx() as conn:
        conn.execute("DELETE FROM price_rules WHERE key=?", (key,))
    return {"ok": True}


def _mask_key(k: str) -> str:
    s = str(k or "")
    if len(s) <= 10:
        return s[:2] + "****"
    return s[:6] + "****" + s[-4:]


def admin_list_upstream_keys() -> list[dict[str, Any]]:
    store.ensure_db()
    with store.read() as conn:
        rows = conn.execute("SELECT * FROM upstream_keys ORDER BY priority ASC, id ASC").fetchall()
    return [
        {"id": r["id"], "label": r["label"], "masked": _mask_key(r["api_key"]), "status": r["status"],
         "priority": r["priority"], "lastUsedAt": r["last_used_at"], "lastError": r["last_error"], "createdAt": r["created_at"]}
        for r in rows
    ]


def admin_add_upstream_key(api_key: str, label: str = "", priority: int = 100) -> dict[str, Any]:
    store.ensure_db()
    key = str(api_key or "").strip()
    if len(key) < 12:
        raise PlatformError(400, "请填写有效的上游平台 Key")
    with store.tx() as conn:
        cur = conn.execute(
            "INSERT INTO upstream_keys(provider,label,api_key,status,priority,created_at) VALUES('panda',?,?,'active',?,?)",
            (str(label or "")[:40], key, int(priority or 100), store.now_iso()),
        )
    return {"ok": True, "id": cur.lastrowid}


def admin_set_upstream_key_status(key_id: int, status: str) -> dict[str, Any]:
    store.ensure_db()
    if status not in ("active", "disabled"):
        raise PlatformError(400, "状态不合法")
    with store.tx() as conn:
        conn.execute("UPDATE upstream_keys SET status=? WHERE id=?", (status, int(key_id)))
    return {"ok": True}


def admin_delete_upstream_key(key_id: int) -> dict[str, Any]:
    store.ensure_db()
    with store.tx() as conn:
        conn.execute("DELETE FROM upstream_keys WHERE id=?", (int(key_id),))
    return {"ok": True}


MAX_PAYMENT_QRS = 9
MAX_QR_TITLE_LEN = 20


def _qr_url(qid: str, fname: str) -> str:
    return "/api/platform/recharge/qr/" + qid + "?v=" + fname


def _qr_list() -> list[dict[str, str]]:
    """收款码列表（支持多张）：[{id, file}]；兼容旧版单张 payment_qr 设置。"""
    items: list[dict[str, str]] = []
    raw = store.get_setting("payment_qrs", "").strip()
    if raw:
        try:
            arr = json.loads(raw)
        except (ValueError, TypeError):
            arr = []
        if isinstance(arr, list):
            for it in arr:
                if not isinstance(it, dict) or not it.get("id") or not it.get("file"):
                    continue
                fname = str(it["file"])
                if "/" in fname or "\\" in fname or ".." in fname:
                    continue
                qid = re.sub(r"[^a-zA-Z0-9_-]", "", str(it["id"]))
                if qid:
                    items.append({"id": qid, "file": fname, "title": str(it.get("title") or "").strip()[:MAX_QR_TITLE_LEN]})
    if not items:
        legacy = store.get_setting("payment_qr", "").strip()
        if legacy and "/" not in legacy and "\\" not in legacy and ".." not in legacy:
            items = [{"id": "legacy", "file": legacy, "title": ""}]
    root = store.platform_root()
    return [it for it in items if (root / it["file"]).is_file()]


def _qr_public(items: list[dict[str, str]]) -> list[dict[str, str]]:
    return [{"id": it["id"], "url": _qr_url(it["id"], it["file"]), "title": it.get("title", "")} for it in items]


def _save_qr_list(items: list[dict[str, str]]) -> None:
    store.set_setting("payment_qrs", json.dumps(items, ensure_ascii=False))
    # 旧字段保留第一张文件名，兼容老客户端与 public_config 的缓存版本号
    store.set_setting("payment_qr", items[0]["file"] if items else "")


def admin_get_settings() -> dict[str, Any]:
    store.ensure_db()
    data = store.get_settings(("platform_name", "recharge_info", "payment_accounts"))
    qrs = _qr_list()
    return {
        "platformName": data.get("platform_name", ""),
        "rechargeInfo": data.get("recharge_info", ""),
        "paymentAccounts": data.get("payment_accounts", ""),
        "hasQr": bool(qrs),
        "qrVersion": qrs[0]["file"] if qrs else "",
        "qrs": _qr_public(qrs),
        "maxQrs": MAX_PAYMENT_QRS,
    }


def admin_save_settings(data: dict[str, Any]) -> dict[str, Any]:
    store.ensure_db()
    mapping = {"platformName": "platform_name", "rechargeInfo": "recharge_info", "paymentAccounts": "payment_accounts"}
    for k, sk in mapping.items():
        if k in data:
            store.set_setting(sk, str(data[k] or "")[:2000])
    return admin_get_settings()


def admin_set_payment_qr(image_bytes: bytes, content_type: str, title: str = "") -> dict[str, Any]:
    """上传一张收款码（追加到列表，最多 MAX_PAYMENT_QRS 张）。title 为可选标题（如「微信」）。"""
    store.ensure_db()
    if not image_bytes:
        raise PlatformError(400, "请选择收款码图片")
    if len(image_bytes) > 5 * 1024 * 1024:
        raise PlatformError(413, "收款码图片不能超过 5MB")
    items = _qr_list()
    if len(items) >= MAX_PAYMENT_QRS:
        raise PlatformError(400, "最多上传 %d 张收款码图片，请先删除不用的" % MAX_PAYMENT_QRS)
    ext = ".png"
    ct = (content_type or "").lower()
    if "jpeg" in ct or "jpg" in ct:
        ext = ".jpg"
    elif "webp" in ct:
        ext = ".webp"
    root = store.platform_root()
    root.mkdir(parents=True, exist_ok=True)
    qid = secrets.token_hex(4)
    fname = "payment_qr_%s%s" % (qid, ext)
    (root / fname).write_bytes(image_bytes)
    items.append({"id": qid, "file": fname, "title": str(title or "").strip()[:MAX_QR_TITLE_LEN]})
    _save_qr_list(items)
    return admin_get_settings()


def admin_rename_payment_qr(qr_id: str, title: Any) -> dict[str, Any]:
    """修改某张收款码的标题（如：微信 / 支付宝），允许置空。"""
    store.ensure_db()
    qid = str(qr_id or "").strip()
    t = str(title or "").strip()[:MAX_QR_TITLE_LEN]
    items = _qr_list()
    hit = False
    for it in items:
        if it["id"] == qid:
            it["title"] = t
            hit = True
            break
    if not hit:
        raise PlatformError(404, "收款码不存在或已删除")
    _save_qr_list(items)
    return admin_get_settings()


def admin_delete_payment_qr(qr_id: str) -> dict[str, Any]:
    store.ensure_db()
    qid = str(qr_id or "").strip()
    items = _qr_list()
    keep = [it for it in items if it["id"] != qid]
    if len(keep) == len(items):
        raise PlatformError(404, "收款码不存在或已删除")
    _save_qr_list(keep)
    kept_files = {it["file"] for it in keep}
    for it in items:
        if it["id"] == qid and it["file"] not in kept_files:
            try:
                (store.platform_root() / it["file"]).unlink()
            except OSError:
                pass
    return admin_get_settings()


def payment_qr_file() -> Path | None:
    """兼容旧接口：返回第一张收款码。"""
    items = _qr_list()
    if not items:
        return None
    p = store.platform_root() / items[0]["file"]
    return p if p.is_file() else None


def payment_qr_file_by_id(qr_id: str) -> Path | None:
    qid = str(qr_id or "").strip()
    for it in _qr_list():
        if it["id"] == qid:
            p = store.platform_root() / it["file"]
            return p if p.is_file() else None
    return None


def qr_media_type(path: Path) -> str:
    return {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
    }.get(path.suffix.lower(), "application/octet-stream")


def public_config() -> dict[str, Any]:
    """门户公开配置（未登录可读）。"""
    store.ensure_db()
    items = _qr_list()
    return {
        "platformName": store.get_setting("platform_name", "AI 创作平台"),
        "modules": [{"key": k, "label": MODULES[k]} for k in MODULE_ORDER],
        "qrVersion": items[0]["file"] if items else "",
    }


def recharge_info(user_id: str) -> dict[str, Any]:
    data = store.get_settings(("recharge_info", "payment_accounts"))
    pub = _qr_public(_qr_list())
    return {
        "rechargeInfo": data.get("recharge_info", ""),
        "paymentAccounts": data.get("payment_accounts", ""),
        "hasQr": bool(pub),
        "qrUrl": pub[0]["url"] if pub else "",
        "qrs": pub,
    }
