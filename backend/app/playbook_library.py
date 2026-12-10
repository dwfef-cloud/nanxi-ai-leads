"""行业话术库 · 系统内数据层。

把原先只存在于前端静态 data.js 的资产（33 行业 / 198 关键词 / 1200 评论 /
交付方案 / 合规 / 来源）变成后端可读、可查询、可落库的系统数据，并提供
「接入系统话术库」的幂等写入：按行业生成 scripts + script_variants +
script_templates，另预置 4 张人设卡与 36 条精选话术。

设计约束：
- 数据文件随包分发（backend/app/playbook_data/），路径相对模块解析，无盘符绝对路径。
- 只新增 source='playbook*' 的记录，绝不整表覆盖用户已有话术 / 人设 / 配置。
- 同步幂等：按 (script_id, variant_id) 增量更新，保留已产生的 sent/replied 统计。
- 版本标记落在 system_settings，避免每次打开页面重复写 1200 行。
- 合规：话术只作为系统内可选素材，不自动发布、不触发任何平台请求。
"""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ASSET_VERSION = "2026-12-08.2"
_DATA_DIR = Path(__file__).resolve().parent / "playbook_data"
_LIBRARY_FILE = Path(os.getenv("PLAYBOOK_LIBRARY_FILE", str(_DATA_DIR / "playbook.json")))
_PRESETS_FILE = Path(os.getenv("PLAYBOOK_PRESETS_FILE", str(_DATA_DIR / "presets.json")))

# 开发环境若数据文件尚未生成，回退到 UI 目录下的副本（随包同样分发）。
_UI_FALLBACK = (Path(__file__).resolve().parents[2] / "ui" / "industry-playbook"
                / "data" / "playbook.json")

_LIBRARY_CACHE: dict | None = None
_PRESETS_CACHE: dict | None = None

_SCRIPT_SOURCE = "playbook"
_PRESET_SOURCE = "playbook_preset"
_SETTINGS_CATEGORY = "playbook"
_SETTINGS_KEY = "asset_version"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _read_json(path: Path, fallback: Path | None = None) -> dict:
    target = path if path.exists() else (fallback if fallback and fallback.exists() else None)
    if target is None:
        raise FileNotFoundError(f"话术库数据文件缺失：{path}")
    data = json.loads(target.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"话术库数据格式异常：{target}")
    return data


def load_library() -> dict:
    """全量话术库（33/198/1200/33/7/20）。带进程内缓存。"""
    global _LIBRARY_CACHE
    if _LIBRARY_CACHE is None:
        _LIBRARY_CACHE = _read_json(_LIBRARY_FILE, _UI_FALLBACK)
    return _LIBRARY_CACHE


def load_presets() -> dict:
    """4 张人设卡 + 36 条精选话术。"""
    global _PRESETS_CACHE
    if _PRESETS_CACHE is None:
        _PRESETS_CACHE = _read_json(_PRESETS_FILE)
    return _PRESETS_CACHE


def reset_cache() -> None:
    """测试或重建资产后清缓存。"""
    global _LIBRARY_CACHE, _PRESETS_CACHE
    _LIBRARY_CACHE = None
    _PRESETS_CACHE = None


# --------------------------------------------------------------------------
# 查询
# --------------------------------------------------------------------------
def stats() -> dict:
    lib = load_library()
    presets = load_presets()
    industries = [str(i.get("行业") or "") for i in lib["industries"]]
    return {
        "version": lib.get("version", ""),
        "source": lib.get("source", ""),
        "industries": len(lib["industries"]),
        "keywords": len(lib["keywords"]),
        "comments": len(lib["comments"]),
        "delivery": len(lib["delivery"]),
        "compliance": len(lib["compliance"]),
        "sources": len(lib["sources"]),
        "personaPresets": len(presets["personas"]),
        "scriptPresets": len(presets["scripts"]),
        "industryNames": industries,
        "commentTypes": sorted({str(c.get("话术类型") or "") for c in lib["comments"] if c.get("话术类型")}),
    }


def query_comments(industry: str = "", kind: str = "", keyword: str = "",
                   q: str = "", limit: int = 50, offset: int = 0) -> dict:
    """按行业 / 话术类型 / 关联关键词 / 全文筛选评论话术。"""
    rows = load_library()["comments"]
    def match(c: dict) -> bool:
        if industry and str(c.get("行业") or "") != industry:
            return False
        if kind and str(c.get("话术类型") or "") != kind:
            return False
        if keyword and keyword not in str(c.get("对应关键词") or ""):
            return False
        if q:
            blob = " ".join(str(c.get(k) or "") for k in
                            ("评论内容", "对应关键词", "适用场景", "行业", "话术类型"))
            if q.lower() not in blob.lower():
                return False
        return True
    hit = [c for c in rows if match(c)]
    size = max(1, min(int(limit or 50), 500))
    start = max(0, int(offset or 0))
    return {"total": len(hit), "offset": start, "limit": size,
            "items": hit[start:start + size]}


def library_payload() -> dict:
    """供前端一次性拉取的全量数据。"""
    lib = load_library()
    return {
        "version": lib.get("version", ""),
        "source": lib.get("source", ""),
        "industries": lib["industries"],
        "keywords": lib["keywords"],
        "comments": lib["comments"],
        "delivery": lib["delivery"],
        "compliance": lib["compliance"],
        "sources": lib["sources"],
        "stats": stats(),
    }


# --------------------------------------------------------------------------
# 落库：接入系统话术库
# --------------------------------------------------------------------------
def _connect(db_path: str | Path) -> sqlite3.Connection:
    con = sqlite3.connect(str(db_path), timeout=15)
    con.execute(
        "CREATE TABLE IF NOT EXISTS system_settings ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT, category TEXT NOT NULL, key TEXT NOT NULL, "
        "value TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP, "
        "UNIQUE(category, key))"
    )
    return con


def _columns(con: sqlite3.Connection, table: str) -> set[str]:
    return {r[1] for r in con.execute(f"PRAGMA table_info({table})")}


def _script_id(industry: str, source: str = _SCRIPT_SOURCE) -> str:
    seed = f"{source}:{industry}".encode("utf-8")
    return "pb_" + hashlib.sha1(seed).hexdigest()[:24]


def _ensure_script(con: sqlite3.Connection, industry: str, name: str,
                   intro: str, source: str, extra: dict) -> str:
    """按稳定 id 幂等创建 / 更新一条话术记录，返回 script_id。"""
    sid = _script_id(industry, source)
    cols = _columns(con, "scripts")
    now = _now()
    fields: dict[str, Any] = {
        "id": sid, "name": name, "industry": industry, "category": "comment",
        "is_main": 0, "active": 1, "intro": intro[:900], "welcome_msg": "",
        "created_at": now, "updated_at": now,
    }
    if "source" in cols:
        fields["source"] = source
    if "generated_from" in cols:
        fields["generated_from"] = "industry-playbook"
    if "variables" in cols:
        fields["variables"] = json.dumps(extra, ensure_ascii=False)
    exists = con.execute("SELECT 1 FROM scripts WHERE id=?", (sid,)).fetchone()
    if exists:
        sets = ", ".join(f"{k}=?" for k in fields if k not in ("id", "created_at"))
        con.execute(f"UPDATE scripts SET {sets} WHERE id=?",
                    [fields[k] for k in fields if k not in ("id", "created_at")] + [sid])
    else:
        keys = ", ".join(fields)
        marks = ", ".join("?" for _ in fields)
        con.execute(f"INSERT INTO scripts ({keys}) VALUES ({marks})", list(fields.values()))
    return sid


def _sync_variants(con: sqlite3.Connection, script_id: str, texts: list[str]) -> int:
    """把话术文本写成变体；同 variant_id 保留已有统计，只更新正文。"""
    rows = con.execute(
        "SELECT id, variant_id FROM script_variants WHERE script_id=?", (script_id,)
    ).fetchall()
    existing = {str(vid): rid for rid, vid in rows}
    now = _now()
    keep: set[str] = set()
    for idx, text in enumerate(texts, 1):
        vid = f"P{idx:03d}"
        keep.add(vid)
        if vid in existing:
            con.execute(
                "UPDATE script_variants SET text=?, weight=50, status='active' WHERE id=?",
                (text, existing[vid]))
        else:
            con.execute(
                "INSERT INTO script_variants "
                "(id, script_id, variant_id, text, weight, status, sent, replied, "
                " sample_enough, created_at) VALUES (?,?,?,?,50,'active',0,0,0,?)",
                (f"{script_id}-{vid}", script_id, vid, text, now))
    stale = [rid for vid, rid in existing.items() if vid not in keep]
    for rid in stale:
        con.execute("DELETE FROM script_variants WHERE id=?", (rid,))
    return len(texts)


def install_industries(db_path: str | Path, industries: list[str] | None = None) -> dict:
    """把指定行业（默认全部 33 个）的评论话术接入系统 scripts / variants / templates。"""
    lib = load_library()
    wanted = set(industries) if industries else None
    groups: dict[str, list[str]] = {}
    for c in lib["comments"]:
        name = str(c.get("行业") or "").strip()
        text = str(c.get("评论内容") or "").strip()
        if name and text and (wanted is None or name in wanted):
            groups.setdefault(name, []).append(text)
    if wanted:
        # 库里没有评论的行业也登记模板（保持 33 行业完整可见）
        for name in wanted:
            groups.setdefault(name, [])
    if not groups:
        return {"success": False, "error": "没有匹配到任何行业"}

    kw_count: dict[str, int] = {}
    for k in lib["keywords"]:
        name = str(k.get("行业") or "")
        kw_count[name] = kw_count.get(name, 0) + 1
    industry_meta = {str(i.get("行业") or ""): i for i in lib["industries"]}

    installed: list[str] = []
    variant_total = 0
    template_total = 0
    con = _connect(db_path)
    try:
        with con:
            for name in sorted(groups):
                texts = groups[name]
                meta = industry_meta.get(name, {})
                intro = "；".join(str(meta.get(k) or "") for k in
                                 ("核心需求", "主要痛点", "评论截流话术") if meta.get(k))
                sid = _ensure_script(
                    con, name, f"【方案库】{name}·评论话术包",
                    intro or f"{name}行业评论区获客话术（来自行业获客方案库）",
                    _SCRIPT_SOURCE,
                    {"industry": name, "commentCount": len(texts),
                     "keywordCount": kw_count.get(name, 0), "version": ASSET_VERSION},
                )
                variant_total += _sync_variants(con, sid, texts)
                # 只新增不覆盖：用户原有的同名模板包保持不动
                cur = con.execute(
                    "INSERT OR IGNORE INTO script_templates(industry, count, desc, installed) "
                    "VALUES (?,?,?,1)",
                    (name, len(texts),
                     f"行业获客方案库 · {len(texts)} 条评论话术 / {kw_count.get(name, 0)} 条高意向关键词"))
                template_total += int(cur.rowcount or 0)
                installed.append(name)
    finally:
        con.close()
    return {"success": True, "installed": installed, "industries": len(installed),
            "scripts": len(installed), "variants": variant_total,
            "templates": template_total, "source": _SCRIPT_SOURCE}


def installed_stats(db_path: str | Path) -> dict:
    """已接入系统话术库的行业与条数。"""
    try:
        con = _connect(db_path)
        try:
            cols = _columns(con, "scripts")
            where = "WHERE source=?" if "source" in cols else "WHERE name LIKE '【方案库】%'"
            args: tuple = (_SCRIPT_SOURCE,) if "source" in cols else ()
            rows = con.execute(
                f"SELECT industry, name FROM scripts {where} ORDER BY industry", args).fetchall()
            ids = [r[1] for r in rows]
            variant_count = 0
            if ids:
                marks = ",".join("?" for _ in ids)
                variant_count = con.execute(
                    f"SELECT COUNT(*) FROM script_variants WHERE script_id IN "
                    f"(SELECT id FROM scripts {where})", args).fetchone()[0]
            preset_rows = con.execute(
                "SELECT COUNT(*) FROM scripts WHERE name LIKE '【方案库精选】%'").fetchone()[0]
            ver = con.execute(
                "SELECT value FROM system_settings WHERE category=? AND key=?",
                (_SETTINGS_CATEGORY, _SETTINGS_KEY)).fetchone()
        finally:
            con.close()
    except sqlite3.Error as exc:
        return {"success": False, "error": str(exc), "industries": [], "variants": 0}
    return {"success": True, "industries": [r[0] for r in rows],
            "industryCount": len(rows), "variants": int(variant_count or 0),
            "presetScripts": int(preset_rows or 0),
            "assetVersion": (ver[0] if ver else ""), "currentVersion": ASSET_VERSION}


# --------------------------------------------------------------------------
# 预置：人设卡 + 36 条精选话术
# --------------------------------------------------------------------------
def preset_personas(db_path: str | Path) -> dict:
    """4 张人设幂等预置：按名称升级已有简陋卡，完整卡不覆盖，缺失卡新增。"""
    from app import ai_personas

    cfg = ai_personas.load_task_config(db_path) or {}
    current = [p for p in (cfg.get("personas") or []) if isinstance(p, dict)]
    by_name = {str(p.get("name") or "").strip(): p for p in current}
    written: list[str] = []
    skipped: list[str] = []
    for card in load_presets()["personas"]:
        name = str(card.get("matchName") or card.get("name") or "").strip()
        existing = by_name.get(name)
        if existing and len(str(existing.get("prompt") or "")) >= 80:
            skipped.append(name)     # 用户已有完整人设，保留不覆盖
            continue
        pid = str(existing.get("id")) if existing else str(card.get("fallbackId") or "")
        persona = {k: v for k, v in card.items()
                   if k not in ("matchName", "fallbackId", "title", "fields")}
        persona["id"] = pid
        ok, _, _ = ai_personas.upsert_persona(db_path, persona)
        if ok:
            written.append(name)
            by_name[name] = persona
    return {"success": True, "written": written, "skipped": skipped,
            "total": len(written) + len(skipped)}


def _resolve_industry(name: str) -> str:
    """把文档里的简称（如「招商加盟」）对齐到方案库真实行业名。"""
    known = stats()["industryNames"]
    if name in known:
        return name
    for item in known:
        if name and (name in item or item in name):
            return item
    return name


def preset_scripts(db_path: str | Path) -> dict:
    """36 条精选话术按 3 行业写成 source=playbook_preset 的话术包。"""
    groups: dict[str, list[str]] = {}
    for row in load_presets()["scripts"]:
        name = _resolve_industry(str(row.get("industry") or "").strip())
        text = str(row.get("text") or "").strip()
        if name and text:
            groups.setdefault(name, []).append(text)
    variant_total = 0
    con = _connect(db_path)
    try:
        with con:
            for name in sorted(groups):
                sid = _ensure_script(
                    con, name, f"【方案库精选】{name}·12条",
                    "《智能体人设与评论话术方案》精选评论话术：痛点共鸣 / 价格判断 / "
                    "避坑提醒 / 场景提问 / 经验分享 / 轻引导，六类各 2 条。",
                    _PRESET_SOURCE,
                    {"industry": name, "commentCount": len(groups[name]),
                     "version": ASSET_VERSION, "sourceDoc": "智能体人设与评论话术方案"},
                )
                variant_total += _sync_variants(con, sid, groups[name])
    finally:
        con.close()
    return {"success": True, "industries": sorted(groups), "scripts": len(groups),
            "variants": variant_total}


def sync_all(db_path: str | Path, force: bool = False) -> dict:
    """一次性把话术库全量接入系统（幂等，带版本标记）。

    前端打开方案库时调用一次；版本一致且数据完整时直接跳过写库。
    """
    current = installed_stats(db_path)
    expected = stats()["industries"]
    if (not force and current.get("assetVersion") == ASSET_VERSION
            and current.get("industryCount", 0) >= expected
            and current.get("presetScripts", 0) >= 3):
        return {"success": True, "skipped": True, "reason": "已是最新版本",
                **current}
    result = install_industries(db_path)
    result["presets"] = {
        "personas": preset_personas(db_path),
        "scripts": preset_scripts(db_path),
    }
    con = _connect(db_path)
    try:
        with con:
            con.execute(
                "INSERT INTO system_settings(category,key,value) VALUES (?,?,?) "
                "ON CONFLICT(category,key) DO UPDATE SET value=excluded.value, "
                "updated_at=CURRENT_TIMESTAMP",
                (_SETTINGS_CATEGORY, _SETTINGS_KEY, ASSET_VERSION))
    finally:
        con.close()
    return {"success": True, "skipped": False, **result,
            "installed": installed_stats(db_path)}


# ── 生成链路参照：按评论意图取话术库样例 ──────────────────────────
# 用户约定（2026-12-08）：自动评论回复必须参照话术库，不允许模型自己乱生成。
# 这里只做轻量规则匹配（不额外调用模型），把同类话术作为 prompt 的风格锚点。
_KIND_RULES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("价格判断", ("多少钱", "价格", "报价", "收费", "费用", "贵不贵", "划算", "性价比", "预算")),
    ("避坑提醒", ("避坑", "踩坑", "靠谱吗", "可信吗", "风险", "踩雷", "注意", "别信", "骗局")),
    ("场景提问", ("怎么", "如何", "区别", "能不能", "可以吗", "哪", "什么是", "吗", "?", "？")),
    ("经验分享", ("分享", "经验", "案例", "做法", "流程", "接入", "api", "API")),
    ("痛点共鸣", ("磨人", "头疼", "麻烦", "卡住", "太难", "好累", "烦")),
)
DEFAULT_KIND = "轻引导"
DEFAULT_INDUSTRY = "AI工具/智能体"


def infer_kind(text: str) -> str:
    """按原评论关键词推断话术类型；命中不到按轻引导处理。"""
    t = str(text or "")
    for kind, words in _KIND_RULES:
        if any(w in t for w in words):
            return kind
    return DEFAULT_KIND


def infer_industry(text: str, default: str = DEFAULT_INDUSTRY) -> str:
    """按原评论与话术库关键词的实体片段匹配行业；无命中用默认行业。"""
    import re
    t = str(text or "")
    scores: dict[str, int] = {}
    for row in load_library()["keywords"]:
        industry = str(row.get("行业") or "")
        raw = re.sub(r"^城市\+", "", str(row.get("关键词") or ""))
        parts = re.split(r"[+＋、,，/和跟与]", raw)
        for part in parts:
            if len(part) >= 2 and part in t:
                scores[industry] = scores.get(industry, 0) + 1
    return max(scores, key=scores.get) if scores else default


def fewshot_for_comment(text: str, industry: str = "", limit: int = 3) -> list[dict]:
    """取同行业 + 同类型的参考话术；该行业无命中时退回全库同类型。"""
    ind = str(industry or "").strip() or infer_industry(text)
    kind = infer_kind(text)
    rows = [c for c in load_library()["comments"]
            if str(c.get("行业") or "") == ind and str(c.get("话术类型") or "") == kind]
    if not rows:
        rows = [c for c in load_library()["comments"]
                if str(c.get("话术类型") or "") == kind]
    return rows[:max(1, int(limit))]


def fewshot_block(text: str, industry: str = "", limit: int = 3) -> str:
    """拼成可直接注入 prompt 的参考块；明确要求只学视角/结构，不照抄。"""
    rows = fewshot_for_comment(text, industry, limit)
    lines = ["系统话术库同类场景参考（只学习行业视角、信息结构和语气，"
             "禁止照抄原文或复用整句，必须结合当前视频与原评论写出新内容）："]
    for row in rows:
        lines.append(f"- [{row.get('话术类型', '')}] {row.get('评论内容', '')}")
    return "\n".join(lines)
