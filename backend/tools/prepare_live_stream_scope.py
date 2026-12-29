"""Create a bounded desktop-authorized scope for sequential live lead generation."""
import argparse
import hashlib
import json
import secrets
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.execution import leadgen_config
from app.execution.live_workflow import _account


MAX_STREAM_SECONDS = 24 * 60 * 60
SETUP_RESERVE_SECONDS = 600
VIDEO_RESERVE_SECONDS = 240
INTERACTION_RESERVE_SECONDS = 210


def _stream_duration(config):
    source = config["videoSources"][0]
    video_count = leadgen_config.target_video_count(config)
    seconds_per_video = config["stayMax"] + VIDEO_RESERVE_SECONDS
    actions = config["interactionLimit"]
    # The first action has no preceding wait. Later waits can overlap with browsing.
    interaction_wait = max(0, actions - 1) * config["intervalMax"]
    fixed_seconds = SETUP_RESERVE_SECONDS + actions * INTERACTION_RESERVE_SECONDS + interaction_wait
    duration = fixed_seconds + video_count * seconds_per_video
    if duration <= MAX_STREAM_SECONDS:
        return duration

    hours, minutes = divmod((duration + 59) // 60, 60)
    max_videos = max(0, (MAX_STREAM_SECONDS - fixed_seconds) // seconds_per_video)
    target = f"{video_count} 条视频"
    group = {"search": "关键词", "hashtag": "话题"}.get(source)
    if group:
        group_count = max(1, len(config["keywords"]))
        target = f"{group_count} 个{group} × 每个 {config['videoMax']} 条，共 {video_count} 条视频"

    if max_videos == 0:
        advice = "请缩短互动间隔或停留时间，或降低互动总上限"
    elif group:
        per_group = max_videos // group_count
        if per_group:
            advice = f"保留这批{group}时，每个{group}最多设为 {per_group} 条，请同时检查视频数量下限"
        else:
            advice = f"当前设置最多支持 {max_videos} 条视频，请分批运行{group}"
    elif source == "specific":
        advice = f"按当前设置，请将指定视频链接减少到 {max_videos} 条以内"
    else:
        advice = f"按当前设置，视频数量最多设为 {max_videos} 条，请同时检查视频数量下限"

    raise ValueError(f"本次顺序浏览预计上限 {hours} 小时 {minutes} 分钟，超过 24 小时。"
                     f"本账号配置为 {target}，估算含停留、互动间隔和操作预留。{advice}。")


def prepare(db, payload, output, overwrite: bool = False):
    payload = dict(payload or {})
    account_id = str(payload.get("accountId") or "")
    task_id = str(payload.get("leadgenTaskId") or "")
    run_id = str(payload.get("taskId") or "")
    if not account_id or not task_id or not run_id:
        raise ValueError("缺少任务或执行账号")
    report = leadgen_config.inspect(payload, account_id=account_id)
    if not report["success"]:
        raise ValueError("；".join(report["errors"]))
    config = leadgen_config.normalize(payload, account_id=account_id, sample=False)
    account = _account(db, account_id)
    caps = {}
    for flag, action in leadgen_config.ACTION_FLAGS.items():
        if not config.get(flag):
            continue
        cap = config["interactionLimit"]
        if action == "send-dm":
            cap = config["dmLimit"]
        elif action == "follow-user":
            cap = config["followLimit"]
        elif action == "share-profile" and config.get("profileShareLimitEnabled"):
            cap = config["profileShareLimit"]
        elif action == "like-comment":
            cap = config["likeMax"] * config["videoMax"]
        elif action == "reply-comment":
            cap = config["commentMax"] * config["videoMax"]
        elif action == "share-comment":
            cap = config["commentShareMax"] * config["videoMax"]
        caps[action] = min(config["interactionLimit"], cap)
    if config.get("enableWarmup") or config.get("commentOnProfileFirstWork"):
        caps["like-video"] = min(config["interactionLimit"], caps.get("like-video", 0) + config["warmupMax"])
        if config.get("enableWarmup"):
            caps["favorite-video"] = min(config["interactionLimit"], config["warmupMax"])
    if config.get("commentOnProfileFirstWork"):
        if config.get("profileFirstWorkLikePercent", 0) > 0:
            caps["like-video"] = config["interactionLimit"]
        if config.get("profileFirstWorkCollectPercent", 0) > 0:
            caps["favorite-video"] = config["interactionLimit"]
    if config.get("commentOnProfileFirstWork") and config.get("enableProfileFirstComment"):
        caps["post-comment"] = config["interactionLimit"]
        if config.get("profileFirstCommentFallbackMode") == "reply":
            caps["reply-comment"] = config["interactionLimit"]
    if config.get("enableDM"):
        # 发私信前必须先关注或对其主页作品点赞/收藏/评论：即使没开首作互动，
        # 也要给运行时补做的「私信前互动」留出作品点赞/收藏额度。
        prereq_cap = min(config["interactionLimit"], config["dmLimit"])
        for action in ("like-video", "favorite-video"):
            caps[action] = max(caps.get(action, 0), prereq_cap)
    caps = {action: cap for action, cap in caps.items() if cap > 0}
    if not caps:
        raise ValueError("当前配置没有可执行的互动动作")
    duration = _stream_duration(config)
    scope = {
        "mode": "stream", "scopeId": "desktop-leadgen-stream-" + secrets.token_hex(16),
        "secret": secrets.token_hex(32), "expiresAt": int(time.time()) + duration,
        "accountId": account_id, "nickname": account["nickname"],
        "leadgenTaskId": task_id, "runTaskId": run_id,
        "payloadBinding": hashlib.sha256(json.dumps(payload, ensure_ascii=False, sort_keys=True,
            separators=(",", ":")).encode()).hexdigest(),
        # 只用于「被拒时告诉用户哪几项参数变了」，不参与放行判断（放行仍看 payloadBinding）。
        "payloadSnapshot": payload,
        "keywords": config["keywords"], "effectiveConfig": config,
        "actions": caps, "interactionLimit": config["interactionLimit"], "videoUrls": ["*"],
        "createdAt": int(time.time() * 1000),
    }
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("w" if overwrite else "x", encoding="utf-8") as stream:
        json.dump(scope, stream, ensure_ascii=False)
    return {"success": True, "scopeFile": str(output), "payload": payload,
            "nickname": account["nickname"], "configSummary": report["summary"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", required=True)
    parser.add_argument("--payload-json", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(prepare(args.db, json.loads(args.payload_json), args.output), ensure_ascii=True))
    except Exception as exc:
        message = str(exc) if isinstance(exc, ValueError) else "任务配置校验或授权准备失败"
        print(json.dumps({"success": False, "error": message}, ensure_ascii=True))
        sys.exit(1)
