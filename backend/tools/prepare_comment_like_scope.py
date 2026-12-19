"""Prepare a local acceptance scope from a saved task and real reader cache.

Does not start a task or contact the platform. Never prints the signing secret.
Supports 1–30 execution accounts, 1–100 comments per task, local historical
comments and manually added / reader-selected comments.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import secrets
import sqlite3
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.comment_likes import (MAX_ACCOUNTS, account_aliases,  # noqa: E402
                               local_candidate_items, normalized, video_url)


def _target_key(video, author, content):
    logical = [video, author.casefold(), content]
    return hashlib.sha256(json.dumps(logical, ensure_ascii=False).encode()).hexdigest()


def _cached_ref(con, target):
    refs = set()
    try:
        rows = con.execute("SELECT snapshot FROM comment_like_samples").fetchall()
    except sqlite3.Error:
        return ""
    for (raw,) in rows:
        try:
            sample = json.loads(raw)
        except (ValueError, TypeError):
            continue
        if all(sample.get(k) == target[k] for k in ("videoUrl", "authorName", "content")):
            ref = str(sample.get("platform_ref") or "")
            if re.fullmatch(r"[0-9]{6,}", ref):
                refs.add(ref)
    return next(iter(refs)) if len(refs) == 1 else ""


def _normalize_target(source):
    if not isinstance(source, dict):
        raise ValueError("评论目标格式不正确")
    video = video_url(source.get("videoUrl"))
    author = normalized(source.get("authorName")).lstrip("@").strip()
    content = normalized(source.get("content"))
    if not author or not content or len(content) > 2000:
        raise ValueError("每条评论须填写视频链接、作者昵称与完整正文（最多2000字）")
    kind = source.get("kind") if source.get("kind") in {"main", "reply", "profile", "manual"} else "manual"
    return {"videoUrl": video, "authorName": author, "content": content, "kind": kind,
            "commentId": str(source.get("commentId") or "")}


def preview(db, task_id, *, check_history=False):
    with sqlite3.connect(Path(db).resolve().as_uri() + "?mode=ro", uri=True) as con:
        con.row_factory = sqlite3.Row
        raw = con.execute("SELECT value FROM system_settings WHERE category='leadgen_tasks' AND key='records'").fetchone()
        task = json.loads(raw[0])[task_id]
        cfg = task["configSnapshot"]
        if task.get("status") in {"running", "starting", "stopping"}:
            raise ValueError("Task is still active")
        if cfg.get("sourceTypes") != ["comment_like"]:
            raise ValueError("请选择评论点赞任务后再开始真机点赞")
        accounts = cfg.get("selectedAccounts")
        if not isinstance(accounts, list) or not accounts:
            raise ValueError("请先选择至少一个抖音执行账号")
        accounts = list(dict.fromkeys(map(str, accounts)))
        if len(accounts) > MAX_ACCOUNTS:
            raise ValueError(f"单次最多选择{MAX_ACCOUNTS}个执行账号")
        account_rows = {}
        for account_id in accounts:
            row = con.execute("SELECT * FROM accounts WHERE id=?", (account_id,)).fetchone()
            data = dict(row) if row else {}
            if not data or data.get("platform") != "douyin" or not normalized(data.get("nickname")):
                raise ValueError("执行账号资料无效或缺少昵称，请重新选择已登录的抖音账号")
            account_rows[account_id] = data

        source = cfg.get("commentLikeSource", "local")
        targets, seen = [], set()
        if source == "local":
            selected = cfg.get("visibilityLocalSampleIds") or {}
            if not isinstance(selected, dict):
                raise ValueError("评论选择格式不正确")
            kinds = cfg.get("visibilityLocalSampleKinds") or ["main", "reply", "profile"]
            aliases = account_aliases(con)
            for owner, ids in selected.items():
                if not isinstance(ids, list) or len(ids) > 100:
                    raise ValueError("每账号最多选择100条已有评论")
                if not ids:
                    continue
                owner_row = con.execute("SELECT * FROM accounts WHERE id=?", (str(owner),)).fetchone()
                if not owner_row:
                    raise ValueError("评论所属账号已失效，请重新选择评论来源账号")
                owner_data = dict(owner_row)
                owner_name = normalized(owner_data.get("nickname")) or normalized(owner_data.get("name")) or str(owner)
                items = local_candidate_items(con, str(owner), aliases, kinds, owner_name, selected=set(map(str, ids)))
                resolved_ids = {str(item["id"]) for item in items}
                if resolved_ids != set(map(str, ids)):
                    raise ValueError("部分所选评论不存在、类型已变更或账号记录已更新，请重新读取并选择")
                for item in items:
                    target = _normalize_target(item)
                    key = _target_key(target["videoUrl"], target["authorName"], target["content"])
                    if key in seen:
                        continue
                    seen.add(key)
                    target["commentId"] = _cached_ref(con, target)
                    targets.append(target)
        elif source == "manual":
            listed = cfg.get("commentLikeManualTargets")
            if not isinstance(listed, list) or not 1 <= len(listed) <= 100:
                raise ValueError("请添加1–100条指定评论")
            for chosen in listed:
                if not isinstance(chosen, dict):
                    raise ValueError("指定评论格式不正确")
                source_item = {**chosen}
                sample_key = str(chosen.get("sampleKey") or "")
                if sample_key:
                    row = con.execute("SELECT snapshot FROM comment_like_samples WHERE id=?", (sample_key,)).fetchone()
                    if not row:
                        raise ValueError("指定评论对应的读取记录已失效，请重新读取并选择")
                    cached = json.loads(row[0])
                    probe = _normalize_target(chosen)
                    if any(normalized(cached.get(k)) != probe[k] for k in ("videoUrl", "authorName", "content")):
                        raise ValueError("所选评论的作者、正文或视频已修改，请重新读取后再选择")
                    source_item["kind"] = cached.get("kind") or "main"
                    ref = str(cached.get("platform_ref") or "")
                    source_item["commentId"] = ref if re.fullmatch(r"[0-9]{6,}", ref) else ""
                else:
                    source_item["kind"] = "manual"
                    source_item["commentId"] = ""
                target = _normalize_target(source_item)
                key = _target_key(target["videoUrl"], target["authorName"], target["content"])
                if key in seen:
                    continue
                seen.add(key)
                if not target["commentId"]:
                    target["commentId"] = _cached_ref(con, target)
                targets.append(target)
        else:
            raise ValueError("不支持的评论来源，请重新读取并选择评论")
        if not targets or len(targets) > 100:
            raise ValueError("每个任务需包含1–100条评论")

        video_urls = sorted({target["videoUrl"] for target in targets})
        comment_targets = [{"videoUrl": t["videoUrl"], "commentId": t["commentId"],
                            "authorName": t["authorName"], "content": t["content"]} for t in targets]
        accounts_summary = [{"accountId": aid, "nickname": account_rows[aid]["nickname"]} for aid in accounts]
        binding = hashlib.sha256(json.dumps([task_id, cfg, accounts, comment_targets],
                                            ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    total = len(accounts) * len(comment_targets)
    return {"taskId": task_id, "accountId": accounts[0], "nickname": account_rows[accounts[0]]["nickname"],
            "accounts": accounts_summary, "targets": comment_targets, "targetCount": total,
            "attempts": total, "binding": binding, "_videoUrls": video_urls}


def prepare(db, task_id, output, *, expected_binding=None, check_history=False):
    selected = preview(db, task_id, check_history=check_history)
    if expected_binding is not None and selected["binding"] != expected_binding:
        raise ValueError("任务或评论已修改，请重新核对后启动")
    accounts = selected["accounts"]
    comment_targets = selected["targets"]
    expires = int(time.time()) + 1800
    secret = secrets.token_hex(32)
    common = {"secret": secret, "expiresAt": expires, "leadgenTaskId": task_id}
    if len(accounts) == 1:
        scope = {"secret": secret, "scopeId": "comment-like-" + secrets.token_hex(12),
                 "expiresAt": expires, "accountId": accounts[0]["accountId"],
                 "nickname": accounts[0]["nickname"], "leadgenTaskId": task_id,
                 "videoUrls": selected["_videoUrls"], "actions": {"like-comment": len(comment_targets)},
                 "commentTargets": comment_targets}
    else:
        scope = {**common, "version": 2, "accounts": {
            item["accountId"]: {"scopeId": "comment-like-" + secrets.token_hex(12),
                                "nickname": item["nickname"], "videoUrls": selected["_videoUrls"],
                                "actions": {"like-comment": len(comment_targets)},
                                "commentTargets": comment_targets}
            for item in accounts}}
    path = Path(output).resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("x", encoding="utf-8") as handle:
        json.dump(scope, handle, ensure_ascii=False, indent=2)
    return {"scopeFile": str(path), "taskId": task_id, "nickname": selected["nickname"],
            "targetCount": selected["targetCount"], "attempts": selected["attempts"], "expiresAt": expires}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", required=True)
    parser.add_argument("--task-id", required=True)
    parser.add_argument("--output")
    parser.add_argument("--preview", action="store_true")
    parser.add_argument("--check-history", action="store_true")
    parser.add_argument("--expected-binding")
    args = parser.parse_args()
    try:
        if args.preview:
            public = preview(args.db, args.task_id, check_history=args.check_history)
            public.pop("_videoUrls", None)
            result = public
        else:
            if not args.output:
                raise ValueError("Output is required")
            result = prepare(args.db, args.task_id, args.output, expected_binding=args.expected_binding,
                             check_history=args.check_history)
        print(json.dumps({"success": True, **result}, ensure_ascii=True))
    except (ValueError, KeyError) as exc:
        print(json.dumps({"success": False, "error": str(exc)}, ensure_ascii=True))
        sys.exit(1)
