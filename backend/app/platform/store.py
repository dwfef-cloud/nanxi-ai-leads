"""平台数据层：platform.db（SQLite，WAL）。

独立库：不动业务三库（lead_system 等），也不与 admin_console.db 混表。
所有连接随用随关；写操作统一走 ``tx()``（进程内 RLock + BEGIN IMMEDIATE）。
"""
from __future__ import annotations

import json
import os
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from app.paths import DATA_DIR

_LOCK = threading.RLock()
_INIT_LOCK = threading.RLock()
_INITIALIZED: set[str] = set()


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def db_path() -> Path:
    """PLATFORM_DB 优先；否则 DATA_DIR/platform.db（每次动态读取，测试可覆盖）。"""
    override = os.getenv("PLATFORM_DB", "").strip()
    if override:
        return Path(override)
    data = os.getenv("DATA_DIR", "").strip()
    base = Path(data) if data else Path(DATA_DIR)
    return base / "platform.db"


def platform_root() -> Path:
    """平台文件根目录（上传素材 / 作品成片 / 收款码）。"""
    override = os.getenv("PLATFORM_FILES_DIR", "").strip()
    if override:
        return Path(override)
    return db_path().parent / "platform_files"


def connect() -> sqlite3.Connection:
    p = db_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(p), timeout=15, isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=8000")
    return conn


@contextmanager
def tx() -> Iterator[sqlite3.Connection]:
    """写事务（串行化，异常回滚）。"""
    with _LOCK:
        conn = connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            yield conn
            conn.execute("COMMIT")
        except BaseException:
            try:
                conn.execute("ROLLBACK")
            except sqlite3.Error:
                pass
            raise
        finally:
            conn.close()


@contextmanager
def read() -> Iterator[sqlite3.Connection]:
    conn = connect()
    try:
        yield conn
    finally:
        conn.close()


_SCHEMA = """
CREATE TABLE IF NOT EXISTS activation_codes (
    code        TEXT PRIMARY KEY,
    plan        TEXT NOT NULL DEFAULT 'standard',
    status      TEXT NOT NULL DEFAULT 'unused',   -- unused / used / disabled
    note        TEXT NOT NULL DEFAULT '',
    created_by  TEXT NOT NULL DEFAULT 'admin',
    created_at  TEXT NOT NULL,
    used_by     TEXT NOT NULL DEFAULT '',
    used_at     TEXT
);

CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,
    code          TEXT NOT NULL UNIQUE,
    name          TEXT NOT NULL DEFAULT '',
    phone         TEXT NOT NULL DEFAULT '',
    salt          TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'active',  -- active / disabled
    machine_code  TEXT NOT NULL DEFAULT '',        -- 绑定机器码（一台电脑只能对应一个激活码）
    created_at    TEXT NOT NULL,
    last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS ledger (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id             TEXT NOT NULL,
    kind                TEXT NOT NULL,             -- recharge / bonus / redeem / consume / refund / adjust
    amount_cents        INTEGER NOT NULL,          -- 正=入账，负=出账
    balance_after_cents INTEGER NOT NULL,
    ref                 TEXT NOT NULL DEFAULT '',
    memo                TEXT NOT NULL DEFAULT '',
    created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_user ON ledger(user_id, id);

CREATE TABLE IF NOT EXISTS usage_records (
    id               TEXT PRIMARY KEY,
    user_id          TEXT NOT NULL,
    module           TEXT NOT NULL,
    action           TEXT NOT NULL,
    rule_key         TEXT NOT NULL DEFAULT '',
    label            TEXT NOT NULL DEFAULT '',
    units            REAL NOT NULL DEFAULT 1,
    unit_price_cents INTEGER NOT NULL DEFAULT 0,
    amount_cents     INTEGER NOT NULL DEFAULT 0,
    status           TEXT NOT NULL DEFAULT 'held', -- held / settled / refunded
    work_id          TEXT NOT NULL DEFAULT '',
    memo             TEXT NOT NULL DEFAULT '',
    created_at       TEXT NOT NULL,
    settled_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_usage_user ON usage_records(user_id, created_at);

CREATE TABLE IF NOT EXISTS works (
    id               TEXT PRIMARY KEY,
    user_id          TEXT NOT NULL,
    module           TEXT NOT NULL,
    kind             TEXT NOT NULL DEFAULT 'video',  -- image / video / stitch
    title            TEXT NOT NULL DEFAULT '',
    model_id         TEXT NOT NULL DEFAULT '',
    model_title      TEXT NOT NULL DEFAULT '',
    prompt           TEXT NOT NULL DEFAULT '',
    params_json      TEXT NOT NULL DEFAULT '{}',
    status           TEXT NOT NULL DEFAULT 'queued', -- queued / running / succeeded / failed
    upstream_task_id TEXT NOT NULL DEFAULT '',
    result_json      TEXT NOT NULL DEFAULT '{}',
    files_json       TEXT NOT NULL DEFAULT '[]',
    amount_cents     INTEGER NOT NULL DEFAULT 0,
    cost_points      REAL NOT NULL DEFAULT 0,      -- 上游（上游平台）实际扣的积分 chargePoints
    cost_cents       INTEGER NOT NULL DEFAULT 0,   -- 上游成本（分），按积分成本单价折算
    usage_id         TEXT NOT NULL DEFAULT '',
    error            TEXT NOT NULL DEFAULT '',
    batch_id         TEXT NOT NULL DEFAULT '',
    seq              INTEGER NOT NULL DEFAULT 0,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_works_user ON works(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_works_batch ON works(batch_id);

CREATE TABLE IF NOT EXISTS assets (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL,
    kind         TEXT NOT NULL,                    -- image / video / audio
    name         TEXT NOT NULL DEFAULT '',
    mime         TEXT NOT NULL DEFAULT '',
    size         INTEGER NOT NULL DEFAULT 0,
    local_path   TEXT NOT NULL DEFAULT '',
    upstream_url TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assets_user ON assets(user_id);

CREATE TABLE IF NOT EXISTS recharge_packages (
    id           TEXT PRIMARY KEY,
    title        TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    bonus_cents  INTEGER NOT NULL DEFAULT 0,
    enabled      INTEGER NOT NULL DEFAULT 1,
    sort         INTEGER NOT NULL DEFAULT 100
);

CREATE TABLE IF NOT EXISTS recharge_orders (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL,
    package_id   TEXT NOT NULL DEFAULT '',
    title        TEXT NOT NULL DEFAULT '',
    amount_cents INTEGER NOT NULL,
    bonus_cents  INTEGER NOT NULL DEFAULT 0,
    status       TEXT NOT NULL DEFAULT 'pending',  -- pending / submitted / paid / cancelled
    method       TEXT NOT NULL DEFAULT 'manual',
    memo         TEXT NOT NULL DEFAULT '',
    voucher      TEXT NOT NULL DEFAULT '',
    paid_at      TEXT,
    paid_by      TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON recharge_orders(user_id, created_at);

CREATE TABLE IF NOT EXISTS redeem_codes (
    code         TEXT PRIMARY KEY,
    amount_cents INTEGER NOT NULL,
    bonus_cents  INTEGER NOT NULL DEFAULT 0,
    status       TEXT NOT NULL DEFAULT 'unused',   -- unused / used / disabled
    batch        TEXT NOT NULL DEFAULT '',
    note         TEXT NOT NULL DEFAULT '',
    created_by   TEXT NOT NULL DEFAULT 'admin',
    created_at   TEXT NOT NULL,
    used_by      TEXT NOT NULL DEFAULT '',
    used_at      TEXT
);

CREATE TABLE IF NOT EXISTS price_rules (
    key         TEXT PRIMARY KEY,                  -- module:kind 或 model:<modelId>
    label       TEXT NOT NULL,
    module      TEXT NOT NULL DEFAULT '',
    unit        TEXT NOT NULL DEFAULT '次',
    unit_field  TEXT NOT NULL DEFAULT '',          -- 如 duration（按分钟计费取该参数）
    price_cents INTEGER NOT NULL,
    enabled     INTEGER NOT NULL DEFAULT 1,
    sort        INTEGER NOT NULL DEFAULT 100,
    updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS upstream_keys (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    provider     TEXT NOT NULL DEFAULT 'panda',
    label        TEXT NOT NULL DEFAULT '',
    api_key      TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'active',   -- active / disabled
    priority     INTEGER NOT NULL DEFAULT 100,
    last_used_at TEXT,
    last_error   TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""

DEFAULT_PRICE_RULES: list[dict[str, Any]] = [
    {"key": "video:image", "label": "视频创作 · 图片生成", "module": "video", "unit": "张", "unit_field": "", "price_cents": 100, "sort": 10},
    {"key": "video:video", "label": "视频创作 · 视频生成", "module": "video", "unit": "条", "unit_field": "", "price_cents": 1500, "sort": 20},
    {"key": "store:video", "label": "探店视频 · 成片", "module": "store", "unit": "条", "unit_field": "", "price_cents": 2000, "sort": 30},
    {"key": "avatar:video", "label": "数字人 · 口播成片", "module": "avatar", "unit": "分钟", "unit_field": "duration", "price_cents": 400, "sort": 40},
    {"key": "bokuan:video", "label": "爆款复刻 · 复刻分段", "module": "bokuan", "unit": "段", "unit_field": "", "price_cents": 1800, "sort": 50},
    {"key": "bokuan:stitch", "label": "爆款复刻 · 拼接成片", "module": "bokuan", "unit": "次", "unit_field": "", "price_cents": 100, "sort": 60},
    # AI 辅助能力（走上游平台 Key，按次计费；可在后台价目表调整）
    {"key": "ai:video_script", "label": "视频创作 · 超级编导", "module": "ai", "unit": "次", "unit_field": "", "price_cents": 30, "sort": 70},
    {"key": "ai:store_analyze", "label": "探店视频 · AI分析", "module": "ai", "unit": "次", "unit_field": "", "price_cents": 20, "sort": 71},
    {"key": "ai:store_script", "label": "探店视频 · 生成脚本", "module": "ai", "unit": "次", "unit_field": "", "price_cents": 20, "sort": 72},
    {"key": "ai:avatar_copy", "label": "数字人 · 生成爆款文案", "module": "ai", "unit": "次", "unit_field": "", "price_cents": 50, "sort": 73},
    {"key": "ai:avatar_meta", "label": "数字人 · 标题标签关键词", "module": "ai", "unit": "次", "unit_field": "", "price_cents": 30, "sort": 74},
    {"key": "ai:avatar_tts", "label": "数字人 · 云端配音", "module": "ai", "unit": "次", "unit_field": "", "price_cents": 20, "sort": 75},
]

DEFAULT_PACKAGES: list[dict[str, Any]] = [
    {"id": "pkg_100", "title": "100 元", "amount_cents": 10000, "bonus_cents": 0, "sort": 10},
    {"id": "pkg_300", "title": "300 元", "amount_cents": 30000, "bonus_cents": 3000, "sort": 20},
    {"id": "pkg_500", "title": "500 元", "amount_cents": 50000, "bonus_cents": 8000, "sort": 30},
    {"id": "pkg_1000", "title": "1000 元", "amount_cents": 100000, "bonus_cents": 20000, "sort": 40},
]

DEFAULT_SETTINGS: dict[str, str] = {
    "platform_name": "红豆铺 AI 创作平台",
    "recharge_info": "请选择充值套餐后生成订单，按订单金额转账到下方收款方式，并在订单里填写转账备注/凭证号；运营确认到账后余额自动到账。",
    "payment_qr": "",
    "payment_qrs": "",               # 多张收款码：[{id,file}] JSON（兼容旧版单张 payment_qr）
    "payment_accounts": "",
    # 上游（上游平台）成本与余额监控
    "upstream_point_price": "",      # 积分成本单价：元 / 100 积分（按 VIP 实付价折算）
    "upstream_low_balance": "1000",  # 低余额预警阈值（积分）
    "panda_session_token": "",       # 上游平台网页端登录令牌（仅用于查余额，只存服务端）
    "upstream_balance_cache": "",    # 最近一次余额查询结果缓存（JSON）
}

DEFAULT_ADMIN_SETTINGS_KEYS = ("platform_name", "recharge_info", "payment_qr", "payment_accounts")


def _seed(conn: sqlite3.Connection) -> None:
    ts = now_iso()
    for r in DEFAULT_PRICE_RULES:
        conn.execute(
            "INSERT OR IGNORE INTO price_rules(key,label,module,unit,unit_field,price_cents,enabled,sort,updated_at)"
            " VALUES(?,?,?,?,?,?,1,?,?)",
            (r["key"], r["label"], r["module"], r["unit"], r["unit_field"], r["price_cents"], r["sort"], ts),
        )
    cnt = conn.execute("SELECT COUNT(*) FROM recharge_packages").fetchone()[0]
    if not cnt:
        for p in DEFAULT_PACKAGES:
            conn.execute(
                "INSERT OR IGNORE INTO recharge_packages(id,title,amount_cents,bonus_cents,enabled,sort) VALUES(?,?,?,?,1,?)",
                (p["id"], p["title"], p["amount_cents"], p["bonus_cents"], p["sort"]),
            )
    for k, v in DEFAULT_SETTINGS.items():
        conn.execute("INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)", (k, v))


def _migrate(conn: sqlite3.Connection) -> None:
    """老库补列：users.machine_code（机器码绑定）与一机一码唯一索引；works 成本两列 + 历史回填。"""
    cols = {str(r["name"]) for r in conn.execute("PRAGMA table_info(users)").fetchall()}
    if "machine_code" not in cols:
        conn.execute("ALTER TABLE users ADD COLUMN machine_code TEXT NOT NULL DEFAULT ''")
    try:
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_machine"
            " ON users(machine_code) WHERE machine_code <> ''"
        )
    except sqlite3.IntegrityError:
        # 历史脏数据（同一机器多账号）不阻塞启动；绑定时业务层仍会拦截
        pass
    wcols = {str(r["name"]) for r in conn.execute("PRAGMA table_info(works)").fetchall()}
    if "cost_points" not in wcols:
        conn.execute("ALTER TABLE works ADD COLUMN cost_points REAL NOT NULL DEFAULT 0")
    if "cost_cents" not in wcols:
        conn.execute("ALTER TABLE works ADD COLUMN cost_cents INTEGER NOT NULL DEFAULT 0")
    # 历史已成功作品：从 result_json.chargePoints 回填上游积分与成本
    try:
        row = conn.execute("SELECT value FROM settings WHERE key='upstream_point_price'").fetchone()
        price = float(row[0]) if row is not None and str(row[0]).strip() else 0.0
    except (sqlite3.Error, ValueError, TypeError):
        price = 0.0
    rows = conn.execute(
        "SELECT id, result_json FROM works WHERE status='succeeded' AND cost_points<=0 AND result_json LIKE '%chargePoints%'"
    ).fetchall()
    for r in rows:
        try:
            obj = json.loads(r["result_json"] or "{}")
            pts = float(obj.get("chargePoints") or 0)
        except (ValueError, TypeError, AttributeError):
            continue
        if pts > 0:
            conn.execute(
                "UPDATE works SET cost_points=?, cost_cents=? WHERE id=?",
                (pts, int(round(pts * price)) if price > 0 else 0, r["id"]),
            )


def ensure_db() -> None:
    """建表 + 种子（按库路径幂等，只跑一次）。"""
    path_key = str(db_path())
    if path_key in _INITIALIZED:
        return
    with _INIT_LOCK:
        if path_key in _INITIALIZED:
            return
        conn = connect()
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(_SCHEMA)
            _migrate(conn)
            conn.execute("BEGIN IMMEDIATE")
            _seed(conn)
            conn.execute("COMMIT")
        except BaseException:
            try:
                conn.execute("ROLLBACK")
            except sqlite3.Error:
                pass
            raise
        finally:
            conn.close()
        _INITIALIZED.add(path_key)


def reset_for_tests() -> None:
    """测试切换库路径后调用（清掉初始化标记）。"""
    with _INIT_LOCK:
        _INITIALIZED.clear()


# ---------------- settings ----------------
def get_setting(key: str, default: str = "") -> str:
    ensure_db()
    with read() as conn:
        row = conn.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    return str(row["value"]) if row is not None else default


def get_settings(keys: tuple[str, ...] | list[str] | None = None) -> dict[str, str]:
    ensure_db()
    with read() as conn:
        rows = conn.execute("SELECT key,value FROM settings").fetchall()
    data = {str(r["key"]): str(r["value"]) for r in rows}
    if keys is not None:
        data = {k: data.get(k, DEFAULT_SETTINGS.get(k, "")) for k in keys}
    return data


def set_setting(key: str, value: str) -> None:
    ensure_db()
    with tx() as conn:
        conn.execute(
            "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, value),
        )
