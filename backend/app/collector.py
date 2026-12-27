"""真机采集结果入库（评论 → leads）。

与「本地模式」的区别
------------------
本地模式读的是**库里已有的**评论；本模块写的是**刚从平台抓到**的评论。
清洗、打分、推进仍复用 app.execution.rules.classify，链路不分叉。

去重口径
--------
优先用平台评论 id（comment_id，内部存储，不入前端出口）；
缺 id 时退化为 (昵称 + 评论文本) 的组合键。同一关键词重复采集不会产生重复线索。
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
import uuid
from datetime import datetime, timezone
from typing import Any

from app.execution.rules import classify

# 意向相关字段的本地规则补充（不调用模型，零成本；与 rules.classify 同一口径）
_POSITIVE_WORDS = ("有用", "干货", "收藏", "学到了", "谢谢", "感谢", "不错", "厉害",
                   "支持", "点赞", "分享", "讲得", "明白了", "受教")
_NEGATIVE_WORDS = ("骗", "割韭菜", "垃圾", "坑", "差评", "失望", "举报", "投诉",
                   "退钱", "智商税", "没用", "忽悠")
_CONTACT_WORDS = ("加微", "加v", "微信", "vx", "v信", "私聊", "私信", "联系我",
                  "二维码", "主页")
_HIGH_RISK_WORDS = ("外挂", "脚本", "破解", "刷单", "博彩", "色情", "代刷")
_NEED_BY_CATEGORY = {
    "咨询": "咨询合作/价格，需优先跟进",
    "求带": "想学习/求带，可引导了解服务",
    "副业": "关注副业/变现机会",
    "兴趣": "表达兴趣/认可内容，可进一步了解需求",
    "闲聊": "泛泛互动，暂无明确需求",
    "其他": "泛泛互动，暂无明确需求",
}


def intent_fields(text: str) -> dict[str, Any]:
    """按规则给一条评论补齐意向字段：评分/等级/标签/匹配词/分类/情感/风险/需求。

    线索库「意向筛选」按 intent_level（A/B/C/S）过滤，这里保证每条采集回来的
    评论都带齐这些字段，而不是留空等人工或 AI 分析。
    """
    verdict = classify(text)
    if verdict.is_noise:
        return {
            "score": 0, "intent_level": "C", "intent": "low",
            "tags": ["其他"], "matched_keywords": [],
            "intent_category": "其他", "sentiment": "neutral", "risk_level": "low",
            "customer_need": "无明确需求（短评/无有效内容）",
        }
    score = int(verdict.base_score)
    level = "A" if score >= 75 else "B" if score >= 55 else "C"
    intent = "high" if score >= 75 else "mid" if score >= 55 else "low"
    tags = list(verdict.tags) or ["其他"]
    category = tags[0]
    if category == "其他":
        # 规则词典没归类的：按分数归档，避免有分却显示「其他」
        category = "咨询" if score >= 75 else "兴趣" if score >= 55 else "闲聊"
    low = text.lower()
    if any(w in low for w in _NEGATIVE_WORDS):
        sentiment = "negative"
    elif any(w in low for w in _POSITIVE_WORDS) or category in ("咨询", "求带"):
        sentiment = "positive"
    else:
        sentiment = "neutral"
    if any(w in low for w in _HIGH_RISK_WORDS):
        risk = "high"
    elif any(w in low for w in _CONTACT_WORDS):
        risk = "medium"
    else:
        risk = "low"
    return {
        "score": score, "intent_level": level, "intent": intent,
        "tags": tags, "matched_keywords": list(verdict.matched_terms),
        "intent_category": category, "sentiment": sentiment, "risk_level": risk,
        "customer_need": _NEED_BY_CATEGORY.get(category, "泛泛互动，暂无明确需求"),
    }


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _lead_id(comment: dict) -> str:
    raw = str(comment.get("commentId") or "").strip()
    if raw:
        return "ld_" + hashlib.sha1(f"cid:{raw}".encode()).hexdigest()[:16]
    key = f"{comment.get('nickname') or ''}|{comment.get('text') or ''}"
    return "ld_" + hashlib.sha1(key.encode()).hexdigest()[:16]


def lead_id_of(comment: dict) -> str:
    """与入库同一口径的线索 id（判定完成后按它推进状态）。"""
    return _lead_id(comment)


def promote(db_path, lead_id: str, score: int, level: str, tags: list[str]) -> None:
    """把一条真实采集的线索推进到待触达（只动 collected，避免覆盖人工处理结果）。"""
    if not lead_id:
        return
    con = sqlite3.connect(str(db_path), timeout=10)
    try:
        con.execute(
            "UPDATE leads SET score=?, intent_level=?, tags=?, status='pending_outreach', "
            "updated_at=? WHERE id=? AND status='collected'",
            (int(score), level, json.dumps(tags, ensure_ascii=False), _now(), lead_id),
        )
        con.commit()
    finally:
        con.close()


def ingest_comments(db_path, comments: list[dict], keyword: str,
                    task_id: str = "", account: str = "") -> dict:
    """把壳抓回来的评论写入 leads。返回 {inserted, duplicated, skipped}。"""
    items = [c for c in (comments or []) if isinstance(c, dict)]
    inserted = dupe = skipped = 0
    if not items:
        return {"inserted": 0, "duplicated": 0, "skipped": 0}
    con = sqlite3.connect(str(db_path), timeout=15)
    try:
        # 旧库可能没有 insight_json 列（运行库已有，这里兜底懒迁移）：作品数等展示态字段统一放这里
        lead_cols = {r[1] for r in con.execute("PRAGMA table_info(leads)")}
        if lead_cols and "insight_json" not in lead_cols:
            con.execute("ALTER TABLE leads ADD COLUMN insight_json TEXT NOT NULL DEFAULT '{}'")
        for c in items:
            text = str(c.get("text") or "").strip()
            if not text:
                skipped += 1
                continue
            lid = _lead_id(c)
            works = c.get("worksCount")
            try:
                works_num = int(works) if works is not None and str(works).strip() != "" else None
            except (TypeError, ValueError):
                works_num = None
            if works_num is not None and works_num < 0:
                works_num = None
            insight_json = json.dumps({"worksCount": works_num}, ensure_ascii=False) if works_num is not None else "{}"
            existing = con.execute("SELECT insight_json FROM leads WHERE id=?", (lid,)).fetchone()
            if existing:
                dupe += 1
                # 已存在的线索没作品数：本次采到就补写进 insight_json，不动其它字段
                if works_num is not None:
                    try:
                        cur_insight = json.loads(existing[0] or "{}")
                    except (TypeError, ValueError):
                        cur_insight = {}
                    if not isinstance(cur_insight, dict):
                        cur_insight = {}
                    if cur_insight.get("worksCount") is None and cur_insight.get("works_count") is None:
                        cur_insight["worksCount"] = works_num
                        con.execute("UPDATE leads SET insight_json=?, updated_at=? WHERE id=?",
                                    (json.dumps(cur_insight, ensure_ascii=False), _now(), lid))
                continue
            published = str(c.get("publishedText") or "").strip()
            comment_time = published.split("·", 1)[0].strip()[:30] if published else ""
            intent = intent_fields(text)
            con.execute(
                "INSERT INTO leads(id, nickname, comment, source_keyword, source, "
                "source_task_id, source_url, video, video_id, comment_id, comment_user_id, "
                "comment_time, account, note, region, score, intent_level, intent, tags, "
                "matched_keywords, intent_category, sentiment, risk_level, customer_need, "
                "insight_json, status, created_at, updated_at) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'collected',?,?)",
                (lid,
                 str(c.get("nickname") or "未知用户")[:60],
                 text[:500],
                 str(keyword or "")[:80],
                 "keyword_comment",
                 str(task_id or ""),
                 str(c.get("videoUrl") or "")[:300],
                 str(c.get("caption") or "")[:200],
                 str(c.get("videoId") or "")[:80],
                 str(c.get("commentId") or "")[:80],
                 str(c.get("userId") or "")[:80],
                 comment_time,
                 str(account or ""),
                 ("平台显示时间：" + published[:60]) if published else "",
                 published.split("·", 1)[1].strip()[:30] if "·" in published else "",
                 int(intent["score"]),
                 intent["intent_level"],
                 intent["intent"],
                 json.dumps(intent["tags"], ensure_ascii=False),
                 json.dumps(intent["matched_keywords"], ensure_ascii=False),
                 intent["intent_category"],
                 intent["sentiment"],
                 intent["risk_level"],
                 intent["customer_need"],
                 insight_json,
                 _now(), _now()),
            )
            inserted += 1
        con.commit()
    finally:
        con.close()
    return {"inserted": inserted, "duplicated": dupe, "skipped": skipped}


def annotate_intent(db_path, comment):
    """把逐条 AI 研判结论回写意向字段与「AI意向」展示口径。

    2026-12-27 修复口径分裂：先前只写 insight_json.leadgenIntent 和触达状态，
    列表「AI意向」走 _rule_intent_analysis 展示入库时的规则分，导致任务日志判
    「未命中（疑似同行）」而线索列表仍是「A 级 · 75 分」。现在同步回写：
      - insight_json.aiIntentAnalysis（ipc_bridge._lead_public 优先展示）
      - leads.intent_level / score（列表「意向」列与筛选同口径）
      - leads.customer_need（模型给出时）
    规则层的 tags / intent_category 保留，便于后续按需求标签复盘。
    """
    matched = comment.get("intentMatched") is True
    reason = str(comment.get("intentReason") or "")[:300]
    lid = _lead_id(comment)
    stamp = _now()
    with sqlite3.connect(str(db_path), timeout=15) as con:
        cols = {r[1] for r in con.execute("PRAGMA table_info(leads)")}
        row = con.execute(
            "SELECT insight_json, score, intent_level, intent_category, customer_need "
            "FROM leads WHERE id=? AND status='collected'", (lid,)).fetchone()
        if not row:
            return
        try:
            insight = json.loads(row[0] or "{}")
        except (TypeError, ValueError):
            insight = {}
        if not isinstance(insight, dict):
            insight = {}
        try:
            old_score = int(row[1] or 0)
        except (TypeError, ValueError):
            old_score = 0
        ai_level = str(comment.get("intentLevel") or "").strip().upper()
        if ai_level not in {"S", "A", "B", "C"}:
            ai_level = "A" if matched else "C"
        if matched:
            score = max(old_score, {"S": 90, "A": 80, "B": 60, "C": 50}.get(ai_level, 80))
        else:
            score = min(old_score, 20)
        customer_need = str(comment.get("customerNeed") or "").strip()[:200]
        if not customer_need:
            customer_need = str(row[4] or "").strip()
        insight["leadgenIntent"] = {
            "matched": matched, "reason": reason, "intentLevel": ai_level,
            "score": score, "updatedAt": stamp,
        }
        insight["aiIntentAnalysis"] = {
            "status": "completed", "intentLevel": ai_level,
            "reason": ("命中意向：" if matched else "未命中意向：") + reason,
            "customerNeed": customer_need,
            "tags": [], "source": "leadgen_ai", "score": score,
            "updatedAt": stamp,
        }
        sets = ["status=?", "insight_json=?",
                "note=CASE WHEN note='' THEN ? ELSE note END", "updated_at=?"]
        args: list[Any] = ["pending_outreach" if matched else "collected",
                           json.dumps(insight, ensure_ascii=False), reason, stamp]
        if "intent_level" in cols:
            sets.append("intent_level=?")
            args.append(ai_level)
        if "score" in cols:
            sets.append("score=?")
            args.append(score)
        if "customer_need" in cols and customer_need:
            sets.append("customer_need=?")
            args.append(customer_need)
        args.append(lid)
        con.execute(f"UPDATE leads SET {', '.join(sets)} WHERE id=? AND status='collected'", args)


def new_task_id() -> str:
    return "ldt_" + uuid.uuid4().hex[:10]


def latest_collected(db_path, keyword: str = "", limit: int = 20) -> list[dict]:
    """调试用：看某个关键词最新入库的评论。"""
    con = sqlite3.connect(str(db_path), timeout=10)
    con.row_factory = sqlite3.Row
    try:
        sql = ("SELECT nickname, comment, source_keyword, status, created_at FROM leads "
               "WHERE source='keyword_comment'")
        args: tuple[Any, ...] = ()
        if keyword:
            sql += " AND source_keyword=?"
            args = (keyword,)
        sql += " ORDER BY created_at DESC LIMIT ?"
        return [dict(r) for r in con.execute(sql, args + (limit,))]
    finally:
        con.close()
