"""后台控制台鉴权：口令哈希 + 会话令牌 + 失败锁定。

要点：
  · 口令只存 PBKDF2-HMAC-SHA256 哈希，不存明文。
  · 首次启动自动生成 16 位强口令，写入 data/admin_initial_password.txt
    （登录后建议改密并删除该文件），同时打到启动日志。
  · 会话令牌磁盘只存 sha256 摘要（不存明文），30 天有效、每次校验滑动续期，
    服务重启不掉线——管理员自己的浏览器登录一次后长期免口令。
  · 同一来源连续 5 次失败锁定 60 秒。
"""
from __future__ import annotations

import hashlib
import ipaddress
import json
import os
import secrets
import threading
import time
from pathlib import Path

from app.paths import DATA_DIR

CRED_FILE = Path(os.getenv("ADMIN_CRED_FILE", str(DATA_DIR / "admin_credentials.json")))
INITIAL_PW_FILE = Path(os.getenv("ADMIN_INITIAL_PW_FILE", str(DATA_DIR / "admin_initial_password.txt")))

ITERATIONS = 200_000
# 登录会话有效期（默认 30 天，使用中滑动续期）；可用 ADMIN_SESSION_TTL 覆盖
SESSION_TTL = int(os.getenv("ADMIN_SESSION_TTL", str(30 * 24 * 3600)))
# 已签发会话的持久化文件：只存令牌 sha256 摘要，服务重启后仍有效
SESSION_FILE = Path(os.getenv("ADMIN_SESSION_FILE", str(CRED_FILE.parent / "admin_sessions.json")))
MAX_SESSIONS = 50
MAX_FAILS = 5
LOCK_SECONDS = 60

_LOCK = threading.RLock()
_SESSIONS: dict[str, float] = {}  # token 的 sha256 摘要 -> 过期时间戳
_FAILS: dict[str, tuple[int, float]] = {}


# ---------- 免密登录（本机） ----------
def _is_loopback(host: str | None) -> bool:
    h = (host or "").strip()
    if h == "testclient":  # Starlette TestClient 的合成来源
        return True
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


def auto_login_allowed(client_host: str | None, forwarded_for: str = "") -> bool:
    """免密登录放行判断。

    默认只放行「本机回环直连」：本机桌面软件 / 本机浏览器打开运营后台无需口令。
    · 经本机反向代理转发的远端请求（X-Forwarded-For 含非回环地址）一律拒绝；
    · 如确需局域网 / 远端也免密（自担风险），显式设 ADMIN_FREE_LOGIN=1。
    """
    if os.getenv("ADMIN_FREE_LOGIN", "").strip().lower() in {"1", "true", "yes", "on"}:
        return True
    if not _is_loopback(client_host):
        return False
    hops = [h.strip() for h in (forwarded_for or "").split(",") if h.strip()]
    return all(_is_loopback(h) for h in hops)


# ---------- 口令 ----------
def _hash(password: str, salt: str) -> str:
    return hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), bytes.fromhex(salt), ITERATIONS
    ).hex()


def _write_cred(password: str) -> dict:
    salt = secrets.token_hex(16)
    rec = {"salt": salt, "hash": _hash(password, salt), "iterations": ITERATIONS,
           "updated_at": int(time.time())}
    CRED_FILE.parent.mkdir(parents=True, exist_ok=True)
    CRED_FILE.write_text(json.dumps(rec, ensure_ascii=False, indent=2), encoding="utf-8")
    try:
        os.chmod(CRED_FILE, 0o600)
    except OSError:
        pass
    return rec


def init_credentials() -> str | None:
    """确保凭据存在。返回首次生成的明文口令（仅首次返回，用于提示管理员）。"""
    env_pw = os.getenv("ADMIN_PASSWORD", "").strip()
    if env_pw:
        if not CRED_FILE.is_file():
            _write_cred(env_pw)
        return None
    if CRED_FILE.is_file():
        return None
    pw = secrets.token_urlsafe(12)  # 16 位
    _write_cred(pw)
    INITIAL_PW_FILE.write_text(
        "后台初始口令（首次登录后请修改并删除本文件）\n"
        f"口令：{pw}\n"
        "登录地址：http://127.0.0.1:8899/admin/\n",
        encoding="utf-8",
    )
    return pw


def verify_password(password: str) -> bool:
    if not CRED_FILE.is_file():
        init_credentials()
    try:
        rec = json.loads(CRED_FILE.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    expected = rec.get("hash", "")
    got = _hash(password or "", rec.get("salt", ""))
    return secrets.compare_digest(expected, got)


def change_password(old: str, new: str) -> tuple[bool, str]:
    if not verify_password(old):
        return False, "原口令不正确"
    if len(new or "") < 8:
        return False, "新口令至少 8 位"
    _write_cred(new)
    revoke_all_tokens()  # 改密后所有设备（含已记住的浏览器）需重新登录
    if INITIAL_PW_FILE.is_file():
        try:
            INITIAL_PW_FILE.unlink()
        except OSError:
            pass
    return True, "口令已更新，请用新口令重新登录"


# ---------- 会话 ----------
def _token_digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _save_sessions_locked() -> None:
    """把内存会话落盘（调用方须已持有 _LOCK）。仅保留未过期的最新 MAX_SESSIONS 条。"""
    now = time.time()
    for digest in [d for d, exp in _SESSIONS.items() if exp <= now]:
        _SESSIONS.pop(digest, None)
    items = sorted(_SESSIONS.items(), key=lambda kv: kv[1], reverse=True)[:MAX_SESSIONS]
    _SESSIONS.clear()
    _SESSIONS.update(dict(items))
    try:
        SESSION_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = SESSION_FILE.with_name(SESSION_FILE.name + ".tmp")
        tmp.write_text(
            json.dumps({"sessions": _SESSIONS}, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        os.replace(tmp, SESSION_FILE)
        try:
            os.chmod(SESSION_FILE, 0o600)
        except OSError:
            pass
    except OSError:
        pass  # 落盘失败不影响本次进程内使用


def _load_sessions() -> None:
    if not SESSION_FILE.is_file():
        return
    try:
        data = json.loads(SESSION_FILE.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return
    raw = data.get("sessions") if isinstance(data, dict) else None
    if not isinstance(raw, dict):
        return
    now = time.time()
    with _LOCK:
        for digest, exp in raw.items():
            try:
                exp_f = float(exp)
            except (TypeError, ValueError):
                continue
            if isinstance(digest, str) and len(digest) == 64 and exp_f > now:
                _SESSIONS.setdefault(digest, exp_f)


def issue_token(ttl: int | None = None) -> str:
    token = secrets.token_urlsafe(32)
    exp = time.time() + (ttl if ttl is not None else SESSION_TTL)
    with _LOCK:
        _SESSIONS[_token_digest(token)] = exp
        _save_sessions_locked()
    return token


def check_token(token: str | None) -> bool:
    if not token:
        return False
    digest = _token_digest(token)
    now = time.time()
    with _LOCK:
        exp = _SESSIONS.get(digest)
        if not exp:
            return False
        if exp < now:
            _SESSIONS.pop(digest, None)
            _save_sessions_locked()
            return False
        # 滑动续期：剩余不足一半时续满，常用浏览器不会莫名掉线
        if exp - now < SESSION_TTL / 2:
            _SESSIONS[digest] = now + SESSION_TTL
            _save_sessions_locked()
        return True


def revoke_token(token: str | None) -> None:
    if not token:
        return
    with _LOCK:
        if _SESSIONS.pop(_token_digest(token), None) is not None:
            _save_sessions_locked()


def revoke_all_tokens() -> None:
    with _LOCK:
        _SESSIONS.clear()
        _save_sessions_locked()


_load_sessions()


# ---------- 失败锁定 ----------
def is_locked(source: str) -> tuple[bool, int]:
    with _LOCK:
        fails, until = _FAILS.get(source, (0, 0.0))
        if until and until > time.time():
            return True, int(until - time.time())
        return False, 0


def record_fail(source: str) -> None:
    with _LOCK:
        fails, _ = _FAILS.get(source, (0, 0.0))
        fails += 1
        until = time.time() + LOCK_SECONDS if fails >= MAX_FAILS else 0.0
        _FAILS[source] = (0 if until else fails, until)


def clear_fails(source: str) -> None:
    with _LOCK:
        _FAILS.pop(source, None)
