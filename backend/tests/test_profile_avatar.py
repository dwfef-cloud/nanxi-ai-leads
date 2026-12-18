"""账号头像：资料同步落盘 / 远端兜底 / 出口地址 / 老库兼容。"""
from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from app.api import account_pool, avatar_store, ipc_bridge, profile_sync


@pytest.fixture()
def db(tmp_path, monkeypatch):
    path = tmp_path / "lead_system.db"
    con = sqlite3.connect(path)
    con.executescript("""
        CREATE TABLE accounts (id TEXT PRIMARY KEY, name TEXT, nickname TEXT,
            platform TEXT, status TEXT, notes TEXT, created_at TEXT, updated_at TEXT,
            profile_dir TEXT, limit_status TEXT, health_score INTEGER,
            daily_outreach INTEGER, daily_limit INTEGER);
        CREATE TABLE leads (id TEXT PRIMARY KEY, nickname TEXT, account TEXT,
            comment TEXT, status TEXT);
    """)
    con.execute(
        "INSERT INTO accounts(id,name,nickname,platform,status,notes,created_at,updated_at,"
        "profile_dir,limit_status,health_score,daily_outreach,daily_limit) "
        "VALUES('a1','沉香8','','douyin','active','','2026-12-18','2026-12-18','','healthy',100,0,80)")
    con.commit()
    con.close()
    monkeypatch.setattr(profile_sync, "DB_PATH", path)
    monkeypatch.setattr(ipc_bridge, "DB_PATH", path)
    return path


def _raw(db: Path) -> str:
    con = sqlite3.connect(db)
    try:
        return str(con.execute("SELECT avatar FROM accounts WHERE id='a1'").fetchone()[0] or "")
    finally:
        con.close()


def test_profile_sync_downloads_avatar_to_local(db, monkeypatch):
    jpeg = b"\xff\xd8\xff\xe0" + b"0" * 32
    monkeypatch.setattr(avatar_store, "_download", lambda url: (jpeg, ".jpg"))

    res = profile_sync.profile_sync({
        "accountId": "a1", "nickname": "沉香8",
        "avatar": "https://p3-pc-sign.douyinpic.com/tos-cn-i-0813/abc~tplv.jpeg?x-expires=1"})

    assert res["success"] is True
    assert res["avatar"].startswith("/api/accounts/avatar/a1?v=")
    assert _raw(db).startswith("local:")
    saved = db.parent / "accounts_avatars" / "a1.jpg"
    assert saved.read_bytes() == jpeg

    # 头像路由直接把本地文件吐回来
    resp = profile_sync.avatar_image("a1")
    assert getattr(resp, "body", b"") == jpeg
    assert resp.media_type == "image/jpeg"

    # 两个列表出口都带 avatar（页面拿得到 <img src>）
    items = account_pool.list_pool(db)["items"]
    assert items[0]["avatar"] == res["avatar"]
    rows = ipc_bridge._accounts({})
    assert rows[0]["avatar"] == res["avatar"]
    assert rows[0]["nickname"] == "沉香8"


def test_profile_sync_avatar_falls_back_to_remote_url(db, monkeypatch):
    monkeypatch.setattr(avatar_store, "_download", lambda url: None)

    res = profile_sync.profile_sync({
        "accountId": "a1", "nickname": "沉香8",
        "avatar": "https://p3.douyinpic.com/avatar.jpeg"})

    assert res["success"] is True
    assert res["avatar"] == "https://p3.douyinpic.com/avatar.jpeg"
    assert _raw(db) == "url:https://p3.douyinpic.com/avatar.jpeg"
    assert account_pool.list_pool(db)["items"][0]["avatar"] == res["avatar"]


def test_avatar_missing_returns_404(db):
    resp = profile_sync.avatar_image("nope")
    assert resp.status_code == 404


def test_avatar_public_mapping():
    assert avatar_store.avatar_public("a1", "") == ""
    assert avatar_store.avatar_public("a1", "local:123") == "/api/accounts/avatar/a1?v=123"
    assert avatar_store.avatar_public("a1", "url:https://x/y.png") == "https://x/y.png"
    assert avatar_store.avatar_public("a1", "garbage") == ""


def test_read_avatar_rejects_path_tricks(db, tmp_path):
    for bad in ("../x", "a/b", "..", "", "a" * 80):
        assert avatar_store.read_avatar(db, bad) is None
