"""只读汇总真实触达动作及其可匹配线索转化。"""
from __future__ import annotations
import sqlite3

ACTION_NAMES = {"like-comment": "点赞评论", "like-video": "点赞视频", "favorite-video": "收藏视频", "follow-user": "关注作者", "send-dm": "发送私信", "reply-comment": "回复评论", "post-comment": "发表主评", "share-profile": "分享主页", "share-comment": "分享评论"}

def report(db_path):
    with sqlite3.connect(str(db_path), timeout=10) as con:
        con.row_factory = sqlite3.Row
        tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "live_action_results" not in tables:
            return {"success": True, "items": [], "unmatched": 0, "note": "暂无触达记录"}
        cols = {r[1] for r in con.execute("PRAGMA table_info(live_action_results)")}
        if "recipient_id" not in cols:
            return {"success": True, "items": [], "unmatched": 0, "note": "当前记录尚未保存作者标识，无法计算历史转化"}
        rows = con.execute("SELECT action, recipient_id, created_ms FROM live_action_results WHERE status='sent_ok' ORDER BY created_ms,id").fetchall()
        leads = {}
        if "leads" in tables:
            lc = {r[1] for r in con.execute("PRAGMA table_info(leads)")}
            if {"external_id", "comment_user_id", "status", "wechat_added_at"}.issubset(lc):
                for lead in con.execute("SELECT external_id,comment_user_id,status,wechat_added_at" + (",deal_at" if "deal_at" in lc else "" ) + " FROM leads"):
                    for key in (lead["external_id"], lead["comment_user_id"]):
                        if key: leads.setdefault(str(key), lead)
        first = {}
        unmatched = 0
        for r in rows:
            key = str(r["recipient_id"] or "")
            if not key:
                unmatched += 1
                continue
            if key in first: continue
            first[key] = r
            if key not in leads: unmatched += 1
        out = {}
        for key, action in ACTION_NAMES.items(): out[key] = {"action": key, "label": action, "reached": 0, "matched": 0, "wechatAdded": 0, "deals": 0}
        for identity, touch in first.items():
            item = out.get(touch["action"])
            if not item: continue
            item["reached"] += 1
            lead = leads.get(identity)
            if not lead: continue
            item["matched"] += 1
            item["wechatAdded"] += int(bool(lead["wechat_added_at"]))
            item["deals"] += int(str(lead["status"] or "").lower() in {"won", "deal_won"} or ("deal_at" in lead.keys() and bool(lead["deal_at"])))
        for item in out.values():
            item["wechatRate"] = round(item["wechatAdded"] * 100 / item["matched"], 1) if item["matched"] else None
            item["dealRate"] = round(item["deals"] * 100 / item["matched"], 1) if item["matched"] else None
        return {"success": True, "items": [x for x in out.values() if x["reached"]], "unmatched": unmatched, "note": "同一作者按首次成功触达动作归因；转化率仅以能通过作者ID匹配到的线索为分母。"}
