"""线索库 · 批量跟进执行器。

为什么单独一层
--------------
``batch_follow`` 只负责任务、运行记录、领取规则这些**数据**；真正把动作发到抖音
的是这里。以前 ``start_batch`` 到这一步直接返回「动作执行器未接通」，界面看着
能配、能点，实际一条都不会发 —— 这是清单 #124 的真缺口。

授权从哪来
----------
用户点「开始执行」时已经**明确选定**了执行账号、跟进方式和线索清单，这三件事就是
授权本身。执行器把它们固化成一份一次性作用域（``live_scope.write_batch_scope``）：
账号 + 动作集合 + 每个动作的次数上限 + 有效期。之后每条命令都要
``live_leadgen.perform`` 用作用域里的 secret 逐条签名，壳侧再按账号/任务/目标/
次数上限复核一遍。多一个动作、多一条线索都签不出来。

不假成功
--------
- 每个动作的真实结果（sent_ok / sent_fail / uncertain / skipped）原样进 ``batch_follow_items``；
- 首作不存在、用户私密、页面读不到，都记具体原因，绝不记成功；
- 桌面壳不在线直接不启动，不建「运行中」的空记录。
"""
from __future__ import annotations

import json
import random
import re
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Iterable, Mapping

from app.execution import live_scope

# 同时执行的账号数：与作品发布一致，2 个窗口并行足够，再多容易被判定异常。
MAX_PARALLEL_ACCOUNTS = 2
# 与 live_scope.BATCH_MAX_PER_ACTION / 壳侧 BATCH_MAX_CAP 对齐
MAX_ACTION_CAP = 5000
# 两条线索之间的随机间隔（秒），带一点真人节奏
LEAD_GAP_S = (3.0, 8.0)
# 作用域有效期：一次批量执行最多跑 6 小时
SCOPE_HOURS = 6.0
# 单条线索最多扫多少个作品来找「首作」
FIRST_WORK_SCAN = 12

_STOP: dict[str, threading.Event] = {}
# 账号级停止：大屏「仅停止此账号」只让该账号退出批次，同批其他账号不受影响。
_ACCOUNT_STOP: dict[tuple[str, str], threading.Event] = {}
_BUSY_ACCOUNTS: set[str] = set()
_STATE_LOCK = threading.Lock()
_DB_LOCK = threading.Lock()

# UI 的「跟进方式」→ 动作标记（与打包资源里的 hf 表一一对应）
_TYPE_FLAGS: dict[str, tuple[str, ...]] = {
    "profile_first_comment": ("profile",),
    "profile_first_follow_dm": ("profile", "follow", "dm"),
    "profile_first_follow": ("profile", "follow"),
    "profile_first_dm": ("profile", "dm"),
    "follow_dm": ("follow", "dm"),
    "follow": ("follow",),
    "message": ("dm",),
    "profile_share": ("share",),
}

_PROFILE_RE = re.compile(
    r"^(?:https?://)?(?:www\.)?douyin\.com/user/([A-Za-z0-9_-]{6,160})/?$",
    re.IGNORECASE,
)


def profile_id(url: Any) -> str:
    """用户主页地址 → sec_uid。线索库里的 ``userUrl`` 就是这个格式。"""
    match = _PROFILE_RE.match(str(url or "").strip().split("?")[0])
    return match.group(1) if match else ""


def _lead_user_url(lead: Mapping[str, Any]) -> str:
    """从批量线索中取用户主页地址，并兼容内部 UID 字段。"""
    for key in ("userUrl", "user_url", "authorProfileUrl", "author_profile_url"):
        value = str(lead.get(key) or "").strip()
        if profile_id(value):
            return value
    for key in ("secUid", "sec_uid", "commentUserId", "comment_user_id", "userId", "user_id"):
        value = str(lead.get(key) or "").strip()
        if re.fullmatch(r"[A-Za-z0-9_-]{6,160}", value):
            return f"https://www.douyin.com/user/{value}"
    for key in ("externalId", "external_id"):
        value = str(lead.get(key) or "").strip()
        if re.fullmatch(r"[A-Za-z0-9_-]{1,160}", value):
            return f"https://www.douyin.com/user/{value}"
    return ""


def _flags_for_config(config: Mapping[str, Any]) -> tuple[str, ...]:
    """把页面配置里的动作开关合并进跟进类型。"""
    kind = str(config.get("type") or "profile_first_comment")
    flags = list(_TYPE_FLAGS.get(kind) or ())
    if not flags:
        return ()
    if "profile" in flags:
        if config.get("enableProfileFirstFollow") is True and "follow" not in flags:
            flags.append("follow")
        if config.get("enableProfileFirstDm") is True and "dm" not in flags:
            flags.append("dm")
    return tuple(flags)


def _now_ms() -> int:
    return int(time.time() * 1000)


# --------------------------------------------------------------- 运行态
def is_running(run_id: str) -> bool:
    with _STATE_LOCK:
        return run_id in _STOP


def stop(run_id: str) -> bool:
    """请求停止一次批量执行。已经在跑的操作会走完，未开始的线索不再领取。"""
    with _STATE_LOCK:
        event = _STOP.get(run_id)
    if not event:
        return False
    event.set()
    return True


def stop_account(account_id: str) -> list[str]:
    """请求停止某个账号在当前批量里的执行；同批其他账号继续。"""
    acc = str(account_id or "").strip()
    if not acc:
        return []
    stopped: list[str] = []
    with _STATE_LOCK:
        for (run_id, aid), event in list(_ACCOUNT_STOP.items()):
            if aid == acc and not event.is_set():
                event.set()
                if run_id not in stopped:
                    stopped.append(run_id)
        for run_id in stopped:
            # 这个 run 的所有账号都已要求停止 → 连批次主停事件一起置位，
            # supervise 才能把 run 的最终状态记为 stopped 而不是 completed。
            events = [ev for (rid, _aid), ev in _ACCOUNT_STOP.items() if rid == run_id]
            if events and all(ev.is_set() for ev in events):
                main = _STOP.get(run_id)
                if main is not None:
                    main.set()
    return stopped


def active_run_ids() -> set[str]:
    with _STATE_LOCK:
        return set(_STOP)


def mark_stale_stopped(db_path, run_id: str) -> bool:
    """Close a persisted active run when its in-memory worker no longer exists."""
    if is_running(run_id):
        return False
    with _DB_LOCK, sqlite3.connect(str(db_path), timeout=15) as con:
        cur = con.execute(
            "UPDATE batch_follow_runs SET status='stopped', ended_ms=? "
            "WHERE id=? AND status IN ('running','paused','pending','preparing','queued','stopping')",
            (_now_ms(), run_id),
        )
        return cur.rowcount > 0


def reconcile_stale_runs(db_path, *, grace_ms: int = 30_000) -> int:
    """Mark old DB rows stopped after restart without touching live workers."""
    cutoff = _now_ms() - max(0, int(grace_ms))
    live_ids = active_run_ids()
    with _DB_LOCK, sqlite3.connect(str(db_path), timeout=15) as con:
        rows = con.execute(
            "SELECT id FROM batch_follow_runs WHERE status IN "
            "('running','paused','pending','preparing','queued','stopping') AND started_ms<?",
            (cutoff,),
        ).fetchall()
        stale_ids = [str(row[0]) for row in rows if str(row[0]) not in live_ids]
        if stale_ids:
            con.executemany(
                "UPDATE batch_follow_runs SET status='stopped', ended_ms=? "
                "WHERE id=? AND status IN ('running','paused','pending','preparing','queued','stopping')",
                [(_now_ms(), run_id) for run_id in stale_ids],
            )
        return len(stale_ids)


# --------------------------------------------------------------- 文案
def _pick_line(raw: Any) -> str:
    """话术框里可以写多行，每行一条；随机取一条，避免所有人收到同一句。"""
    lines = [x.strip() for x in str(raw or "").splitlines() if x.strip()]
    return random.choice(lines) if lines else ""


def _fill(text: str, nickname: str) -> str:
    return text.replace("{nickname}", nickname or "朋友").strip()


def _persona_payload(cfg: Mapping[str, Any], account_id: str) -> dict:
    payload = dict(cfg)
    persona = (cfg.get("personaByAccount") or {}).get(account_id) or {}
    if isinstance(persona, dict):
        for key in ("personaId", "aiRole", "aiGoal", "aiStyle", "aiPrompt",
                    "firstPostGoal", "firstPostStyle", "firstPostPrompt"):
            if persona.get(key):
                payload[key] = persona[key]
    return payload


def _comment_text(db_path, cfg: Mapping[str, Any], account_id: str, *, nickname: str,
                  works_title: str) -> tuple[str, str, str]:
    """返回 (正文, 原因, 结果码)。AI 模式失败时返回空正文 —— 不拿话术冒充 AI 结果。"""
    if cfg.get("profileCommentUseAi") is not False:
        from app.execution.live_leadgen import GenerationError, generate

        try:
            generated = generate(db_path, _persona_payload(cfg, account_id), {
                "title": works_title, "nickname": nickname})
        except GenerationError as exc:
            return "", f"AI 生成评论失败：{exc}", "generation_failed"
        if not generated.get("ok"):
            return ("", str(generated.get("reason") or "AI 未生成可发送的评论"),
                    str(generated.get("code") or "generation_failed"))
        return str(generated.get("text") or ""), "", ""
    text = _fill(_pick_line(cfg.get("commentTemplate")), nickname)
    if not 5 <= len(text) <= 60:
        return "", "评论话术为空或长度不在 5 到 60 字之间", "invalid_template"
    return text, "", ""


def _dm_text(db_path, cfg: Mapping[str, Any], account_id: str, *, nickname: str) -> tuple[str, str]:
    if cfg.get("dmUseAi") is True:
        from app.execution.live_leadgen import GenerationError, generate

        try:
            generated = generate(db_path, {**_persona_payload(cfg, account_id),
                                           "aiGoal": cfg.get("aiGoal") or "回应用户的评论，自然交流，不留联系方式"},
                                 {"title": "私信", "nickname": nickname,
                                  "comment": str((cfg.get("commentSeed") or "")[:200])})
        except GenerationError as exc:
            return "", f"AI 生成私信失败：{exc}"
        if not generated.get("ok"):
            return "", str(generated.get("reason") or "AI 未生成可发送的私信")
        return str(generated.get("text") or ""), ""
    text = _fill(_pick_line(cfg.get("template")), nickname)
    if not 5 <= len(text) <= 200:
        return "", "私信话术为空或长度不在 5 到 200 字之间"
    return text, ""


# --------------------------------------------------------------- 作用域
def _action_caps(flags: tuple[str, ...], count: int) -> dict[str, int]:
    """把计划里的动作折算成作用域的次数上限。"""
    caps: dict[str, int] = {}
    if "profile" in flags:
        caps.update({"post-comment": count, "like-video": count, "favorite-video": count})
    if "follow" in flags:
        caps["follow-user"] = count
    if "dm" in flags:
        caps["send-dm"] = count
    if "share" in flags:
        caps["share-profile"] = count
    return {k: max(1, min(MAX_ACTION_CAP, v)) for k, v in caps.items()}


def _append_reviewed_comment(scope_file: Path, video_url: str, text: str) -> None:
    """把即将发送的首作评论写进作用域清单，再交给 perform 签名。

    壳侧只放行「作用域里列出来过的那条视频 + 那段正文」，所以顺序必须是
    先落清单、再发命令。同一账号单线程执行，不存在并发覆盖。
    """
    data = json.loads(Path(scope_file).read_text(encoding="utf-8"))
    reviewed = data.setdefault("reviewedComments", [])
    reviewed.append({"videoUrl": video_url, "text": text})
    tmp = Path(scope_file).with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    tmp.replace(scope_file)


# --------------------------------------------------------------- 数据库
def _bump(db_path, run_id: str, *, current: int = 0, success: int = 0,
          failed: int = 0, skipped: int = 0) -> None:
    with _DB_LOCK, sqlite3.connect(str(db_path), timeout=15) as con:
        con.execute("UPDATE batch_follow_runs SET current=current+?, success=success+?, "
                    "failed=failed+?, skipped=skipped+? WHERE id=?",
                    (current, success, failed, skipped, run_id))


def _item(db_path, run_id: str, lead: Mapping[str, Any], account_id: str,
          action: str, status: str, reason: str = "") -> None:
    with _DB_LOCK, sqlite3.connect(str(db_path), timeout=15) as con:
        con.execute("INSERT INTO batch_follow_items(run_id,lead_id,nickname,account_id,action,"
                    "status,reason,created_ms) VALUES(?,?,?,?,?,?,?,?)",
                    (run_id, str(lead.get("leadId") or ""), str(lead.get("nickname") or "")[:60],
                     account_id, action[:40], status[:20], (reason or "")[:300], _now_ms()))


def _log(db_path, run_id: str, message: str, *, level: str = "normal", account: str = "") -> None:
    with _DB_LOCK, sqlite3.connect(str(db_path), timeout=15) as con:
        con.execute("INSERT INTO batch_follow_logs(run_id,ts_ms,level,account,message) "
                    "VALUES(?,?,?,?,?)", (run_id, _now_ms(), level, account[:60], message[:400]))


def _touch(db_path, *, lead_id: str, account_id: str, kind: str, nickname: str,
           detail: str = "") -> None:
    """写触达证据，让「已触达」筛选和跟进历史看到这次动作。

    账本只认这三类来源：``account_events`` 的 follow/like/profile_comment、
    ``dm_send_results`` 的 success 记录。fake 成功不会走到这里 —— 调用方只在
    真实 sent_ok 时调用。
    """
    from app.runtime import store

    try:
        if kind == "message":
            with _DB_LOCK, sqlite3.connect(str(db_path), timeout=15) as con:
                con.execute("INSERT INTO dm_send_results(id,lead_id,account_id,content,status,message,"
                            "sender_mode,created_at,retry_count,retry_status,next_retry_at) "
                            "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                            (f"dm_{uuid.uuid4().hex[:12]}", lead_id, account_id, detail[:500],
                             "success", "batch_follow", "batch", _now_ms(), 0, "", 0))
            return
        action = {"follow": "follow_sent", "like": "like_sent",
                  "profileComment": "profile_comment_sent"}.get(kind)
        if action:
            store.insert_account_event(db_path, account_id=account_id, action=action,
                                       detail=f"lead_id={lead_id} nickname={nickname} 批量跟进"[:300])
    except sqlite3.Error:
        # 账本写失败不能让已经发出去的动作变成「失败」，动作结果另有 items 记录。
        pass


# --------------------------------------------------------------- 单条线索
def _first_works(db_path, account_id: str, user_url: str, cfg: Mapping[str, Any],
                 stopped) -> dict:
    from app.runtime import browser

    result = browser.execute(
        {"type": "read-author-works", "authorUrl": user_url, "limit": FIRST_WORK_SCAN},
        db_path=db_path, account_id=account_id, engine="shell", timeout=180,
        stop_check=stopped)
    return result if isinstance(result, dict) else {}


def _read_profile(db_path, account_id: str, user_url: str, stopped) -> dict:
    """只取作者主页昵称 / 登录墙，不滚作品列表（关注/私信/分享类跟进用）。"""
    from app.runtime import browser

    result = browser.execute(
        {"type": "read-author-profile", "authorUrl": user_url},
        db_path=db_path, account_id=account_id, engine="shell", timeout=120,
        stop_check=stopped)
    return result if isinstance(result, dict) else {}


def _percent(raw: Any, default: int) -> int:
    """概率字段：缺省/空串走默认值；显式写 0 就是 0（以前 ``or 100`` 会把 0 变成 100）。"""
    if raw is None or str(raw).strip() == "":
        return default
    try:
        return max(0, min(100, int(float(raw))))
    except (TypeError, ValueError):
        return default


def _leadgen_timing(db_path) -> dict:
    """从「评论获客」已保存的配置里拉取操作节奏（每次执行现读，改了自动跟上）：
    - stayMin/stayMax：单个视频停留秒数（进入作品浏览/观看）
    - intervalMin/intervalMax：两次互动操作之间的间隔秒数（浏览耗时计入间隔）
    没有保存过评论获客配置时不额外等待（stay/gap 都为 0），保持旧行为。"""
    try:
        from app import ai_personas
        saved = ai_personas.load_task_config(db_path)
    except Exception:  # noqa: BLE001
        saved = None
    if not isinstance(saved, dict):
        return {"stay_lo": 0, "stay_hi": 0, "gap_lo": 0, "gap_hi": 0}

    def _pair(lo_key: str, hi_key: str) -> tuple[int, int]:
        def _num(raw) -> int | None:
            if raw is None or str(raw).strip() == "":
                return None
            try:
                return max(0, min(3600, int(float(raw))))
            except (TypeError, ValueError):
                return None
        lo, hi = _num(saved.get(lo_key)), _num(saved.get(hi_key))
        lo = 0 if lo is None else lo
        hi = lo if hi is None else hi
        if hi < lo:
            hi = lo
        return lo, hi

    stay_lo, stay_hi = _pair("stayMin", "stayMax")
    gap_lo, gap_hi = _pair("intervalMin", "intervalMax")
    return {"stay_lo": stay_lo, "stay_hi": stay_hi, "gap_lo": gap_lo, "gap_hi": gap_hi}


def _sleep_until(deadline: float, stopped) -> bool:
    """等到 deadline（可被停止请求打断）。返回 False 表示中途被停止。"""
    while True:
        if stopped():
            return False
        remain = deadline - time.monotonic()
        if remain <= 0:
            return True
        time.sleep(min(0.5, remain))


def _masked_name(name: str) -> bool:
    """线索昵称是否被平台脱敏（如「引***维」「过***要」）。"""
    return "***" in str(name or "") or "*" in str(name or "")


def _pick_first_work(result: Mapping[str, Any], cfg: Mapping[str, Any]) -> dict:
    """按「过滤置顶视频」开关挑首个可互动作品。

    壳侧现在把置顶作品也带 ``pinned`` 标记返回（不再直接丢），过滤在这里做：
    - 开关关闭：直接取作品列表第一个；
    - 开关打开：取第一个非置顶作品；
    - 开关打开 + 「只有一个作品时忽略过滤」：作者只有 1 个作品且它被置顶时，仍用这个作品。
    """
    items = [x for x in (result.get("items") or []) if isinstance(x, dict) and x.get("url")]
    if not items:
        return {}
    if cfg.get("profileFirstFilterPinned") is not True:
        return items[0]
    usable = [x for x in items if not x.get("pinned")]
    if usable:
        return usable[0]
    if cfg.get("profileFirstIgnorePinnedIfOnlyOne") is True and len(items) == 1:
        return items[0]
    return {}


def _process_lead(db_path, run_id: str, account_id: str, lead: Mapping[str, Any],
                  cfg: Mapping[str, Any], flags: tuple[str, ...],
                  stopped, pacing: dict | None = None) -> tuple[str, str, dict]:
    """执行一条线索。返回 (状态, 原因, 统计)。状态取 success/failed/skipped。"""
    from app.execution import live_leadgen

    # 操作节奏：视频停留 + 互动间隔，全部现读「评论获客」保存的配置
    timing = _leadgen_timing(db_path)
    if not isinstance(pacing, dict):
        pacing = {"due": 0.0}

    user_url = str(lead.get("userUrl") or "").strip()
    recipient = profile_id(user_url)
    if not recipient:
        return "skipped", "缺少可识别的用户主页链接（需 UID）", {}
    user_url = f"https://www.douyin.com/user/{recipient}"

    stats = {"success": 0, "failed": 0, "skipped": 0}
    done: list[str] = []
    problems: list[str] = []

    def run_action(action: str, *, video_url: str, text: str = "", nickname: str,
                   extras: dict | None = None, touch: str = "") -> bool:
        # 两次互动之间按「评论获客 → 互动间隔」等待（浏览与停留耗时计入间隔）
        due = float(pacing.get("due") or 0.0)
        now = time.monotonic()
        if due > now and not stopped():
            _log(db_path, run_id,
                 f"{nickname}：等待互动间隔约 {int(round(due - now))} 秒"
                 f"（评论获客设置 {timing['gap_lo']}–{timing['gap_hi']} 秒）",
                 account=account_id)
            if not _sleep_until(due, stopped):
                return False
        if stopped():
            return False
        result = live_leadgen.perform(
            db_path, action, account_id=account_id, task_id=run_id, video_url=video_url,
            text=text, comment_author=nickname, recipient_id=recipient,
            extras=extras or {}, stopped=stopped, run_id=run_id)
        gap = random.randint(timing["gap_lo"], timing["gap_hi"]) if timing["gap_hi"] > 0 else 0
        pacing["due"] = time.monotonic() + gap
        status = str(result.get("status") or "")
        if result.get("ok") is True and status == "sent_ok":
            stats["success"] += 1
            done.append(action)
            if touch:
                _touch(db_path, lead_id=str(lead.get("leadId") or ""), account_id=account_id,
                       kind=touch, nickname=nickname, detail=text)
            return True
        if status in {"skipped", "blocked"}:
            stats["skipped"] += 1
        else:
            stats["failed"] += 1
        problems.append(f"{action}:{result.get('code') or status or 'unknown'}")
        return False

    lead_nickname = str(lead.get("nickname") or "").strip()
    first_work: dict = {}
    work_url = ""
    works_title = ""
    scanned: dict = {}

    # 不管哪种跟进方式，都先打开作者主页：
    #   profile 类 → 读作品列表（挑首作）；
    #   关注/私信/分享 → 只读昵称（不滚列表）。
    # 线索库里的昵称可能是平台脱敏名（「引***维」「全***长」），壳侧核对主页身份要求
    # 与主页 h1 完全一致，脱敏名永远过不了 → 关注/私信全被判「身份未核对通过」。
    # 主页 h1 才是真实昵称，读到后以它为准（也用于填 {nickname} 话术）。
    if "profile" in flags:
        scanned = _first_works(db_path, account_id, user_url, cfg, stopped)
    else:
        scanned = _read_profile(db_path, account_id, user_url, stopped)
    if stopped():
        return "skipped", "已停止", stats
    if scanned.get("loginWall"):
        return "failed", "抖音账号未登录（检测到登录墙）", stats
    page_author = str(scanned.get("author") or "").strip()
    if page_author:
        nickname = page_author
    elif lead_nickname and not _masked_name(lead_nickname):
        nickname = lead_nickname
    else:
        return "skipped", "未能读取作者主页昵称，无法核对主页身份", stats
    if isinstance(lead, dict):
        lead["nickname"] = nickname  # 结果与日志用真实昵称，便于对照

    if "profile" in flags:
        first_work = _pick_first_work(scanned, cfg)
        work_url = str(first_work.get("url") or "") if first_work else ""
        works_title = str(first_work.get("title") or "")
        if not first_work and not ("follow" in flags or "dm" in flags):
            stats["skipped"] += 1
            return "skipped", "该用户主页没有可互动的作品（可能为空号、私密账号或作品全被置顶过滤）", stats

    # 1) 关注（页面口径：进入首个作品前执行，先按概率关注）
    do_follow = "follow" in flags
    if do_follow and "profile" in flags:
        percent_key = "profileFirstNoWorksFollowPercent" if not first_work else "profileFirstFollowPercent"
        percent = _percent(cfg.get(percent_key), 100)
        do_follow = bool(cfg.get("enableProfileFirstFollow")) and \
            (random.randint(1, 100) <= percent)
    if do_follow and not stopped():
        run_action("follow-user", video_url=user_url, nickname=nickname, touch="follow")

    # 进入作者的首作作品里浏览：打开视频页停留「视频停留」配置的秒数
    # （评论获客保存的 stayMin–stayMax），让窗口真的进入作品页观看，
    # 再按页面设置的概率执行点赞/收藏/评论。关注在进入作品前已完成。
    if first_work and not stopped() and timing["stay_hi"] > 0:
        from app.runtime import browser as _browser
        dwell = random.randint(timing["stay_lo"], timing["stay_hi"])
        _log(db_path, run_id,
             f"{nickname}：进入首作作品浏览并停留 {dwell} 秒"
             f"（视频停留 {timing['stay_lo']}–{timing['stay_hi']} 秒）",
             account=account_id)
        watched = _browser.execute(
            {"type": "watch-video", "videoUrl": work_url, "seconds": dwell, "runId": run_id},
            db_path=db_path, account_id=account_id, engine="shell",
            timeout=dwell + 180, stop_check=stopped)
        if stopped():
            return "skipped", "已停止", stats
        if not (isinstance(watched, dict) and watched.get("ok")):
            err = (watched or {}).get("error") or (watched or {}).get("code") or "未知原因"
            _log(db_path, run_id,
                 f"{nickname}：进入首作作品浏览未成功（{err}），继续按配置执行后续互动",
                 level="warning", account=account_id)

    # 2) 首作互动：进入作者主页后，对首个非置顶作品按配置的概率分别执行
    #    点赞 / 收藏 / 评论；关注、私信也各自按配置的概率独立执行。
    #    页面口径：「各动作独立执行；概率填 0 即关闭」（2026-12-24 用户确认：
    #    不是无条件点赞收藏，严格按页面填的概率走）。
    if first_work:
        # 概率没抽中时也要在运行日志里留一句：以前静默跳过，用户只看到日志里有私信/关注，
        # 以为「首作点赞收藏没执行」。
        like_pct = max(0, min(100, int(cfg.get("profileFirstWorkLikePercent") or 0)))
        if like_pct and random.randint(1, 100) <= like_pct:
            run_action("like-video", video_url=work_url, nickname=nickname, touch="like")
        elif like_pct:
            _log(db_path, run_id,
                 f"{nickname}：首作点赞未抽中（概率 {like_pct}%），本条不点赞",
                 account=account_id)
        collect_pct = max(0, min(100, int(cfg.get("profileFirstWorkCollectPercent") or 0)))
        if collect_pct and random.randint(1, 100) <= collect_pct:
            run_action("favorite-video", video_url=work_url, nickname=nickname)
        elif collect_pct:
            _log(db_path, run_id,
                 f"{nickname}：首作收藏未抽中（概率 {collect_pct}%），本条不收藏",
                 account=account_id)
        if cfg.get("enableProfileFirstComment") is not False and not stopped():
            text, why, code = _comment_text(db_path, cfg, account_id, nickname=nickname,
                                            works_title=works_title)
            if not text:
                if code == "not_suitable":
                    stats["skipped"] += 1
                else:
                    stats["failed"] += 1
                problems.append(f"post-comment:{why}")
            else:
                _append_reviewed_comment(live_scope.monitor_scope_file(run_id, account_id),
                                         work_url, text)
                run_action("post-comment", video_url=work_url, text=text,
                           nickname=nickname, touch="profileComment")

    # 3) 私信（页面口径：首作互动后执行，无作品也可发送）
    do_dm = "dm" in flags and not stopped()
    if do_dm and "profile" in flags:
        percent_key = "profileFirstNoWorksDmPercent" if not first_work else "profileFirstDmPercent"
        percent = _percent(cfg.get(percent_key), 100)
        do_dm = (cfg.get("enableProfileFirstDm") is not False) and \
            (random.randint(1, 100) <= percent)
    if do_dm:
        text, why = _dm_text(db_path, cfg, account_id, nickname=nickname)
        if not text:
            stats["failed"] += 1
            problems.append(f"send-dm:{why}")
        else:
            run_action("send-dm", video_url=user_url, text=text, nickname=nickname,
                       touch="message")

    # 4) 分享主页
    if "share" in flags and not stopped():
        target = _share_target(cfg)
        if not target:
            stats["skipped"] += 1
            problems.append("share-profile:未填写接收好友或群聊")
        else:
            run_action("share-profile", video_url=user_url, nickname=nickname,
                       extras={"shareRecipient": target["name"],
                               "shareRecipientId": target.get("id", ""),
                               "shareRecipientKind": target.get("kind", "")})

    if stats["failed"] and not done:
        return "failed", "；".join(problems)[:280], stats
    if not done:
        return "skipped", "；".join(problems)[:280] or "没有任何动作被执行", stats
    reason = "、".join(done) + ("；部分失败：" + "；".join(problems) if problems else "")
    return "success", reason[:280], stats


def _share_target(cfg: Mapping[str, Any]) -> dict:
    """接收对象按配置顺序轮流分配，这里取一个；没有就返回空。"""
    raw = str(cfg.get("profileShareFriends") or "").strip()
    names = [x.strip() for x in raw.splitlines() if x.strip()]
    if not names:
        return {}
    name = random.choice(names)
    ids = cfg.get("shareRecipientIds") if isinstance(cfg.get("shareRecipientIds"), dict) else {}
    entry = ids.get(name) if isinstance(ids, dict) else None
    if isinstance(entry, dict) and entry.get("id"):
        return {"name": name, "id": str(entry["id"]), "kind": str(entry.get("kind") or "")}
    return {"name": name}


# --------------------------------------------------------------- 账号线程
def _account_worker(db_path, run_id: str, account_id: str, nickname: str, leads: list[dict],
                    cfg: Mapping[str, Any], flags: tuple[str, ...], stop: threading.Event,
                    success_limit: int) -> None:
    from app.runtime import browser

    try:
        # 按新节奏（视频停留 + 互动间隔）估算作用域有效期：每条线索最多约 5 次互动，
        # 每次间隔最长按 300 秒计，再留余量，避免长批次跑到一半作用域过期。
        scope_hours = max(SCOPE_HOURS, 2.0 + len(leads) * 0.6)
        scope_file = live_scope.write_batch_scope(
            run_id=run_id, account_id=account_id, actions=_action_caps(flags, len(leads)),
            hours=scope_hours, nickname=nickname)
        _log(db_path, run_id, f"账号 {nickname or account_id} 已获得本次执行授权"
                             f"（{len(leads)} 条线索，动作 {'/'.join(flags)}）",
             account=nickname or account_id)
        account_stop = _ACCOUNT_STOP.get((run_id, account_id)) or threading.Event()
        is_stopped = lambda: stop.is_set() or account_stop.is_set()
        ok = 0
        pacing = {"due": 0.0}
        for lead in leads:
            if is_stopped():
                break
            if success_limit and ok >= success_limit:
                _log(db_path, run_id, f"账号 {nickname or account_id} 已达成功上限 {success_limit} 条，转到下一个账号",
                     account=nickname or account_id)
                break
            if not browser.shell_available():
                _log(db_path, run_id, "桌面壳已断开，本次执行中止", level="error",
                     account=nickname or account_id)
                stop.set()
                break
            status, reason, stats = _process_lead(db_path, run_id, account_id, lead, cfg, flags,
                                                   is_stopped, pacing=pacing)
            ok += 1 if status == "success" else 0
            _item(db_path, run_id, lead, account_id, str(cfg.get("type") or ""), status, reason)
            _bump(db_path, run_id, current=1,
                  success=1 if status == "success" else 0,
                  failed=1 if status == "failed" else 0,
                  skipped=1 if status == "skipped" else 0)
            _log(db_path, run_id, f"{lead.get('nickname') or lead.get('leadId')}：{reason}",
                 level="normal" if status != "failed" else "error",
                 account=nickname or account_id)
            if is_stopped():
                break
            deadline = time.time() + random.uniform(*LEAD_GAP_S)
            while time.time() < deadline and not is_stopped():
                time.sleep(min(0.4, max(0.05, deadline - time.time())))
        try:
            Path(scope_file).unlink()
        except OSError:
            pass
    except Exception as exc:  # noqa: BLE001 线程绝不能静默死亡
        _log(db_path, run_id, f"账号 {nickname or account_id} 执行线程异常：{type(exc).__name__}: {exc}",
             level="error", account=nickname or account_id)
    finally:
        with _STATE_LOCK:
            _BUSY_ACCOUNTS.discard(account_id)


def _finish(db_path, run_id: str, status: str) -> None:
    with _DB_LOCK, sqlite3.connect(str(db_path), timeout=15) as con:
        con.execute("UPDATE batch_follow_runs SET status=?, ended_ms=? WHERE id=?",
                    (status, _now_ms(), run_id))
    with _STATE_LOCK:
        _STOP.pop(run_id, None)
        for key in [k for k in _ACCOUNT_STOP if k[0] == run_id]:
            _ACCOUNT_STOP.pop(key, None)


def _split_leads(leads: list[dict], account_ids: list[str]) -> dict[str, list[dict]]:
    """按线索自带的 ``accountId`` 分组；没带的按顺序补到账号上。"""
    buckets: dict[str, list[dict]] = {str(a): [] for a in account_ids}
    cursor = 0
    for lead in leads:
        account = str(lead.get("accountId") or "").strip()
        if account not in buckets:
            account = str(account_ids[cursor % len(account_ids)])
            cursor += 1
        buckets[account].append(lead)
    return {k: v for k, v in buckets.items() if v}


def start(db_path, payload: Any) -> dict:
    """建立 run 记录并启动执行线程。校验失败时不写任何记录。"""
    data = payload if isinstance(payload, Mapping) else {}
    leads = [x for x in (data.get("leads") or []) if isinstance(x, dict)]
    cfg = data.get("config") if isinstance(data.get("config"), Mapping) else {}
    account_ids = [str(a) for a in (cfg.get("batchAccountIds") or []) if str(a).strip()]
    if not leads:
        return {"ok": False, "reason": "没有可跟进的线索"}
    if not account_ids:
        return {"ok": False, "reason": "请至少选择一个执行账号"}

    normalized_leads: list[dict] = []
    for lead in leads:
        user_url = _lead_user_url(lead)
        if not user_url:
            continue
        item = dict(lead)
        item["userUrl"] = user_url
        normalized_leads.append(item)
    if not normalized_leads:
        return {"ok": False, "reason": "所选线索没有可识别的抖音主页链接（需 UID）"}
    leads = normalized_leads

    from app.runtime import browser
    if not browser.shell_available():
        return {"ok": False,
                "reason": "桌面壳未运行：批量跟进的动作需要在本机账号窗口里执行"}

    kind = str(cfg.get("type") or "profile_first_comment")
    flags = _flags_for_config(cfg)
    if not flags:
        return {"ok": False, "reason": f"不支持的跟进方式：{kind}"}
    if "share" in flags and not str(cfg.get("profileShareFriends") or "").strip():
        return {"ok": False, "reason": "请填写接收主页的好友昵称、备注名或群聊名称"}

    with _DB_LOCK, sqlite3.connect(str(db_path), timeout=15) as con:
        con.row_factory = sqlite3.Row
        rows = con.execute(
            f"SELECT id,name,nickname FROM accounts WHERE id IN ({','.join('?' * len(account_ids))})",
            account_ids).fetchall()
    nicknames = {
        str(r["id"]): str(r["nickname"] or r["name"] or "").strip()
        for r in rows
    }
    missing_accounts = [a for a in account_ids if a not in nicknames]
    missing_nicknames = [a for a in account_ids if a in nicknames and not nicknames[a].strip()]
    if missing_accounts:
        return {"ok": False,
                "reason": "执行账号未同步到本地账号池，请先在账号管理里同步：" + "、".join(missing_accounts)}
    if missing_nicknames:
        return {"ok": False,
                "reason": "账号已存在，但账号名称和登录昵称都为空。请在账号管理里补全账号信息：" +
                          "、".join(missing_nicknames)}

    # 同名账号并行会让页面身份核对互相干扰，串行排队
    with _STATE_LOCK:
        busy = [a for a in account_ids if a in _BUSY_ACCOUNTS]
        if busy:
            return {"ok": False, "reason": "这些账号正在执行其他批量任务，请稍后重试：" + "、".join(busy)}
        _BUSY_ACCOUNTS.update(account_ids)

    run_id = f"bfr_{uuid.uuid4().hex[:12]}"
    task_id = str(data.get("taskId") or "")
    task_name = str(data.get("taskName") or cfg.get("taskName") or "立即执行")
    limits = cfg.get("accountSuccessLimits") if isinstance(cfg.get("accountSuccessLimits"), dict) else {}
    now = _now_ms()
    with _DB_LOCK, sqlite3.connect(str(db_path), timeout=15) as con:
        con.execute("INSERT INTO batch_follow_runs(id,task_id,task_name,kind,status,started_ms,"
                    "total,account_ids,selection) VALUES(?,?,?,?,?,?,?,?,?)",
                    (run_id, task_id, task_name, "manual", "running", now, len(leads),
                     json.dumps(account_ids), json.dumps(cfg, ensure_ascii=False)[:20000]))

    stop_event = threading.Event()
    with _STATE_LOCK:
        _STOP[run_id] = stop_event

    buckets = _split_leads(leads, account_ids)
    queue = list(buckets.items())
    with _STATE_LOCK:
        for account_id, _account_leads in queue:
            _ACCOUNT_STOP[(run_id, account_id)] = threading.Event()
    # 账号数多于并行上限时排队：一个线程空出来再领下一个账号
    semaphore = threading.Semaphore(MAX_PARALLEL_ACCOUNTS)

    def account_thread(account_id: str, account_leads: list[dict]) -> None:
        with semaphore:
            limit = limits.get(account_id) if isinstance(limits, dict) else 0
            try:
                limit = int(limit or 0)
            except (TypeError, ValueError):
                limit = 0
            _account_worker(db_path, run_id, account_id, nicknames.get(account_id, ""),
                            account_leads, cfg, flags, stop_event, limit)

    def supervise() -> None:
        threads = [threading.Thread(target=account_thread, args=item, daemon=True,
                                    name=f"batch-{item[0][:8]}") for item in queue]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        _finish(db_path, run_id, "stopped" if stop_event.is_set() else "completed")

    threading.Thread(target=supervise, daemon=True, name=f"batch-run-{run_id}").start()
    return {"ok": True, "runId": run_id, "total": len(leads), "accounts": len(queue)}
