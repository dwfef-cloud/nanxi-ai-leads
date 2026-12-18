"""账号头像落盘与出口。

背景：accounts 表原来只有 avatar_hue（前端拿首字+色块凑的头像），页面看着像
「假头像」。桌面壳在创作者中心抓本人资料时能顺手读到头像地址（profile-sync），
这里负责：

  1. 给老库补 `accounts.avatar` 列（幂等 ALTER TABLE，不改已有数据）；
  2. 收到壳传来的头像地址后**下载到本地** data/accounts_avatars/<id>.<ext>：
     抖音 CDN 头像地址带签名有效期，直接存 URL 过几天就 404；本地文件不会过期。
     下载失败（断网/CDN 拦）则退而存远端 URL，前端照样能显示；
  3. 把库里存的原始值翻译成前端可直接用的地址：
       local:<ts>   -> /api/accounts/avatar/<id>?v=<ts>   （本地文件，带版本号防缓存）
       url:<https>  -> <https>
       ''           -> ''（前端回退首字色块）

合规：只处理用户本人账号、创作者中心页面上已展示的头像，不做平台接口请求。
"""
from __future__ import annotations

import re
import sqlite3
import time
import urllib.request
from pathlib import Path

AVATAR_DIR_NAME = "accounts_avatars"
_AVATAR_MAX_BYTES = 2 * 1024 * 1024
_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
       "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36")
_SAFE_ID = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
_EXT_CTYPE = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
              ".webp": "image/webp", ".gif": "image/gif"}


def ensure_column(conn: sqlite3.Connection) -> bool:
    """老库补 accounts.avatar 列；已存在返回 False。"""
    try:
        cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(accounts)").fetchall()}
    except sqlite3.Error:
        return False
    if not cols or "avatar" in cols:
        return False
    try:
        conn.execute("ALTER TABLE accounts ADD COLUMN avatar TEXT NOT NULL DEFAULT ''")
        return True
    except sqlite3.Error:
        return False


def avatar_public(account_id: object, raw: object) -> str:
    """库里存的原始值 -> 页面可用地址。"""
    text = str(raw or "").strip()
    if not text:
        return ""
    if text.startswith("local:"):
        stamp = text[6:].strip() or "0"
        return f"/api/accounts/avatar/{account_id}?v={stamp}"
    if text.startswith("url:"):
        return text[4:].strip()
    if text.startswith("http://") or text.startswith("https://"):
        return text
    return ""


def _download(url: str) -> tuple[bytes, str] | None:
    """下载头像字节；返回 (data, ext)，失败返回 None。"""
    if not re.match(r"^https?://", url or "", re.I):
        return None
    req = urllib.request.Request(url, headers={
        "User-Agent": _UA, "Referer": "https://creator.douyin.com/",
        "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    })
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:  # noqa: S310 - 只取用户本人头像地址
            ctype = str(resp.headers.get("Content-Type") or "").lower()
            data = resp.read(_AVATAR_MAX_BYTES + 1)
    except Exception:  # noqa: BLE001 - 网络失败走远端 URL 兜底
        return None
    if not data or len(data) > _AVATAR_MAX_BYTES:
        return None
    ext = ""
    if data[:8] == b"\x89PNG\r\n\x1a\n" or "png" in ctype:
        ext = ".png"
    elif (data[:4] == b"RIFF" and data[8:12] == b"WEBP") or "webp" in ctype:
        ext = ".webp"
    elif data[:6] in (b"GIF87a", b"GIF89a") or "gif" in ctype:
        ext = ".gif"
    elif data[:2] == b"\xff\xd8" or "jpeg" in ctype or "jpg" in ctype:
        ext = ".jpg"
    else:
        return None
    return data, ext


def avatar_dir(db_path: Path | str) -> Path:
    return Path(db_path).resolve().parent / AVATAR_DIR_NAME


def save_avatar(db_path: Path | str, account_id: str, url: str) -> str:
    """下载并落盘头像，返回应写入 accounts.avatar 的原始值（不会抛异常）。"""
    aid = str(account_id or "").strip()
    link = str(url or "").strip()[:900]
    if not _SAFE_ID.match(aid) or not link:
        return ""
    got = _download(link)
    if got:
        data, ext = got
        try:
            folder = avatar_dir(db_path)
            folder.mkdir(parents=True, exist_ok=True)
            for old in folder.glob(aid + ".*"):
                if old.is_file():
                    try:
                        old.unlink()
                    except OSError:
                        pass
            (folder / (aid + ext)).write_bytes(data)
            return f"local:{int(time.time() * 1000)}"
        except OSError:
            pass
    # 落盘失败：退回远端地址（页面 img 直接加载，CSP 已放行 https:）
    return f"url:{link}"


def read_avatar(db_path: Path | str, account_id: str) -> tuple[bytes, str] | None:
    """读本地头像文件，返回 (bytes, content_type)；没有返回 None。"""
    aid = str(account_id or "").strip()
    if not _SAFE_ID.match(aid):
        return None
    folder = avatar_dir(db_path)
    if not folder.is_dir():
        return None
    for path in sorted(folder.glob(aid + ".*")):
        ctype = _EXT_CTYPE.get(path.suffix.lower())
        if not ctype or not path.is_file():
            continue
        try:
            data = path.read_bytes()
        except OSError:
            continue
        if data and len(data) <= _AVATAR_MAX_BYTES:
            return data, ctype
    return None
