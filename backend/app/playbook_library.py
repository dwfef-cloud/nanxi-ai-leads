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
# 2026-12-27：从 D:/workbuddy/34、获客截流 三份笔记提炼的合规优秀话术，
# 独立随包分发，供 AI 评论/回复生成直接参考或采用。
_NOTES_SCRIPTS_FILE = Path(
    os.getenv("NOTES_SCRIPTS_FILE", str(_DATA_DIR / "jieliu_notes_scripts.json")))

# 开发环境若数据文件尚未生成，回退到 UI 目录下的副本（随包同样分发）。
_UI_FALLBACK = (Path(__file__).resolve().parents[2] / "ui" / "industry-playbook"
                / "data" / "playbook.json")

_LIBRARY_CACHE: dict | None = None
_PRESETS_CACHE: dict | None = None
_SEED_CACHE: dict | None = None
_NOTES_CACHE: dict | None = None

_SCRIPT_SOURCE = "playbook"
_PRESET_SOURCE = "playbook_preset"
_SETTINGS_CATEGORY = "playbook"
_SETTINGS_KEY = "asset_version"
# 知识库工作副本的修订号（整数，存字符串）：改过知识库内容后修订号 +1，
# sync_all 发现已接入修订号与当前修订号不一致时会重新同步话术库。
_SETTINGS_REV_KEY = "kb_revision"
_KB_SCHEMA = 1
_KB_MAX_INDUSTRIES = 500
_KB_MAX_COMPLIANCE = 500
_KB_MAX_KEYWORDS = 2000
_KB_MAX_COMMENTS = 5000
_KB_MAX_EXTRA = 100
_KB_TEXT_LIMIT = 8000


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
    """全量话术库（34/204/1236/34/7/20）。带进程内缓存。

    若存在用户编辑过的工作副本（knowledge_base.json），优先由它派生——
    这样知识库里的增删改会同步影响评论生成参照、话术接入与预置。
    """
    global _LIBRARY_CACHE
    if _LIBRARY_CACHE is None:
        base = _read_json(_LIBRARY_FILE, _UI_FALLBACK)
        store = _read_store()
        _LIBRARY_CACHE = _store_to_raw(store, base) if store else base
    return _LIBRARY_CACHE


def load_presets() -> dict:
    """4 张人设卡 + 36 条精选话术。"""
    global _PRESETS_CACHE
    if _PRESETS_CACHE is None:
        _PRESETS_CACHE = _read_json(_PRESETS_FILE)
    return _PRESETS_CACHE


def load_notes_scripts() -> dict:
    """加载从截流笔记提炼的合规优秀话术与质量红线（带进程内缓存）。"""
    global _NOTES_CACHE
    if _NOTES_CACHE is None:
        try:
            _NOTES_CACHE = json.loads(_NOTES_SCRIPTS_FILE.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            _NOTES_CACHE = {"scripts": [], "principles": [], "excluded": []}
    return _NOTES_CACHE


def reset_cache() -> None:
    """测试或重建资产后清缓存。"""
    global _LIBRARY_CACHE, _PRESETS_CACHE, _SEED_CACHE, _NOTES_CACHE
    _LIBRARY_CACHE = None
    _PRESETS_CACHE = None
    _SEED_CACHE = None
    _NOTES_CACHE = None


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
            rev = con.execute(
                "SELECT value FROM system_settings WHERE category=? AND key=?",
                (_SETTINGS_CATEGORY, _SETTINGS_REV_KEY)).fetchone()
        finally:
            con.close()
    except sqlite3.Error as exc:
        return {"success": False, "error": str(exc), "industries": [], "variants": 0}
    try:
        installed_rev = int(rev[0]) if rev and rev[0] not in (None, "") else 0
    except (TypeError, ValueError):
        installed_rev = 0
    return {"success": True, "industries": [r[0] for r in rows],
            "industryCount": len(rows), "variants": int(variant_count or 0),
            "presetScripts": int(preset_rows or 0),
            "assetVersion": (ver[0] if ver else ""), "currentVersion": ASSET_VERSION,
            "kbRevision": installed_rev, "kbDataRevision": _kb_data_revision()}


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
    rev_now = _kb_data_revision()
    if (not force and current.get("assetVersion") == ASSET_VERSION
            and current.get("industryCount", 0) >= expected
            and current.get("presetScripts", 0) >= 3
            and int(current.get("kbRevision") or 0) == rev_now):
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
            con.execute(
                "INSERT INTO system_settings(category,key,value) VALUES (?,?,?) "
                "ON CONFLICT(category,key) DO UPDATE SET value=excluded.value, "
                "updated_at=CURRENT_TIMESTAMP",
                (_SETTINGS_CATEGORY, _SETTINGS_REV_KEY, str(rev_now)))
    finally:
        con.close()
    return {"success": True, "skipped": False, **result,
            "installed": installed_stats(db_path)}


# --------------------------------------------------------------------------
# 知识库 · 可编辑工作副本（knowledge_base.json）
# --------------------------------------------------------------------------
# 资产文件 playbook.json 随包分发、只读；用户在「知识库」页面里的所有新增 /
# 编辑 / 删除都落到 DATA_DIR/knowledge_base.json（归一化结构，英文键，与前端
# 一致）。load_library() 优先由工作副本派生原始结构，所以话术检索、自动评论
# 参照、话术接入都会用到用户改过的内容；删除工作副本即恢复初始数据。
_IND_UI_FIELDS = (
    ("segment", "赛道"), ("priority", "优先级"), ("target", "目标客户"),
    ("need", "核心需求"), ("pain", "主要痛点"), ("kwHeadline", "高意向关键词"),
    ("hook", "评论截流话术"), ("opener", "私信/评论开场"),
    ("qualify", "资格摸底问题"), ("avoid", "禁用表述"), ("note", "备注"),
)
_KW_UI_FIELDS = (("text", "关键词"), ("type", "关键词类型"),
                 ("level", "意向层级"), ("place", "建议布局位置"))
_CM_UI_FIELDS = (("type", "话术类型"), ("text", "评论内容"), ("kw", "对应关键词"))
_DEL_UI_FIELDS = (
    ("buyer", "买家画像"), ("selling", "核心卖点"), ("pitch", "30秒介绍话术"),
    ("demo", "演示流程"), ("plan", "建议套餐"), ("checklist", "交付清单"),
    ("kpi", "客户成功指标"), ("risk", "风险提示"), ("sample", "首批样板建议"),
)
_CMP_UI_FIELDS = (("type", "风险类型"), ("bad", "高风险示例"), ("good", "合规替代做法"))


def _txt(value: Any) -> str:
    return "" if value is None else str(value).strip()


def _clip(value: Any, limit: int = _KB_TEXT_LIMIT) -> str:
    return _txt(value)[:limit]


def _store_path() -> Path:
    """工作副本路径：KB_STORE_FILE 可覆盖（测试用），默认 DATA_DIR/knowledge_base.json。"""
    override = _txt(os.getenv("KB_STORE_FILE"))
    if override:
        return Path(override)
    from app import paths
    return Path(paths.DATA_DIR) / "knowledge_base.json"


def _read_store() -> dict | None:
    path = _store_path()
    try:
        if not path.exists():
            return None
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or not isinstance(data.get("industries"), list):
        return None
    if not isinstance(data.get("compliance"), list):
        data["compliance"] = []
    return data


def _kb_data_revision() -> int:
    store = _read_store()
    try:
        return int((store or {}).get("revision") or 0)
    except (TypeError, ValueError):
        return 0


def _seq_of(row: dict, fallback: int) -> int:
    seq = row.get("序号") if isinstance(row, dict) else None
    return seq if isinstance(seq, int) else fallback


def _residual(raw: dict, used_zh: set[str]) -> dict:
    """原始记录里归一化字段之外的附加列（如 适用场景 / 使用提醒），改回时无损带上。"""
    out: dict[str, Any] = {}
    for k, v in raw.items():
        if k in used_zh or k in ("行业", "赛道", "序号"):
            continue
        if v in (None, ""):
            continue
        if isinstance(v, str):
            out[str(k)] = v[:500]
        elif isinstance(v, (int, float, bool)):
            out[str(k)] = v
    return out


def _clean_raw(raw: Any) -> dict:
    if not isinstance(raw, dict):
        return {}
    out: dict[str, Any] = {}
    for k, v in raw.items():
        if not isinstance(k, str) or k.startswith("_"):
            continue
        if isinstance(v, str):
            out[k[:40]] = v[:500]
        elif isinstance(v, (int, float, bool)):
            out[k[:40]] = v
    return out


def _seed_db() -> dict:
    """由只读资产 playbook.json 生成初始的归一化知识库（深拷贝返回）。"""
    global _SEED_CACHE
    if _SEED_CACHE is None:
        lib = _read_json(_LIBRARY_FILE, _UI_FALLBACK)
        kw_by: dict[str, list[tuple[int, dict]]] = {}
        for idx, k in enumerate(lib.get("keywords") or [], 1):
            kw_by.setdefault(_txt(k.get("行业")), []).append((idx, k))
        cm_by: dict[str, list[tuple[int, dict]]] = {}
        for idx, c in enumerate(lib.get("comments") or [], 1):
            cm_by.setdefault(_txt(c.get("行业")), []).append((idx, c))
        delivery_by = {_txt(d.get("行业")): d for d in (lib.get("delivery") or [])}
        industries: list[dict] = []
        for idx, i in enumerate(lib.get("industries") or [], 1):
            name = _txt(i.get("行业"))
            if not name:
                continue
            seq = i.get("序号")
            item: dict[str, Any] = {"name": name, "seq": seq if isinstance(seq, int) else idx}
            for en, zh in _IND_UI_FIELDS:
                item[en] = _txt(i.get(zh))
            item["priority"] = item["priority"] or "C"
            kws = []
            for idx, k in kw_by.get(name, []):
                it = {en: _txt(k.get(zh)) for en, zh in _KW_UI_FIELDS}
                res = _residual(k, {"关键词", "关键词类型", "意向层级", "建议布局位置"})
                it["_raw"] = {"序号": _seq_of(k, idx), **res}
                kws.append(it)
            item["keywords"] = kws
            cms = []
            for idx, c in cm_by.get(name, []):
                it = {en: _txt(c.get(zh)) for en, zh in _CM_UI_FIELDS}
                res = _residual(c, {"话术类型", "评论内容", "对应关键词"})
                it["_raw"] = {"序号": _seq_of(c, idx), **res}
                cms.append(it)
            item["comments"] = cms
            d = delivery_by.get(name)
            if d:
                dv: dict[str, Any] = {en: _txt(d.get(zh)) for en, zh in _DEL_UI_FIELDS}
                res = _residual(d, {"买家画像", "核心卖点", "30秒介绍话术", "演示流程",
                                    "建议套餐", "交付清单", "客户成功指标", "风险提示", "首批样板建议"})
                dv["_raw"] = {"序号": _seq_of(d, len(industries) + 1), **res}
                item["delivery"] = dv
            else:
                item["delivery"] = None
            item["extra"] = []
            industries.append(item)
        compliance = []
        for idx, c in enumerate(lib.get("compliance") or [], 1):
            it = {en: _txt(c.get(zh)) for en, zh in _CMP_UI_FIELDS}
            res = _residual(c, {"风险类型", "高风险示例", "合规替代做法"})
            it["_raw"] = {"序号": _seq_of(c, idx), **res}
            compliance.append(it)
        _SEED_CACHE = {"industries": industries, "compliance": compliance}
    return json.loads(json.dumps(_SEED_CACHE, ensure_ascii=False))


def _ui_db_from_store(store: dict | None) -> dict:
    if not store:
        return _seed_db()
    return {
        "industries": json.loads(json.dumps(store.get("industries") or [], ensure_ascii=False)),
        "compliance": json.loads(json.dumps(store.get("compliance") or [], ensure_ascii=False)),
    }


def _max_seq(rows: list) -> int:
    best = 0
    for r in rows or []:
        if not isinstance(r, dict):
            continue
        try:
            best = max(best, int(r.get("序号") or 0))
        except (TypeError, ValueError):
            continue
    return best


def _store_to_raw(store: dict, base: dict) -> dict:
    """工作副本 → 原始话术库结构（中文键），供统计 / 检索 / 接入 / few-shot 使用。"""
    lib: dict[str, Any] = {
        "version": base.get("version", ""),
        "source": base.get("source", ""),
        "industries": [], "keywords": [], "comments": [], "delivery": [],
        "compliance": [], "sources": base.get("sources") or [],
    }
    kw_seq = _max_seq(base.get("keywords") or [])
    cm_seq = _max_seq(base.get("comments") or [])
    del_seq = _max_seq(base.get("delivery") or [])
    cmp_seq = _max_seq(base.get("compliance") or [])

    for pos, ind in enumerate(store.get("industries") or [], 1):
        if not isinstance(ind, dict):
            continue
        name = _txt(ind.get("name"))
        if not name:
            continue
        seg = _txt(ind.get("segment"))
        prio = _txt(ind.get("priority")) or "C"
        seq = ind.get("seq")
        row: dict[str, Any] = {"序号": seq if isinstance(seq, int) else pos,
                               "行业": name, "赛道": seg, "优先级": prio}
        for en, zh in _IND_UI_FIELDS:
            if zh == "赛道":
                continue
            if zh == "优先级":
                continue
            row[zh] = _txt(ind.get(en))
        lib["industries"].append(row)

        for k in ind.get("keywords") or []:
            if not isinstance(k, dict):
                continue
            text = _txt(k.get("text"))
            if not text:
                continue
            raw = _clean_raw(k.get("_raw"))
            seq_no = raw.pop("序号", None)
            if not seq_no:
                kw_seq += 1
                seq_no = kw_seq
            item = {"序号": seq_no, "行业": name, "赛道": seg,
                    "关键词": text, "关键词类型": _txt(k.get("type")),
                    "意向层级": _txt(k.get("level")), "建议布局位置": _txt(k.get("place"))}
            item.update({ek: ev for ek, ev in raw.items() if ek not in item})
            lib["keywords"].append(item)

        for c in ind.get("comments") or []:
            if not isinstance(c, dict):
                continue
            text = _txt(c.get("text"))
            if not text:
                continue
            raw = _clean_raw(c.get("_raw"))
            seq_no = raw.pop("序号", None)
            if not seq_no:
                cm_seq += 1
                seq_no = cm_seq
            item = {"序号": seq_no, "行业": name, "赛道": seg,
                    "话术类型": _txt(c.get("type")) or "未分类",
                    "对应关键词": _txt(c.get("kw")), "评论内容": text}
            item.update({ek: ev for ek, ev in raw.items() if ek not in item})
            lib["comments"].append(item)

        d = ind.get("delivery")
        if isinstance(d, dict):
            raw = _clean_raw(d.get("_raw"))
            seq_no = raw.pop("序号", None)
            if not seq_no:
                del_seq += 1
                seq_no = del_seq
            item = {"序号": seq_no, "行业": name, "赛道": seg, "优先级": prio}
            for en, zh in _DEL_UI_FIELDS:
                item[zh] = _txt(d.get(en))
            item.update({ek: ev for ek, ev in raw.items() if ek not in item})
            lib["delivery"].append(item)

    for c in store.get("compliance") or []:
        if not isinstance(c, dict):
            continue
        typ = _txt(c.get("type"))
        if not typ:
            continue
        raw = _clean_raw(c.get("_raw"))
        seq_no = raw.pop("序号", None)
        if not seq_no:
            cmp_seq += 1
            seq_no = cmp_seq
        item = {"序号": seq_no, "风险类型": typ,
                "高风险示例": _txt(c.get("bad")), "合规替代做法": _txt(c.get("good"))}
        item.update({ek: ev for ek, ev in raw.items() if ek not in item})
        lib["compliance"].append(item)
    return lib


def kb_meta() -> dict:
    store = _read_store()
    if not store:
        base = _read_json(_LIBRARY_FILE, _UI_FALLBACK)
        return {"customized": False, "revision": 0, "updatedAt": "",
                "version": base.get("version", "")}
    try:
        rev = int(store.get("revision") or 0)
    except (TypeError, ValueError):
        rev = 0
    return {"customized": True, "revision": rev,
            "updatedAt": _txt(store.get("updatedAt")),
            "version": _txt(store.get("version")) or ASSET_VERSION}


def knowledge_base_payload() -> dict:
    """知识库页面全量数据（归一化结构）+ 元信息。"""
    store = _read_store()
    return {"db": _ui_db_from_store(store), "meta": kb_meta(), "dataOrigin": "system"}


def _sanitize_db(db: dict) -> dict:
    if not isinstance(db, dict):
        raise ValueError("数据格式异常")
    inds = db.get("industries")
    cmps = db.get("compliance")
    if not isinstance(inds, list) or not isinstance(cmps, list):
        raise ValueError("缺少行业或合规数据")
    if len(inds) > _KB_MAX_INDUSTRIES:
        raise ValueError("行业数量超出上限")
    if len(cmps) > _KB_MAX_COMPLIANCE:
        raise ValueError("合规红线数量超出上限")

    out_ind: list[dict] = []
    seen: set[str] = set()
    for raw in inds:
        if not isinstance(raw, dict):
            raise ValueError("行业数据格式异常")
        name = _clip(raw.get("name"), 80)
        if not name:
            raise ValueError("行业名称不能为空")
        if name in seen:
            raise ValueError(f"存在同名行业：{name}")
        seen.add(name)
        seq = raw.get("seq")
        item: dict[str, Any] = {"name": name,
                                "seq": seq if isinstance(seq, int) else len(out_ind) + 1}
        for en, _zh in _IND_UI_FIELDS:
            item[en] = _clip(raw.get(en))
        if item["priority"] not in ("A", "B", "C"):
            item["priority"] = "C"

        kws_raw = raw.get("keywords") if isinstance(raw.get("keywords"), list) else []
        if len(kws_raw) > _KB_MAX_KEYWORDS:
            raise ValueError(f"「{name}」关键词数量超出上限")
        kws: list[dict] = []
        for rk in kws_raw:
            if not isinstance(rk, dict):
                continue
            text = _clip(rk.get("text"), 300)
            if not text:
                raise ValueError(f"「{name}」里有空关键词，请填写内容或删除该行")
            it: dict[str, Any] = {"text": text, "type": _clip(rk.get("type"), 60),
                                  "level": _clip(rk.get("level"), 40),
                                  "place": _clip(rk.get("place"), 600)}
            res = _clean_raw(rk.get("_raw"))
            if res:
                it["_raw"] = res
            kws.append(it)
        item["keywords"] = kws

        cms_raw = raw.get("comments") if isinstance(raw.get("comments"), list) else []
        if len(cms_raw) > _KB_MAX_COMMENTS:
            raise ValueError(f"「{name}」评论话术数量超出上限")
        cms: list[dict] = []
        for rc in cms_raw:
            if not isinstance(rc, dict):
                continue
            text = _clip(rc.get("text"), 1000)
            if not text:
                raise ValueError(f"「{name}」里有空评论话术，请填写内容或删除该条")
            it = {"type": _clip(rc.get("type"), 40) or "未分类", "text": text,
                  "kw": _clip(rc.get("kw"), 300)}
            res = _clean_raw(rc.get("_raw"))
            if res:
                it["_raw"] = res
            cms.append(it)
        item["comments"] = cms

        d_raw = raw.get("delivery")
        if isinstance(d_raw, dict):
            dv: dict[str, Any] = {en: _clip(d_raw.get(en)) for en, _zh in _DEL_UI_FIELDS}
            res = _clean_raw(d_raw.get("_raw"))
            if res:
                dv["_raw"] = res
            item["delivery"] = dv
        else:
            item["delivery"] = None

        extras_raw = raw.get("extra") if isinstance(raw.get("extra"), list) else []
        extras: list[dict] = []
        for re_ in extras_raw[:_KB_MAX_EXTRA]:
            if not isinstance(re_, dict):
                continue
            text = _clip(re_.get("text"))
            if not text:
                continue
            extras.append({"label": _clip(re_.get("label"), 40) or "未命名条目", "text": text})
        item["extra"] = extras
        out_ind.append(item)

    out_cmp: list[dict] = []
    for rc in cmps:
        if not isinstance(rc, dict):
            continue
        typ = _clip(rc.get("type"), 80)
        if not typ:
            raise ValueError("合规红线的风险类型不能为空")
        it = {"type": typ, "bad": _clip(rc.get("bad")), "good": _clip(rc.get("good"))}
        res = _clean_raw(rc.get("_raw"))
        if res:
            it["_raw"] = res
        out_cmp.append(it)
    return {"industries": out_ind, "compliance": out_cmp}


def save_knowledge_base(db: dict) -> dict:
    """保存知识库工作副本（整库原子替换，自动留一份 .bak 备份）。"""
    global _LIBRARY_CACHE
    clean = _sanitize_db(db)
    path = _store_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    prev_rev = 0
    if path.exists():
        try:
            prev_rev = int((json.loads(path.read_text(encoding="utf-8")) or {}).get("revision") or 0)
        except (OSError, ValueError, TypeError, AttributeError):
            prev_rev = 0
        try:
            (path.parent / (path.name + ".bak")).write_bytes(path.read_bytes())
        except OSError:
            pass
    base = _read_json(_LIBRARY_FILE, _UI_FALLBACK)
    record = {"schema": _KB_SCHEMA, "version": base.get("version", ""),
              "revision": prev_rev + 1, "updatedAt": _now(), **clean}
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(record, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, path)
    _LIBRARY_CACHE = None
    return {"success": True, "db": {"industries": record["industries"], "compliance": record["compliance"]},
            "meta": kb_meta()}


def reset_knowledge_base() -> dict:
    """删除工作副本，知识库回到随包资产初始状态。"""
    global _LIBRARY_CACHE
    path = _store_path()
    removed = False
    for target in (path, path.with_name(path.name + ".tmp")):
        try:
            if target.exists():
                target.unlink()
                removed = True
        except OSError as exc:
            raise ValueError(f"无法删除工作副本：{exc}") from exc
    _LIBRARY_CACHE = None
    return {"success": True, "reset": removed, **knowledge_base_payload()}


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


def notes_fewshot_block(text: str, limit: int = 3, replying: bool = False) -> str:
    """截流笔记优秀话术参考块：观点性/价值型，已剔除 2026 违规导流句。

    与系统话术库并列注入生成 prompt；语义高度契合时允许直接采用或微调
    （directUse 标注），其余学习视角与信息结构。
    """
    data = load_notes_scripts()
    scripts = [s for s in (data.get("scripts") or []) if isinstance(s, dict) and s.get("text")]
    if not scripts:
        return ""
    kind = infer_kind(text)
    want = "观点输出" if kind == "轻引导" else kind
    rows = [s for s in scripts if s.get("kind") == want]
    if not rows:
        rows = [s for s in scripts if s.get("kind") in ("观点输出", "知识补充", "痛点共鸣")]
    picked = rows[:max(1, min(int(limit or 3), 4))]
    lines = ["截流笔记优秀话术参考（观点性/价值型，已按 2026 红线筛除导流句；"
             "优先学视角与信息结构，语义高度契合时可直接采用或微调，仍须口语化、5-60 字、"
             "禁止联系方式/引流暗示/编造经历/夸大效果）："]
    for row in picked:
        tag = "可直用" if row.get("directUse") else "参考"
        lines.append(f"- [{row.get('kind', '')}|{tag}] {row['text']}")
    if replying:
        sop = [s["text"] for s in scripts if s.get("kind") == "私信承接"][:1]
        if sop:
            lines.append("回复承接结构参考：" + sop[0])
    red = [s["text"] for s in scripts if s.get("kind") == "质量红线"]
    if red:
        lines.append("质量红线：" + "；".join(red))
    return "\n".join(lines)


def fewshot_block(text: str, industry: str = "", limit: int = 3,
                  replying: bool = False) -> str:
    """拼成可直接注入 prompt 的参考块：系统话术库 + 截流笔记优秀话术。"""
    rows = fewshot_for_comment(text, industry, limit)
    lines = ["系统话术库同类场景参考（只学习行业视角、信息结构和语气，"
             "禁止照抄原文或复用整句，必须结合当前视频与原评论写出新内容）："]
    for row in rows:
        lines.append(f"- [{row.get('话术类型', '')}] {row.get('评论内容', '')}")
    notes = notes_fewshot_block(text, limit, replying=replying)
    if notes:
        lines.append("")
        lines.append(notes)
    return "\n".join(lines)
