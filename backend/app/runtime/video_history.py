"""历史视频去重库：跨任务共享的「已看过视频」名单（线索库 → 历史视频）。

口径与页面展示（ipc_bridge._processed_videos）一致，两个来源：
- leads 表：采集入库过的视频（source_url / video_url / video_id）；
- live_action_results：action='search-video' 的视频访问证据（评论获客浏览过的、
  线索采集分析过的都会写一条，带标题 / 作者 / 发布时间）。

用户在「历史视频」里移除的记录写在 collected_hidden(kind='history')：这些视频
不再算历史，下次采集 / 浏览可以重新采到，也可以重新回到历史库。

任务侧约定（用户口径）：每次遇到历史视频自动刷过，不进行任何操作 ——
- 线索采集（MediaCrawler）：下发 exclude_note_ids，采集子进程在搜索结果里
  直接跳过这些视频：不下载作品、不读评论、不写任何记录；
- 评论获客（leadgen_stream / leadgen_plan）：搜索候选 / 信息流遇到就直接划过，
  不停留、不读评论、不点赞不评论不关注不私信。
"""
from __future__ import annotations

import re
import sqlite3
from typing import Any, Iterable

_VIDEO_ID_RE = re.compile(r"douyin\.com/(?:video|note)/(\d{6,})")
_DIGITS_RE = re.compile(r"^\d{15,}$")


def video_id_of(url: Any) -> str:
    """从视频 / 图文链接里取作品 id；取不到返回空串。"""
    text = str(url or "").strip()
    if not text:
        return ""
    if _DIGITS_RE.match(text):
        return text
    match = _VIDEO_ID_RE.search(text)
    return match.group(1) if match else ""


def url_of_video_id(video_id: Any) -> str:
    vid = str(video_id or "").strip()
    return f"https://www.douyin.com/video/{vid}" if _DIGITS_RE.match(vid) else ""


def hidden_values(db_path) -> set[str]:
    """历史视频里被用户移除的名单（URL / video_id / 标题 三种形态都可能）。"""
    try:
        with sqlite3.connect(str(db_path), timeout=10) as con:
            exists = con.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='collected_hidden'"
            ).fetchone()
            if not exists:
                return set()
            return {str(row[0] or "").strip()
                    for row in con.execute("SELECT key FROM collected_hidden WHERE kind='history'")}
    except sqlite3.Error:
        return set()


class History:
    """任务运行期持有的历史视频查找表（ids + urls，减去用户移除项）。"""

    def __init__(self, ids: set[str], urls: set[str], hidden: set[str]):
        self.ids = ids
        self.urls = urls
        self.hidden = hidden

    def has(self, url: Any = "", video_id: Any = "") -> bool:
        text = str(url or "").strip()
        vid = str(video_id or "").strip() or video_id_of(text)
        if not text and vid:
            text = url_of_video_id(vid)
        if text and text in self.hidden:
            return False
        if vid and vid in self.hidden:
            return False
        if text and text in self.urls:
            return True
        return bool(vid and vid in self.ids)

    def history_ids_for_crawler(self) -> list[str]:
        """给 MediaCrawler 的 exclude_note_ids：只挑纯数字 aweme_id。"""
        return sorted(vid for vid in self.ids if _DIGITS_RE.match(vid))

    def __len__(self) -> int:
        return len(self.ids | self.urls)


def load(db_path) -> History:
    """读取当前历史视频库（~2000 条量级，几十毫秒）。"""
    hidden = hidden_values(db_path)
    ids: set[str] = set()
    urls: set[str] = set()
    try:
        con = sqlite3.connect(str(db_path), timeout=15)
    except sqlite3.Error:
        return History(ids, urls, hidden)
    try:
        con.row_factory = sqlite3.Row
        tables = {str(r[0]) for r in con.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
        if "leads" in tables:
            try:
                for row in con.execute("SELECT source_url, video, video_id FROM leads"):
                    for value in (row["source_url"], row["video"], row["video_id"]):
                        text = str(value or "").strip()
                        if not text:
                            continue
                        vid = video_id_of(text)
                        if vid:
                            ids.add(vid)
                        if text.startswith("http"):
                            urls.add(text)
            except sqlite3.Error:
                pass
        if "live_action_results" in tables:
            try:
                for row in con.execute(
                        "SELECT url FROM live_action_results WHERE action='search-video' "
                        "AND url LIKE 'https://www.douyin.com/%'"):
                    text = str(row["url"] or "").strip()
                    vid = video_id_of(text)
                    if vid:
                        ids.add(vid)
                        urls.add(text)
            except sqlite3.Error:
                pass
    finally:
        con.close()
    for value in hidden:
        urls.discard(value)
        if value:
            ids.discard(value)
            vid = video_id_of(value)
            if vid:
                ids.discard(vid)
    return History(ids, urls, hidden)


def record_history(db_path, videos: Iterable[dict], *, account_id: str = "",
                   task_id: str = "", run_id: str = "", keyword: str = "") -> int:
    """把本次实际分析过的视频写入历史视频库（search-video 证据，带标题/作者/发布时间）。

    已是历史的（同 URL 已有 search-video 记录）不重复写；用户移除的不再写回。
    返回真正新增的条数。
    """
    hidden = hidden_values(db_path)
    rows: list[dict] = []
    seen_urls: set[str] = set()
    for item in videos or []:
        if not isinstance(item, dict):
            continue
        url = str(item.get("url") or item.get("videoUrl") or "").strip()
        if not url.startswith("https://www.douyin.com/"):
            vid = video_id_of(item.get("videoId") or "")
            url = url_of_video_id(vid)
        if not url or url in seen_urls:
            continue
        title = str(item.get("title") or "").strip()[:300]
        if url in hidden or (title and title in hidden):
            continue
        seen_urls.add(url)
        rows.append({
            "url": url,
            "title": title,
            "keyword": str(keyword or item.get("keyword") or ""),
            "author": str(item.get("author") or "").strip()[:120],
            "published_at": str(item.get("publishedAt") or "").strip()[:120],
            "published_text": str(item.get("publishedText") or "").strip()[:120],
        })
    if not rows:
        return 0
    try:
        with sqlite3.connect(str(db_path), timeout=15) as con:
            exists = con.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='live_action_results'"
            ).fetchone()
            if exists:
                ph = ",".join("?" * len(rows))
                known = {str(r[0]) for r in con.execute(
                    "SELECT DISTINCT url FROM live_action_results WHERE action='search-video' "
                    f"AND url IN ({ph})", tuple(r["url"] for r in rows))}
            else:
                known = set()
    except sqlite3.Error:
        known = set()
    fresh = [row for row in rows if row["url"] not in known]
    if not fresh:
        return 0
    from app.execution.live_leadgen import evidence

    for row in fresh:
        evidence(db_path, task_id, action="search-video", keyword=row["keyword"],
                 title=row["title"], url=row["url"], status="candidate",
                 account_id=account_id, run_id=run_id, author=row["author"],
                 published_at=row["published_at"], published_text=row["published_text"])
    return len(fresh)
