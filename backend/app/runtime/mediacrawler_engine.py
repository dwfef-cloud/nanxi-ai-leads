"""线索采集 · MediaCrawler 源码引擎。

界面「线索采集」统一链接到本仓库自带的 MediaCrawler 源码
（_vendor/MediaCrawler-20261222/MediaCrawler），通过它自己的
WebUI API（127.0.0.1:8080）启动抖音搜索/评论采集，再把产出
按任务里的「官方搜索筛选 / 视频本地过滤 / 评论区筛选」逐条过滤后
交给 runners 入库。

为什么不走桌面壳浏览器指令：
  - 抖音搜索页的 DOM 与筛选项随时改版，「还未看过」等筛选项找不到就整轮失败；
  - MediaCrawler 自带请求签名与评论翻页，登录态由壳当前账号分区实时导出；
  - 所有筛选条件在产出数据上做确定性过滤，结果与页面配置严格一致。
"""
from __future__ import annotations

import fnmatch
import hashlib
import json
import os
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote
from urllib.request import ProxyHandler, Request, build_opener, urlopen
from app.runtime import video_history

# 与 app/services/crawl_service.py 同源的源码定位顺序
_CANDIDATES = (
    Path(r"D:\workbuddy\3、获客系统\获客系统开发\_vendor\MediaCrawler-20261222\MediaCrawler"),
    Path(__file__).resolve().parents[4] / "_vendor" / "MediaCrawler-20261222" / "MediaCrawler",
    Path.cwd() / "_vendor" / "MediaCrawler-20261222" / "MediaCrawler",
)
_PROC: subprocess.Popen | None = None
_OPENER = build_opener(ProxyHandler({}))  # 本机 8080 必须直连，禁止走系统代理


def root() -> Path:
    configured = os.getenv("MEDIA_CRAWLER_ROOT", "").strip()
    if configured:
        return Path(configured)
    for candidate in _CANDIDATES:
        if (candidate / "api" / "main.py").is_file():
            return candidate
    return _CANDIDATES[0]


def api_url() -> str:
    return os.getenv("MEDIA_CRAWLER_API_URL", "http://127.0.0.1:8080").rstrip("/")


def _request(method: str, path: str, payload: dict | None = None, timeout: float = 10.0) -> dict:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    req = Request(
        api_url() + path, data=data, method=method,
        headers={"Content-Type": "application/json"} if data else {},
    )
    with _OPENER.open(req, timeout=timeout) as resp:
        body = resp.read().decode("utf-8", errors="replace")
    return json.loads(body) if body else {}


def healthy() -> bool:
    try:
        return _request("GET", "/api/health", timeout=1.5).get("status") == "ok"
    except Exception:
        return False


def ensure_service(log: Callable[[str, str], None] | None = None) -> bool:
    """确保 MediaCrawler WebUI API 在跑；没跑就用它自带的 venv 拉起。"""
    global _PROC
    if healthy():
        return True
    src = root()
    venv_py = src / ".venv" / "Scripts" / "python.exe"
    if not (src / "api" / "main.py").is_file():
        if log:
            log(f"采集源码不存在：{src}", "error")
        return False
    if not venv_py.is_file():
        if log:
            log(f"采集运行环境未就绪：{venv_py}", "error")
        return False
    if log:
        log(f"启动采集服务：{src.name}（127.0.0.1:8080）")
    try:
        _PROC = subprocess.Popen(
            [str(venv_py), "-m", "uvicorn", "api.main:app", "--host", "127.0.0.1", "--port", "8080"],
            cwd=str(src),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == "win32" else 0,
        )
    except Exception as exc:
        if log:
            log(f"采集服务启动失败：{exc}", "error")
        return False
    deadline = time.time() + 20
    while time.time() < deadline:
        if healthy():
            return True
        time.sleep(0.5)
    if log:
        log("采集服务 20 秒内未就绪", "error")
    return False


def stop_service() -> None:
    global _PROC
    if _PROC and _PROC.poll() is None:
        _PROC.terminate()
    _PROC = None


def live_cookie_string(db_path, account_id: str) -> str:
    """从当前账号的桌面壳分区实时导出 CK，供 MediaCrawler Cookie 登录复用。"""
    from app.api import cookie_session

    live = cookie_session._shell("read-cookies", timeout=25.0, accountId=str(account_id))
    cookies, _err = cookie_session.parse_cookie_text((live or {}).get("cookieText") or "")
    if not cookies:
        cookies = cookie_session.load_snapshot(db_path, str(account_id))
    return cookie_session.build_cookie_string(cookies)


def _str_list(raw: Any) -> list[str]:
    if raw is None:
        return []
    if isinstance(raw, (list, tuple, set)):
        parts = [str(x) for x in raw]
    else:
        parts = str(raw).replace("\n", ",").replace("，", ",").replace(";", ",").replace("；", ",").split(",")
    return [p.strip() for p in parts if p.strip()]


def _int(raw: Any, default: int = 0) -> int:
    try:
        return int(float(raw))
    except (TypeError, ValueError):
        return default


def _outputs_dir(task_id: str = "") -> Path:
    """任务输出目录：带 task_id 时读 MediaCrawler 的独立子目录（多账号并行互不串数据）。"""
    base = root() / "data" / "douyin" / "json"
    tag = _task_tag(task_id)
    return (base / tag) if tag else base


def _task_tag(task_id: str) -> str:
    """与 MediaCrawler api/services/crawler_manager.task_output_tag 同口径：t + sha1 前 12 位。"""
    tid = str(task_id or "").strip()
    if not tid:
        return ""
    return "t" + hashlib.sha1(tid.encode("utf-8")).hexdigest()[:12]


def shell_cdp_url() -> str:
    """桌面壳的原生执行页调试入口（壳启动时开 127.0.0.1:9333）。

    MediaCrawler 通过它直接驱动实况大屏里该账号的原生页面（同一账号同一页面），
    不再自己另起浏览器；探测不到（壳没开/端口被占）时返回空串，采集退回独立浏览器。
    """
    url = os.getenv("NANXI_SHELL_CDP_URL", "http://127.0.0.1:9333").rstrip("/")
    try:
        with _OPENER.open(url + "/json/version", timeout=1.0) as resp:
            return url if resp.status == 200 else ""
    except Exception:
        return ""


def _snapshot_outputs(task_id: str = "") -> dict[str, float]:
    d = _outputs_dir(task_id)
    if not d.is_dir():
        return {}
    return {str(p): p.stat().st_mtime for p in d.glob("*.json*")}


def _read_json_file(path: Path) -> list[dict]:
    try:
        text = path.read_text(encoding="utf-8-sig")
    except OSError:
        return []
    if path.suffix == ".jsonl":
        rows = []
        for line in text.splitlines():
            line = line.strip()
            if line:
                try:
                    obj = json.loads(line)
                    if isinstance(obj, dict):
                        rows.append(obj)
                except json.JSONDecodeError:
                    continue
        return rows
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        return []
    if isinstance(data, list):
        return [r for r in data if isinstance(r, dict)]
    return [data] if isinstance(data, dict) else []


def _read_outputs(before: dict[str, float], task_id: str = "") -> tuple[list[dict], list[dict]]:
    """读取本次新产出的 (视频, 评论)。"""
    videos: list[dict] = []
    comments: list[dict] = []
    d = _outputs_dir(task_id)
    if not d.is_dir():
        return videos, comments
    for path in sorted(d.glob("*.json*")):
        if path.stat().st_mtime <= before.get(str(path), 0):
            continue
        name = path.name.lower()
        rows = _read_json_file(path)
        if "comments" in name:
            comments.extend(rows)
        elif "contents" in name or "videos" in name or "awemes" in name:
            videos.extend(rows)
    return videos, comments


def _duration_sec(v: dict) -> float | None:
    """视频时长（秒）。读取 MediaCrawler 存储的 video_duration（毫秒）/duration。"""
    for key in ("duration", "video_duration", "duration_ms"):
        if key in v and v.get(key) not in (None, ""):
            num = _int(v.get(key), -1)
            if num < 0:
                return None
            # 抖音接口给的是毫秒（常见 > 1000）；小于 1000 视为秒
            return num / 1000.0 if (key == "duration_ms" or num >= 1000) else float(num)
    return None


def _duration_hit(sec: float | None, option: str) -> bool:
    """界面「视频时长」选项：0 不限，1 <1分钟，2 1-5分钟，3 >5分钟。"""
    if option not in ("1", "2", "3"):
        return True
    if sec is None:
        return True
    if option == "1":
        return sec < 60
    if option == "2":
        return 60 <= sec <= 300
    return sec > 300


def filter_videos(videos: list[dict], cfg: dict,
                  log: Callable[[str, str], None] | None = None) -> list[dict]:
    """落实「官方搜索筛选」与「视频本地过滤」中可由产出数据判定的条件。"""
    include_title = _str_list(cfg.get("includeTitleKeywords"))
    exclude_title = _str_list(cfg.get("excludeTitleKeywords"))
    exclude_authors = _str_list(cfg.get("excludeAuthorAccounts"))
    min_like = _int(cfg.get("minVideoLike"))
    min_comment = _int(cfg.get("minVideoComment"))
    min_collect = _int(cfg.get("minVideoCollect"))
    min_share = _int(cfg.get("minVideoShare"))
    local_duration = str(cfg.get("localVideoDuration") or "0").strip()
    search_duration = str(cfg.get("searchDuration") or "0").strip()
    search_format = str(cfg.get("searchFormat") or "0").strip()
    publish_days = _int(cfg.get("videoPublishWithinDays"))
    search_publish = str(cfg.get("searchPublishTime") or "0").strip()
    publish_days = max(publish_days, {"1": 1, "2": 7, "3": 180}.get(search_publish, 0))
    now = time.time()
    out: list[dict] = []
    reasons: dict[str, int] = {}
    for v in videos:
        title = str(v.get("title") or v.get("desc") or "")
        author = str(v.get("nickname") or "")
        if include_title and not any(x in title for x in include_title):
            reasons["标题未命中"] = reasons.get("标题未命中", 0) + 1
            continue
        if exclude_title and any(x in title for x in exclude_title):
            reasons["标题排除"] = reasons.get("标题排除", 0) + 1
            continue
        # 界面说明：默认全字匹配，支持 * 通配符（如「医生*」），不做子串模糊匹配
        if exclude_authors and any(fnmatch.fnmatchcase(author, x) for x in exclude_authors):
            reasons["作者排除"] = reasons.get("作者排除", 0) + 1
            continue
        if min_like and _int(v.get("liked_count")) < min_like:
            reasons["点赞不足"] = reasons.get("点赞不足", 0) + 1
            continue
        if min_comment and _int(v.get("comment_count")) < min_comment:
            reasons["评论数不足"] = reasons.get("评论数不足", 0) + 1
            continue
        if min_collect and _int(v.get("collected_count")) < min_collect:
            reasons["收藏不足"] = reasons.get("收藏不足", 0) + 1
            continue
        if min_share and _int(v.get("share_count")) < min_share:
            reasons["转发不足"] = reasons.get("转发不足", 0) + 1
            continue
        if publish_days > 0:
            created = _int(v.get("create_time"))
            if created > 1_000_000_000_000:
                created //= 1000
            if created and now - created > publish_days * 86400:
                reasons["发布时间超窗"] = reasons.get("发布时间超窗", 0) + 1
                continue
        # 内容形式：1 视频，2 图文（抖音图文 aweme_type=68）
        if search_format in ("1", "2"):
            is_note = str(v.get("aweme_type") or "") in ("68", "150", "152")
            if search_format == "1" and is_note:
                reasons["内容形式不符"] = reasons.get("内容形式不符", 0) + 1
                continue
            if search_format == "2" and not is_note:
                reasons["内容形式不符"] = reasons.get("内容形式不符", 0) + 1
                continue
        sec = _duration_sec(v)
        if not _duration_hit(sec, local_duration) or not _duration_hit(sec, search_duration):
            reasons["时长不符"] = reasons.get("时长不符", 0) + 1
            continue
        out.append(v)
    if log and (local_duration != "0" or search_duration != "0"):
        if not any(_duration_sec(v) is not None for v in videos):
            log("视频时长筛选已配置，但本次产出无视频时长值，时长筛选无法生效", "warning")
    # 排序方式：0 综合排序（保持 MediaCrawler 原序）、1 最新发布、2 最多点赞
    sort = str(cfg.get("searchSort") or "0").strip()
    if sort == "1":
        out.sort(key=lambda v: _int(v.get("create_time")), reverse=True)
    elif sort == "2":
        out.sort(key=lambda v: _int(v.get("liked_count")), reverse=True)
    if reasons and log:
        log("视频本地过滤：" + "，".join(f"{k} {n} 条" for k, n in reasons.items()))
    if log and str(cfg.get("searchScope") or "0") == "3":
        log("搜索范围「还未看过」：按本任务已读视频去重表执行")
    return out


_COMMENT_TIME_MINUTES = {"1d": 24 * 60, "3d": 3 * 24 * 60, "1w": 7 * 24 * 60, "1mo": 30 * 24 * 60}
_IP_KEYS = ("ip_location", "ipLocation", "ip_label", "region")
_REGION_SUFFIXES = ("特别行政区", "壮族自治区", "回族自治区", "维吾尔自治区", "自治区", "省", "市")


def _norm_region(raw: Any) -> str:
    """省份名归一：去掉「IP属地：」前缀与 省/市/自治区/特别行政区 后缀。"""
    x = str(raw or "").strip()
    for prefix in ("IP属地：", "IP属地:", "IP属地"):
        if x.startswith(prefix):
            x = x[len(prefix):].strip()
            break
    for suf in _REGION_SUFFIXES:
        if x.endswith(suf) and len(x) > len(suf):
            x = x[:-len(suf)]
            break
    return x


def _province_hit(loc: Any, regions: list[str]) -> bool:
    """评论 IP 属地按省级比较（抖音只返回省级）。"""
    nloc = _norm_region(loc)
    if not nloc:
        return False
    for r in regions:
        nr = _norm_region(r)
        if nr and (nr == nloc or nr in nloc or nloc in nr):
            return True
    return False


def _comment_window_minutes(cfg: dict) -> int:
    """评论时间：组合预设（全部/1天内/3天内/1周内/1个月内/自定义）+ 分钟数。

    前端保存时会把预设折算成 commentWindowMinutes；这里再做一次预设兜底，
    兼容只存了 commentTimePreset 的历史配置。
    """
    preset = str(cfg.get("commentTimePreset") or "").strip()
    minutes = _int(cfg.get("commentWindowMinutes"))
    if minutes > 0:
        return minutes
    if preset == "custom":
        return minutes if minutes > 0 else 0
    return _COMMENT_TIME_MINUTES.get(preset, 0)


def filter_comments(comments: list[dict], cfg: dict,
                    log: Callable[[str, str], None] | None = None) -> list[dict]:
    """落实「评论区筛选」：关键词、昵称通配、IP 属地、时间窗、每视频前 N 条。"""
    include_kw = _str_list(cfg.get("commentIncludeKeywords"))
    exclude_kw = _str_list(cfg.get("commentExcludeKeywords"))
    include_names = _str_list(cfg.get("commentIncludeNicknames"))
    exclude_names = _str_list(cfg.get("commentExcludeNicknames"))
    mode = str(cfg.get("commentLocationFilterMode") or "include")
    regions = _str_list(cfg.get("commentLocationFilterRegions"))
    window_min = _comment_window_minutes(cfg)
    per_video = _int(cfg.get("maxCommentsPerVideo"))
    now_ms = time.time() * 1000
    has_location = any(str(c.get(k) or "") for c in comments for k in _IP_KEYS)
    reasons: dict[str, int] = {}
    out: list[dict] = []
    for c in comments:
        text = str(c.get("content") or c.get("text") or "")
        name = str(c.get("nickname") or "")
        if include_kw and not any(x in text for x in include_kw):
            reasons["关键词未命中"] = reasons.get("关键词未命中", 0) + 1
            continue
        if exclude_kw and any(x in text for x in exclude_kw):
            reasons["关键词排除"] = reasons.get("关键词排除", 0) + 1
            continue
        if include_names and not any(fnmatch.fnmatchcase(name, x) for x in include_names):
            reasons["昵称未命中"] = reasons.get("昵称未命中", 0) + 1
            continue
        if exclude_names and any(fnmatch.fnmatchcase(name, x) for x in exclude_names):
            reasons["昵称排除"] = reasons.get("昵称排除", 0) + 1
            continue
        if window_min > 0:
            created = _int(c.get("create_time"))
            if created:
                if created < 1_000_000_000_000:
                    created *= 1000
                if now_ms - created > window_min * 60_000:
                    reasons["时间窗外"] = reasons.get("时间窗外", 0) + 1
                    continue
        if regions and has_location:
            loc = next((str(c.get(k) or "") for k in _IP_KEYS if c.get(k)), "")
            if loc:
                hit = _province_hit(loc, regions)
                if (mode == "include" and not hit) or (mode == "exclude" and hit):
                    reasons["IP属地不符"] = reasons.get("IP属地不符", 0) + 1
                    continue
        out.append(c)
    if per_video > 0:
        grouped: dict[str, int] = {}
        trimmed: list[dict] = []
        for c in out:
            aid = str(c.get("aweme_id") or "")
            count = grouped.get(aid, 0)
            if count >= per_video:
                reasons["单视频上限"] = reasons.get("单视频上限", 0) + 1
                continue
            grouped[aid] = count + 1
            trimmed.append(c)
        out = trimmed
    if reasons and log:
        log("评论区筛选：" + "，".join(f"{k} {n} 条" for k, n in reasons.items()))
    if regions and log and not has_location:
        log("评论 IP 属地筛选已配置，但本次产出无评论 IP 属地值，属地筛选无法生效", "warning")
    elif regions and log:
        log(f"评论 IP 属地筛选（省级，{('包含' if mode == 'include' else '排除')} {'、'.join(regions)}）")
    return out


def _map_comment_row(c: dict, video_by_id: dict[str, dict]) -> dict:
    """把 MediaCrawler 产出的评论行映射成 runners / collector 的字段契约。"""
    aid = str(c.get("aweme_id") or "")
    meta = video_by_id.get(aid, {})
    created = _int(c.get("create_time"))
    if created and created < 1_000_000_000_000:
        created *= 1000
    published = ""
    if created:
        try:
            published = datetime.fromtimestamp(created / 1000).strftime("%Y-%m-%d %H:%M")
        except (OverflowError, OSError, ValueError):
            published = ""
    # 抖音原生评论时间文案就是「时间 · 地区」；collector.ingest_comments 也按「·」拆出 leads.region
    region = str(c.get("ip_location") or "").strip()
    published_text = f"{published} · {region}" if (published and region) else (published or region)
    mapped = {
        "text": str(c.get("content") or c.get("text") or ""),
        "nickname": str(c.get("nickname") or ""),
        "videoUrl": meta.get("url", ""),
        "caption": meta.get("title", ""),
        "videoId": aid,
        "commentId": str(c.get("comment_id") or ""),
        "userId": str(c.get("user_id") or ""),
        "publishedText": published_text,
        "region": region,
        "createTimeMs": created,
    }
    works = c.get("user_works_count")
    if works is not None and str(works).strip() != "":
        try:
            mapped["worksCount"] = max(0, int(float(works)))
        except (TypeError, ValueError):
            pass
    return mapped


def _short_text(text: str, limit: int = 44) -> str:
    flat = " ".join(str(text or "").split())
    return flat if len(flat) <= limit else flat[: limit - 1] + "…"


class _LiveProgress:
    """采集过程实时日志与实时入库：采到哪条视频、采了多少评论、意向度，已采集条数实时增长。

    采集子进程把视频/评论逐条写进任务自己的输出目录（json 数组，每次刷新整个文件），
    这里每个轮询周期读一次：按任务筛选条件（视频过滤 + 评论区筛选，与结束时同一套
    函数）算出当前已合格的评论，新增的立刻交给 on_ready 入库，计数通过 on_counts
    实时反馈到运行统计，让实况大屏的「已采集」和日志同步增长，而不是整轮结束才出数。
    """

    def __init__(self, log: Callable[[str, str], None], cfg: dict | None = None,
                 on_ready: Callable[[list[dict]], None] | None = None,
                 on_counts: Callable[[int, int], None] | None = None,
                 on_videos: Callable[[list[dict]], None] | None = None,
                 video_filter: bool = True):
        self.log = log
        self.cfg = cfg or {}
        self.on_ready = on_ready
        self.on_counts = on_counts
        self.on_videos = on_videos
        # 指定视频/指定博主是用户明确点的目标：不做关键词那套「视频本地过滤」
        self.video_filter = video_filter
        self.videos: dict[str, dict] = {}
        self.video_order: list[str] = []
        self.comment_ids: set[str] = set()
        self.announced: set[str] = set()
        self.videos_with_comments: set[str] = set()
        self.ready_keys: set[str] = set()
        self.total = 0
        self.high = 0
        self.milestone = 0
        self.page_filter_logged = False

    @staticmethod
    def _comment_key(c: dict) -> str:
        return str(c.get("comment_id") or "") or "|".join(
            str(c.get(k) or "") for k in ("aweme_id", "content", "create_time", "user_id"))

    def poll(self, task_id: str) -> None:
        try:
            d = _outputs_dir(task_id)
            if not d.is_dir():
                return
            # 实况大屏页面筛选设置结果（page_filter.json，MediaCrawler 进搜索页点完筛选面板后写入）
            pf = d / "page_filter.json"
            if not self.page_filter_logged and pf.is_file():
                self.page_filter_logged = True
                try:
                    info = json.loads(pf.read_text(encoding="utf-8") or "{}")
                except Exception:
                    info = {}
                if isinstance(info, dict):
                    applied = [str(x) for x in (info.get("applied") or [])]
                    missing = [str(x) for x in (info.get("missing") or [])]
                    err = str(info.get("error") or "")
                    if applied and not missing and not err:
                        self.log(f"实况大屏页面已先设好筛选：{'、'.join(applied)}")
                    elif applied or missing:
                        self.log(f"实况大屏页面筛选：已设 {'、'.join(applied) or '无'}，未生效 {'、'.join(missing) or '无'}", "warning")
                    else:
                        self.log(f"实况大屏页面未能自动设置筛选：{err or '未知原因'}", "warning")
            video_rows: list[dict] = []
            comment_rows: list[dict] = []
            for path in sorted(d.glob("*.json*")):
                name = path.name.lower()
                if "comments" in name:
                    comment_rows.extend(_read_json_file(path))
                elif "contents" in name or "videos" in name or "awemes" in name:
                    video_rows.extend(_read_json_file(path))
            for v in video_rows:
                vid = str(v.get("aweme_id") or "")
                if vid and vid not in self.videos:
                    self.videos[vid] = {
                        "title": _short_text(v.get("title") or v.get("desc") or "", 34),
                        "author": str(v.get("nickname") or ""),
                    }
                    self.video_order.append(vid)
            for c in comment_rows:
                cid = str(c.get("comment_id") or "")
                if not cid:
                    cid = f"{c.get('aweme_id')}|{c.get('nickname')}|{c.get('content')}"
                if cid in self.comment_ids:
                    continue
                self.comment_ids.add(cid)
                text = _short_text(c.get("content") or c.get("text") or "", 44)
                if not text:
                    continue
                aid = str(c.get("aweme_id") or "")
                self._announce_video(aid)
                self.videos_with_comments.add(aid)
                self.total += 1
                score, level, category = 0, "C", ""
                try:
                    from app import collector

                    fields = collector.intent_fields(str(c.get("content") or c.get("text") or ""))
                    score = int(fields.get("score") or 0)
                    level = str(fields.get("intent_level") or "C")
                    category = str(fields.get("intent_category") or "")
                except Exception:  # noqa: BLE001 意向度算不出来不影响日志
                    pass
                if score >= 75:
                    self.high += 1
                nick = str(c.get("nickname") or "未知用户")
                detail = f"{score} 分 · {level} 级" + (f" · {category}" if category else "")
                self.log(f"评论 @{nick}（意向度 {detail}）：{text}", "success" if score >= 75 else "normal")
            if self.total >= self.milestone + 10:
                self.milestone = (self.total // 10) * 10
                self.log(f"采集进度：已采评论 {self.total} 条（高意向 {self.high} 条，"
                         f"覆盖视频 {len(self.videos_with_comments)} 条）")
            self._flush_ready(video_rows, comment_rows)
        except Exception:  # noqa: BLE001 进度日志失败绝不影响采集主流程
            pass

    def _flush_ready(self, video_rows: list[dict], comment_rows: list[dict]) -> None:
        """按任务筛选条件算当前已合格的评论，新增的立刻交给回调（入库 + 更新计数）。"""
        if self.cfg and not (self.on_ready or self.on_counts) and not self.on_videos:
            return
        if self.video_filter:
            videos = filter_videos(video_rows, self.cfg, None)
        else:
            videos = list(video_rows)
        if self.on_videos:
            try:
                self.on_videos(videos)
            except Exception:  # noqa: BLE001 记历史视频失败不影响采集
                pass
        allowed = {str(v.get("aweme_id") or "") for v in videos}
        video_by_id: dict[str, dict] = {}
        for v in videos:
            vid = str(v.get("aweme_id") or "")
            url = str(v.get("aweme_url") or (f"https://www.douyin.com/video/{vid}" if vid else ""))
            video_by_id[vid] = {"url": url, "title": str(v.get("title") or v.get("desc") or "")}
        dedup: dict[str, dict] = {}
        for c in comment_rows:
            if str(c.get("aweme_id") or "") not in allowed:
                continue
            dedup[self._comment_key(c)] = c
        ready = filter_comments(list(dedup.values()), self.cfg, None)
        new_keys: list[str] = []
        new_rows: list[dict] = []
        for c in ready:
            key = self._comment_key(c)
            if key in self.ready_keys:
                continue
            new_keys.append(key)
            new_rows.append(_map_comment_row(c, video_by_id))
        if new_rows and self.on_ready:
            self.on_ready(new_rows)
        self.ready_keys.update(new_keys)
        if self.on_counts:
            self.on_counts(len(videos), len(ready))

    def _announce_video(self, aid: str) -> None:
        if not aid or aid in self.announced:
            return
        self.announced.add(aid)
        meta = self.videos.get(aid) or {}
        total = len(self.video_order) or len(self.announced)
        idx = self.video_order.index(aid) + 1 if aid in self.video_order else len(self.announced)
        line = f"采集视频 {idx}/{total}：《{meta.get('title') or '（标题未回传）'}》"
        if meta.get("author"):
            line += f" @{meta['author']}"
        if self.total:
            line += f"（累计已采评论 {self.total} 条，高意向 {self.high} 条）"
        self.log(line)


def _run_mc(ctx, *, payload: dict, start_log: str, video_max: int, comment_limit: int,
            cfg: dict, log: Callable[[str, str], None],
            stop_check: Callable[[], bool] | None = None,
            on_live_ingest: Callable[[list[dict]], None] | None = None,
            on_live_counts: Callable[[int, int], None] | None = None,
            history_keyword: str = "", use_history_exclude: bool = True,
            record_history_rows: bool = True, filter_video_rows: bool = True) -> dict:
    """通用执行器：把一次 MediaCrawler（search / detail / creator）采集跑完并映射产出。

    - search（关键词）：按任务搜索筛选下发，历史视频去重库命中直接划过（use_history_exclude）。
    - detail（指定视频）/ creator（指定博主）：用户明确给的目标，不做「视频本地过滤」，
      也不拿历史库把目标划掉；评论区筛选照常生效。
    """
    if not ensure_service(log):
        return {"ok": False, "error": "采集服务未就绪"}

    cookie_str = live_cookie_string(ctx.db_path, ctx.account_id)
    login_type = "cookie" if cookie_str else "qrcode"
    if not cookie_str:
        log("当前账号未导出 CK，将使用扫码登录", "warning")

    # 多账号并行：每次运行用独立 task_id（run_id）→ MediaCrawler 起独立子进程 + 独立输出目录，
    # 互不争抢单进程、互不串数据；account_id + attach_cdp_url 让它直接驱动实况大屏里
    # 该账号的原生执行页（大屏与执行器共用同一账号页面，不另开窗口、不抓帧）。
    mc_task_id = str(getattr(ctx, "run_id", "") or f"{ctx.task_id}:{ctx.account_id}")
    attach_url = shell_cdp_url()
    if not attach_url:
        log("桌面壳联调端口不可用，采集将使用独立浏览器（实况大屏不显示采集画面）", "warning")
    keyword = history_keyword
    # 历史视频去重库（跨任务）：搜到的历史视频让采集子进程直接划过，不下载、不读评论、不写任何记录
    history = video_history.load(ctx.db_path) if (use_history_exclude or record_history_rows) else None
    excluded_ids = set(history.history_ids_for_crawler()) if (history is not None and use_history_exclude) else set()
    recorded_history: set[str] = set()

    def _history_rows(videos_now: list[dict]) -> list[dict]:
        out_rows: list[dict] = []
        for v in videos_now or []:
            if not isinstance(v, dict):
                continue
            vid = str(v.get("aweme_id") or "")
            url = str(v.get("aweme_url") or (f"https://www.douyin.com/video/{vid}" if vid else ""))
            if not url or url in recorded_history or vid in excluded_ids:
                continue
            recorded_history.add(url)
            published_at = ""
            try:
                ct = _int(v.get("create_time"))
                if ct > 1_000_000_000_000:
                    ct //= 1000
                if ct > 1_000_000_000:
                    from datetime import datetime as _dt, timezone as _tz
                    published_at = _dt.fromtimestamp(ct, tz=_tz.utc).isoformat()
            except Exception:  # noqa: BLE001
                published_at = ""
            out_rows.append({
                "url": url,
                "title": str(v.get("title") or v.get("desc") or ""),
                "author": str(v.get("nickname") or ""),
                "publishedAt": published_at,
                "keyword": keyword,
            })
        return out_rows

    def _record_history(videos_now: list[dict]) -> None:
        if not record_history_rows:
            return
        rows = _history_rows(videos_now)
        if rows:
            video_history.record_history(ctx.db_path, rows, account_id=str(ctx.account_id or ""),
                                         task_id=str(ctx.task_id or ""),
                                         run_id=str(getattr(ctx, "run_id", "") or ""),
                                         keyword=keyword)

    if excluded_ids:
        log(f"历史视频去重库：已载入 {len(excluded_ids)} 条历史视频，遇到会自动划过"
            "（不采集评论、不做任何操作）")

    payload = dict(payload)
    payload.update({
        "platform": "dy",
        "login_type": login_type,
        "task_id": mc_task_id,
        "account_id": str(ctx.account_id or ""),
        "save_option": "json",
        "headless": False,
    })
    if excluded_ids:
        payload["exclude_note_ids"] = ",".join(sorted(excluded_ids))
    if attach_url:
        payload["attach_cdp_url"] = attach_url
    if cookie_str:
        payload["cookies"] = cookie_str

    before = _snapshot_outputs(mc_task_id)
    log(start_log)
    try:
        _request("POST", "/api/crawler/start", payload, timeout=10)
    except Exception as exc:
        return {"ok": False, "error": f"采集启动失败：{exc}"}

    deadline = time.time() + 25 * 60
    progress = _LiveProgress(log, cfg=cfg, on_ready=on_live_ingest,
                             on_counts=on_live_counts,
                             on_videos=_record_history if record_history_rows else None,
                             video_filter=filter_video_rows)
    while True:
        if time.time() >= deadline:
            # 别浪费已经采到的数据：先停子进程，再按已落盘的部分结果继续过滤入库
            try:
                _request("POST", "/api/crawler/stop", {"task_id": mc_task_id}, timeout=5)
            except Exception:
                pass
            time.sleep(3)
            log("达到单次等待上限（25 分钟），先按已采集到的部分数据入库", "warning")
            break
        if stop_check and stop_check():
            try:
                _request("POST", "/api/crawler/stop", {"task_id": mc_task_id}, timeout=5)
            except Exception:
                pass
            # 停止前已经采到并落盘的评论再补一轮入库，别让「点了暂停」丢掉已采好的数据
            time.sleep(1.5)
            progress.poll(mc_task_id)
            return {"ok": False, "error": "已手动停止"}
        time.sleep(2)
        progress.poll(mc_task_id)
        try:
            st = _request("GET", "/api/crawler/status?task_id=" + quote(mc_task_id, safe=""), timeout=5)
        except Exception:
            continue
        if st.get("status") in ("idle", "error"):
            if st.get("error_message"):
                return {"ok": False, "error": str(st["error_message"])}
            break

    progress.poll(mc_task_id)
    raw_videos, raw_comments = _read_outputs(before, mc_task_id)
    videos = filter_videos(raw_videos, cfg, log) if filter_video_rows else list(raw_videos)
    if excluded_ids:
        kept_videos = [v for v in videos if str(v.get("aweme_id") or "") not in excluded_ids]
        if len(kept_videos) != len(videos):
            log(f"历史视频去重：再过滤掉 {len(videos) - len(kept_videos)} 条历史视频（不读评论、不做操作）")
        videos = kept_videos
        raw_videos = [v for v in raw_videos if str(v.get("aweme_id") or "") not in excluded_ids]
    _record_history(videos)
    # 评论只对通过视频筛选的作品生效，避免「一周内」筛掉的视频评论仍入库
    if raw_videos:
        allowed_ids = {str(v.get("aweme_id") or "") for v in videos}
        kept = [c for c in raw_comments if str(c.get("aweme_id") or "") in allowed_ids]
        if len(kept) != len(raw_comments):
            log(f"按视频筛选结果过滤评论：{len(raw_comments)} → {len(kept)} 条")
        raw_comments = kept
    # 同一天多次采集会把同一条评论反复追加到当日文件（旧行没有作品数/属地，新行带补抓字段）：
    # 按评论 ID 去重保留最后出现的（最新）一条，避免带字段的新行被 per-video 上限挡在外面
    if raw_comments:
        dedup: dict[str, dict] = {}
        for c in raw_comments:
            key = str(c.get("comment_id") or "") or "|".join(
                str(c.get(k) or "") for k in ("aweme_id", "content", "create_time", "user_id"))
            dedup[key] = c
        if len(dedup) != len(raw_comments):
            log(f"评论按 ID 去重：{len(raw_comments)} → {len(dedup)} 条")
        raw_comments = list(dedup.values())
    comments = filter_comments(raw_comments, cfg, log)
    log(f"采集回传：视频 {len(raw_videos)} 条（过滤后 {len(videos)} 条），"
        f"评论 {len(raw_comments)} 条（过滤后 {len(comments)} 条）")

    # 映射成 runners 的既有字段契约（url/author/title/videoId、text/nickname/videoUrl/...）
    video_by_id: dict[str, dict] = {}
    items: list[dict] = []
    for v in videos:
        vid = str(v.get("aweme_id") or "")
        url = str(v.get("aweme_url") or (f"https://www.douyin.com/video/{vid}" if vid else ""))
        title = str(v.get("title") or v.get("desc") or "")
        video_by_id[vid] = {"url": url, "title": title}
        items.append({
            "url": url,
            "author": str(v.get("nickname") or ""),
            "title": title,
            "videoId": vid,
            "authorId": "",
        })
    mapped_comments = [_map_comment_row(c, video_by_id) for c in comments]
    return {"ok": True, "items": items, "comments": mapped_comments,
            "raw_videos": len(raw_videos), "raw_comments": len(raw_comments)}


def run_keyword(ctx, keyword: str, video_max: int, comment_limit: int, cfg: dict,
                log: Callable[[str, str], None],
                stop_check: Callable[[], bool] | None = None,
                on_live_ingest: Callable[[list[dict]], None] | None = None,
                on_live_counts: Callable[[int, int], None] | None = None) -> dict:
    """通过 MediaCrawler 源码跑一次关键词搜索 + 评论采集，返回已过滤的视频与评论。"""
    # 搜索筛选：进搜索页/第一次请求就带上排序与发布时间，不再等采完整轮才在本地筛掉旧视频
    publish_map = {"1": 1, "2": 7, "3": 180}
    publish_time = publish_map.get(str(cfg.get("searchPublishTime") or "0").strip(), 0)
    # 界面 searchSort：0 综合排序、1 最新发布、2 最多点赞；抖音接口 sort_type：0 综合、2 最新、1 最多点赞
    sort_map = {"0": 0, "1": 2, "2": 1}
    sort_type = sort_map.get(str(cfg.get("searchSort") or "0").strip(), 0)
    sort_label = {0: "综合排序", 2: "最新发布", 1: "最多点赞"}.get(sort_type, "综合排序")
    publish_label = {1: "一天内", 7: "一周内", 180: "半年内"}.get(publish_time, "不限")
    cond = [f"排序 {sort_label}", f"发布时间 {publish_label}"]
    dur = str(cfg.get("searchDuration") or cfg.get("localVideoDuration") or "0").strip()
    if dur in ("1", "2", "3"):
        cond.append("视频时长 " + {"1": "1分钟以内", "2": "1-5分钟", "3": "5分钟以上"}[dur])
    for key, label in (("minVideoLike", "点赞"), ("minVideoComment", "评论"),
                       ("minVideoCollect", "收藏"), ("minVideoShare", "转发")):
        if _int(cfg.get(key)):
            cond.append(f"{label}≥{_int(cfg.get(key))}")
    scope_label = {1: "关注的人", 2: "最近看过", 3: "还未看过"}.get(_int(cfg.get("searchScope")))
    if scope_label:
        cond.append(f"搜索范围 {scope_label}")
    if _int(cfg.get("maxCommentsPerVideo")):
        cond.append(f"每条视频评论最多 {_int(cfg.get('maxCommentsPerVideo'))} 条")
    log("开始筛选：" + " · ".join(cond) + "（进入搜索即生效，采到符合条件的新线索实时入库）")

    max_notes = min(max(video_max, 1), 60)
    limit_text = "滚到底" if comment_limit >= 10000 else f"{comment_limit} 条"
    payload = {
        "crawler_type": "search",
        "keywords": keyword,
        "start_page": 1,
        "enable_comments": True,
        "enable_sub_comments": cfg.get("expandSubComments") is True,
        "max_notes_count": max_notes,
        "max_comments_count": comment_limit,
        "sort_type": sort_type,
        "publish_time": publish_time,
        "video_duration": _int(cfg.get("searchDuration")),
        "search_scope": _int(cfg.get("searchScope")),
    }
    start_log = (f"下发搜索：关键词「{keyword}」，最多 {max_notes} 条视频，"
                 f"每条视频评论最多 {limit_text}"
                 f"{'（含二级评论）' if payload['enable_sub_comments'] else ''}")
    return _run_mc(ctx, payload=payload, start_log=start_log, video_max=video_max,
                   comment_limit=comment_limit, cfg=cfg, log=log, stop_check=stop_check,
                   on_live_ingest=on_live_ingest, on_live_counts=on_live_counts,
                   history_keyword=keyword)


def run_detail(ctx, urls: list[str], comment_limit: int, cfg: dict,
               log: Callable[[str, str], None],
               stop_check: Callable[[], bool] | None = None,
               on_live_ingest: Callable[[list[dict]], None] | None = None,
               on_live_counts: Callable[[int, int], None] | None = None) -> dict:
    """指定视频：MediaCrawler detail 模式按视频链接/ID 取详情 + 评论。

    用户明确指定了要看哪几条视频：不做「视频本地过滤」，也不拿历史视频库把目标划掉；
    评论区筛选照常生效；产出同时记进历史视频库。
    """
    cleaned = [str(u).strip() for u in (urls or []) if str(u).strip()]
    if not cleaned:
        return {"ok": False, "error": "没有可读取的指定视频链接"}
    max_notes = min(max(len(cleaned), 1), 200)
    limit_text = "滚到底" if comment_limit >= 10000 else f"{comment_limit} 条"
    payload = {
        "crawler_type": "detail",
        "specified_ids": ",".join(cleaned),
        "start_page": 1,
        "enable_comments": True,
        "enable_sub_comments": cfg.get("expandSubComments") is True,
        "max_notes_count": max_notes,
        "max_comments_count": comment_limit,
    }
    start_log = (f"下发指定视频采集：{len(cleaned)} 条视频，每条视频评论最多 {limit_text}"
                 f"{'（含二级评论）' if payload['enable_sub_comments'] else ''}")
    return _run_mc(ctx, payload=payload, start_log=start_log, video_max=max_notes,
                   comment_limit=comment_limit, cfg=cfg, log=log, stop_check=stop_check,
                   on_live_ingest=on_live_ingest, on_live_counts=on_live_counts,
                   history_keyword="", use_history_exclude=False,
                   filter_video_rows=False)


def run_creator(ctx, author_urls: list[str], video_max: int, comment_limit: int, cfg: dict,
                log: Callable[[str, str], None],
                stop_check: Callable[[], bool] | None = None,
                on_live_ingest: Callable[[list[dict]], None] | None = None,
                on_live_counts: Callable[[int, int], None] | None = None,
                exclude_pinned: bool = True) -> dict:
    """指定博主：MediaCrawler creator 模式取主页最近 N 条作品 + 评论。"""
    cleaned = [str(u).strip() for u in (author_urls or []) if str(u).strip()]
    if not cleaned:
        return {"ok": False, "error": "没有可读取的博主主页链接"}
    max_notes = min(max(int(video_max or 1), 1), 200)
    limit_text = "滚到底" if comment_limit >= 10000 else f"{comment_limit} 条"
    payload = {
        "crawler_type": "creator",
        "creator_ids": ",".join(cleaned),
        "start_page": 1,
        "enable_comments": True,
        "enable_sub_comments": cfg.get("expandSubComments") is True,
        "max_notes_count": max_notes,
        "max_comments_count": comment_limit,
        "exclude_pinned": bool(exclude_pinned),
    }
    start_log = (f"下发博主作品采集：{len(cleaned)} 个博主，最多 {max_notes} 条作品，"
                 f"每条视频评论最多 {limit_text}"
                 f"{'（含二级评论）' if payload['enable_sub_comments'] else ''}"
                 f"{'，排除置顶' if exclude_pinned else ''}")
    return _run_mc(ctx, payload=payload, start_log=start_log, video_max=max_notes,
                   comment_limit=comment_limit, cfg=cfg, log=log, stop_check=stop_check,
                   on_live_ingest=on_live_ingest, on_live_counts=on_live_counts,
                   history_keyword="", use_history_exclude=False,
                   filter_video_rows=False)
