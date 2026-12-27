"""三类真机运行时：线索采集 / 监控 / 养号。

一条共同原则
------------
**能跑出真实数据才算跑过**。所以每个 runner 的收尾统计只统计真正落库的东西：
新增线索数、命中数、真实浏览轮次；壳没在线、未登录、登录墙、读到 0 条评论，
都按失败或空结果落库并在日志里写清原因——绝不把「准备执行」写成「已采集」。

产物写哪里（页面本来就在读的表，不改前端契约）
----------------------------------------------
- 线索采集 → leads（source_task_id=任务 id，source='entity_comment'）
- 监控     → leads（source='monitor_comment'）+ runtime_cycles（每轮巡检）
- 养号     → account_events（action=watch / like）+ runtime_cycles
"""
from __future__ import annotations

import hashlib
import fnmatch
import random
import re
import sqlite3
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from app import collector, comment_tree, leadgen_pools
from app.api import event_bus, task_logs, task_store
from app.execution import leadgen_config, live_scope
from app.execution.params import FILTER
from app.execution.rules import classify
from app.runtime import browser, monitor_engine, store

EVENT_CHANNEL = {
    "entity": "entity-leadgen-task-event",
    "monitor": "monitor-task-event",
    "warmup": "self-warmup-task-event",
}

# 风控下限：监控巡检间隔不低于 60s（比这更密就是在刷平台接口）
MIN_MONITOR_INTERVAL_S = 60
# 单轮读评论上限
MAX_COMMENTS = 120


# --------------------------------------------------------------------------
# 上下文与事件
# --------------------------------------------------------------------------
@dataclass
class Ctx:
    kind: str
    db_path: Path
    task_id: str
    name: str
    account_id: str
    run_id: str
    trigger: str = "manual"
    # 账号显示名（账号池昵称）：线索库「获取账号」列/按账号筛选都按昵称，不能写账号 id。
    account_name: str = ""
    # 本次运行钉住的执行引擎（shell / playwright）：中途不换引擎，否则同一轮
    # 任务会一半跑在用户已登录的壳里、一半跑在独立浏览器里（见 browser.execute）。
    engine: str = ""
    stop: threading.Event = field(default_factory=threading.Event)
    started_at: float = field(default_factory=time.time)
    stats: dict = field(default_factory=dict)
    cycles: int = 0

    def bump(self, **kw: int) -> None:
        for key, val in kw.items():
            self.stats[key] = int(self.stats.get(key, 0)) + int(val)


def _fail(ctx: Ctx, message: str) -> None:
    """记一次失败：落日志、计数、把原因带到本次执行的结束说明里。

    只 log 不记原因的话，运行记录会变成「失败但看不出为什么」——
    用户只能去翻几十行日志找第一处报错。
    """
    log(ctx, message, "error")
    ctx.stats["failed"] = int(ctx.stats.get("failed", 0)) + 1
    ctx.stats["lastError"] = message[:200]


# 单轮「切屏没成功」类错误：抖音偶发切不动屏、撞上直播、卡片加载不完整。
# 这类错误不该让一整个 60 分钟养号在第 1 屏就终止（真机 2026-12-19 实锤：
# 浏览 1 屏后切屏失败一次，browseError 直接 _fail+break，任务 failed）。
# 登录墙、人工验证、脚本注入失败等属于致命错误，必须停，不进这个白名单。
_RECOVERABLE_BROWSE_HINTS = (
    "切换后未检测到新视频",
    "仍未确认新视频",
    "仍未确认切换",
    "连续遇到直播内容",
    "无法恢复视频流",
    "连续 3 屏无法核实",
    "连续 3 屏都没确认",
)
# 连续这么多轮「0 浏览 + 可恢复切屏错误」才判死；中途有任何一轮正常浏览就清零。
BROWSE_FAIL_LIMIT = 3


def _recoverable_browse_error(message: str) -> bool:
    text = str(message or "")
    return any(hint in text for hint in _RECOVERABLE_BROWSE_HINTS)


def _evt(ctx: Ctx, kind: str, **payload: Any) -> None:
    channel = EVENT_CHANNEL.get(ctx.kind)
    if not channel:
        return
    msg = dict(payload)
    msg.update({"type": kind, "taskId": ctx.task_id, "accountId": ctx.account_id,
                "ts": int(time.time() * 1000)})
    try:
        event_bus.publish(channel, msg)
    except Exception:  # noqa: BLE001 推送失败不影响执行
        pass


def _nurture_event(ctx: Ctx, kind: str, **payload: Any) -> None:
    """养号专属事件：形状必须是 `{type, payload:{...}}`。

    页面（automation-data 的订阅者）只认这种嵌套形状：它按 `y.type` 分支、
    再从 `y.payload` 取字段。以前后端这段时间只发 `self-warmup-task-event`，
    页面的 `nurture-progress` 分支永远收不到 → 账号卡片一直停在启动时写死的
    「养号初始化...」，5 分钟养号看起来就像卡死（用户 2026-11-14 反馈）。
    进度、剩余时长按轮次推真实值，不猜。
    """
    try:
        event_bus.publish("automation-data", {
            "type": kind,
            "taskId": ctx.task_id,
            "payload": {**payload, "accountId": ctx.account_id, "taskId": ctx.task_id},
        })
    except Exception:  # noqa: BLE001 推送失败不影响执行
        pass


def log(ctx: Ctx, message: str, level: str = "normal") -> None:
    """写运行日志：落库（刷新可回看）+ 双通道推送（抽屉 / 大屏）。"""
    stamp = int(time.time() * 1000)
    task_logs.append(ctx.db_path, ctx.task_id, ctx.task_id, ctx.account_id,
                     message, level, stamp, run_id=ctx.run_id)
    try:
        event_bus.publish("automation-data", {
            "type": "trace-log", "taskId": ctx.task_id,
            "payload": {"accountId": ctx.account_id, "message": message, "level": level}})
    except Exception:  # noqa: BLE001
        pass
    _evt(ctx, "log", message=message, level=level)


# --------------------------------------------------------------------------
# 配置归一（壳的字段名会随页面改动，这里容忍多种写法）
# --------------------------------------------------------------------------
def _pick(mapping: dict, *keys: str, default: Any = None) -> Any:
    for key in keys:
        if isinstance(mapping, dict) and mapping.get(key) not in (None, "", [], {}):
            return mapping[key]
    return default


def _str_list(value: Any, limit: int = 12) -> list[str]:
    out: list[str] = []
    if isinstance(value, (list, tuple)):
        seq = value
    elif isinstance(value, str):
        seq = re.split(r"[,，\n;；\s]+", value)
    else:
        seq = []
    for item in seq:
        text = str(item or "").strip()
        if text and text not in out:
            out.append(text)
    return out[:limit]


_URL_IN_TEXT = re.compile(r"https?://[^\s<>\"']+")
_URL_TRAIL = ".,;:!?)]}，。；：！？）】」』》、"


def _video_url_list(value: Any, limit: int = 20) -> list[str]:
    """「指定视频」输入归一：只保留真正的链接，文字碎片直接丢掉。

    用户经常直接粘贴手机端分享文案：
      「9- 长按复制此条消息，打开抖音搜索，查看TA的更多作品。 https://v.douyin.com/xxxx/ 5@2.com :0pm」
    以前按空白/逗号切开后，「9-」「长按复制此条消息」被当成视频地址下发，
    壳里 loadPage 导航报 ERR_INVALID_URL，嵌入画面一直停在空白页（黑屏）+ 等 90s 超时。
    这里从整段文案里只取 http(s) 链接（必须是抖音域名），并把 v.douyin.com 短链
    解析成真实视频页地址。
    """
    items = value if isinstance(value, (list, tuple)) else [value]
    out: list[str] = []
    for item in items:
        text = str(item or "").strip()
        if not text:
            continue
        found = [m.group(0).rstrip(_URL_TRAIL) for m in _URL_IN_TEXT.finditer(text)]
        if not found and re.match(r"(?:www\.|v\.)?douyin\.com/", text, re.I):
            found = ["https://" + text]
        for url in found:
            if "douyin.com" not in url.lower():
                continue
            try:
                resolved = monitor_engine.resolve_video_url(url) or url
            except Exception:
                resolved = url
            if resolved not in out:
                out.append(resolved)
    return out[:limit]


def _author_url_list(value: Any, limit: int = 8) -> list[str]:
    """「指定博主」输入归一成 https://www.douyin.com/user/<sec_uid>。

    与「指定视频」同样的问题：用户会直接粘贴手机端分享文案或 v.douyin.com 短链。
    以前按空白/逗号切开后文字碎片被当成主页地址；这里只取链接，并把短链解析成
    真实主页地址（iesdouyin share/user → www.douyin.com/user/<sec_uid>）。
    """
    items = value if isinstance(value, (list, tuple)) else [value]
    out: list[str] = []
    for item in items:
        text = str(item or "").strip()
        if not text:
            continue
        found = [m.group(0).rstrip(_URL_TRAIL) for m in _URL_IN_TEXT.finditer(text)]
        if not found and re.match(r"(?:www\.|v\.)?douyin\.com/|(?:www\.)?iesdouyin\.com/", text, re.I):
            found = ["https://" + text]
        for url in found:
            low = url.lower()
            if "douyin.com" not in low and "iesdouyin.com" not in low:
                continue
            resolved = url
            if "v.douyin.com" in low:
                try:
                    resolved = monitor_engine.resolve_video_url(url) or url
                except Exception:
                    resolved = url
            match = (re.search(r"iesdouyin\.com/share/user/([A-Za-z0-9_-]{6,160})", resolved)
                     or re.search(r"douyin\.com/user/([A-Za-z0-9_-]{6,160})", resolved))
            if not match:
                continue                       # 链接不是博主主页（例如贴成了视频分享链）
            canonical = "https://www.douyin.com/user/" + match.group(1)
            if canonical not in out:
                out.append(canonical)
    return out[:limit]


def _int(value: Any, default: int, lo: int, hi: int) -> int:
    try:
        num = int(float(value))
    except (TypeError, ValueError):
        num = default
    return max(lo, min(num, hi))


def _pos_int(value: Any, default: int, lo: int, hi: int) -> int:
    """同 _int，但 0 / 负数 / 非数字回落到默认值。

    页面数字输入框没填时存的是 0：以前 _int(0, 40, 4, 60) 会被钳成 4，
    用户看到的就是「采集评论只采回 4 条就停」。
    """
    try:
        num = int(float(value))
    except (TypeError, ValueError):
        return default
    if num <= 0:
        return default
    return max(lo, min(num, hi))


def _video_id_of(item: dict | None, url: str = "") -> str:
    vid = str((item or {}).get("videoId") or "").strip()
    if vid:
        return vid
    m = re.search(r"/video/(\d{6,})", str(url or ""))
    return m.group(1) if m else ""


def _num(value: Any, default: float, lo: float, hi: float) -> float:
    try:
        num = float(value)
    except (TypeError, ValueError):
        num = default
    return max(lo, min(num, hi))


def _pct(value: Any, default: float) -> float:
    """百分比归一：页面填 10（%）→ 0.10。缺省用 default（已是 0-1）。"""
    if value in (None, ""):
        return default
    try:
        num = float(value)
    except (TypeError, ValueError):
        return default
    # 页面可能存 0-100 也可能存 0-1：>1 一律按百分数理解
    if num > 1:
        num = num / 100.0
    return max(0.0, min(num, 1.0))


def _pair(cfg: dict, lo_keys: tuple[str, ...], hi_keys: tuple[str, ...],
          default_lo: float, default_hi: float, lo: float, hi: float) -> tuple[float, float]:
    """区间配置：页面填「最小-最大」，读不到就回落默认；顺序反了就交换。"""
    low = _num(_pick(cfg, *lo_keys), default_lo, lo, hi)
    high = _num(_pick(cfg, *hi_keys), max(default_hi, low), lo, hi)
    if high < low:
        low, high = high, low
    return low, high


def task_config(rec: dict) -> dict:
    cfg = rec.get("configSnapshot")
    if not isinstance(cfg, dict):
        cfg = rec.get("config") if isinstance(rec.get("config"), dict) else {}
    return cfg or {}


def run_auto_reply(db_path, rec: dict, ctx: "Ctx") -> None:
    """自动回复运行时入口。

    真正的循环在 app/runtime/autoreply.py：读私信/作品评论 → 研判 → 发送。
    这里只做转发，保持 registry 的 runner 表整齐（一个 kind 一个函数）。
    """
    from app.runtime import autoreply

    autoreply.run(db_path, rec, ctx)


def is_auto_reply_config(cfg: dict) -> bool:
    """识别自动回复页面配置，防止被 warmup runner 当成养号任务执行。

    自动回复任务目前也保存在 warmup 表中，但字段形状不同。只有明确的
    自动回应开关或私信规则字段才视为自动回复，避免误判旧养号配置。
    """
    if not isinstance(cfg, dict):
        return False
    mode = str(cfg.get("taskMode") or "").strip().lower().replace("_", "-")
    if mode in {"auto-reply", "autoreply", "reply"}:
        return True
    if "enableAutoActions" in cfg:
        return True
    return "dmReplyMode" in cfg and any(
        key in cfg for key in ("watchMessages", "watchComments", "dmReplyRules")
    )


def existing_account_ids(db_path, ids, platform: str = "douyin"):
    """候选账号里在 accounts 表真实存在（且平台匹配）的 id 列表（保持原顺序、去重）。

    返回 None 表示账号表读不到（旧库/单测未建表）——调用方保持原有行为不做过滤；
    返回 [] 表示账号表可读但候选全部已失效（账号被删除/换了平台）。
    被删除的历史账号 id（本地缓存、旧任务快照）绝不能再拿来启动任务。
    """
    wanted = []
    for item in (ids or []):
        if isinstance(item, dict):
            value = str(item.get("id") or item.get("accountId") or "").strip()
        elif isinstance(item, str):
            value = item.strip()
        else:
            value = str(item or "").strip()
        if value and value not in wanted:
            wanted.append(value)
    if not wanted:
        return []
    try:
        con = sqlite3.connect(str(db_path), timeout=10)
        try:
            if platform:
                rows = con.execute("SELECT id FROM accounts WHERE platform=?",
                                   (platform,)).fetchall()
            else:
                rows = con.execute("SELECT id FROM accounts").fetchall()
        finally:
            con.close()
    except sqlite3.Error:
        return None
    existing = {str(row[0]).strip() for row in rows}
    return [value for value in wanted if value in existing]


def account_display_name(db_path, account_id: str) -> str:
    """账号 id -> 账号池显示昵称。线索库按昵称展示与筛选「获取账号」，写 id 会查不到。"""
    aid = str(account_id or "").strip()
    if not aid:
        return ""
    try:
        con = sqlite3.connect(str(db_path), timeout=5)
        try:
            row = con.execute("SELECT nickname, name FROM accounts WHERE id=?", (aid,)).fetchone()
        finally:
            con.close()
    except sqlite3.Error:
        return aid
    if row:
        label = str(row[0] or row[1] or "").strip()
        if label:
            return label
    return aid


def _notify_leads_changed(ctx: Ctx, added: int, account: str = "") -> None:
    """线索入库后通知界面刷新：线索库页面订阅 leads-updated，采集时列表/统计自动更新。"""
    try:
        event_bus.publish("leads-updated", {
            "taskId": ctx.task_id, "account": account or "",
            "added": int(added), "at": int(time.time() * 1000),
        })
    except Exception:  # noqa: BLE001 推送失败不影响入库
        pass


def selected_accounts(db_path, rec: dict, cfg: dict) -> list[str]:
    """实体线索采集的执行账号清单：任务里多选的账号（还在账号池里的）全部返回，供并行采集。

    返回 [] 表示没勾选/全失效，由调用方回落单账号口径。
    """
    raw = _pick(cfg, "selectedAccounts", "accounts", default=[])
    candidates: list[str] = []
    if isinstance(raw, list):
        for item in raw:
            if isinstance(item, dict):
                val = str(item.get("id") or item.get("accountId") or "").strip()
            else:
                val = str(item or "").strip()
            if val and val not in candidates:
                candidates.append(val)
    if not candidates:
        return []
    valid = existing_account_ids(db_path, candidates, platform="douyin")
    if valid is None:
        return candidates
    return list(valid)


def resolve_account(db_path, rec: dict, cfg: dict) -> str:
    """任务归属账号：优先任务自身记录，其次唯一活跃账号。

    候选账号必须还在 accounts 表里：历史缓存/旧任务快照里的失效账号 id
    不能再当作运行账号，跳过它们继续回退，避免运行时带着查不到的账号空跑。
    """
    direct = str(_pick(cfg, "accountId", "account", default="") or "").strip()
    accounts = _pick(cfg, "accounts", "selectedAccounts", default=[])
    candidates = []
    if direct:
        candidates.append(direct)
    if isinstance(accounts, list):
        candidates.extend(accounts)
    if candidates:
        valid = existing_account_ids(db_path, candidates, platform="")
        if valid is None:
            # 账号表读不到：保持旧行为，取第一个候选
            for item in candidates:
                if isinstance(item, dict):
                    value = str(item.get("id") or item.get("accountId") or "").strip()
                else:
                    value = str(item or "").strip()
                if value:
                    return value
        elif valid:
            return valid[0]
    task_level = str(rec.get("accountId") or "").strip()
    if task_level:
        ok = existing_account_ids(db_path, [task_level], platform="")
        if ok is None or ok:
            return task_level
    try:
        con = sqlite3.connect(str(db_path), timeout=10)
        try:
            row = con.execute(
                "SELECT id FROM accounts WHERE status='active' ORDER BY created_at LIMIT 1"
            ).fetchone()
        finally:
            con.close()
        if row:
            return str(row[0])
    except sqlite3.Error:
        pass

    return ""

def _threshold() -> int:
    try:
        return int(FILTER.intent_threshold)
    except Exception:  # noqa: BLE001
        return 60


def _level(score: int, threshold: int) -> str:
    if score >= 75:
        return "A"
    if score >= threshold:
        return "B"
    return "C"


def _lead_key(video_id: str, nickname: str, text: str) -> str:
    return "ld_" + hashlib.sha1(
        f"{video_id}|{nickname}|{text}".encode("utf-8")).hexdigest()[:16]


def _entity_profile_lead(ctx: Ctx, acct_label: str, *, nick: str, sec_uid: str = "",
                         comment: str, keyword: str, source: str, key: str = "") -> bool:
    """把「人」写成一条线索（搜索用户 / 关注列表 / 相互关注 / 群成员）。

    - comment_user_id 存平台用户标识（搜索用户/关注列表有），线索库「采集主页」
      用它拼 https://www.douyin.com/user/<id>；
    - 不写 video_url / video_id：资料行不是视频，写进去会污染「采集视频」库；
    - lead_id 按来源 + 平台标识（或群名:昵称）做全库去重，同一人重复采到算库内已有。
    """
    nick = str(nick or "").strip()
    if not nick:
        return False
    ident = str(key or sec_uid or "").strip() or nick
    return store.insert_lead(
        ctx.db_path, lead_id=_lead_key(f"profile:{source}", ident, ""),
        nickname=nick, comment=str(comment or "")[:300],
        keyword=str(keyword or "")[:80], source=source, task_id=ctx.task_id,
        comment_user_id=str(sec_uid or ""), account=acct_label, status="collected")


def _entity_live_urls(cfg: dict) -> list[str]:
    """直播间输入归一：支持纯链接、分享文案、{url} 对象；短链解析成真实房间地址。"""
    raw = _pick(cfg, "liveUrls", "liveUrl")
    items = raw if isinstance(raw, (list, tuple)) else [raw]
    out: list[str] = []
    for item in items:
        if isinstance(item, dict):
            item = item.get("url") or item.get("link") or item.get("value") or ""
        text = str(item or "").strip()
        if not text:
            continue
        found = [m.group(0).rstrip(_URL_TRAIL) for m in _URL_IN_TEXT.finditer(text)]
        if not found and re.match(r"(?:www\.|live\.)?(?:douyin|iesdouyin)\.com/", text, re.I):
            found = ["https://" + text]
        for url in found:
            if "douyin.com" not in url.lower():
                continue
            try:
                resolved = monitor_engine.resolve_live_url(url) or url
            except Exception:  # noqa: BLE001 解析失败保留原样，壳会跟随跳转
                resolved = url
            if resolved not in out:
                out.append(resolved)
    return out[:8]


def _sleep_stop(ctx: Ctx, seconds: float) -> bool:
    """可被手动停止打断的等待；返回 True=继续，False=已停止。"""
    end = time.time() + max(0.0, seconds)
    while time.time() < end:
        if ctx.stop.is_set():
            return False
        time.sleep(min(0.5, max(0.0, end - time.time())))
    return not ctx.stop.is_set()


_ENTITY_LIVE_KINDS = ("enter", "like", "follow", "comment", "gift", "interaction")


def _entity_live_pass(ctx: Ctx, cfg: dict, live_urls: list[str], acct_label: str) -> dict:
    """线索采集 · 直播间：读聊天区事件，弹幕文本落成线索（source=entity_live）。

    与监控的 _live_pass 分开：采集只采集、不做任何写动作（点赞/关注/抽奖），
    且按 liveDurationSeconds 监听（0=持续到全部下播或手动停止）。
    """
    out = {"leads": 0, "live": 0, "events": 0}
    wanted = {str(x).strip() for x in (cfg.get("liveEventTypes") or []) if str(x).strip()}
    if not wanted:
        wanted = set(_ENTITY_LIVE_KINDS)
    wanted.add("comment")
    concurrency = _int(cfg.get("liveConcurrency"), 4, 1, 50)
    duration = _int(cfg.get("liveDurationSeconds"), 0, 0, 24 * 3600)
    deadline = (time.time() + duration) if duration > 0 else 0.0
    gate_active = (str(cfg.get("userTypeFilter") or "0").strip() not in ("", "0")
                   or str(cfg.get("userFanCount") or "0").strip() not in ("", "0"))
    gate_cache: dict[str, bool] = {}
    seen_memory: set[str] = set()
    reported = 0
    log(ctx, f"直播采集：{len(live_urls)} 个直播间，监听事件 {'、'.join(sorted(wanted))}，"
             + ("持续监听（全部下播或手动停止结束）" if duration <= 0 else f"最多监听 {duration}s"))
    round_no = 0
    dead_rounds = 0
    while not ctx.stop.is_set():
        round_no += 1
        if deadline and time.time() >= deadline:
            log(ctx, f"直播采集到达设定监听时长（{duration}s），结束", "normal")
            break
        if len(live_urls) > concurrency:
            start = ((round_no - 1) * concurrency) % len(live_urls)
            batch = [live_urls[(start + i) % len(live_urls)] for i in range(concurrency)]
        else:
            batch = list(live_urls)
        res = browser.execute({"type": "read-live-events", "liveUrls": batch},
                              db_path=ctx.db_path,
                              log=lambda m, l="normal": log(ctx, m, l),
                              stop_check=ctx.stop.is_set,
                              account_id=ctx.account_id, engine=ctx.engine)
        if not res.get("ok"):
            _fail(ctx, f"第 {round_no} 轮直播读取失败：{res.get('error') or '未知原因'}")
            if deadline and time.time() >= deadline:
                break
            if not _sleep_stop(ctx, 15):
                break
            continue
        any_alive = False
        round_leads = 0
        for room in res.get("rooms") or []:
            if ctx.stop.is_set():
                break
            url = str(room.get("finalUrl") or room.get("url") or "")
            status = str(room.get("status") or "")
            label = monitor_engine.room_label(url)
            if status in ("live", "unknown"):
                any_alive = True
            if status in ("ended", "not_live"):
                continue
            if status == "login_required":
                log(ctx, f"{label} 需要登录才能看聊天，本轮跳过", "warning")
                continue
            if status and status not in ("live", "unknown"):
                log(ctx, f"{label} 状态未知（{status}），本轮跳过", "warning")
                continue
            for ev in room.get("events") or []:
                if ctx.stop.is_set():
                    break
                kind = str(ev.get("kind") or "comment")
                if kind not in wanted:
                    continue
                nick = str(ev.get("nickname") or "").strip()
                text = str(ev.get("content") or ev.get("text") or "").strip()
                key = str(ev.get("key") or "") or f"{kind}|{nick}|{text}"
                dedupe = f"{url}|{key}"
                if dedupe in seen_memory:
                    continue
                seen_memory.add(dedupe)
                out["events"] += 1
                if kind != "comment" or not text:
                    continue
                if gate_active:
                    try:
                        verdict = _live_user_gate(ctx, cfg, ctx.account_id, gate_cache,
                                                  str(ev.get("uid") or ""), nick, acct_label)
                    except Exception:  # noqa: BLE001 核对失败不悄悄丢人
                        verdict = None
                    if verdict is False:
                        ctx.bump(filtered=1)
                        continue
                created = store.insert_lead(
                    ctx.db_path, lead_id=_lead_key(url, nick or "直播间观众", text),
                    nickname=nick or "直播间观众", comment=text, keyword="直播",
                    source="entity_live", task_id=ctx.task_id,
                    comment_id=key[:120],
                    comment_user_id=str(ev.get("uid") or ""),
                    comment_time=str(ev.get("at") or ""),
                    account=acct_label, status="collected")
                if created:
                    round_leads += 1
        if round_leads:
            out["leads"] += round_leads
            out["live"] += round_leads
            ctx.bump(leads=round_leads, live=round_leads, collected=round_leads)
            _notify_leads_changed(ctx, round_leads, acct_label)
            reported += round_leads
        if any_alive:
            dead_rounds = 0
        else:
            dead_rounds += 1
            if dead_rounds >= 2:
                log(ctx, "全部直播间已下播或未开播，直播采集结束", "normal")
                break
        # 轮间节流：直播弹幕是持续流，不需要无缝重开
        if not _sleep_stop(ctx, 6):
            break
    if reported:
        log(ctx, f"直播采集新增线索 {reported} 条")
    return out


# --------------------------------------------------------------------------
# 线索采集
# --------------------------------------------------------------------------
def _entity_intent_config(db_path, cfg: dict | None) -> dict | None:
    """取当前生效的意向研判配置（任务级优先，回落用户全局人设/意向设置）。

    2026-12-27 修复：线索采集的关键词评论原先只做包含/排除词过滤，入库时走
    collector.intent_fields 的固定通用词典，完全无视用户在评论获客里设置的
    aiGoal / intentionKeywords / commentIntentMatchMode。这里把同一套判据接进
    采集链路；用户没有设置任何意向条件时返回 None，保持原全量采集行为。
    """
    from app import ai_personas

    base = ai_personas.load_task_config(db_path) or {}
    merged = dict(base)
    merged.update({k: v for k, v in (cfg or {}).items() if v not in (None, "")})
    raw_kw = merged.get("intentionKeywords") or []
    if isinstance(raw_kw, str):
        kws = [x.strip() for x in re.split(r"[,，、\n]+", raw_kw) if x.strip()]
    elif isinstance(raw_kw, (list, tuple, set)):
        kws = [str(x).strip() for x in raw_kw if str(x).strip()]
    else:
        kws = []
    mode = str(merged.get("commentIntentMatchMode") or "").strip().lower()
    has_ai = bool(merged.get("aiReplyMode")) or bool(str(merged.get("aiGoal") or "").strip())
    if not kws and mode not in {"ai", "all"} and not has_ai:
        return None
    if mode == "all":
        mode = "keyword"
    return {"mode": mode or ("ai" if has_ai else "keyword"),
            "keywords": kws, "config": merged,
            "aiEnabled": mode == "ai" and has_ai}


def _judge_entity_comment(db_path, intent_cfg: dict | None, comment: dict) -> dict | None:
    """对单条评论执行用户意向研判，返回可直接写入 leads 的判据字典。"""
    if intent_cfg is None:
        return None
    from app.execution import live_leadgen

    text = str(comment.get("text") or "")
    candidate = {**comment, "title": str(comment.get("title") or comment.get("caption") or "")}
    blocked = live_leadgen.peer_block_reason(candidate)
    if blocked:
        return {"intentMatched": False, "intentReason": blocked,
                "intentLevel": "C", "customerNeed": ""}
    hit = next((w for w in intent_cfg["keywords"] if w in text), None)
    if hit:
        return {"intentMatched": True, "intentReason": f"命中用户意向词「{hit}」",
                "intentLevel": "A", "customerNeed": text[:80]}
    if intent_cfg["aiEnabled"]:
        try:
            verdict = live_leadgen.classify_intent(
                db_path, intent_cfg["config"], candidate, quick=True)
            return {"intentMatched": bool(verdict.get("matched")),
                    "intentReason": str(verdict.get("reason") or ""),
                    "intentLevel": str(verdict.get("intentLevel") or
                                       ("A" if verdict.get("matched") else "C")),
                    "customerNeed": str(verdict.get("customerNeed") or "")}
        except Exception as exc:  # noqa: BLE001 模型不可用时不能中断采集
            return {"intentMatched": False,
                    "intentReason": f"AI 研判不可用，按意向词兜底未命中（{str(exc)[:60]}）",
                    "intentLevel": "C", "customerNeed": ""}
    return {"intentMatched": False, "intentReason": "未命中用户意向词",
            "intentLevel": "C", "customerNeed": ""}


def _log_entity_intent(ctx: Ctx, comment: dict, verdict: dict) -> None:
    """把逐条研判结论像评论获客一样打进任务日志，便于回看调词/调人设。"""
    text = str(comment.get("text") or "").strip()
    if not text:
        return
    nick = str(comment.get("nickname") or "未知用户")
    shown = text if len(text) <= 44 else text[:44] + "…"
    level = str(verdict.get("intentLevel") or "C")
    score = {"S": 90, "A": 80, "B": 60, "C": 20}.get(level, 20)
    log(ctx, f"评论 @{nick}（意向度 {score} 分 · {level} 级）：{shown} → "
             f"{'命中' if verdict.get('intentMatched') else '未命中'}"
             f"（{verdict.get('intentReason') or '无依据'}）",
        "success" if verdict.get("intentMatched") else "normal")


def run_entity(db_path, rec: dict, ctx: Ctx) -> None:
    cfg = task_config(rec)
    # 吞评检测（常规互检）也是 entity 任务：分流给专属引擎，避免落进
    # 「线索采集没有可执行目标」——那正是此前模块完全不可用的原因。
    from app.runtime import visibility as _visibility

    if _visibility.is_visibility_config(cfg):
        _visibility.run_visibility(ctx, rec, cfg)
        return
    keywords = _str_list(_pick(cfg, "keywords", "keywordList", "keyword",
                               default=rec.get("keywords")), limit=8)
    raw_video_input = _pick(cfg, "specifiedUrls", "videoUrls", "specificVideos", "videos")
    video_urls = _video_url_list(raw_video_input, limit=20)
    raw_author_input = _pick(cfg, "bloggerProfileUrls", "authorUrls", "bloggers", "bloggerUrls")
    author_urls = _author_url_list(raw_author_input, limit=8)
    sources = _str_list(cfg.get("sourceTypes"))
    uses_author = not sources or any(s in sources for s in ("blogger", "author_specific", "author_profile"))
    # 六类来源开关（2026-12-25 补齐）：推荐页 / 喜欢列表 / 搜索用户 / 关注列表 / 相互关注 /
    # 群成员 / 直播间。前端 sourceTypes 是多选，任一被勾选即生成对应可执行目标。
    want_keyword = not sources or "video_search" in sources
    want_recommend = "video_recommend" in sources
    want_like = "video_like" in sources
    want_user = "user" in sources
    want_following = "following" in sources
    want_mutual = "mutual" in sources
    want_groups = "group_members" in sources
    want_live = "live" in sources
    if sources:
        # 搜索用户也吃 keywords：只勾「搜索用户」时不能把关键词清空（否则没有目标）
        keywords = keywords if (want_keyword or want_user) else []
        video_urls = video_urls if "video_specific" in sources else []
        author_urls = author_urls if uses_author else []
    if raw_video_input and not video_urls and ("video_specific" in sources if sources else True):
        log(ctx, "「指定视频」里没有识别到有效的抖音链接：请粘贴视频链接（如 https://www.douyin.com/video/… "
                 "或 https://v.douyin.com/… ），只复制分享文案里的链接即可", "warning")
    if raw_author_input and not author_urls and uses_author:
        log(ctx, "「指定博主」里没有识别到有效的博主主页链接：请粘贴 https://www.douyin.com/user/… "
                 "或分享文案里的链接（视频分享链不能当博主主页）", "warning")
    # 上限必须和设置页/配置层同口径（leadgen_config.MAX_VIDEOS=200）。
    # 2026-11-19 之前这里硬写 20：页面能填 200、壳侧按 200 抓，到了执行器被静默砍成 20，
    # 用户看到的就是「填了 60 只跑 20，日志也不说为什么」。
    video_max = _pos_int(_pick(cfg, "videoMax", "videosPerKeyword"), 20, 1, leadgen_config.MAX_VIDEOS)
    # maxCommentsPerVideo 是「每个视频只采集前 N 条评论」：0=该视频评论滚到底（交给
    # MediaCrawler 的接口上限 10000），正整数=前 N 条；字段缺失（老配置）回落 40。
    raw_comment_limit = _pick(cfg, "maxCommentsPerVideo", "commentLimit", "commentsPerVideo")
    if raw_comment_limit in (None, ""):
        raw_comment_limit = 40
    raw_comment_limit = _int(raw_comment_limit, 40, 0, 100000)
    comment_limit = 10000 if raw_comment_limit <= 0 else min(raw_comment_limit, 10000)
    comment_limit_label = "滚到底" if raw_comment_limit <= 0 else f"{comment_limit} 条"
    threshold = _threshold()

    if want_user and not keywords:
        log(ctx, "「搜索用户」需要填写搜索关键词（与「搜索视频关键词」共用关键词输入框）", "warning")

    targets: list[dict] = []
    if want_keyword:
        targets += [{"type": "keyword", "value": kw} for kw in keywords]
    targets += [{"type": "video", "value": u} for u in video_urls]
    targets += [{"type": "author", "value": u} for u in author_urls]
    if want_recommend:
        targets.append({"type": "recommend", "value": "推荐页"})
    if want_like:
        targets.append({"type": "like", "value": "喜欢列表"})
    if want_user:
        targets += [{"type": "user", "value": kw} for kw in keywords]
    if want_following:
        targets.append({"type": "following", "value": "关注列表"})
    if want_mutual:
        targets.append({"type": "mutual", "value": "相互关注"})
    if want_groups:
        targets.append({"type": "group_members", "value": "群成员"})
    if want_live:
        targets.append({"type": "live", "value": "直播间"})

    if not targets:
        log(ctx, "线索采集没有可执行目标：请在任务里填关键词、视频链接或博主主页，"
                 "或勾选要采集的来源（推荐页/喜欢列表/搜索用户/关注列表/相互关注/群成员/直播间）", "warning")
        ctx.stats["reason"] = "no-targets"
        _finish(ctx, "entity")
        return

    # 启动日志按「实际勾选的来源」写，不能一律印「关键词 无，指定视频 0 条」——
    # 只勾了指定博主时那样写会让人以为在跑关键词采集（2026-12-25 用户反馈）。
    source_parts: list[str] = []
    kw_text = "、".join(keywords[:4]) + (f" 等 {len(keywords)} 个" if len(keywords) > 4 else "")
    if want_keyword and keywords:
        source_parts.append(f"搜索视频关键词「{kw_text}」")
    if video_urls:
        source_parts.append(f"指定视频 {len(video_urls)} 条")
    if author_urls:
        source_parts.append(f"指定博主 {len(author_urls)} 个")
    if want_recommend:
        source_parts.append("推荐页")
    if want_like:
        source_parts.append("喜欢列表")
    if want_user and keywords:
        source_parts.append(f"搜索用户「{kw_text}」")
    if want_following:
        source_parts.append("关注列表")
    if want_mutual:
        source_parts.append("相互关注")
    if want_groups:
        source_parts.append("群成员")
    if want_live:
        source_parts.append("直播间")
    limit_phrase = "滚到底" if raw_comment_limit <= 0 else f"{comment_limit} 条"
    log(ctx, f"开始线索采集：{'、'.join(source_parts) or '无目标'}；"
             f"每个目标最多 {video_max} 条视频，每条视频评论最多 {limit_phrase}", "normal")

    for idx, target in enumerate(targets, 1):
        if ctx.stop.is_set():
            log(ctx, "已手动停止：剩余目标未采集", "warning")
            ctx.stats["stopped"] = 1
            break
        ctx.cycles += 1
        cycle_id = store.cycle_begin(db_path, ctx.run_id, "entity", ctx.task_id, idx)
        max_collect = _int(cfg.get("maxCollect"), 0, 0, 100000)
        remaining = max_collect - int(ctx.stats.get("leads", 0)) if max_collect else 0
        if max_collect and remaining <= 0:
            break
        cycle_stats = _entity_target(ctx, target, video_max, comment_limit, threshold, cfg, remaining)
        status = ("ok" if (cycle_stats.get("videos") or cycle_stats.get("comments")
                           or cycle_stats.get("leads")) else "empty")
        store.cycle_end(db_path, cycle_id, status,
                        f"{target['type']}:{target['value'][:60]}", cycle_stats)
        _evt(ctx, "stats", stats=dict(ctx.stats))

    _finish(ctx, "entity")


def _entity_target(ctx: Ctx, target: dict, video_max: int, comment_limit: int,
                   threshold: int, filters: dict | None = None, remaining: int = 0) -> dict:
    stats = {"videos": 0, "comments": 0, "leads": 0}
    urls: list[str] = []
    keyword = ""
    base_videos = int(ctx.stats.get("videos") or 0)
    base_comments = int(ctx.stats.get("comments") or 0)
    live_ingested = 0
    # 线索库「获取账号」列/按账号筛选都用账号昵称；写账号 id 会让这批线索按账号查不到
    acct_label = ctx.account_name or account_display_name(ctx.db_path, ctx.account_id)
    intent_cfg = _entity_intent_config(ctx.db_path, filters)
    if intent_cfg:
        log(ctx, f"逐条意向研判已启用：模式={intent_cfg['mode']}，"
                 f"意向词={'、'.join(intent_cfg['keywords']) or '未设'}，"
                 f"AI 语义研判={'开' if intent_cfg['aiEnabled'] else '关'}")

    def _judge_batch(rows: list[dict]) -> None:
        """按用户设置的意向条件逐条研判；已判过的跳过，结论写回评论字典。"""
        if intent_cfg is None:
            return
        for c in rows:
            if c.get("intentMatched") is not None:
                continue
            verdict = _judge_entity_comment(ctx.db_path, intent_cfg, c)
            if verdict:
                c.update(verdict)

    def _annotate_batch(rows: list[dict]) -> None:
        if intent_cfg is None:
            return
        for c in rows:
            if c.get("intentMatched") is not None:
                try:
                    collector.annotate_intent(ctx.db_path, c)
                except sqlite3.Error:
                    pass

    # 关键词线索采集统一走 MediaCrawler 源码引擎：搜索 + 评论一次完成，
    # 不再向桌面壳下发 search-videos / read-comments 浏览器指令。
    mc_comments: list[dict] | None = None

    def _mc_live_ingest(rows: list[dict]) -> None:
        """采集过程中把新合格的评论实时写入线索库，大屏「已采集」即时增长。"""
        nonlocal live_ingested
        if remaining:
            rows = rows[: max(0, remaining - live_ingested)]
        if not rows:
            return
        _judge_batch(rows)
        ing = collector.ingest_comments(ctx.db_path, rows, keyword or "线索采集",
                                        task_id=ctx.task_id, account=acct_label)
        _annotate_batch(rows)
        if ing.get("inserted"):
            live_ingested += int(ing["inserted"])
            stats["leads"] += int(ing["inserted"])
            ctx.bump(leads=int(ing["inserted"]))
            _evt(ctx, "stats", stats=dict(ctx.stats))
            _notify_leads_changed(ctx, int(ing["inserted"]), acct_label)

    def _mc_live_counts(videos_n: int, comments_n: int) -> None:
        ctx.stats["videos"] = base_videos + int(videos_n)
        ctx.stats["comments"] = base_comments + int(comments_n)
        _evt(ctx, "stats", stats=dict(ctx.stats))

    def _record_mc_authors(items: list[dict]) -> None:
        """作者本身也是线索：先把「谁在发」记下来（来源 entity_author）。"""
        for item in items or []:
            author = str(item.get("author") or "").strip()
            if not author:
                continue
            lid = _lead_key(str(item.get("videoId") or ""), author, str(item.get("title") or ""))
            created = store.insert_lead(
                ctx.db_path, lead_id=lid, nickname=author,
                comment=str(item.get("title") or "")[:300],
                keyword=keyword or "线索采集", source="entity_author", task_id=ctx.task_id,
                video_url=str(item.get("url") or ""), video=str(item.get("title") or ""),
                video_id=str(item.get("videoId") or ""),
                comment_user_id=str(item.get("authorId") or ""),
                account=acct_label, status="collected")
            if created:
                stats["leads"] += 1
                _notify_leads_changed(ctx, 1, acct_label)

    if target["type"] == "keyword":
        keyword = target["value"]
        from app.runtime import mediacrawler_engine as mc

        limit_label = "滚到底" if comment_limit >= 10000 else f"{comment_limit} 条"
        log(ctx, f"搜索关键词「{keyword}」（采集引擎，最多采 {video_max} 条视频，"
                 f"每条视频评论最多{limit_label}）")

        mc_res = mc.run_keyword(ctx, keyword, video_max, comment_limit, filters or {},
                                log=lambda m, l="normal": log(ctx, m, l),
                                stop_check=ctx.stop.is_set,
                                on_live_ingest=_mc_live_ingest,
                                on_live_counts=_mc_live_counts)
        if not mc_res.get("ok"):
            _fail(ctx, f"关键词「{keyword}」采集失败：{mc_res.get('error') or '未知原因'}")
            return stats
        items = mc_res.get("items") or []
        mc_comments = mc_res.get("comments")
        stats["videos"] = len(items)
        if mc_comments is not None:
            ctx.stats["videos"] = base_videos + len(items)
        else:
            ctx.bump(videos=len(items))
        log(ctx, f"关键词「{keyword}」找到 {len(items)} 条视频"
                 + ("（含作者信息）" if any(i.get("author") for i in items) else ""))
        # 已采过评论的视频直接跳过：同一关键词每次搜到的头部结果相同，
        # 不跳过就会每次重复读同一条视频（日志里「重复跳过 55 条」）。
        seen_ids = store.entity_seen_ids(ctx.db_path, ctx.task_id)
        seen_urls = set()
        urls = []
        skipped_seen = 0
        for item in items:
            url = str(item.get("url") or "").strip()
            if not url or url in seen_urls:
                continue
            vid = _video_id_of(item, url)
            if vid and vid in seen_ids:
                skipped_seen += 1
                continue
            seen_urls.add(url)
            urls.append(url)
            if len(urls) >= video_max:
                break
        stats["fresh"] = len(urls)
        if skipped_seen:
            log(ctx, f"关键词「{keyword}」跳过已采过评论的视频 {skipped_seen} 条")
        if not urls:
            log(ctx, f"关键词「{keyword}」这 {len(items)} 条视频都已采过评论，"
                     f"没有新的可采视频；请换关键词或调整搜索筛选后再试", "warning")
            return stats
        # 作者本身也是线索：先把「谁在发」记下来
        _record_mc_authors(items)
    elif target["type"] == "author":
        # 指定博主：MediaCrawler creator 模式（主页作品 + 评论一次完成），不再让壳打开主页逐条读。
        # 博主主页作品筛选：页面「前 N 条」存 bloggerWorkCount；「N 天内」存
        # bloggerWorkSelectMode=days + bloggerPublishWithinDays。目前只按条数读，
        # N 天内先用 videoMax 作为读取上限，不假装能精确按天过滤。
        from app.runtime import mediacrawler_engine as mc

        work_settings = filters or {}
        work_mode = str(_pick(work_settings, "bloggerWorkSelectMode") or "count").strip().lower()
        work_count = _pos_int(_pick(work_settings, "bloggerWorkCount"), 10, 1, 200)
        author_limit = min(200, max(work_count, video_max)) if work_mode == "days" else work_count
        exclude_pinned = work_settings.get("bloggerExcludePinned") is not False
        limit_label = "滚到底" if comment_limit >= 10000 else f"{comment_limit} 条"
        log(ctx, f"读取博主主页作品：{target['value'][:80]}（最多 {author_limit} 条"
                 + ("，排除置顶" if exclude_pinned else "")
                 + f"，每条视频评论最多 {limit_label}）")
        mc_res = mc.run_creator(ctx, [target["value"]], author_limit, comment_limit,
                                work_settings,
                                log=lambda m, l="normal": log(ctx, m, l),
                                stop_check=ctx.stop.is_set,
                                on_live_ingest=_mc_live_ingest,
                                on_live_counts=_mc_live_counts,
                                exclude_pinned=exclude_pinned)
        if not mc_res.get("ok"):
            _fail(ctx, f"博主主页采集失败：{mc_res.get('error') or '未知原因'}")
            return stats
        items = mc_res.get("items") or []
        mc_comments = mc_res.get("comments")
        stats["videos"] = len(items)
        if mc_comments is not None:
            ctx.stats["videos"] = base_videos + len(items)
        log(ctx, f"博主主页找到 {len(items)} 条作品")
        # 博主本身也是线索：把「谁在发」记下来
        _record_mc_authors(items)
        urls = [str(i.get("url") or "") for i in items if i.get("url")][:author_limit]
        # 视频列表一拿到就推一次统计：实况大屏「已采视频」立即显示，不用等整轮结束
        _evt(ctx, "stats", stats=dict(ctx.stats))
        if not urls:
            log(ctx, "博主主页没有读到作品", "warning")
            return stats
    elif target["type"] in ("recommend", "like"):
        # 推荐页 / 喜欢列表：壳按入口读完视频列表，后面复用评论采集链路逐批读评论。
        is_like = target["type"] == "like"
        label = "喜欢列表" if is_like else "推荐页"
        keyword = label
        fsettings = filters or {}
        log(ctx, f"读取{label}视频（最多 {video_max} 条）")
        res = browser.execute({"type": "read-source-videos",
                               "source": "like" if is_like else "recommend",
                               "keyword": "", "limit": video_max},
                              db_path=ctx.db_path,
                              log=lambda m, l="normal": log(ctx, m, l),
                              stop_check=ctx.stop.is_set,
                              account_id=ctx.account_id, engine=ctx.engine)
        if not res.get("ok"):
            _fail(ctx, f"{label}读取失败：{res.get('error') or '未知原因'}")
            return stats
        raw_items = [i for i in (res.get("items") or []) if isinstance(i, dict)
                     and re.match(r"^https://www\.douyin\.com/video/\d{6,}",
                                  str(i.get("url") or ""))]
        if not is_like and str(fsettings.get("recommendFilterMode") or "").lower() == "persona" \
                and raw_items:
            # 「根据人设」：逐条视频交 AI 判断是否符合账号绑定人设（只筛视频，不判评论）
            from app.execution import live_leadgen as _ll
            payload = monitor_engine.persona_payload(ctx.db_path, fsettings, ctx.account_id)
            kept_items: list[dict] = []
            ai_down = False
            for it in raw_items:
                try:
                    verdict = _ll.classify_intent(
                        ctx.db_path, payload,
                        {"nickname": "", "title": str(it.get("title") or ""),
                         "description": str(it.get("description") or ""), "text": ""},
                        video_only=True)
                    matched = bool(verdict.get("matched"))
                except Exception as exc:  # noqa: BLE001 研判不可用时不悄悄丢视频
                    log(ctx, f"推荐视频人设筛选暂不可用（{type(exc).__name__}）：本轮保留全部视频", "warning")
                    ai_down = True
                    break
                if matched:
                    kept_items.append(it)
                else:
                    ctx.bump(filtered=1)
            if ai_down:
                kept_items = raw_items
            skipped_persona = len(raw_items) - len(kept_items)
            if skipped_persona:
                log(ctx, f"推荐视频按人设筛掉 {skipped_persona} 条，保留 {len(kept_items)} 条")
            raw_items = kept_items
        items: list[dict] = []
        for it in raw_items:
            if it.get("isAd") is True:
                ctx.bump(filtered=1)
                continue
            items.append(it)
        if not items:
            log(ctx, f"{label}没有读到可用视频"
                     + (f"：{res.get('note')}" if res.get("note") else ""), "warning")
            return stats
        seen_ids = store.entity_seen_ids(ctx.db_path, ctx.task_id)
        seen_urls: set[str] = set()
        urls: list[str] = []
        skipped_seen = 0
        for it in items:
            url = str(it.get("url") or "").strip()
            if not url or url in seen_urls:
                continue
            vid = _video_id_of(it, url)
            if vid and vid in seen_ids:
                skipped_seen += 1
                continue
            seen_urls.add(url)
            urls.append(url)
            if len(urls) >= video_max:
                break
        stats["videos"] = len(items)
        ctx.bump(videos=len(items), video=len(urls))
        _evt(ctx, "stats", stats=dict(ctx.stats))
        for it in items:
            author = str(it.get("author") or "").strip()
            if not author:
                continue
            m_uid = re.search(r"/user/([A-Za-z0-9_-]{6,})", str(it.get("authorUrl") or ""))
            lid = _lead_key(str(it.get("videoId") or ""), author, str(it.get("title") or ""))
            created = store.insert_lead(
                ctx.db_path, lead_id=lid, nickname=author,
                comment=str(it.get("title") or "")[:300], keyword=keyword,
                source="entity_author", task_id=ctx.task_id,
                video_url=str(it.get("url") or ""), video=str(it.get("title") or ""),
                video_id=str(it.get("videoId") or ""),
                comment_user_id=m_uid.group(1) if m_uid else "",
                account=acct_label, status="collected")
            if created:
                stats["leads"] += 1
                ctx.bump(leads=1, author=1, collected=1)
                _notify_leads_changed(ctx, 1, acct_label)
        log(ctx, f"{label}读到 {len(items)} 条视频"
                 + (f"，跳过已采过评论 {skipped_seen} 条" if skipped_seen else "")
                 + (f"，本轮读评论 {len(urls)} 条" if urls else ""))
        if not urls:
            return stats
    elif target["type"] == "user":
        # 搜索用户：按关键词切用户 Tab 采用户卡片，结果作为「人」线索入库
        keyword = target["value"]
        fsettings = filters or {}
        limit = _pos_int(_pick(fsettings, "userSearchLimit", "userLimit", "videoMax"),
                         20, 1, 100)
        log(ctx, f"搜索用户「{keyword}」（最多 {limit} 个）")
        res = browser.execute({"type": "search-users", "keywords": [keyword], "limit": limit},
                              db_path=ctx.db_path,
                              log=lambda m, l="normal": log(ctx, m, l),
                              stop_check=ctx.stop.is_set,
                              account_id=ctx.account_id, engine=ctx.engine)
        if not res.get("ok"):
            _fail(ctx, f"搜索用户「{keyword}」失败：{res.get('error') or '未知原因'}")
            return stats
        items = [i for i in (res.get("items") or []) if isinstance(i, dict) and i.get("nickname")]
        fan_want = str(_pick(fsettings, "userFanCount") or "0").strip()
        inserted = 0
        for it in items[:limit]:
            if fan_want not in ("", "0"):
                tier = _fan_tier(_parse_fans(it.get("followers")))
                if tier is not None and tier != fan_want:
                    ctx.bump(filtered=1)
                    continue
            created = _entity_profile_lead(
                ctx, acct_label, nick=str(it.get("nickname") or ""),
                sec_uid=str(it.get("secUid") or ""),
                comment=str(it.get("signature") or it.get("uniqueId") or ""),
                keyword=keyword, source="entity_user")
            if created:
                inserted += 1
        stats["leads"] += inserted
        ctx.bump(user=inserted, leads=inserted, collected=inserted)
        if inserted:
            _notify_leads_changed(ctx, inserted, acct_label)
        log(ctx, f"搜索用户「{keyword}」读到 {len(items)} 个用户，新增线索 {inserted} 条"
                 + (f"（{res.get('note')}）" if res.get("note") else ""))
        return stats
    elif target["type"] in ("following", "mutual"):
        # 关注列表 / 相互关注：读当前账号关注弹层，结果写入线索库「采集主页」
        mutual_only = target["type"] == "mutual"
        label = "相互关注" if mutual_only else "关注列表"
        fsettings = filters or {}
        limit = _pos_int(_pick(fsettings, "followingLimit", "followLimit"), 200, 1, 500)
        log(ctx, f"读取当前账号{label}（最多 {limit} 个）")
        res = browser.execute({"type": "read-following", "limit": limit,
                               "mutualOnly": mutual_only},
                              db_path=ctx.db_path,
                              log=lambda m, l="normal": log(ctx, m, l),
                              stop_check=ctx.stop.is_set,
                              account_id=ctx.account_id, engine=ctx.engine)
        if not res.get("ok"):
            _fail(ctx, f"{label}读取失败：{res.get('error') or '未知原因'}")
            return stats
        items = [i for i in (res.get("items") or []) if isinstance(i, dict) and i.get("nickname")]
        if mutual_only:
            items = [i for i in items if i.get("mutual") is True]
        items = items[:limit]
        source = "entity_mutual" if mutual_only else "entity_following"
        inserted = 0
        for it in items:
            created = _entity_profile_lead(
                ctx, acct_label, nick=str(it.get("nickname") or ""),
                sec_uid=str(it.get("secUid") or ""),
                comment=str(it.get("signature") or ""),
                keyword=label, source=source,
                key=(str(it.get("secUid") or "") if mutual_only else ""))
            if created:
                inserted += 1
        stats["leads"] += inserted
        ctx.bump(**({"mutual": inserted} if mutual_only else {"following": inserted}),
                 leads=inserted, collected=inserted)
        if inserted:
            _notify_leads_changed(ctx, inserted, acct_label)
        log(ctx, f"{label}读到 {len(items)} 个用户，新增线索 {inserted} 条"
                 + (f"（{res.get('note')}）" if res.get("note") else ""))
        return stats
    elif target["type"] == "group_members":
        # 群成员：指定群名，或自动读会话列表找前 N 个/全部群聊
        fsettings = filters or {}
        mode = str(_pick(fsettings, "groupSelectionMode") or "names").strip().lower()
        names = monitor_engine.group_targets(fsettings)
        if mode == "auto":
            log(ctx, "自动查找群聊：读取消息页会话列表…")
            gl = browser.execute({"type": "read-group-list", "scrollScreens": 8},
                                 db_path=ctx.db_path,
                                 log=lambda m, l="normal": log(ctx, m, l),
                                 stop_check=ctx.stop.is_set,
                                 account_id=ctx.account_id, engine=ctx.engine)
            if not gl.get("ok"):
                _fail(ctx, f"读取群聊列表失败：{gl.get('error') or '未知原因'}")
                return stats
            found = [str(g.get("name") or "").strip() for g in (gl.get("groups") or [])
                     if isinstance(g, dict)]
            found = [n for n in dict.fromkeys(found) if n]
            try:
                from app.runtime import group_list as _group_list
                _group_list.save(ctx.db_path, ctx.account_id, found)
            except Exception:  # noqa: BLE001 缓存写失败不影响本次采集
                pass
            count = _int(_pick(fsettings, "groupCount"), 0, 0, 1000)
            names = found if count <= 0 else found[:count]
            if not names:
                log(ctx, "没有在消息页找到群聊：确认账号已加入群聊且会话列表已渲染", "warning")
                return stats
            log(ctx, f"会话列表共找到 {len(found)} 个群聊"
                     + (f"，按配置取前 {len(names)} 个" if count > 0 else "，采集全部")
                     + "：" + "、".join(names[:6]) + ("…" if len(names) > 6 else ""))
        elif not names:
            log(ctx, "群成员采集未配置群聊名称：请填写群聊名称，或把群聊范围切到「自动查找群聊」", "warning")
            return stats
        names = names[:20]
        if mode != "auto":
            log(ctx, f"读取 {len(names)} 个群的成员：{'、'.join(names[:6])}")
        res = browser.execute({"type": "read-group-members", "groupNames": names},
                              db_path=ctx.db_path,
                              log=lambda m, l="normal": log(ctx, m, l),
                              stop_check=ctx.stop.is_set,
                              account_id=ctx.account_id, engine=ctx.engine)
        if not res.get("ok"):
            _fail(ctx, f"群成员读取失败：{res.get('error') or '未知原因'}")
            return stats
        exclude_owner = fsettings.get("excludeGroupOwner") is True
        exclude_admins = fsettings.get("excludeGroupAdmins") is True
        inserted = 0
        read_members = 0
        for g in res.get("groups") or []:
            gname = str(g.get("name") or "")
            if not g.get("found"):
                log(ctx, f"群「{gname}」未找到：请确认账号已加入该群（群名需与消息页一致）", "warning")
                continue
            members = g.get("members") or []
            kept = 0
            for m in members:
                role = str(m.get("role") or "member")
                if exclude_owner and role == "owner":
                    continue
                if exclude_admins and role in ("owner", "admin"):
                    continue
                nick = str(m.get("nickname") or "").strip()
                if not nick:
                    continue
                kept += 1
                role_label = {"owner": "群主", "admin": "管理员"}.get(role, "成员")
                created = _entity_profile_lead(
                    ctx, acct_label, nick=nick,
                    comment=f"群成员（{gname}·{role_label}）", keyword=gname,
                    source="entity_group", key=f"{gname}:{nick}")
                if created:
                    inserted += 1
            read_members += kept
            log(ctx, f"群「{gname}」：{len(members)} 名成员，过滤后 {kept} 名"
                     + ("（已排除群主/管理员）" if (exclude_owner or exclude_admins) else ""))
        stats["leads"] += inserted
        ctx.bump(group_members=inserted, leads=inserted, collected=inserted)
        if inserted:
            _notify_leads_changed(ctx, inserted, acct_label)
        log(ctx, f"群成员共读到 {read_members} 人，新增线索 {inserted} 条")
        return stats
    elif target["type"] == "live":
        live_urls = _entity_live_urls(filters or {})
        if not live_urls:
            log(ctx, "直播间采集没有可解析的直播链接：请粘贴直播间链接或分享文案", "warning")
            return stats
        part = _entity_live_pass(ctx, filters or {}, live_urls, acct_label)
        stats["leads"] += int(part.get("leads") or 0)
        return stats
    elif target["type"] == "video":
        # 指定视频：MediaCrawler detail 模式（按视频链接/ID 读详情 + 评论），
        # 不再让壳逐条打开视频页读评论。
        from app.runtime import mediacrawler_engine as mc

        urls = [target["value"]]
        # A video selected from a previous keyword search retains that proven
        # origin. Hidden keyword fields in the new form are never provenance.
        try:
            with sqlite3.connect(str(ctx.db_path)) as con:
                origins = con.execute("SELECT DISTINCT keyword FROM live_action_results "
                                      "WHERE action='search-video' AND status='selected' "
                                      "AND url=? AND keyword!=''", (target["value"],)).fetchall()
            if len(origins) == 1:
                keyword = origins[0][0]
        except sqlite3.Error:
            pass
        limit_label = "滚到底" if comment_limit >= 10000 else f"{comment_limit} 条"
        log(ctx, f"读取指定视频：{target['value'][:80]}（每条视频评论最多 {limit_label}）")
        mc_res = mc.run_detail(ctx, urls, comment_limit, filters or {},
                               log=lambda m, l="normal": log(ctx, m, l),
                               stop_check=ctx.stop.is_set,
                               on_live_ingest=_mc_live_ingest,
                               on_live_counts=_mc_live_counts)
        if not mc_res.get("ok"):
            _fail(ctx, f"指定视频采集失败：{mc_res.get('error') or '未知原因'}")
            return stats
        items = mc_res.get("items") or []
        mc_comments = mc_res.get("comments")
        stats["videos"] = len(items)
        if mc_comments is not None:
            ctx.stats["videos"] = base_videos + len(items)
        log(ctx, f"指定视频读取到 {len(items)} 条视频信息")
        # 视频详情为 0 但评论已采到（如图文笔记详情接口不返回）不算空跑；
        # 只有视频和评论都为空，才说明链接没解析出任何目标，不能当「正常完成」。
        if not items and not mc_comments:
            _fail(ctx, "指定视频未解析出有效视频信息（链接可能无效、格式不受支持或作品已下架），"
                       "请改用视频直链 /video/<id> 或纯视频 ID")
        _record_mc_authors(items)
        _evt(ctx, "stats", stats=dict(ctx.stats))

    if not urls:
        return stats
    # filters 在这里就是整份任务配置（调用方按位置把 cfg 传进来的）。
    # 旧实现把 maxCommentsPerVideo 当成「整批视频的评论总上限」下发，而指令里的
    # limit 是壳侧的总条数上限：第一条视频读满（60 条）或只读了 4 条（0 被钳了下限）
    # 就 break，后面 5 条视频根本没打开 —— 用户看到的就是「采几条就停」。
    # 现在按视频逐条下发：perVideoLimit 控制每条视频的评论上限，总量按视频数放大；
    # 壳端按 12 条一批处理，这里每批 6 条分批下发，单批失败不影响其余视频。
    expand_sub = (filters or {}).get("expandSubComments") is True
    filters = filters or {}
    comments: list[dict] = list(mc_comments or [])
    read_urls: list[str] = list(urls) if mc_comments is not None else []
    if mc_comments is not None and read_urls:
        # MediaCrawler 分支不走 chunk 循环，这里补记已读去重表：
        # 下次同任务搜索时「还未看过」才能跳过这些已采过评论的视频。
        seen_now = [_video_id_of(None, u) for u in read_urls]
        store.entity_seen_mark(ctx.db_path, ctx.task_id, [v for v in seen_now if v])

    def accepted(c):
        text, name = str(c.get("text") or ""), str(c.get("nickname") or "")
        include = _str_list(filters.get("commentIncludeKeywords"))
        exclude = _str_list(filters.get("commentExcludeKeywords"))
        names = _str_list(filters.get("commentIncludeNicknames"))
        excluded_names = _str_list(filters.get("commentExcludeNicknames"))
        return ((not include or any(x in text for x in include)) and
                not any(x in text for x in exclude) and
                (not names or any(fnmatch.fnmatchcase(name, x) for x in names)) and
                not any(fnmatch.fnmatchcase(name, x) for x in excluded_names))

    # 浏览器链路（指定视频/博主/推荐/喜欢列表）不再等全部视频读完才入库：
    # 以前一条 read-comments 要吞下 4 条视频（约 80-90s）才回传，期间日志只有
    # 「已下发指令…等待壳回传」，读完才蹦一行「入库：新增 N 条」，大屏「已采集」
    # 也不动 —— 用户看到的就是「不像关键词采集那样实时」。现在逐条视频下发，
    # 每读完一条就把评论实时写库、推计数，并像关键词采集那样逐条打评论日志。
    # 注意：live_ingested 已在前面初始化，关键词链路（MediaCrawler）会往里累计。
    live_dupe = 0
    announced: set[str] = set()
    high_n = 0
    milestone = 0
    videos_with_comments: set[str] = set()

    def _announce_comment(c: dict) -> None:
        """把读到的评论逐条写进任务日志；启用意向研判时按研判结论输出。"""
        nonlocal high_n, milestone
        text = str(c.get("text") or "").strip()
        if not text:
            return
        key = str(c.get("commentId") or "") or f"{c.get('nickname') or ''}|{text}"
        if key in announced:
            return
        announced.add(key)
        judged = c.get("intentMatched") is not None
        if judged:
            level = str(c.get("intentLevel") or "C")
            score = ({"S": 90, "A": 80, "B": 60, "C": 20}.get(level, 20)
                     if c.get("intentMatched") else 20)
            detail = f"{score} 分 · {level} 级"
            matched = bool(c.get("intentMatched"))
            reason = str(c.get("intentReason") or "")
        else:
            score, level, category = 0, "C", ""
            try:
                fields = collector.intent_fields(text)
                score = int(fields.get("score") or 0)
                level = str(fields.get("intent_level") or "C")
                category = str(fields.get("intent_category") or "")
            except Exception:  # noqa: BLE001 意向度算不出不影响日志
                pass
            detail = f"{score} 分 · {level} 级" + (f" · {category}" if category else "")
            matched = score >= 75
            reason = ""
        if score >= 75:
            high_n += 1
        shown = text if len(text) <= 44 else text[:44] + "…"
        nick = str(c.get("nickname") or "未知用户")
        suffix = (f" → {'命中' if matched else '未命中'}（{reason}）" if judged else "")
        log(ctx, f"评论 @{nick}（意向度 {detail}）：{shown}{suffix}",
            "success" if matched else "normal")
        if len(announced) >= milestone + 10:
            milestone = (len(announced) // 10) * 10
            log(ctx, f"采集进度：已采评论 {len(announced)} 条（高意向 {high_n} 条，"
                     f"覆盖视频 {len(videos_with_comments)} 条）")

    def _live_ingest_batch(batch: list[dict]) -> None:
        """一条视频的评论到手就立即入库/更新计数（线索库与实况大屏即时刷新）。"""
        nonlocal live_ingested, live_dupe
        if not batch:
            return
        eligible = [c for c in batch if accepted(c)]
        dropped = len(batch) - len(eligible)
        if dropped:
            ctx.bump(filtered=dropped)
        _judge_batch(eligible)
        for c in batch:
            seen_vid = str(c.get("videoId") or c.get("videoUrl") or "")
            if seen_vid:
                videos_with_comments.add(seen_vid)
            _announce_comment(c)
        if remaining:
            eligible = eligible[: max(0, remaining - live_ingested)]
        if not eligible:
            return
        ing = collector.ingest_comments(ctx.db_path, eligible, keyword or "线索采集",
                                        task_id=ctx.task_id, account=acct_label)
        _annotate_batch(eligible)
        ins, dup = int(ing.get("inserted") or 0), int(ing.get("duplicated") or 0)
        live_ingested += ins
        live_dupe += dup
        stats["leads"] += ins
        ctx.bump(leads=ins, duplicated=dup)
        if ins:
            _evt(ctx, "stats", stats=dict(ctx.stats))
            _notify_leads_changed(ctx, ins, acct_label)

    failed_batches = 0
    first_error = ""
    # 逐条视频下发（每条一条 read-comments）：单条读完立刻回传 → 实时日志/入库，
    # 也让单条失败只影响它自己。
    chunks = [] if mc_comments is not None else [[u] for u in urls]
    for chunk in chunks:
        if ctx.stop.is_set():
            break
        command = {"type": "read-comments", "videoUrls": chunk,
                   "limit": comment_limit * len(chunk),
                   "perVideoLimit": comment_limit}
        if expand_sub:
            command["expandSubComments"] = True
        res = browser.execute(command,
                              db_path=ctx.db_path,
                              log=lambda m, l="normal": log(ctx, m, l),
                              stop_check=ctx.stop.is_set,
                              account_id=ctx.account_id, engine=ctx.engine)
        if not res.get("ok"):
            failed_batches += 1
            first_error = first_error or str(res.get("error") or "未知原因")
            _fail(ctx, f"读取评论失败：{res.get('error') or '未知原因'}")
            continue
        batch = res.get("comments") or []
        comments.extend(batch)
        read_urls.extend(chunk)
        # 读过的视频记入去重表：哪怕这条 0 条评论，下次也不再重复消耗。
        store.entity_seen_mark(ctx.db_path, ctx.task_id,
                               [_video_id_of(None, u) for u in chunk if _video_id_of(None, u)])
        if batch:
            _live_ingest_batch(batch)
            # 实况大屏的「已采视频 / 已采评论」随每条视频读完即时增长
            ctx.stats["comments"] = base_comments + len(comments)
            _evt(ctx, "stats", stats=dict(ctx.stats))
        else:
            log(ctx, f"这条视频没读到评论：{res.get('note') or '评论区为空'}", "warning")
    if failed_batches and not read_urls:
        return stats
    stats["comments"] = len(comments)
    ctx.stats["comments"] = base_comments + len(comments)
    if not comments:
        return stats

    if mc_comments is not None:
        # MediaCrawler 关键词链路：引擎已实时入库一部分，其余在这里收尾补入。
        eligible = [c for c in comments if accepted(c)]
        ctx.bump(filtered=len(comments)-len(eligible))
        comments = eligible[:remaining] if remaining else eligible
        _judge_batch(comments)
        ingest = collector.ingest_comments(ctx.db_path, comments, keyword or "线索采集",
                                           task_id=ctx.task_id, account=acct_label)
        _annotate_batch(comments)
        live_n = int(live_ingested)
        dupe_final = max(0, int(ingest["duplicated"]) - live_n)
        stats["leads"] += int(ingest["inserted"]) + live_n
        ctx.bump(leads=ingest["inserted"], duplicated=dupe_final)
        if int(ingest["inserted"]):
            _notify_leads_changed(ctx, int(ingest["inserted"]), acct_label)
        if live_n:
            log(ctx, f"入库：新增 {int(ingest['inserted']) + live_n} 条"
                     f"（采集中实时入库 {live_n} 条，收尾补入 {ingest['inserted']} 条），"
                     f"重复跳过 {dupe_final} 条")
        else:
            log(ctx, f"入库：新增 {ingest['inserted']} 条，重复跳过 {ingest['duplicated']} 条")
    else:
        # 浏览器链路：循环里已逐条实时入库，这里只汇总
        log(ctx, f"入库：新增 {live_ingested} 条，重复跳过 {live_dupe} 条")

    for c in comments:
        if ctx.stop.is_set():
            break
        text = str(c.get("text") or "").strip()
        if not text:
            continue
        verdict = classify(text)
        if verdict.is_noise:
            ctx.bump(noise=1)
            continue
        if verdict.base_score >= threshold:
            ctx.bump(hit=1)
            collector.promote(ctx.db_path, collector.lead_id_of(c),
                              min(100, verdict.base_score),
                              _level(verdict.base_score, threshold), list(verdict.tags))
    return stats


# --------------------------------------------------------------------------
# 监控
# --------------------------------------------------------------------------
def run_monitor(db_path, rec: dict, ctx: Ctx) -> None:
    cfg = task_config(rec)
    eng = monitor_engine
    targets = eng.target_types(cfg)
    video_urls = eng.valid_urls(cfg, "videoUrls")
    # 视频分享短链（v.douyin.com/xxx）：跟随重定向归一成 /video/<id>，短链不解析
    # 壳里打开会被抖音拦成验证页。失败原样保留，不阻塞任务启动。
    if video_urls:
        resolved_videos: list[str] = []
        short_resolved = 0
        for u in video_urls:
            rv = eng.resolve_video_url(u)
            if rv != u:
                short_resolved += 1
            resolved_videos.append(rv)
        if short_resolved:
            log(ctx, f"已解析 {short_resolved} 条视频分享短链为真实视频地址", "normal")
        video_urls = resolved_videos
    author_urls = eng.valid_urls(cfg, "authorUrls")
    live_targets = eng.live_targets(cfg)
    live_urls = [t["url"] for t in live_targets]
    # 监控主播直播（author_live）：liveAuthorUrls 存主播主页链接，
    # 开播检测在壳里做（打开主页找直播中入口），这里只透传。
    author_live_urls = [t["url"] for t in eng.author_live_targets(cfg)]
    accounts = eng.accounts(cfg) or [ctx.account_id]
    if ctx.account_id and ctx.account_id not in accounts:
        accounts.insert(0, ctx.account_id)
    keywords = _str_list(_pick(cfg, "keywords", "keywordList", "matchKeywords"), limit=12)
    author_work_limit = _int(_pick(cfg, "maxAuthorWorksPerCheck", "authorWorksLimit"),
                             12, 1, 20)
    interval_fixed = _int(_pick(cfg, "intervalSec", "checkIntervalSec", "monitorIntervalSec"),
                          600, MIN_MONITOR_INTERVAL_S, 6 * 3600)
    # 页面设置的是区间（intervalSecondsMin/Max「检查间隔 20-3600 秒随机」），
    # 只认单值会让用户设的区间失效 —— 每轮在区间内重新掷一次。
    interval_lo, interval_hi = _pair(
        cfg, ("intervalSecondsMin", "checkIntervalSecondsMin", "intervalMin"),
        ("intervalSecondsMax", "checkIntervalSecondsMax", "intervalMax"),
        interval_fixed, interval_fixed, MIN_MONITOR_INTERVAL_S, 6 * 3600)
    comment_limit = _int(_pick(cfg, "maxCommentsPerVideo", "commentLimit", "limit"),
                         40, 4, MAX_COMMENTS)
    limits = {k: eng.limit_of(cfg, k) for k in ("like", "reply", "follow", "dm")}
    allowed_actions = eng.scopes_for(cfg)

    # 监控群成员（group_members）：壳负责打开消息页读完整成员名单，这里入库/互动
    group_names = eng.group_targets(cfg)

    skipped_links = (eng.invalid_count(cfg, "videoUrls")
                     + eng.invalid_count(cfg, "authorUrls"))
    if skipped_links:
        log(ctx, f"已跳过 {skipped_links} 个标记失效的监控链接", "normal")

    if not (video_urls or author_urls or keywords or live_urls or author_live_urls
            or group_names):
        log(ctx, "监控任务没有目标：请先选择要监控的视频 / 主播 / 直播 / 关键词", "warning")
        ctx.stats["reason"] = "no-targets"
        _finish(ctx, "monitor")
        return

    if live_urls or author_live_urls:
        # 分享文案里贴的短链要先解析成真实直播间，否则壳里打开只能是空壳。
        resolved = []
        for item in live_targets:
            try:
                resolved.append(eng.resolve_live_url(item["url"]))
            except Exception:  # noqa: BLE001 解析失败保留原样，壳会自己跟随跳转
                resolved.append(item["url"])
        live_urls = list(dict.fromkeys(resolved))
        log(ctx, "直播监控目标：" + "、".join(eng.room_label(u) for u in live_urls)
            + (f"；另监控 {len(author_live_urls)} 位主播（开播后自动采集）"
               if author_live_urls else ""), "normal")
        if allowed_actions:
            live_actions = [k for k in ("like-live", "follow-live", "lottery-live")
                            if k in allowed_actions]
            log(ctx, "直播动作已开启：" + ("、".join(
                {"like-live": "直播间点赞", "follow-live": "关注主播",
                 "lottery-live": "参与抽奖"}[k] for k in live_actions) or "无（只采集）")
                + "；命中用户还会按配置关注/私信", "normal")
        else:
            log(ctx, "直播监控只采集，不执行任何写动作（任务里未开启自动动作）", "normal")

    log(ctx, f"开始监控：视频 {len(video_urls)} 条、主播 {len(author_urls)} 个、"
             f"直播 {len(live_urls)} 个、待检测主播 {len(author_live_urls)} 个、"
             f"关键词 {('、'.join(keywords) or '全部评论')}、群 {len(group_names)} 个；账号 {len(accounts)} 个；"
             f"每轮间隔 {interval_lo:g}-{interval_hi:g}s（下限 {MIN_MONITOR_INTERVAL_S}s）", "normal")
    if allowed_actions:
        log(ctx, "自动动作已开启：" + "、".join(sorted(allowed_actions))
                 + f"；单账号每日上限 {limits}", "normal")

    cycle_no = 0
    while not ctx.stop.is_set():
        cycle_no += 1
        ctx.cycles = cycle_no
        cid = store.cycle_begin(db_path, ctx.run_id, "monitor", ctx.task_id, cycle_no)
        stats = {"videos": 0, "read": 0, "new": 0, "matched": 0,
                 "filtered": 0, "aiFailed": 0, "actions": 0, "actionFailed": 0}
        failure = ""

        # 监控作用域按轮续期：长任务不会因为 12 小时过期而突然发不出动作。
        if allowed_actions:
            for account_id in accounts:
                try:
                    live_scope.write_monitor_scope(
                        task_id=ctx.task_id, account_id=account_id,
                        actions=allowed_actions, hours=12.0,
                        nickname=_account_nickname(ctx.db_path, account_id))
                except (OSError, ValueError) as exc:
                    log(ctx, f"监控作用域写入失败（{account_id}）：{type(exc).__name__}", "warning")

        for account_id in accounts:
            if ctx.stop.is_set():
                break
            # 主账号由启动方持租约；其余账号按轮短租，避免长租泄漏把账号锁死。
            lent = False
            if account_id != ctx.account_id:
                from app.runtime import registry as _registry

                lent = _registry.claim_account(account_id, f"monitor:{ctx.task_id}")
                if not lent:
                    log(ctx, f"账号 {account_id} 正在执行其他任务，本轮跳过", "warning")
                    continue
            try:
                urls = list(video_urls)
                if author_urls:
                    res = browser.execute({"type": "read-author-works", "authorUrls": author_urls,
                                           "limit": author_work_limit,
                                           "filterPinnedAuthorWorks": cfg.get("filterPinnedAuthorWorks") is True}, db_path=db_path,
                                          log=lambda m, l="normal": log(ctx, m, l),
                                          stop_check=ctx.stop.is_set,
                                          account_id=account_id, engine=ctx.engine)
                    if res.get("ok"):
                        urls += [str(i.get("url") or "") for i in (res.get("items") or [])
                                 if i.get("url")]
                    else:
                        failure = str(res.get("error") or "读取主播作品失败")
                        log(ctx, f"第 {cycle_no} 轮（{account_id}）：{failure}", "warning")
                if keywords and not urls:
                    # 只有关键词时按关键词搜索（等价于监听这个词下面的新评论）
                    for kw in keywords[:3]:
                        res = browser.execute({"type": "search-videos", "keyword": kw, "limit": 4},
                                              db_path=db_path,
                                              log=lambda m, l="normal": log(ctx, m, l),
                                              stop_check=ctx.stop.is_set,
                                              account_id=account_id, engine=ctx.engine)
                        if res.get("ok"):
                            urls += [str(i.get("url") or "") for i in (res.get("items") or [])
                                     if i.get("url")]
                        else:
                            failure = str(res.get("error") or "搜索失败")
                            log(ctx, f"第 {cycle_no} 轮搜索「{kw}」失败：{failure}", "warning")

                urls = list(dict.fromkeys(urls))[:12]
                stats["videos"] = max(stats["videos"], len(urls))
                if urls:
                    res = browser.execute({"type": "read-comments", "videoUrls": urls,
                                           "limit": comment_limit,
                                           "commentWindowMinutes": _int(cfg.get("commentWindowMinutes"), 0, 0, 4320),
                                           "expandSubComments": cfg.get("expandSubComments") is True}, db_path=db_path,
                                          log=lambda m, l="normal": log(ctx, m, l),
                                          stop_check=ctx.stop.is_set,
                                          account_id=account_id, engine=ctx.engine)
                    if res.get("ok"):
                        comments = res.get("comments") or []
                        stats["read"] += len(comments)
                        part = _match_comments(ctx, comments, keywords, res.get("note"), cfg,
                                               account_id=account_id, limits=limits)
                        for key in ("new", "matched", "filtered", "aiFailed", "actions", "actionFailed"):
                            stats[key] += part.get(key, 0)
                        if cfg.get("enableVideoComment") is True:
                            posted = _video_comment_pass(ctx, cfg, account_id, urls)
                            stats["actions"] += posted["ok"]
                            stats["actionFailed"] += posted["failed"]
                    else:
                        failure = str(res.get("error") or "读取评论失败")
                        log(ctx, f"第 {cycle_no} 轮（{account_id}）读取评论失败：{failure}", "error")
                if live_urls or author_live_urls:
                    live_part, live_failure = _live_pass(
                        ctx, cfg, account_id, live_urls, keywords, limits, cycle_no,
                        author_live_urls=author_live_urls)
                    for key in ("read", "new", "matched", "filtered", "aiFailed",
                                "actions", "actionFailed"):
                        stats[key] += live_part.get(key, 0)
                    if live_failure and not failure:
                        failure = live_failure
                if group_names:
                    group_part, group_failure = _group_pass(
                        ctx, cfg, account_id, group_names, keywords, limits)
                    for key in ("read", "new", "matched", "filtered", "aiFailed",
                                "actions", "actionFailed"):
                        stats[key] += group_part.get(key, 0)
                    if group_failure and not failure:
                        failure = group_failure
            finally:
                if lent:
                    from app.runtime import registry as _registry2

                    _registry2.release_account(account_id, f"monitor:{ctx.task_id}")

        ctx.bump(cycles=1, read=stats["read"], matched=stats["matched"],
                 new=stats["new"], filtered=stats["filtered"], aiFailed=stats["aiFailed"],
                 actions=stats["actions"], actionFailed=stats["actionFailed"])
        store.cycle_end(db_path, cid,
                        "failed" if (failure and not stats["read"]) else "ok",
                        failure or f"读到 {stats['read']} 条，新增 {stats['new']} 条，"
                                   f"命中 {stats['matched']} 条，动作 {stats['actions']} 个", stats)
        _evt(ctx, "stats", stats=dict(ctx.stats))
        _persist_progress(ctx)

        # 等下一轮（区间内随机）；期间响应停止
        interval = int(round(random.uniform(interval_lo, interval_hi)))
        log(ctx, f"下一轮检查间隔：{interval}s", "normal")
        waited = 0
        while waited < interval and not ctx.stop.is_set():
            time.sleep(min(1.0, interval - waited))
            waited += 1

    if allowed_actions:
        for account_id in accounts:
            live_scope.clear_monitor_scope(ctx.task_id, account_id)
    _finish(ctx, "monitor")


def _video_comment_pass(ctx: Ctx, cfg: dict, account_id: str, urls: list[str]) -> dict:
    """自动发表视频主评：对当前监控的视频本身发一条公开评论。

    同一视频只发一次 —— 由 live_action_results 的 shared-main 记录与写安全门禁
    兜底，这里不另建去重表，避免两套去重逻辑互相打架。
    """
    out = {"ok": 0, "failed": 0}
    if not monitor_engine.scopes_for(cfg).get("post-comment"):
        return out
    from app.execution.live_leadgen import perform

    for url in urls[:3]:
        if ctx.stop.is_set():
            break
        drafted = monitor_engine.video_comment_text(ctx.db_path, cfg, account_id,
                                                    {"title": ""})
        if not drafted.get("ok"):
            out["failed"] += 1
            log(ctx, f"视频主评未发送（{url}）：{drafted.get('reason') or drafted.get('code')}",
                "warning")
            continue
        result = perform(ctx.db_path, "post-comment", account_id=account_id,
                         task_id=ctx.task_id, video_url=url, text=drafted["text"],
                         run_id=ctx.run_id, stopped=ctx.stop.is_set)
        if result.get("ok"):
            out["ok"] += 1
            log(ctx, f"已发表视频主评：{drafted['text'][:30]}")
        elif result.get("code") == "other_account_history":
            log(ctx, f"该视频已有主评记录，本轮跳过（{url}）", "normal")
        else:
            out["failed"] += 1
            log(ctx, f"视频主评未成功（{url}）：{result.get('code') or result.get('error')}",
                "warning")
    return out


def _group_pass(ctx: Ctx, cfg: dict, account_id: str, group_names: list[str],
                keywords: list[str], limits: dict) -> tuple[dict, str]:
    """群成员监控：读完整成员名单，按排除项过滤后当线索入库/互动。

    成员没有评论文本，text 用「[群成员] 昵称」占位 —— 关键词匹配等于按昵称匹配，
    AI 研判看到的也是昵称；去重维度 = 群名:昵称（同一群同一人只入库一次）。
    直播里同款约束：弹幕/成员定位按昵称走，点赞评论/回复评论不适用。
    """
    out = {"read": 0, "new": 0, "matched": 0, "filtered": 0, "aiFailed": 0,
           "actions": 0, "actionFailed": 0}
    res = browser.execute({"type": "read-group-members", "groupNames": group_names},
                          db_path=ctx.db_path,
                          log=lambda m, l="normal": log(ctx, m, l),
                          stop_check=ctx.stop.is_set,
                          account_id=account_id, engine=ctx.engine)
    if not res.get("ok"):
        failure = str(res.get("error") or "读取群成员失败")
        log(ctx, f"群成员读取失败：{failure}", "error")
        return out, failure

    exclude_owner = cfg.get("excludeGroupOwner") is True
    exclude_admins = cfg.get("excludeGroupAdmins") is True
    comments: list[dict] = []
    for g in res.get("groups") or []:
        gname = str(g.get("name") or "")
        if not g.get("found"):
            log(ctx, f"群「{gname}」未找到：请确认账号已加入该群（群名需与消息页一致）", "warning")
            continue
        members = g.get("members") or []
        kept = 0
        seen: set[str] = set()
        for m in members:
            role = str(m.get("role") or "member")
            if exclude_owner and role == "owner":
                continue
            if exclude_admins and role in ("owner", "admin"):
                continue
            nick = str(m.get("nickname") or "").strip()
            if not nick or nick in seen:   # 壳层已去重，这里防御重复成员
                continue
            seen.add(nick)
            kept += 1
            comments.append({
                "text": f"[群成员] {nick}",
                "nickname": nick,
                "videoId": f"{gname}:{nick}",       # 去重维度 = 群:成员
                "videoUrl": "",
                "caption": f"群聊 {gname}",
                "createTime": "",
                "commentId": f"group:{gname}:{nick}",
            })
        log(ctx, f"群「{gname}」：{len(members)} 名成员，过滤后 {kept} 名"
                 + ("（已排除群主/管理员）" if (exclude_owner or exclude_admins) else "")
                 + ("（同名成员已合并）" if kept < len(members)
                    and not (exclude_owner or exclude_admins) else ""),
            "normal")
    if comments:
        part = _match_comments(ctx, comments, keywords, "monitor_group", cfg,
                               account_id=account_id, limits=limits,
                               allow_actions=True, source="monitor_group",
                               skip_action_types={"like-comment", "reply-comment"})
        for key in ("new", "matched", "filtered", "aiFailed", "actions", "actionFailed"):
            out[key] += part.get(key, 0)
    return out, ""


def _parse_fans(text: Any) -> int | None:
    """「1.2万」→ 12000；「8000」→ 8000；读不出来返回 None（不猜）。"""
    match = re.search(r"([\d.]+)\s*([万亿wW]?)", str(text or "").strip())
    if not match:
        return None
    try:
        value = float(match.group(1))
    except ValueError:
        return None
    unit = match.group(2).lower()
    if unit == "万":
        value *= 10000
    elif unit == "亿":
        value *= 100000000
    elif unit == "w":
        value *= 10000
    return int(value)


def _fan_tier(count: int | None) -> str | None:
    """UI 档位：1=1000以下 2=1000-1w 3=1w-10w 4=10w-100w 5=100w以上。"""
    if count is None:
        return None
    if count < 1000:
        return "1"
    if count < 10000:
        return "2"
    if count < 100000:
        return "3"
    if count < 1000000:
        return "4"
    return "5"


def _live_user_gate(ctx: "Ctx", cfg: dict, account_id: str, cache: dict,
                    uid: str, nick: str, account_label: str) -> bool | None:
    """建单侧「用户类型 / 粉丝数量」筛选的核对。

    弹幕行本身不带这两样信息，只能按弹幕行给的 uid 打开用户主页核对
    （inspect-profile 同一条只读通道，粉丝数读资料区文本、认证读徽章）。
    返回 True=保留 / False=不符过滤 / None=核对不了（保留，不悄悄丢人）。
    每个 uid 一轮只核对一次；没配筛选时完全不访问主页，零开销。
    """
    type_wanted = str(cfg.get("userTypeFilter") or "0").strip()
    fan_tier = str(cfg.get("userFanCount") or "0").strip()
    if type_wanted in ("", "0") and fan_tier in ("", "0"):
        return True
    if not uid or not account_label:
        return None
    if uid in cache:
        return cache[uid]
    res = browser.execute(
        {"type": "inspect-profile", "recipientId": uid, "commentAuthor": nick,
         "nickname": account_label},
        db_path=ctx.db_path, account_id=account_id, engine=ctx.engine,
        log=lambda m, l="normal": log(ctx, m, l), stop_check=ctx.stop.is_set)
    item = (res.get("item") or {}) if res.get("ok") else {}
    fans = _parse_fans(item.get("fansText"))
    verdict = True
    if fan_tier not in ("", "0"):
        tier = _fan_tier(fans)
        if tier is None:
            # 主页没读出粉丝数：核对不了。宁多勿漏——保留用户，但让日志说清楚
            return None
        verdict = tier == fan_tier
    if verdict and type_wanted == "1":
        verdict = not (item.get("enterprise") or item.get("personal"))
    elif verdict and type_wanted == "2":
        verdict = bool(item.get("enterprise"))
    elif verdict and type_wanted == "3":
        verdict = bool(item.get("personal"))
    cache[uid] = verdict
    return verdict


def _live_pass(ctx: Ctx, cfg: dict, account_id: str, live_urls: list[str],
               keywords: list[str], limits: dict, cycle_no: int,
               author_live_urls: list[str] | None = None) -> tuple[dict, str]:
    """直播监控：读聊天区消息，命中关键词/意向写入线索库，并按配置执行动作。

    动作分两层：
      * 房间级（点赞 / 关注主播 / 参与抽奖）：每轮每个房间各执行一次，对房间本身操作；
      * 评论级（关注观众 / 私信观众）：只对命中的弹幕执行，目标由弹幕昵称现场定位。
    直播里不执行「点赞评论」和「回复评论」——弹幕列表是虚拟滚动，按条定位不可靠。
    """
    out = {"read": 0, "new": 0, "matched": 0, "filtered": 0, "aiFailed": 0,
           "actions": 0, "actionFailed": 0}

    # 「同时监听数」（liveConcurrency）：每轮只开 N 个房间，超出部分排队轮转，
    # 保证所有目标最终都会被监听到，而不是每轮都全量打开。
    pool = list(live_urls) + list(author_live_urls or [])
    conc = max(0, int(cfg.get("liveConcurrency") or 0))
    urls_this_cycle = pool
    if conc and len(pool) > conc:
        start = ((cycle_no - 1) * conc) % len(pool)
        urls_this_cycle = [pool[(start + i) % len(pool)] for i in range(conc)]
        skipped = [u for u in pool if u not in urls_this_cycle]
        log(ctx, f"同时监听数上限 {conc}：本轮监听 {len(urls_this_cycle)}/{len(pool)} 个房间，"
                 f"其余 {len(skipped)} 个排队（后续轮次轮转覆盖）", "normal")
        for u in skipped:  # 排队目标写进明细，页面能看到「开播排队」
            store.live_target_upsert(
                ctx.db_path, task_id=ctx.task_id, target_key=u,
                type_="author_live" if u in set(author_live_urls or []) else "live",
                state="queued", reason="排队：超出同时监听数，后续轮次轮转")

    this_cycle_live = [u for u in urls_this_cycle if u not in set(author_live_urls or [])]
    this_cycle_author = [u for u in urls_this_cycle if u in set(author_live_urls or [])]
    res = browser.execute({"type": "read-live-events", "liveUrls": this_cycle_live,
                           "authorUrls": this_cycle_author},
                          db_path=ctx.db_path,
                          log=lambda m, l="normal": log(ctx, m, l),
                          stop_check=ctx.stop.is_set,
                          account_id=account_id, engine=ctx.engine)
    if not res.get("ok"):
        failure = str(res.get("error") or "读取直播事件失败")
        log(ctx, f"第 {cycle_no} 轮（{account_id}）直播读取失败：{failure}", "error")
        return out, failure

    wanted = {str(x) for x in (cfg.get("liveActionEventTypes") or [])
              if str(x).strip()} or {"enter", "like", "follow", "comment", "gift"}
    # 「采集事件」（liveEventTypes）：进一步限定监听哪些事件类型；为空=全部
    event_filter = {str(x) for x in (cfg.get("liveEventTypes") or []) if str(x).strip()}
    if event_filter:
        wanted = wanted & event_filter if wanted else event_filter
        log(ctx, "按配置只监听事件类型：" + "、".join(sorted(event_filter)), "normal")
    account_name = _account_nickname(ctx.db_path, account_id)
    # 用户类型/粉丝数筛选：只有配置了才逐人开主页核对（inspect-profile，每 uid 缓存一次）
    gate_active = (str(cfg.get("userTypeFilter") or "0").strip() not in ("", "0")
                   or str(cfg.get("userFanCount") or "0").strip() not in ("", "0"))
    gate_cache: dict[str, bool] = {}
    gate_warned = False
    comments: list[dict] = []
    counters: dict[str, int] = {}
    for room in res.get("rooms") or []:
        if ctx.stop.is_set():
            break
        url = str(room.get("finalUrl") or room.get("url") or "")
        label = monitor_engine.room_label(url)
        status = str(room.get("status") or "")
        is_author = url in set(author_live_urls or [])
        # 房间真实状态回写明细页：listening=监听中 / ended=已下播 /
        # queued=主播未开播（排队等开播） / retry=需要登录等可重试问题
        state_map = {"live": ("listening", ""), "unknown": ("listening", ""),
                     "ended": ("ended", "已下播"),
                     "not_live": ("queued", "主播未开播，等待开播后自动采集"),
                     "login_required": ("retry", "需要登录才能看聊天")}
        now_ms = int(time.time() * 1000)
        state, reason = state_map.get(status, ("retry", f"状态未知（{status or '无'}）"))
        store.live_target_upsert(
            ctx.db_path, task_id=ctx.task_id, target_key=url,
            type_="author_live" if is_author else "live",
            name=str(room.get("nickname") or room.get("title") or "") or monitor_engine.room_label(url),
            account_id=account_id, account_name=account_name,
            state=state, reason=reason, last_check_ms=now_ms)
        if status == "ended":
            log(ctx, f"{label} 已下播：本轮不采集", "normal")
            continue
        if status == "not_live":
            log(ctx, f"{label} 主播未开播：本轮不采集（下轮检查间隔由任务配置决定）", "normal")
            continue
        if status == "login_required":
            log(ctx, f"{label} 需要登录才能看聊天：请在该账号窗口登录后重试", "warning")
            store.live_target_upsert(ctx.db_path, task_id=ctx.task_id, target_key=url,
                                     state="retry", reason="需要登录才能看聊天")
            continue
        if status and status not in {"live", "unknown"}:
            log(ctx, f"{label} 状态未知（{status}），本轮跳过", "warning")
            continue
        room_comments = 0
        room_events = 0
        for ev in room.get("events") or []:
            kind = str(ev.get("kind") or "comment")
            if kind not in wanted:
                continue
            room_events += 1
            counters[kind] = counters.get(kind, 0) + 1
            nick = str(ev.get("nickname") or "")
            text = str(ev.get("content") or ev.get("text") or "").strip()
            # 事件明细入库：弹幕先记 pending，研判结果稍后回写；其余类型直接落 outcome=signal
            eid = store.live_event_insert(
                ctx.db_path, task_id=ctx.task_id, target_key=url, kind=kind,
                nickname=nick or "未知用户", content=text, account_id=account_id,
                outcome="signal" if kind != "comment" else "pending")
            if kind != "comment":
                continue
            if not text:
                store.live_event_set_outcome(ctx.db_path, eid, "filtered", note="弹幕内容为空")
                continue
            if gate_active:
                verdict = _live_user_gate(ctx, cfg, account_id, gate_cache,
                                          str(ev.get("uid") or ""), nick, account_name)
                if verdict is False:
                    store.live_event_set_outcome(ctx.db_path, eid, "filtered",
                                                 note="用户类型/粉丝数不符")
                    continue
                if verdict is None and not gate_warned:
                    gate_warned = True
                    log(ctx, "弹幕行没有用户标识（或主页核对失败），用户类型/粉丝数筛选"
                             "核对不了的用户先保留，不悄悄丢弃", "warn")
            room_comments += 1
            comments.append({
                "text": text,
                "nickname": nick or "未知用户",
                "videoId": url,                      # 直播用房间地址做去重维度
                "videoUrl": url,
                "caption": str(room.get("title") or ""),
                "createTime": str(ev.get("at") or ""),
                "commentId": str(ev.get("key") or ""),
                "_eventId": eid,
            })
        store.live_target_upsert(ctx.db_path, task_id=ctx.task_id, target_key=url,
                                 events_delta=room_events)
        log(ctx, f"{label}：在播，聊天区读到 {room_comments} 条消息"
                 + ("" if room_comments else "（直播间没人说话时这里就是 0，不是采集失败）"), "normal")
        # 房间级动作：点赞 / 关注主播 / 参与抽奖（每轮每房间各一次）
        room_part = _live_room_actions(ctx, cfg, account_id, url, label, limits)
        out["actions"] += room_part["ok"]
        out["actionFailed"] += room_part["failed"]
    if counters:
        log(ctx, "直播事件：" + "、".join(f"{k} {v}" for k, v in counters.items()), "normal")
    out["read"] = len(comments)
    part = _match_comments(ctx, comments, keywords, res.get("note"), cfg,
                           account_id=account_id, limits=limits,
                           allow_actions=True, source="monitor_live",
                           skip_action_types={"like-comment", "reply-comment"},
                           track_events=True)
    for key in ("new", "matched", "filtered", "aiFailed", "actions", "actionFailed"):
        out[key] += part.get(key, 0)
    store.live_events_prune(ctx.db_path, ctx.task_id)   # 明细保留最近 2 万条
    return out, ""


LIVE_ROOM_ACTION_LABELS = {"like-live": "直播间点赞", "follow-live": "关注主播",
                           "lottery-live": "参与直播间抽奖"}


def _account_nickname(db_path, account_id: str) -> str:
    """账号昵称：壳用它核对「当前登录的确实是这个账号」再落动作。"""
    try:
        with sqlite3.connect(str(db_path), timeout=10) as con:
            row = con.execute("SELECT nickname, name FROM accounts WHERE id=?",
                              (account_id,)).fetchone()
    except sqlite3.Error:
        return ""
    if not row:
        return ""
    return str(row[0] or row[1] or "").strip()


def _live_room_actions(ctx: Ctx, cfg: dict, account_id: str, live_url: str,
                       label: str, limits: dict) -> dict:
    """对直播间本身执行动作：点赞 / 关注主播 / 参与抽奖。"""
    out = {"ok": 0, "failed": 0}
    allowed = monitor_engine.scopes_for(cfg)
    from app.execution.live_leadgen import perform

    for action in ("like-live", "follow-live", "lottery-live"):
        if action not in allowed or ctx.stop.is_set():
            continue
        kind = {"like-live": "like", "follow-live": "follow", "lottery-live": "like"}[action]
        if not monitor_engine.quota_take(ctx.db_path, account_id, action,
                                        limits.get(kind, 0), cfg):
            log(ctx, f"{label} 跳过{LIVE_ROOM_ACTION_LABELS[action]}：单账号当日额度已用完", "normal")
            continue
        times = allowed.get("like-live", 0) if action == "like-live" else 0
        result = perform(ctx.db_path, action, account_id=account_id, task_id=ctx.task_id,
                         # 点赞次数走签名里的 text 字段（正文字段在房间级动作里不表示文本）
                         video_url=live_url, text=(str(times) if times else ""),
                         run_id=ctx.run_id, stopped=ctx.stop.is_set)
        if result.get("ok"):
            out["ok"] += 1
            note = f"（{result.get('times')} 次）" if result.get("times") else ""
            log(ctx, f"{label} {LIVE_ROOM_ACTION_LABELS[action]}成功{note}")
        elif result.get("code") in {"already_followed", "no_lottery_running", "already_done"}:
            log(ctx, f"{label} {LIVE_ROOM_ACTION_LABELS[action]}跳过：{result.get('error') or result.get('code')}",
                "normal")
        else:
            out["failed"] += 1
            log(ctx, f"{label} {LIVE_ROOM_ACTION_LABELS[action]}未成功："
                     f"{result.get('error') or result.get('code')}", "warning")
    return out


def _match_comments(ctx: Ctx, comments: list[dict], keywords: list[str],
                    note: str | None, cfg: dict | None = None, *,
                    account_id: str = "", limits: dict | None = None,
                    allow_actions: bool = True,
                    source: str = "monitor_comment",
                    skip_action_types: set[str] | None = None,
                    track_events: bool = False) -> dict:
    """把新读到的评论里符合关键词的落成线索（已读过的直接跳过）。

    allow_actions=False 时只落库不执行任何写动作；skip_action_types 用来剔除
    当前场景做不了的动作（例如直播弹幕点不了赞、回复不了某一条）。
    """
    cfg = cfg or {}
    account_id = account_id or ctx.account_id
    limits = limits or {}
    out = {"new": 0, "matched": 0, "filtered": 0, "aiFailed": 0,
           "actions": 0, "actionFailed": 0}
    if not comments:
        if note:
            log(ctx, f"本轮没读到评论：{note}", "warning")
        return out
    # 开了「采集二级评论」之后，数组里会混进楼中楼回复。标上 kind / parentCommentId
    # 再往下走：动作层靠 commentId 定位，日志和线索也能看出这是回复不是主评。
    comments = comment_tree.annotate(comments)
    threshold = _threshold()
    excluded_names = {name.casefold() for name in _str_list(
        _pick(cfg, "excludeCommenters", "excludedCommenters"), limit=200)}
    excluded_keywords = _str_list(
        _pick(cfg, "excludeCommentKeywords", "excludedCommentKeywords"), limit=200)
    regions = _str_list(_pick(cfg, "locationFilterRegions", "regions"), limit=100)
    location_mode = str(_pick(cfg, "locationFilterMode", default="include") or "include").lower()
    use_ai = cfg.get("useAiJudge") is True or cfg.get("useAiJudge") in (1, "true")
    # 「仅根据评论研判」：不给视频标题，避免模型拿视频主题去推断需求
    comment_only = cfg.get("aiJudgeCommentOnly") is True
    ai_payload = monitor_engine.persona_payload(ctx.db_path, cfg, account_id)
    for c in comments:
        if ctx.stop.is_set():
            break
        text = str(c.get("text") or "").strip()
        if not text:
            continue
        vid = str(c.get("videoId") or "")
        nick = str(c.get("nickname") or "未知用户")
        key = f"{vid}|{nick}|{text}"
        if store.seen_has(ctx.db_path, ctx.task_id, key):
            if track_events:
                store.live_event_set_outcome(ctx.db_path, int(c.get("_eventId") or 0),
                                             "dedup", note="本轮已读过该弹幕")
            continue
        store.seen_mark(ctx.db_path, ctx.task_id, [key])
        out["new"] += 1
        location = str(c.get("ipLocation") or c.get("location") or "").strip()
        excluded = (nick.casefold() in excluded_names
                    or any(word in text for word in excluded_keywords))
        if regions:
            in_region = any(region in location for region in regions)
            excluded = excluded or (location_mode == "exclude" and in_region)
            excluded = excluded or (location_mode != "exclude" and not in_region)
        if excluded:
            out["filtered"] += 1
            if track_events:
                store.live_event_set_outcome(ctx.db_path, int(c.get("_eventId") or 0),
                                             "filtered", note="命中排除项（昵称/关键词/地区）")
            continue
        if keywords and not any(kw.casefold() in text.casefold() for kw in keywords):
            out["filtered"] += 1
            if track_events:
                store.live_event_set_outcome(ctx.db_path, int(c.get("_eventId") or 0),
                                             "filtered", note="未命中监控关键词")
            continue
        # 优先命中关键词：包含即判高意向，不调用 AI（页面承诺的行为）
        hit_word = monitor_engine.priority_hit(text, cfg)
        ai_reason = ""
        if use_ai and not hit_word:
            try:
                from app.execution.live_leadgen import classify_intent

                judgment = classify_intent(ctx.db_path, ai_payload, {
                    "nickname": nick, "text": text,
                    "title": "" if comment_only else str(
                        c.get("caption") or c.get("videoTitle") or "")[:300],
                })
            except Exception as exc:  # noqa: BLE001 AI 不可用时按不匹配处理
                out["aiFailed"] += 1
                out["filtered"] += 1
                if track_events:
                    store.live_event_set_outcome(ctx.db_path, int(c.get("_eventId") or 0),
                                                 "ai_failed", note=f"AI 研判失败：{type(exc).__name__}")
                log(ctx, f"@{nick} AI 研判失败，未进入线索：{type(exc).__name__}", "warning")
                continue
            if not judgment.get("matched"):
                out["filtered"] += 1
                if track_events:
                    store.live_event_set_outcome(ctx.db_path, int(c.get("_eventId") or 0),
                                                 "filtered",
                                                 note=f"AI 判定不匹配：{str(judgment.get('reason') or '')[:80]}")
                continue
            ai_reason = str(judgment.get("reason") or "")[:100]
        elif hit_word:
            ai_reason = f"优先关键词「{hit_word}」直接命中"
        out["matched"] += 1
        verdict = classify(text)
        score = (50 if verdict.is_noise else min(100, verdict.base_score)) if (use_ai or hit_word) else (
            0 if verdict.is_noise else min(100, verdict.base_score))
        hit_kw = (hit_word or next((kw for kw in keywords if kw in text),
                                   keywords[0] if keywords else "监控"))
        lead_id = _lead_key(vid, nick, text)
        created = store.insert_lead(
            ctx.db_path, lead_id=lead_id, nickname=nick, comment=text,
            keyword=hit_kw, source=source, task_id=ctx.task_id,
            video_url=str(c.get("videoUrl") or ""), video_id=vid,
            comment_id=str(c.get("commentId") or ""),
            comment_user_id=str(c.get("userId") or ""),
            comment_time=str(c.get("createTime") or c.get("publishedAt") or ""),
            account=account_display_name(ctx.db_path, account_id), score=score,
            level=_level(score, threshold),
            status="collected")
        if created:
            _notify_leads_changed(ctx, 1, str(account_display_name(ctx.db_path, account_id)))
            log(ctx, f"命中「{hit_kw}」@{nick}：{text[:40]}"
                     + (f"（AI：{ai_reason}）" if ai_reason else f"（意向 {score} 分）" if score else ""))
        if track_events:
            # 目标计数：created=新增线索，否则同一条线索被再次命中（已读过分支挡住，
            # 这里防御性计入 updated）；明细回写放动作执行后，把动作结果一起带上
            store.live_target_bump(ctx.db_path, task_id=ctx.task_id, target_key=vid,
                                   added=1 if created else 0,
                                   updated=0 if created else 1, matched=1)
        if allow_actions:
            acted = _run_actions(ctx, cfg, account_id, c, limits,
                                 skip=skip_action_types or set())
            out["actions"] += acted["ok"]
            out["actionFailed"] += acted["failed"]
            if track_events:
                summary = ""
                if acted["ok"] or acted["failed"]:
                    summary = f"动作 {acted['ok']} 成功 / {acted['failed']} 失败"
                store.live_event_set_outcome(ctx.db_path, int(c.get("_eventId") or 0),
                                             "matched", keyword=hit_kw, note=ai_reason,
                                             actions=summary)
        if monitor_engine._b(cfg, "enableWebhook"):
            push = monitor_engine.notify(cfg, {
                "nickname": nick, "comment": text, "score": score,
                "videoUrl": str(c.get("videoUrl") or "")}, ctx.name)
            if push.get("ok"):
                log(ctx, f"命中已推送到{'钉钉' if cfg.get('webhookType') == 'dingtalk' else '飞书'}")
            else:
                log(ctx, f"命中推送失败：{push.get('code')}"
                         + (f"（{push.get('error')}）" if push.get("error") else ""), "warning")
    log(ctx, f"本轮读到 {len(comments)} 条评论，新增 {out['new']} 条，命中 {out['matched']} 条，"
             f"执行动作 {out['actions']} 个")
    return out


def _gender_age_check(profile: dict, *, gender: str, age_enabled: bool,
                      age_min: int, age_max: int, age_allow_unknown: bool) -> str:
    """性别/年龄判定：返回空串 = 通过，否则为拦截原因。

    gender 取值域与页面选项一致：all / male / female / male_unknown / female_unknown
    （male_unknown = 男或未知都通过；female = 只女，未知不通过）。
    """
    if gender not in ("", "all"):
        pg = profile.get("gender")
        if gender.endswith("_unknown"):
            allowed = pg is None or str(pg) == gender.removesuffix("_unknown")
        else:
            allowed = str(pg) == gender
        if not allowed:
            return f"性别不符合（配置 {gender}，主页 {pg or '未知'}）"
    if age_enabled:
        age = profile.get("age")
        if type(age) is not int:
            if not age_allow_unknown:
                return "年龄未知（未勾选「允许未知年龄」）"
        elif not age_min <= age <= age_max:
            return f"年龄 {age} 不在 {age_min}-{age_max} 区间"
    return ""


def _inspect_profile_cached(ctx: Ctx, account_id: str, uid: str,
                            nickname: str, cache: dict) -> dict:
    """读对方主页资料（inspect-profile 只读探针），同一 uid 一个运行里只开一次。"""
    if uid not in cache:
        res = browser.execute({"type": "inspect-profile", "recipientId": uid,
                               "commentAuthor": nickname},
                              db_path=ctx.db_path, account_id=account_id,
                              log=lambda m, l="normal": log(ctx, m, l),
                              stop_check=ctx.stop.is_set)
        cache[uid] = (res or {}).get("item") or {}
    return cache[uid]


def _profile_action_gate(ctx: Ctx, cfg: dict, account_id: str, uid: str,
                         nickname: str, cache: dict) -> tuple[bool, str]:
    """主页筛选（性别 / 年龄 / 异常年龄）：关注/私信动作前开主页核对资料。

    页面口径：「分享前进入目标用户主页读取资料；未知性别不通过」。没配任何
    筛选时直接放行（不开主页，零开销）；读不到主页资料按未知处理 —— 性别档
    不含 unknown 或年龄未勾「允许未知」就拦下（宁可不互动不乱互动）。
    """
    gender = str(_pick(cfg, "profileActionGenderFilter") or "all").strip().lower()
    age_enabled = cfg.get("profileActionAgeFilterEnabled") is True
    if gender in ("", "all") and not age_enabled:
        return True, ""
    if not uid:
        return False, "该线索没有用户主页标识，无法核对资料"
    profile = _inspect_profile_cached(ctx, account_id, uid, nickname, cache)
    why = _gender_age_check(
        profile, gender=gender, age_enabled=age_enabled,
        age_min=_int(_pick(cfg, "profileActionAgeMin"), 0, 0, 120),
        age_max=_int(_pick(cfg, "profileActionAgeMax"), 120, 0, 120),
        age_allow_unknown=cfg.get("profileActionAgeAllowUnknown") is True)
    return (not why, why)


def _run_actions(ctx: Ctx, cfg: dict, account_id: str, comment: dict,
                 limits: dict, skip: set[str] | None = None) -> dict:
    """把一条命中评论变成真实动作。每个动作都过 perform 的签名与写安全门禁。"""
    out = {"ok": 0, "failed": 0}
    if not monitor_engine.scopes_for(cfg):
        return out
    intents = monitor_engine.plan(cfg, account_id, comment, db_path=ctx.db_path, limits=limits)
    if skip:
        intents = [i for i in intents if i.type not in skip]
        if intents:
            log(ctx, f"直播场景不支持 {'、'.join(sorted(skip))}，已跳过", "normal")
    if not intents:
        return out
    from app.execution.live_leadgen import perform

    nick = str(comment.get("nickname") or "")
    video_url = str(comment.get("videoUrl") or "")
    comment_id = str(comment.get("commentId") or "")
    user_id = str(comment.get("userId") or "")
    text = str(comment.get("text") or "")
    for intent in intents:
        if ctx.stop.is_set():
            break
        kind = {"like-comment": "like", "reply-comment": "reply",
                "follow-user": "follow", "send-dm": "dm"}[intent.type]
        if not monitor_engine.quota_take(ctx.db_path, account_id, intent.type,
                                         limits.get(kind, 0), cfg):
            log(ctx, f"@{nick} 跳过{intent.reason}：单账号当日额度已用完", "normal")
            continue
        # 主页筛选（性别/年龄/异常年龄）：只拦需要进主页核对的动作（关注/私信）。
        # 缓存挂在 ctx 上，同一轮里同一个 uid 只开一次主页。
        if intent.type in {"follow-user", "send-dm"}:
            cache = getattr(ctx, "_profile_cache", None)
            if cache is None:
                cache = ctx._profile_cache = {}
            gate_ok, gate_why = _profile_action_gate(ctx, cfg, account_id, user_id,
                                                     nick, cache)
            if not gate_ok:
                log(ctx, f"@{nick} 跳过{intent.reason}：{gate_why}", "warning")
                continue
        if intent.type == "reply-comment":
            drafted = monitor_engine.reply_text(ctx.db_path, cfg, account_id, comment)
            if not drafted.get("ok"):
                out["failed"] += 1
                log(ctx, f"@{nick} 回复未发送：{drafted.get('reason') or drafted.get('code')}", "warning")
                continue
            result = perform(ctx.db_path, "reply-comment", account_id=account_id,
                             task_id=ctx.task_id, video_url=video_url, text=drafted["text"],
                             comment_id=comment_id, comment_author=nick,
                             recipient_id=user_id, run_id=ctx.run_id,
                             stopped=ctx.stop.is_set)
        elif intent.type == "send-dm":
            drafted = monitor_engine.dm_draft(ctx.db_path, cfg, account_id, comment)
            texts = drafted.get("texts") or [] if drafted.get("ok") else []
            if not texts:
                out["failed"] += 1
                log(ctx, f"@{nick} 私信未发送：{drafted.get('reason') or drafted.get('code') or '私信模板为空'}",
                    "warning")
                continue
            result = {"ok": False}
            for index, body in enumerate(texts):
                if ctx.stop.is_set():
                    break
                result = perform(ctx.db_path, "send-dm", account_id=account_id,
                                 task_id=ctx.task_id, video_url=video_url, text=body,
                                 comment_author=nick,
                                 recipient_id=user_id, run_id=ctx.run_id,
                                 stopped=ctx.stop.is_set)
                if not result.get("ok"):
                    break
                if index + 1 < len(texts):
                    wait = random.uniform(5, 10)  # 页面承诺：多条私信之间随机等 5-10 秒
                    deadline = time.time() + wait
                    while time.time() < deadline and not ctx.stop.is_set():
                        time.sleep(0.5)
        elif intent.type == "like-comment":
            result = perform(ctx.db_path, "like-comment", account_id=account_id,
                             task_id=ctx.task_id, video_url=video_url, text=text,
                             comment_id=comment_id, comment_author=nick, run_id=ctx.run_id,
                             stopped=ctx.stop.is_set)
        else:  # follow-user
            result = perform(ctx.db_path, "follow-user", account_id=account_id,
                             task_id=ctx.task_id, video_url=video_url, text="",
                             # 直播间弹幕没有用户 id，壳按昵称在聊天区定位到人再关注
                             comment_author=nick,
                             recipient_id=user_id, run_id=ctx.run_id,
                             stopped=ctx.stop.is_set)
        if result.get("ok"):
            out["ok"] += 1
            log(ctx, f"@{nick} {intent.reason}成功")
        else:
            out["failed"] += 1
            log(ctx, f"@{nick} {intent.reason}未成功：{result.get('code') or result.get('error')}",
                "warning")
        # 动作之间随机等待（页面默认 300-600 秒），避免连续操作同一账号
        if intent is not intents[-1]:
            delay = monitor_engine.action_delay(cfg)
            deadline = time.time() + delay
            while time.time() < deadline and not ctx.stop.is_set():
                time.sleep(0.5)
    # 首作互动：评论命中后对作者主页首个公开作品做点赞/收藏/评论（同一作者
    # 每个运行只做一次，函数内部去重）。放在常规动作之后，主互动优先。
    try:
        monitor_profile_first(ctx, cfg, account_id, comment)
    except Exception as exc:  # noqa: BLE001 首作互动失败不影响主动作结论
        log(ctx, f"@{nick} 首作互动异常：{type(exc).__name__}: {exc}", "warning")
    return out


def monitor_profile_first(ctx: Ctx, cfg: dict, account_id: str, comment: dict) -> None:
    """首作互动（自动动作）：进入评论作者主页，对首个公开作品点赞/收藏/评论。

    页面口径：「进入对方主页，对首个公开作品评论、点赞、收藏」。同一运行里
    每个作者只互动一次；「过滤置顶」默认关（页面默认值如此），开了才跳过置顶，
    只有一个作品且勾了「仅一个作品时忽略置顶」就用它；评论前勾了
    「先随机浏览」就先打开同主页另一作品停留 5-10 秒（watch-video）。
    评论内容走「自动发表视频主评」同一套文案配置（模板 / AI）。
    """
    uid = str(comment.get("userId") or "").strip()
    nick = str(comment.get("nickname") or "")
    done: set[str] = getattr(ctx, "_first_work_done", None) or set()
    ctx._first_work_done = done
    if not uid or uid in done:
        return
    like_p = _pct(_pick(cfg, "profileFirstWorkLikePercent"), 0.0)
    collect_p = _pct(_pick(cfg, "profileFirstWorkCollectPercent"), 0.0)
    comment_on = (cfg.get("commentOnProfileFirstWork") is True
                  and cfg.get("enableProfileFirstComment") is True)
    if like_p <= 0 and collect_p <= 0 and not comment_on:
        return
    if cfg.get("commentOnProfileFirstWork") is not True:
        return  # 总开关不开，概率配置也不生效（页面「首作互动」开关组）
    done.add(uid)
    from app.execution.live_leadgen import perform

    profile_url = f"https://www.douyin.com/user/{uid}"
    works_res = browser.execute({"type": "read-author-works", "authorUrl": profile_url,
                                 "limit": 12}, db_path=ctx.db_path,
                                account_id=account_id,
                                log=lambda m, l="normal": log(ctx, m, l),
                                stop_check=ctx.stop.is_set, engine=ctx.engine)
    works = [w for w in ((works_res or {}).get("items") or [])
             if isinstance(w, dict) and str(w.get("url") or "").strip()]
    if not works:
        log(ctx, f"@{nick} 首作互动：主页未读到可互动作品", "warning")
        return
    if cfg.get("profileFirstFilterPinned") is True:
        first = next((w for w in works if not w.get("pinned")), None)
    else:
        first = works[0]
    if first is None and cfg.get("profileFirstIgnorePinnedIfOnlyOne") is True and len(works) == 1:
        first = works[0]
    if first is None:
        log(ctx, f"@{nick} 首作互动：首个作品是置顶且已开启「过滤置顶」，未执行")
        return
    first_url = str(first["url"]).strip()
    # 主页首作也有自己的性别/年龄筛选（profileFirst*，与「关注/私信/分享」的
    # profileAction* 是两组独立开关）；核不过就不对该主页做任何首作动作。
    gate_ok, gate_why = _profile_first_gate(ctx, cfg, account_id, uid, nick)
    if not gate_ok:
        log(ctx, f"@{nick} 首作互动跳过：{gate_why}", "warning")
        return
    ok_n = 0
    total = 0
    if random.random() < like_p:
        total += 1
        r = perform(ctx.db_path, "like-video", account_id=account_id,
                    task_id=ctx.task_id, video_url=first_url, text="",
                    comment_author=nick, recipient_id=uid, run_id=ctx.run_id,
                    stopped=ctx.stop.is_set)
        if r.get("ok"):
            ok_n += 1
        else:
            log(ctx, f"@{nick} 首作点赞未成功：{r.get('code') or r.get('error')}", "warning")
    if random.random() < collect_p:
        total += 1
        r = perform(ctx.db_path, "favorite-video", account_id=account_id,
                    task_id=ctx.task_id, video_url=first_url, text="",
                    comment_author=nick, recipient_id=uid, run_id=ctx.run_id,
                    stopped=ctx.stop.is_set)
        if r.get("ok"):
            ok_n += 1
        else:
            log(ctx, f"@{nick} 首作收藏未成功：{r.get('code') or r.get('error')}", "warning")
    if comment_on:
        siblings = [str(w.get("url")).strip() for w in works
                    if str(w.get("url") or "").strip() != first_url]
        if cfg.get("profileFirstRandomBrowseBeforeComment") is True and siblings:
            watch = browser.execute({"type": "watch-video", "videoUrl": random.choice(siblings),
                                     "seconds": random.randint(5, 10), "runId": ctx.task_id},
                                    db_path=ctx.db_path, account_id=account_id,
                                    log=lambda m, l="normal": log(ctx, m, l),
                                    stop_check=ctx.stop.is_set, engine=ctx.engine)
            if not (watch or {}).get("ok"):
                log(ctx, f"@{nick} 首作评论前随机浏览未完成，继续评论", "warning")
        drafted = monitor_engine.video_comment_text(ctx.db_path, cfg, account_id,
                                                    {"title": str(first.get("title") or "")[:300]})
        if not drafted.get("ok"):
            log(ctx, f"@{nick} 首作评论未发送：{drafted.get('reason') or drafted.get('code')}",
                "warning")
        else:
            total += 1
            r = perform(ctx.db_path, "post-comment", account_id=account_id,
                        task_id=ctx.task_id, video_url=first_url,
                        text=str(drafted.get("text") or "")[:500],
                        comment_author=nick, recipient_id=uid, run_id=ctx.run_id,
                        stopped=ctx.stop.is_set)
            if r.get("ok"):
                ok_n += 1
            else:
                log(ctx, f"@{nick} 首作评论未成功：{r.get('code') or r.get('error')}", "warning")
    if total:
        log(ctx, f"@{nick} 首作互动完成：{ok_n}/{total} 项成功"
                 f"（{first_url.rsplit('/', 1)[-1][:16]}）")


def _profile_first_gate(ctx: Ctx, cfg: dict, account_id: str, uid: str,
                        nickname: str) -> tuple[bool, str]:
    """首作互动自己的主页筛选（profileFirstGenderFilter / profileFirstAgeFilter*）。

    与「关注 / 私信 / 分享」的 profileAction* 是两组独立开关，取值域一致。
    没配就放行（不开主页）。
    """
    gender = str(_pick(cfg, "profileFirstGenderFilter") or "all").strip().lower()
    age_enabled = cfg.get("profileFirstAgeFilterEnabled") is True
    if gender in ("", "all") and not age_enabled:
        return True, ""
    cache: dict = getattr(ctx, "_profile_cache", None) or {}
    ctx._profile_cache = cache
    profile = _inspect_profile_cached(ctx, account_id, uid, nickname, cache)
    why = _gender_age_check(
        profile, gender=gender, age_enabled=age_enabled,
        age_min=_int(_pick(cfg, "profileFirstAgeMin"), 0, 0, 120),
        age_max=_int(_pick(cfg, "profileFirstAgeMax"), 120, 0, 120),
        age_allow_unknown=cfg.get("profileFirstAgeAllowUnknown") is True)
    return (not why, why)


# --------------------------------------------------------------------------
# 养号
# --------------------------------------------------------------------------
def _warmup_budget_s(dur_lo: float, dur_hi: float) -> int:
    """本轮养号的时长预算：在页面设置的区间里随机取一个分钟数。"""
    return int(random.uniform(dur_lo, dur_hi) * 60)


def _warmup_scrolls_left(scrolls: int, dwell_ms: int, remaining_s: float) -> int:
    # 为页面加载和可能的一次详情点赞留 25 秒，避免完整一轮跨过截止时间。
    return min(scrolls, max(0, int((remaining_s - 25) / (dwell_ms / 1000 + 0.6))))


def _warmup_round_timeout(scrolls: int, dwell_ms: int, remaining_s: float) -> float:
    """不限流（正常浏览推荐流）一轮 warmup-watch 的等待上限（秒）。

    一轮 = scrolls 屏 × (每屏停留 + 切屏余量 9s)，再加首屏加载/启动余量。
    历史 bug（2026-12-19 真机）：这里写死 min(240, remaining+12)，而页面设「停留
    40-60 秒 × 6 屏」一轮本来就要 4~5 分钟；壳还在正常浏览（日志里进度一屏一屏在涨），
    后端第 240 秒先判「等待壳回传超时」把任务掐成 failed。超时必须按一轮的真实
    耗时估，并且不低于 240s、不超过剩余预算 + 15s。
    壳侧 evaluationMs 用同一套估算、比这里少 20s，好让壳自己的报错能先回传。
    """
    estimated = scrolls * (dwell_ms / 1000.0 + 9.0) + 110.0
    return min(remaining_s + 15.0, max(240.0, estimated))


def run_warmup(db_path, rec: dict, ctx: Ctx) -> None:
    """养号：按**页面设置**跑推荐流浏览，时长/停留/点赞概率全部以配置为准。

    页面（AccountNurture 启动的 start-task）传的是扁平字段：
        nurtureDurationMin / nurtureDurationMax   —— 养号时长（分钟）
        stayMin / stayMax                        —— 单个视频停留（秒）
        nurtureLikePercent / CollectPercent / SharePercent —— 互动概率（%）
    历史实现只认 cycles/scrolls/dwellMs/likeMax（脚本造任务的写法），
    结果页面上设 60-120 分钟、点赞 10%，实际只跑 1 轮 6 屏、0 点赞 —— 设置等于没生效。
    现在两套键都认，页面字段优先。
    """
    cfg = task_config(rec)

    dur_lo, dur_hi = _pair(cfg, ("nurtureDurationMin", "durationMin", "runMinutesMin"),
                           ("nurtureDurationMax", "durationMax", "runMinutesMax"),
                           60, 120, 1, 480)
    stay_lo, stay_hi = _pair(cfg, ("stayMin", "dwellMinS"), ("stayMax", "dwellMaxS"),
                             8, 25, 1, 60)
    like_percent = _pick(cfg, "nurtureLikePercent", "likePercent")
    like_p = _num(like_percent, 10, 0, 100) / 100
    title_keywords = _str_list(cfg.get("nurtureTitleKeywords") if "nurtureTitleKeywords" in cfg
                               else _pick(cfg, "nurtureKeywords", "keywords"))
    bound_persona = cfg.get("nurturePersona")
    persona = {}
    if isinstance(bound_persona, dict):
        persona = {
            "aiRole": str(_pick(bound_persona, "role", "name", default=""))[:120],
            "aiGoal": str(_pick(bound_persona, "goal", "subtitle", default=""))[:500],
            "aiPrompt": str(_pick(bound_persona, "prompt", "description", default=""))[:2000],
        }
        if not any(persona.values()):
            persona = {}
    filtered = bool(title_keywords or persona)
    # 前端发送的是百分数，1 表示 1%，不是 100%。旧任务未配置这两项时保持关闭。
    collect_p = _num(_pick(cfg, "nurtureCollectPercent", "collectPercent"), 0, 0, 100) / 100
    share_p = _num(_pick(cfg, "nurtureSharePercent", "sharePercent"), 0, 0, 100) / 100
    scrolls = _int(_pick(cfg, "scrolls", "scrollPerRound"), 6, 1, 20)
    # 老配置（脚本/排期造的）只给了轮数，没给时长：照轮数跑，别把 1 轮拉成 1 小时
    rounds_cap = _int(_pick(cfg, "cycles", "rounds", "browseRounds"), 0, 0, 240)
    if not _pick(cfg, "nurtureDurationMin", "durationMin", "runMinutesMin"):
        rounds_cap = rounds_cap or 1

    budget_s = _warmup_budget_s(dur_lo, dur_hi)
    deadline = time.time() + budget_s
    # 可指定起始页（例如某条视频详情页）：不传就走抖音首页推荐流。
    start_url = str(_pick(cfg, "url", "startUrl", "videoUrl", default="") or "").strip()
    short = (ctx.run_id or "")[-6:]
    log(ctx, f"养号参数（运行 {short}）：时长 {dur_lo:g}-{dur_hi:g} 分钟（本次 "
             f"{budget_s // 60} 分 {budget_s % 60} 秒），每条停留 {stay_lo:g}-{stay_hi:g} 秒，"
             f"点赞概率 {like_p:.0%}，收藏概率 {collect_p:.0%}，"
             f"复制分享链接概率 {share_p:.0%}，引擎 {ctx.engine or 'shell'}", "normal")

    started = deadline - budget_s
    total_min = max(1, int(round(budget_s / 60.0)))
    _nurture_event(ctx, "nurture-progress", videosWatched=0, liked=0,
                   remainingMin=total_min, totalMin=total_min,
                   action=f"养号中：正在打开推荐流（计划 {total_min} 分钟）")
    # 同一视频只点一次赞：页面重新加载后按钮未必马上带「已赞」态，
    # 重复点会变成「赞→取消赞」的来回操作，既不像真人也会伤账号。
    liked_urls: set[str] = set()
    warned_no_like = False
    browse_fail_streak = 0  # 连续「0 浏览 + 可恢复切屏错误」轮数；正常浏览一轮即清零
    i = 0
    while not ctx.stop.is_set():
        if rounds_cap and i >= rounds_cap:
            break
        remaining_s = deadline - time.time()
        if remaining_s <= 0:
            break
        dwell = int(random.uniform(stay_lo, stay_hi) * 1000)
        round_scrolls = min(scrolls, max(1, int(remaining_s / 2))) if filtered else _warmup_scrolls_left(scrolls, dwell, remaining_s)
        if round_scrolls == 0:
            break
        i += 1
        ctx.cycles = i
        like_now = 0.0 if (start_url and start_url in liked_urls) else round(like_p * 100, 1)
        cid = store.cycle_begin(db_path, ctx.run_id, "warmup", ctx.task_id, i)
        res = browser.execute({"type": "warmup-watch", "scrolls": round_scrolls,
                               "dwellMs": dwell,
                               "deadlineMs": int(deadline * 1000),
                               "taskId": ctx.task_id, "runId": ctx.run_id,
                               "watchedBefore": int(ctx.stats.get("watched", 0)),
                               **({"url": start_url} if start_url else {}),
                               "likeProbability": like_now,
                               "titleKeywords": title_keywords,
                               "persona": persona,
                               "collectProbability": round(collect_p * 100, 1),
                               "shareProbability": round(share_p * 100, 1),
                               "likeMax": _int(cfg.get("likeMax"), 0, 0, 5) if like_percent is None else 0},
                              db_path=db_path,
                              timeout=max(1.0, remaining_s + 12) if filtered else _warmup_round_timeout(round_scrolls, dwell, remaining_s),
                              log=lambda m, l="normal": log(ctx, m, l),
                              stop_check=ctx.stop.is_set,
                              account_id=ctx.account_id,
                              engine=ctx.engine)
        if not res.get("ok"):
            if ctx.stop.is_set():
                # 手动停止时壳会把在跑的指令中断，返回 ok=False ——
                # 这不是「浏览失败」，记成 failed 会让用户以为养号出错了。
                store.cycle_end(db_path, cid, "stopped", "手动停止", {})
                break
            err = str(res.get("error") or "未知原因")
            # 可恢复的切屏错误（页面脚本报错：切换后未检测到新视频…）不该一次就
            # 掐断整个养号。连续 N 轮都切不动才判死；中间正常浏览一轮就清零。
            if _recoverable_browse_error(err):
                browse_fail_streak += 1
                store.cycle_end(db_path, cid, "retried", err, {})
                if browse_fail_streak < BROWSE_FAIL_LIMIT:
                    log(ctx, f"第 {i} 轮切屏未成功（{err}），本轮未计入浏览，"
                             f"继续下一轮（连续 {browse_fail_streak}/{BROWSE_FAIL_LIMIT}）", "warning")
                    continue
                _fail(ctx, f"连续 {browse_fail_streak} 轮切屏失败：{err}")
                break
            _fail(ctx, f"第 {i} 轮浏览失败：{err}")
            store.cycle_end(db_path, cid, "failed", err, {})
            # 执行器没有回执时继续下一轮只会再空等一个超时，造成时长失控。
            break
        acts = res.get("actions") or []
        if acts:
            browse_fail_streak = 0  # 本轮真的浏览到了视频，清掉连续失败计数
        liked = int(res.get("liked") or 0)
        if liked and start_url:
            liked_urls.add(start_url)
        notes = [str(a.get("like") or "") for a in acts]
        skipped = notes.count("skip-by-probability")
        already = notes.count("already-liked")
        no_effect = notes.count("click-no-effect") + notes.count("click-failed")
        # 除「明确成功/明确跳过」以外，一律算「想点但没点成」。
        # 只认 no-button/need-detail 会漏掉 no-video-link、no-like-after-click 这些
        # 新原因，日志上就会出现「四项全 0、点赞也是 0」的鬼数据。
        tried_ok = {"liked", "liked-in-detail"}
        tried_skip = {"skip-by-probability", "already-liked", "cap-reached",
                      "not-attempted", "write-blocked",
                      "click-no-effect", "click-failed"}
        no_button = sum(1 for n in notes if n not in tried_ok and n not in tried_skip)
        # 被写动作门禁挡下的屏单列：混进「未尝试/无控件」会让用户以为概率没生效。
        blocked_writes = notes.count("write-blocked")
        detail_like = str(res.get("detailLike") or "")
        for act in acts:
            store.insert_account_event(
                db_path, account_id=ctx.account_id, action="watch",
                detail=f"第{i}轮 第{act.get('round')}屏 停留{act.get('dwellMs')}ms"
                       + (f" {act.get('caption')}" if act.get("caption") else ""),
                success=True)
        for _ in range(liked):
            store.insert_account_event(
                db_path, account_id=ctx.account_id, action="like",
                detail=f"第{i}轮 点赞（概率 {like_p:.0%}）", success=True)
        collections = 0
        links_copied = 0
        for act in acts:
            video_id = str(act.get("videoId") or "")
            if not video_id.isascii() or not video_id.isdecimal() or len(video_id) < 6:
                continue
            if act.get("collection") == "collected":
                collections += 1
                store.insert_account_event(
                    db_path, account_id=ctx.account_id, action="collect",
                    detail=f"第{i}轮 收藏视频 {video_id}", success=True)
            if act.get("linkCopy") == "copied":
                links_copied += 1
                store.insert_account_event(
                    db_path, account_id=ctx.account_id, action="copy_link",
                    detail=f"第{i}轮 复制链接 https://www.douyin.com/video/{video_id}", success=True)
        ctx.bump(watched=len(acts), liked=liked, collections=collections, linksCopied=links_copied)
        # 精简口径：分母=本轮真实刷到的条数（看过的 + 被筛掉的），分子=确认对口的条数
        # （排除「研判服务不可用」时强制放行、只浏览不互动的兜底条目）。
        # 欠费时刷 6 条 0 对口 → 日志「对口 0/6」，一眼看出在空刷；正常时「对口 6/6」。
        filtered_out = int(res.get("filteredOut") or 0)
        judged_unavailable = sum(1 for a in acts if str(a.get("like") or "") == "judge-unavailable")
        n_shown = len(acts) + filtered_out
        n_match = len(acts) - judged_unavailable
        browse_word = f"对口 {n_match}/{n_shown}" if filtered else f"浏览 {n_shown} 条"
        store.cycle_end(db_path, cid, "ok",
                        f"{browse_word}，点赞 {liked}，收藏 {collections}，复制链接 {links_copied}",
                        {"watched": len(acts), "liked": liked, "collections": collections,
                         "linksCopied": links_copied})
        # 每轮一条，精简为「对口 M/N」+ 几个关键动作数，不再一长串「完播/未命中/研判未确认」。
        bits = [browse_word, f"点赞 {liked}"]
        if collect_p:
            bits.append(f"收藏 {collections}")
            already_collected = sum(a.get("collection") == "already" for a in acts)
            unconfirmed = sum(a.get("collection") in ("unconfirmed", "control_missing", "blocked") for a in acts)
            if already_collected or unconfirmed:
                bits.append(f"已收藏 {already_collected}，收藏未确认 {unconfirmed}")
        if share_p:
            bits.append(f"复制链接 {links_copied}")
            unconfirmed = sum(a.get("linkCopy") in ("unconfirmed", "blocked") for a in acts)
            if unconfirmed:
                bits.append(f"复制未确认 {unconfirmed}")
        if like_p > 0:
            pending = notes.count("not-attempted")
            bits.append(f"跳过 {skipped}｜已赞 {already}｜无效 {no_effect}｜"
                        f"未尝试 {pending}｜无控件 {no_button}")
        if detail_like == "liked":
            where = "视频详情页" if str(res.get("likePath") or "") == "detail" else "信息流"
            bits.append(f"其中 1 个在{where}完成")
        if blocked_writes:
            bits.append(f"写动作被门禁拦下 {blocked_writes}（未点，不是点了没中）")
        bits.append(f"进度 {int(time.time() - started)}/{budget_s} 秒")
        log(ctx, f"第 {i} 轮：" + "，".join(bits))
        if start_url and like_now == 0 and like_p > 0:
            log(ctx, "这条视频本次已点过赞，本轮不再重复点"
                     "（重复点等于取消赞，会被平台当成异常操作）", "normal")
        # 「点不到」只说一次，且说清下一步；以前每轮重复一大段，把进度挤没了。
        # 注意：只要有一屏「该点没点成」就要说，不能用「本轮有跳过」把它盖掉。
        if (like_now > 0 and no_button and not (liked or already)
                and not warned_no_like):
            warned_no_like = True
            reason = {
                "no-video-link": "页面里没有可直接打开的视频链接，点卡片也没进到详情页",
                "no-like-after-click": "点开了卡片，但页面里没出现点赞控件",
                "no-button": "视频详情页也没找到点赞控件（页面结构可能变了）",
                "click-no-effect": ("已点击点赞按钮，但页面没有给出可验证的变化"
                                    "（可能已点上、也可能被页面忽略）；本次不计入点赞数"),
                "detail-error": "打开视频详情页失败",
                "engine-no-like": "当前执行引擎不支持点赞（独立引擎只浏览）",
            }.get(detail_like.split(":")[0], "信息流与详情页都没取到点赞控件")
            log(ctx, f"本轮该点赞的没点成：{reason}。本轮只如实记录浏览，"
                     f"不伪造点赞数；后续轮次会继续尝试，仍失败请把这条日志发我。",
                "warning")
        probe = res.get("probe")
        if probe and i == 1:
            names = "、".join(str(n) for n in (probe.get("e2e") or []))
            btns = probe.get("buttons") or []
            desc = "；".join(
                f"{b.get('tag')}.{b.get('cls')}[{b.get('aria')}|{b.get('title')}|{b.get('text')}]"
                for b in btns[:8] if isinstance(b, dict))
            log(ctx, f"页面诊断：{probe.get('url')}｜标题「{probe.get('title') or ''}」｜"
                     f"video 元素 {probe.get('videoCount')} 个｜正文 {probe.get('bodyLen')} 字｜"
                     f"data-e2e：{names[:240]}｜视频锚点：{'、'.join(probe.get('anchors') or [])[:200] or '无'}｜"
                     f"按钮样本：{desc[:300]}")
            if probe.get("cardHtml"):
                log(ctx, f"卡片结构样本：{str(probe.get('cardHtml'))[:600]}")
        _evt(ctx, "stats", stats=dict(ctx.stats))
        _persist_progress(ctx)
        # 真实进度推给页面：已看屏数 / 剩余分钟 / 当前动作（卡片不再一动不动）
        elapsed = int(time.time() - started)
        remain_min = max(0, int(round((budget_s - elapsed) / 60.0)))
        watched_all = int(ctx.stats.get("watched", 0))
        liked_all = int(ctx.stats.get("liked", 0))
        collected_all = int(ctx.stats.get("collections", 0))
        copied_all = int(ctx.stats.get("linksCopied", 0))
        _nurture_event(ctx, "nurture-progress", videosWatched=watched_all,
                       liked=liked_all, remainingMin=remain_min, totalMin=total_min,
                       action=(f"养号中：已看 {watched_all} 条、点赞 {liked_all}，"
                               f"收藏 {collected_all}、链接 {copied_all}，"
                               f"第 {i} 轮完成，剩余约 {remain_min} 分钟"))
        _nurture_event(ctx, "nurture-actions", taskId=ctx.task_id,
                       actions={"likes": liked_all, "collections": collected_all,
                                "linksCopied": copied_all, "videoShares": 0})
        if res.get("browseError"):
            browse_err = str(res["browseError"])
            if acts:
                # 本轮已经真实浏览到视频，这个报错只是「末尾没切成下一条」。
                # 真机上切到最后一条/偶发切不动都会这样，绝不能掐断整个养号。
                log(ctx, f"第 {i} 轮末尾切屏未成功（{browse_err}），本轮已看 "
                         f"{len(acts)} 条照常计入，继续下一轮", "warning")
                continue
            if _recoverable_browse_error(browse_err):
                browse_fail_streak += 1
                if browse_fail_streak < BROWSE_FAIL_LIMIT:
                    log(ctx, f"第 {i} 轮切屏未成功（{browse_err}），本轮未计入浏览，"
                             f"继续下一轮（连续 {browse_fail_streak}/{BROWSE_FAIL_LIMIT}）", "warning")
                    continue
                _fail(ctx, f"连续 {browse_fail_streak} 轮切屏失败：{browse_err}")
                break
            _fail(ctx, browse_err)
            break

    if not rounds_cap and not ctx.stop.is_set() and not ctx.stats.get("failed"):
        ctx.stop.wait(max(0, deadline - time.time()))

    if ctx.stop.is_set():
        # 停止不是失败：只说清停在哪儿，别让用户以为养号跑挂了。
        log(ctx, f"已手动停止（运行 {short}）：跑了 {i} 轮、已看 "
                 f"{int(ctx.stats.get('watched', 0))} 条，未满 {budget_s // 60} 分钟设定")
        ctx.stats["stopped"] = 1
    elif ctx.stats.get("failed"):
        log(ctx, f"养号未完成：{i} 轮、已看 {int(ctx.stats.get('watched', 0))} 条，"
                 f"用时 {int(time.time() - started)} 秒；"
                 f"原因：{ctx.stats.get('lastError', '浏览失败')}", "error")
    else:
        log(ctx, f"养号已跑满设定时长：{i} 轮、已看 {int(ctx.stats.get('watched', 0))} 条，"
                 f"用时 {int(time.time() - started)} 秒", "normal")

    _finish(ctx, "warmup")


# --------------------------------------------------------------------------
# 收尾
# --------------------------------------------------------------------------
def _persist_progress(ctx: Ctx) -> None:
    """把进度写回任务记录：页面列表要显示「运行中 / 已采集 N 条」。"""
    try:
        if ctx.kind == "entity":
            leadgen_pools.update_task_record(ctx.db_path, ctx.task_id, {
                "status": "running", "stats": dict(ctx.stats),
                "progressAt": int(time.time() * 1000)})
        else:
            rec = task_store.get_task(ctx.db_path, ctx.kind, ctx.task_id) or {}
            if rec:
                rec.update({"status": "running", "stats": dict(ctx.stats)})
                task_store.save_task(ctx.db_path, ctx.kind, rec)
    except sqlite3.Error:
        pass


def _finish(ctx: Ctx, kind: str) -> None:
    cost = round(time.time() - ctx.started_at, 1)
    stopped = ctx.stop.is_set()
    failed = int(ctx.stats.get("failed", 0))
    if ctx.stats.get("reason") == "no-targets":
        status = "failed"
    elif stopped:
        status = "stopped"
    elif failed and (kind == "warmup" or not (ctx.stats.get("leads") or ctx.stats.get("matched")
                         or ctx.stats.get("watched"))):
        status = "failed"
    else:
        status = "completed"

    if kind == "entity":
        summary = (f"线索采集结束：{ctx.cycles} 个目标，视频 {ctx.stats.get('videos', 0)} 条，"
                   f"评论 {ctx.stats.get('comments', 0)} 条，新增线索 {ctx.stats.get('leads', 0)} 条，"
                   f"命中 {ctx.stats.get('hit', 0)} 条，用时 {cost}s")
    elif kind == "monitor":
        summary = (f"监控结束：{ctx.cycles} 轮，读到 {ctx.stats.get('read', 0)} 条评论，"
                   f"新增 {ctx.stats.get('new', 0)} 条，命中 {ctx.stats.get('matched', 0)} 条，"
                   f"用时 {cost}s")
    else:
        summary = (f"养号结束（运行 {(ctx.run_id or '')[-6:]}）：{ctx.cycles} 轮，"
                   f"已看 {ctx.stats.get('watched', 0)} 条，"
                   f"点赞 {ctx.stats.get('liked', 0)}，收藏 {ctx.stats.get('collections', 0)}，"
                   f"链接 {ctx.stats.get('linksCopied', 0)}，用时 {cost}s")
        if stopped:
            summary += "（手动停止，未跑满设定时长）"
    if ctx.stats.get("reason") == "no-targets":
        summary += "（任务没有可执行目标，未访问平台）"
    elif status == "failed" and ctx.stats.get("lastError"):
        summary += f"；原因：{ctx.stats['lastError']}"

    log(ctx, summary, "warning" if status != "completed" else "normal")
    _evt(ctx, "finished", status=status, endReason=status, stats=dict(ctx.stats),
         message=summary)
    store.run_end(ctx.db_path, ctx.run_id, status, ctx.stats, summary)

    try:
        if kind == "entity":
            records = leadgen_pools.load_records(ctx.db_path)
            rec = records.get(ctx.task_id) or {}
            runs = [r for r in (rec.get("runs") or []) if isinstance(r, dict)]
            runs.append({
                "automationTaskId": ctx.run_id, "accountId": ctx.account_id,
                "startedAt": int(ctx.started_at * 1000),
                "endedAt": int(time.time() * 1000), "status": status,
                "endReason": status, "stats": dict(ctx.stats),
            })
            leadgen_pools.update_task_record(ctx.db_path, ctx.task_id, {
                "status": status, "runs": runs[-20:], "stats": dict(ctx.stats),
                "endedAt": int(time.time() * 1000), "endReason": status})
        else:
            rec = task_store.get_task(ctx.db_path, kind, ctx.task_id) or {}
            if rec:
                rec.update({"status": status, "stats": dict(ctx.stats),
                            "endedAt": int(time.time() * 1000),
                            "endReason": status, "lastMessage": summary})
                task_store.save_task(ctx.db_path, kind, rec)
    except sqlite3.Error:
        pass

    if kind == "warmup":
        event_bus.publish("nurture-task-finished", {
            "taskId": ctx.task_id, "accountId": ctx.account_id,
            "reason": "manual_stop" if stopped else status,
            "status": status, "message": summary,
            "progress": {"nurture": {
                "videosWatched": int(ctx.stats.get("watched", 0)),
                "actions": {"likes": int(ctx.stats.get("liked", 0)),
                            "collections": int(ctx.stats.get("collections", 0)),
                            "linksCopied": int(ctx.stats.get("linksCopied", 0))}}}})
