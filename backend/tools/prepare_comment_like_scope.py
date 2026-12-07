"""Prepare a local acceptance scope from a saved task and real reader cache.

Does not start a task or contact the platform. Never prints the signing secret.
Run only for a task/account/comment explicitly authorized by the user.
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
from app.comment_likes import normalized, video_url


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
            raise ValueError("请先选择一个抖音执行账号")
        if len(accounts) != 1:
            raise ValueError("受限真机验收每次只允许一个执行账号，请编辑任务后只保留一个账号")
        account = con.execute("SELECT * FROM accounts WHERE id=?", (accounts[0],)).fetchone()
        if not account or account["platform"] != "douyin" or not account["nickname"]:
            raise ValueError("执行账号资料无效或缺少昵称，请重新选择已登录的抖音账号")
        candidates = []
        source = cfg.get("commentLikeSource", "local")
        if source == "local":
            selected = cfg.get("visibilityLocalSampleIds") or {}
            ids = selected.get(accounts[0], []) if isinstance(selected, dict) else []
            if set(selected) != set(accounts) or not isinstance(ids, list) or not ids:
                count = len(ids) if isinstance(ids, list) else 0
                raise ValueError(f"请为当前账号选择至少1条已读取的主评，当前选择{count}条")
            if len(ids) > 100:
                raise ValueError("单次真机批量最多处理100条评论")
            requested = set(map(str, ids))
            resolved = set()
            for row in con.execute("SELECT * FROM live_action_results WHERE account_id=? AND action='post-comment' AND status='sent_ok'", (accounts[0],)):
                binding = [accounts[0], str(row["id"]), row["url"], row["text"], row["created_ms"]]
                digest = "main:" + hashlib.sha256(json.dumps(binding, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
                matched = {f"local:{row['id']}", digest}.intersection(requested)
                if matched:
                    resolved.update(matched)
                    candidates.append({"videoUrl": video_url(row["url"]), "authorName": normalized(account["nickname"]), "content": normalized(row["text"])})
            if resolved != requested:
                raise ValueError("部分所选评论不再属于该账号或已失效，请重新读取并选择")
        elif source == "manual":
            targets = cfg.get("commentLikeManualTargets")
            if not isinstance(targets, list) or not targets:
                count = len(targets) if isinstance(targets, list) else 0
                raise ValueError(f"请添加至少1条从真实评论读取结果中选择的主评，当前选择{count}条")
            if len(targets) > 100:
                raise ValueError("单次真机批量最多处理100条评论")
            for chosen in targets:
                row = con.execute("SELECT snapshot FROM comment_like_samples WHERE id=?", (chosen.get("sampleKey") or "",)).fetchone()
                if not row:
                    raise ValueError("指定评论必须来自真实评论读取结果，请重新读取缺失评论")
                cached = json.loads(row[0])
                target = {"videoUrl": video_url(chosen.get("videoUrl")),
                          "authorName": normalized(chosen.get("authorName")).lstrip("@").strip(),
                          "content": normalized(chosen.get("content"))}
                if cached.get("kind") != "main" or any(cached.get(k) != v for k, v in target.items()):
                    raise ValueError("真机评论点赞只允许未修改的主评；请重新读取并选择主评")
                if not re.fullmatch(r"[0-9]{6,}", str(cached.get("platform_ref") or "")):
                    raise ValueError("所选评论缺少平台定位信息，请重新读取该视频评论")
                candidates.append(target)
        else:
            raise ValueError("不支持的评论来源，请重新读取并选择评论")
        if not candidates:
            raise ValueError("所选内容无法对应到真实评论，请重新读取并选择主评")
        matches = [json.loads(row[0]) for row in con.execute("SELECT snapshot FROM comment_like_samples")]
        selected_targets = []
        seen = set()
        for target in candidates:
            logical = [target["videoUrl"], target["authorName"].casefold(), target["content"]]
            target_key = hashlib.sha256(json.dumps(logical, ensure_ascii=False).encode()).hexdigest()
            if target_key in seen:
                continue
            seen.add(target_key)
            refs = {str(s.get("platform_ref")) for s in matches
                    if s.get("kind") == "main" and all(s.get(k) == target[k] for k in target)
                    and re.fullmatch(r"[0-9]{6,}", str(s.get("platform_ref") or ""))}
            if len(refs) != 1:
                raise ValueError("无法唯一确认某条评论的平台身份，请重新读取并去除重复或歧义评论")
            selected_targets.append({**target, "commentId": next(iter(refs))})
        if not selected_targets or len(selected_targets) > 100:
            raise ValueError("单次真机批量需包含1–100条可唯一定位的主评")
        binding = hashlib.sha256(json.dumps([task_id, cfg, account["nickname"], selected_targets],
                                           ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    return {"taskId": task_id, "accountId": accounts[0], "nickname": account["nickname"],
            "targets": selected_targets, "targetCount": len(selected_targets), "binding": binding,
            "attempts": len(selected_targets)}


def prepare(db, task_id, output, *, expected_binding=None, check_history=False):
    selected = preview(db, task_id, check_history=check_history)
    if expected_binding is not None and selected["binding"] != expected_binding:
        raise ValueError("任务或评论已修改，请重新核对后启动")
    targets = selected["targets"]
    scope = {"secret": secrets.token_hex(32), "scopeId": "comment-like-" + secrets.token_hex(12),
             "expiresAt": int(time.time()) + 1800, "accountId": selected["accountId"], "nickname": selected["nickname"],
             "leadgenTaskId": task_id, "videoUrls": sorted({target["videoUrl"] for target in targets}),
             "actions": {"like-comment": len(targets)}, "commentTargets": targets}
    path = Path(output).resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("x", encoding="utf-8") as handle:
        json.dump(scope, handle, ensure_ascii=False, indent=2)
    return {"scopeFile": str(path), "taskId": task_id, "nickname": scope["nickname"],
            "targetCount": len(targets), "attempts": len(targets), "expiresAt": scope["expiresAt"]}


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
            result = preview(args.db, args.task_id, check_history=args.check_history)
        else:
            if not args.output:
                raise ValueError("Output is required")
            result = prepare(args.db, args.task_id, args.output, expected_binding=args.expected_binding,
                             check_history=args.check_history)
        print(json.dumps({"success": True, **result}, ensure_ascii=True))
    except (ValueError, KeyError) as exc:
        print(json.dumps({"success": False, "error": str(exc)}, ensure_ascii=True))
        sys.exit(1)
