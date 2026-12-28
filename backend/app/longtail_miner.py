"""抖音长尾词采集（知识库 · 采集长尾词）。

把 douyin-longtail-keywords 技能（Node + Playwright 真实浏览器，逐个探针敲抖音
搜索框、拦截公开的搜索联想接口）接进系统：
- start_mine()  在后台线程拉起采集进程，立即返回 jobId；进度通过 status() 轮询；
- 采集完成后，把去重后的长尾词自动写入知识库对应行业的 keywords
  （DATA_DIR/knowledge_base.json，走 playbook_library.save_knowledge_base 原子落盘）；
- 每个词在 _raw 里带来源元信息（触发词 / 命中次数 / 最高推荐排名 / 热度分），
  前端据此还原「按触发词分组的报告版式」并生成长尾词热点推荐。

只采集抖音搜索框公开返回的联想词，不触碰用户主页 / 私信 / 评论等非公开数据；
默认 2 秒一个探针，限流由技能自身的间隔控制。
"""
from __future__ import annotations

import atexit
import json
import os
import queue
import re
import shutil
import signal
import sqlite3
import subprocess
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any

from app import paths

_SKILL_DIR = Path(__file__).resolve().parent / "longtail_skill"
_SCRIPT = _SKILL_DIR / "scripts" / "miner.mjs"
_NODE_MODULES = _SKILL_DIR / "node_modules"

_PROBE_TOTAL = 51
_DEFAULT_DELAY = 2000
_MIN_DELAY = 500
_MAX_LOG = 40
_KEEP_JOBS = 30
# 采集引擎连续多少秒没有任何输出就判定卡死（启动时等搜索框最多 60 秒，留足余量）
_STALL_SECONDS = 120

# 采集引擎「来源」标记：前端按这个值识别抖音长尾词，并读取 _raw 里的元信息。
SOURCE_LABEL = "抖音长尾词"
DEFAULT_PLACE = "标题 / 口播前 3 秒 / 评论区置顶"

_jobs: dict[str, dict] = {}
_job_order: list[str] = []
_active: dict[str, str] = {}
_procs: set[subprocess.Popen] = set()
_threads: dict[str, threading.Thread] = {}
_loaded = False
_lock = threading.RLock()
_kb_lock = threading.Lock()

_RE_PROBE = re.compile(r"探测\s*\((\d+)/(\d+)\)")
_RE_TOTAL = re.compile(r"将执行\s*(\d+)\s*次搜索探测")
_RE_DBCOUNT = re.compile(r"总量为:\s*(\d+)\s*个")
_RE_WROTE_XLSX = re.compile(r"专属 Excel 导出成功")


# --------------------------------------------------------------------------
# 环境探测
# --------------------------------------------------------------------------
def work_dir() -> Path:
    """采集工作目录（SQLite 词库 + 浏览器持久化 Profile）。"""
    override = os.environ.get("LONGTAIL_WORK_DIR", "").strip()
    base = Path(override) if override else Path(paths.DATA_DIR) / "longtail"
    base.mkdir(parents=True, exist_ok=True)
    return base


def _find_node() -> str | None:
    """定位 Node.js：环境变量 → PATH → 常见安装目录 → WorkBuddy 自带运行时。"""
    candidates: list[str] = []
    env = os.environ.get("LONGTAIL_NODE", "").strip()
    if env:
        candidates.append(env)
    which = shutil.which("node")
    if which:
        candidates.append(which)
    candidates += [
        r"C:\Program Files\nodejs\node.exe",
        r"C:\Program Files (x86)\nodejs\node.exe",
        os.path.expandvars(r"%LOCALAPPDATA%\Programs\nodejs\node.exe"),
        "/usr/local/bin/node",
        "/usr/bin/node",
    ]
    wb = Path.home() / ".workbuddy" / "binaries" / "node" / "versions"
    try:
        if wb.is_dir():
            candidates += [str(p) for p in sorted(wb.glob("*/node.exe"), reverse=True)]
    except OSError:
        pass
    for c in candidates:
        try:
            if c and Path(c).is_file():
                return c
        except OSError:
            continue
    return None


def _env_ok() -> tuple[bool, str]:
    if not _SCRIPT.is_file():
        return False, "采集引擎脚本缺失（longtail_skill/scripts/miner.mjs）"
    if not (_NODE_MODULES / "playwright" / "package.json").is_file():
        return False, "采集引擎依赖缺失（longtail_skill/node_modules/playwright）"
    if not _find_node():
        return False, "未检测到 Node.js 20+，请先安装 Node.js 后再使用长尾词采集"
    return True, ""


# --------------------------------------------------------------------------
# 探针顺序 / 词条加工
# --------------------------------------------------------------------------
def _probe_order(core: str) -> list[str]:
    """与技能脚本一致的 51 个探针顺序，用于「主触发词」并列时的稳定排序。"""
    out = [core]
    out += [f"{core} {chr(i)}" for i in range(97, 123)]
    out += [f"{core} {i}" for i in range(10)]
    for suf in ("怎么", "推荐", "哪个好", "测评", "排行榜", "多少钱", "区别"):
        out.append(f"{core}{suf}")
        out.append(f"{core} {suf}")
    return out


def _is_probe_echo(word: str, core: str) -> bool:
    """探针回声：输入「核心词 a」时联想框原样回显的「核心词a」「核心词1」之类。

    只过滤「核心词 + 单个字母/数字」这种确定无意义的回声，宁可少过滤也不误删
    真实长尾词（如 创业2026 / 创业50ETF / 创业vlog 都保留）。
    """
    if not word.startswith(core):
        return False
    tail = word[len(core):]
    return bool(re.fullmatch(r"\s*[A-Za-z0-9]\s*", tail))


_TYPE_RULES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("方法搜索词", ("怎么", "如何", "方法", "教程", "入门", "步骤", "流程", "攻略", "零基础", "怎么做")),
    ("比较决策词", ("推荐", "哪个好", "哪个", "排行榜", "排名", "排行", "测评", "对比", "区别", "榜")),
    ("价格成本词", ("多少钱", "价格", "费用", "成本", "投资", "启动资金", "预算", "贵不贵", "交学费")),
    ("内容创作词", ("视频", "博主", "文案", "口播", "直播", "账号", "起号", "流量", "vlog", "VLOG", "短视频", "IP")),
    ("赚钱诉求词", ("赚钱", "挣钱", "收入", "收益", "月入", "利润", "变现", "盈利", "赚")),
    ("避坑警惕词", ("失败", "风险", "骗局", "避坑", "踩坑", "翻车", "负债", "难", "靠谱吗", "亏")),
    ("项目方向词", ("项目", "开店", "加盟", "生意", "行业", "产品", "代理", "做什么")),
    ("人群场景词", ("00后", "90后", "宝妈", "女性", "大学生", "学生", "年轻人", "农村", "县城", "中年", "副业", "兼职", "退伍", "残疾人")),
)


def classify_type(word: str, core: str = "") -> str:
    """按词面归类。

    核心词本身已经包含的判据不作为分类依据：例如核心词「兼职粉」自带「兼职」，
    若不排除，几乎所有含核心词的联想词都会被归进「人群场景词」。
    """
    for name, keys in _TYPE_RULES:
        for k in keys:
            if core and k in core:
                continue
            if k in word:
                return name
    return "场景需求词"


def level_of(score: int) -> str:
    if score >= 30:
        return "L1 高意向"
    if score >= 18:
        return "L2 决策期"
    return "L3 培育期"


def _hot_score(hits: int, best_rank: int) -> int:
    """热度原始分：命中探针数 × 12 + 推荐位加权（第 1 位 +20，每降一位 -2）。"""
    return hits * 12 + max(0, 11 - best_rank) * 2


# --------------------------------------------------------------------------
# 读取技能产出（SQLite 词库）并聚合
# --------------------------------------------------------------------------
def _collect_words(out_dir: Path, core: str) -> dict[str, Any]:
    db_path = out_dir / "keywords.db"
    if not db_path.is_file():
        raise RuntimeError("采集引擎未生成词库文件，本次未捕获到联想词")
    con = sqlite3.connect(str(db_path))
    try:
        rows = con.execute(
            "SELECT suggestion, source_query, MIN(rank) AS r FROM keyword_suggestions "
            "WHERE root_keyword = ? GROUP BY suggestion, source_query",
            (core,),
        ).fetchall()
    finally:
        con.close()

    order = {q: i for i, q in enumerate(_probe_order(core))}
    agg: dict[str, dict[str, Any]] = {}
    sources: set[str] = set()
    for suggestion, source_query, rank in rows:
        w = str(suggestion or "").strip()
        src = str(source_query or "").strip()
        if not w:
            continue
        r = int(rank or 99)
        sources.add(src)
        o = agg.setdefault(w, {"w": w, "hits": 0, "best": 99, "src": src, "srcOrder": 10 ** 6})
        o["hits"] += 1
        # 主触发词：推荐位最靠前的那次；并列时按探针顺序取靠前的
        key = (r, order.get(src, 10 ** 6))
        if key < (o["best"], o["srcOrder"]):
            o["best"] = r
            o["src"] = src
            o["srcOrder"] = order.get(src, 10 ** 6)

    raw_words = list(agg.values())
    kept = [o for o in raw_words if not _is_probe_echo(o["w"], core)]
    filtered = len(raw_words) - len(kept)
    max_raw = max((_hot_score(o["hits"], o["best"]) for o in kept), default=0) or 1
    words: list[dict[str, Any]] = []
    for o in kept:
        raw = _hot_score(o["hits"], o["best"])
        score = max(1, min(100, round(raw * 100 / max_raw)))
        words.append({
            "w": o["w"],
            "hits": o["hits"],
            "best": o["best"],
            "src": o["src"],
            "score": score,
            "type": classify_type(o["w"], core),
            "level": level_of(score),
        })
    words.sort(key=lambda x: (-x["score"], -x["hits"], x["best"], x["w"]))
    return {
        "rows": len(rows),
        "uniqueRaw": len(raw_words),
        "filtered": filtered,
        "probesHit": len(sources),
        "words": words,
    }


# --------------------------------------------------------------------------
# 写入知识库（自动存进对应行业的「关键词」）
# --------------------------------------------------------------------------
def _merge_into_kb(industry: str, core: str, collected: dict[str, Any], mined_at: str) -> dict[str, Any]:
    from app import playbook_library as pl

    with pl.KB_LOCK:
        db = pl.knowledge_base_payload()["db"]
        ind = next((x for x in db.get("industries") or [] if x.get("name") == industry), None)
        if ind is None:
            raise RuntimeError(f"知识库里找不到行业「{industry}」")
        keywords = ind.setdefault("keywords", [])
        existing = {pl._txt(k.get("text")): k for k in keywords if isinstance(k, dict)}
        added = updated = 0
        for item in collected["words"]:
            w = item["w"]
            meta = {
                "来源": SOURCE_LABEL,
                "核心词": core,
                "触发词": item["src"],
                "命中次数": item["hits"],
                "最高推荐排名": item["best"],
                "热度分": item["score"],
                "挖掘时间": mined_at,
            }
            hit = existing.get(w)
            if hit is not None:
                raw = dict(hit.get("_raw") or {})
                raw.update(meta)
                hit["_raw"] = raw
                # 用户手动改过的类型 / 意向 / 布局位置保留，只补空字段
                if not pl._txt(hit.get("type")):
                    hit["type"] = item["type"]
                if not pl._txt(hit.get("level")):
                    hit["level"] = item["level"]
                if not pl._txt(hit.get("place")):
                    hit["place"] = DEFAULT_PLACE
                updated += 1
            else:
                nk = {
                    "text": w,
                    "type": item["type"],
                    "level": item["level"],
                    "place": DEFAULT_PLACE,
                    "_raw": meta,
                }
                keywords.append(nk)
                existing[w] = nk
                added += 1
        if not added and not updated:
            raise RuntimeError("本次采集没有可写入的长尾词")
        pl.save_knowledge_base(db)
    return {
        "added": added,
        "updated": updated,
        "keywords": len(keywords),
        "unique": len(collected["words"]),
        "filtered": collected["filtered"],
        "rows": collected["rows"],
        "probesHit": collected["probesHit"],
    }


# --------------------------------------------------------------------------
# 任务
# --------------------------------------------------------------------------
def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _job_view(job: dict[str, Any]) -> dict[str, Any]:
    out = {k: v for k, v in job.items() if not k.startswith("_") and k not in ("startedTs", "proc", "pid")}
    out["elapsed"] = int(time.time() - job.get("startedTs", time.time()))
    return out


# --------------------------------------------------------------------------
# 任务状态持久化 / 进程树清理（后端重启或异常退出后仍能识别中断并保留已找到的词）
# --------------------------------------------------------------------------
def _jobs_file() -> Path:
    return work_dir() / "jobs.json"


def _stall_seconds() -> int:
    raw = os.environ.get("LONGTAIL_STALL_SECONDS", "").strip()
    if raw:
        try:
            return max(2, int(float(raw)))
        except ValueError:
            pass
    return _STALL_SECONDS


def _persist() -> None:
    with _lock:
        data: dict[str, Any] = {"order": list(_job_order), "active": dict(_active), "jobs": {}}
        for jid, j in _jobs.items():
            data["jobs"][jid] = {k: v for k, v in j.items() if k not in ("proc", "logs", "_collected", "_stopReq")}
    try:
        p = _jobs_file()
        tmp = p.with_name(p.name + ".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, default=str), encoding="utf-8")
        os.replace(tmp, p)
    except OSError:
        pass


def _kill_pid_tree(pid: int) -> None:
    try:
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                capture_output=True, timeout=10, creationflags=0x08000000,
            )
        else:
            os.kill(pid, signal.SIGKILL)
    except Exception:  # noqa: BLE001 - 进程可能已退出
        pass


def _is_node_pid(pid: int) -> bool:
    if os.name != "nt":
        return True
    try:
        r = subprocess.run(
            ["tasklist", "/FI", f"PID eq {pid}", "/NH", "/FO", "CSV"],
            capture_output=True, text=True, timeout=8, creationflags=0x08000000,
        )
        return "node.exe" in (r.stdout or "").lower()
    except Exception:  # noqa: BLE001
        return False


def _kill_if_node(pid: int) -> None:
    if _is_node_pid(pid):
        _kill_pid_tree(pid)


def _refresh_partial(job: dict[str, Any]) -> dict[str, Any]:
    """从采集词库统计该核心词已抓到的联想词，作为「停止 / 中断后是否存入知识库」的候选。"""
    kw = str(job.get("keyword") or "").strip()
    info: dict[str, Any] = {"available": False, "words": 0, "probesHit": 0, "rows": 0}
    if kw:
        try:
            collected = _collect_words(work_dir(), kw)
        except Exception:  # noqa: BLE001 - 词库文件还没生成 / 无数据
            collected = None
        if collected and collected.get("words"):
            job["_collected"] = collected
            info = {
                "available": True,
                "words": len(collected["words"]),
                "probesHit": int(collected.get("probesHit") or 0),
                "rows": int(collected.get("rows") or 0),
            }
    if not info["available"]:
        job.pop("_collected", None)
    job["partial"] = info
    return info


def _locate_locked(job_id: str | None = None, industry: str | None = None) -> dict[str, Any] | None:
    if job_id and job_id in _jobs:
        return _jobs[job_id]
    if industry:
        jid = _active.get(industry)
        if jid and jid in _jobs:
            return _jobs[jid]
        for jid in reversed(_job_order):
            j = _jobs.get(jid)
            if j and j.get("industry") == industry:
                return j
    return None


def _ensure_loaded() -> None:
    """首次访问时载入 jobs.json；上次进程退出时还在 running 的任务按「中断」收尾。"""
    global _loaded
    with _lock:
        if _loaded:
            return
        _loaded = True
    p = _jobs_file()
    if not p.is_file():
        return
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    with _lock:
        for jid in data.get("order") or []:
            j = (data.get("jobs") or {}).get(jid)
            if isinstance(j, dict) and jid not in _jobs:
                _jobs[jid] = j
                _job_order.append(jid)
        _active.update({k: v for k, v in (data.get("active") or {}).items() if v in _jobs})
        changed = False
        for jid in list(_jobs):
            j = _jobs[jid]
            if j.get("status") == "running":
                pid = j.get("pid")
                if pid:
                    _kill_if_node(int(pid))
                _refresh_partial(j)
                j.update(
                    status="interrupted", phase="interrupted",
                    error="后台服务已重启，本次采集中断", finishedAt=_now_iso(),
                )
                j.pop("pid", None)
                changed = True
        for ind, jid in list(_active.items()):
            if _jobs.get(jid, {}).get("status") != "running":
                _active.pop(ind, None)
        if changed:
            _persist()


def _log(job: dict[str, Any], line: str) -> None:
    line = line.strip()
    if not line:
        return
    with _lock:
        logs = job.setdefault("logs", [])
        logs.append(line[:300])
        if len(logs) > _MAX_LOG:
            del logs[: len(logs) - _MAX_LOG]


def _trim_jobs() -> None:
    while len(_job_order) > _KEEP_JOBS:
        old = _job_order.pop(0)
        if _jobs.get(old, {}).get("status") != "running":
            _jobs.pop(old, None)


def status(industry: str | None = None, job_id: str | None = None) -> dict[str, Any] | None:
    _ensure_loaded()
    with _lock:
        job = _locate_locked(job_id=job_id, industry=industry)
        if job is None:
            return None
        if job.get("status") == "running" and job.get("id") not in _threads:
            # 记录还是 running 但采集线程已经不在了（异常退出 / 文件残留）→ 按中断收尾，保留已找到的词
            _refresh_partial(job)
            job.update(
                status="interrupted", phase="interrupted",
                error="采集线程已退出，本次采集中断", finishedAt=_now_iso(),
            )
            job.pop("proc", None)
            job.pop("pid", None)
            if _active.get(job.get("industry")) == job.get("id"):
                _active.pop(job.get("industry"), None)
            _persist()
        return _job_view(job)


def start_mine(industry: str, keyword: str | None = None, delay: int | None = None) -> dict[str, Any]:
    _ensure_loaded()
    industry = str(industry or "").strip()
    if not industry:
        raise ValueError("缺少行业名称")
    kw = str(keyword or industry).strip()
    if not kw:
        kw = industry
    if len(kw) > 24:
        raise ValueError("核心词太长（最多 24 个字），请写一个更短的大词")
    if re.search(r"[\r\n\t]", kw):
        raise ValueError("核心词不能包含换行")
    ok, why = _env_ok()
    if not ok:
        raise RuntimeError(why)
    try:
        delay_ms = int(delay if delay is not None else _DEFAULT_DELAY)
    except (TypeError, ValueError):
        delay_ms = _DEFAULT_DELAY
    delay_ms = max(_MIN_DELAY, min(delay_ms, 10000))

    with _lock:
        cur_id = _active.get(industry)
        if cur_id and _jobs.get(cur_id, {}).get("status") == "running":
            return _job_view(_jobs[cur_id])
        job_id = f"lt_{int(time.time() * 1000)}_{len(_jobs) + 1}"
        job: dict[str, Any] = {
            "id": job_id,
            "industry": industry,
            "keyword": kw,
            "status": "running",
            "startedAt": _now_iso(),
            "startedTs": time.time(),
            "total": _PROBE_TOTAL,
            "done": 0,
            "captured": 0,
            "phase": "starting",
            "logs": [],
            "result": None,
            "error": "",
            "partial": {"available": False, "words": 0, "probesHit": 0, "rows": 0},
        }
        _jobs[job_id] = job
        _job_order.append(job_id)
        _active[industry] = job_id
        _trim_jobs()
        t = threading.Thread(target=_run_job, args=(job_id, delay_ms), daemon=True, name="longtail-miner")
        _threads[job_id] = t
    _persist()
    t.start()
    return _job_view(job)


def stop_mine(industry: str | None = None, job_id: str | None = None, grace: float = 8.0) -> dict[str, Any] | None:
    """停止运行中的采集：结束采集引擎进程树，保留已抓到的联想词等待用户确认是否存入知识库。"""
    _ensure_loaded()
    with _lock:
        job = _locate_locked(job_id=job_id, industry=industry)
        if job is None:
            return None
        if job.get("status") != "running":
            return _job_view(job)
        job["_stopReq"] = True
        proc = job.get("proc")
        pid = job.get("pid") or (proc.pid if proc is not None else None)
        jid = job.get("id")
        t = _threads.get(jid)
    if pid:
        _kill_pid_tree(int(pid))
    if proc is not None:
        try:
            if proc.poll() is None:
                proc.kill()
        except OSError:
            pass
    if t is not None:
        t.join(timeout=grace)
    with _lock:
        if job.get("status") == "running":
            job.pop("proc", None)
            job.pop("pid", None)
            _refresh_partial(job)
            job.update(status="stopped", phase="stopped", stoppedAt=_now_iso(), finishedAt=_now_iso())
            _log(job, f"已停止采集，已找到 {job['partial']['words']} 个长尾词，等待确认是否存入知识库")
            if _active.get(job.get("industry")) == jid:
                _active.pop(job.get("industry"), None)
            _persist()
        return _job_view(job)


def save_partial(job_id: str | None = None, industry: str | None = None) -> dict[str, Any] | None:
    """把已停止 / 中断 / 失败任务已找到的长尾词写入知识库。"""
    _ensure_loaded()
    industry = str(industry or "").strip() or None
    job_id = str(job_id or "").strip() or None
    with _lock:
        job = _locate_locked(job_id=job_id, industry=industry)
        if job is None:
            raise RuntimeError("找不到对应的采集任务")
        if job.get("status") not in ("stopped", "interrupted", "error"):
            raise RuntimeError("当前任务状态不支持保存长尾词")
        collected = job.get("_collected")
        kw = str(job.get("keyword") or "")
        ind = str(job.get("industry") or "")
        jid = job.get("id")
    if not collected or not collected.get("words"):
        try:
            collected = _collect_words(work_dir(), kw)
        except Exception:  # noqa: BLE001
            collected = None
    if not collected or not collected.get("words"):
        raise RuntimeError("没有可保存的长尾词")
    result = _merge_into_kb(ind, kw, collected, _now_iso())
    with _lock:
        j = _jobs.get(jid) or job
        j["status"] = "done"
        j["phase"] = "done"
        j["result"] = result
        j["error"] = ""
        j["finishedAt"] = _now_iso()
        j["partial"] = {"available": False, "words": 0, "probesHit": 0, "rows": 0}
        j.pop("_collected", None)
        _log(j, f"已把停止前找到的长尾词写入知识库「{ind}」：新增 {result['added']} 个，更新 {result['updated']} 个")
        _persist()
        return _job_view(j)


def discard_partial(job_id: str | None = None, industry: str | None = None) -> dict[str, Any] | None:
    """不保存已停止 / 中断任务找到的长尾词，直接丢弃。"""
    _ensure_loaded()
    industry = str(industry or "").strip() or None
    job_id = str(job_id or "").strip() or None
    with _lock:
        job = _locate_locked(job_id=job_id, industry=industry)
        if job is None:
            return None
        if job.get("status") in ("stopped", "interrupted", "error"):
            job["status"] = "cancelled"
            job["phase"] = "cancelled"
            job.pop("_collected", None)
            job["partial"] = {"available": False, "words": 0, "probesHit": 0, "rows": 0}
            job["finishedAt"] = _now_iso()
            _log(job, "已丢弃本次已找到的长尾词")
            _persist()
        return _job_view(job)


def salvage_status(keyword: str) -> dict[str, Any]:
    """任务记录丢失（如旧版本后端重启）时，按核心词从采集词库统计已找到的联想词。"""
    kw = str(keyword or "").strip()
    info: dict[str, Any] = {"available": False, "words": 0, "probesHit": 0, "rows": 0}
    if not kw:
        return info
    try:
        collected = _collect_words(work_dir(), kw)
    except Exception:  # noqa: BLE001
        return info
    words = collected.get("words") or []
    if words:
        info.update(
            available=True,
            words=len(words),
            probesHit=int(collected.get("probesHit") or 0),
            rows=int(collected.get("rows") or 0),
        )
    return info


def salvage_save(industry: str, keyword: str) -> dict[str, Any]:
    industry = str(industry or "").strip()
    kw = str(keyword or "").strip()
    if not industry:
        raise ValueError("缺少行业名称")
    if not kw:
        raise ValueError("缺少核心词")
    try:
        collected = _collect_words(work_dir(), kw)
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(str(exc)) from exc
    if not collected.get("words"):
        raise RuntimeError("没有可保存的长尾词")
    return _merge_into_kb(industry, kw, collected, _now_iso())


def _run_job(job_id: str, delay_ms: int) -> None:
    job = _jobs[job_id]
    kw = job["keyword"]
    industry = job["industry"]
    proc: subprocess.Popen | None = None
    try:
        node = _find_node()
        if not node:
            raise RuntimeError("未检测到 Node.js 20+")
        out_dir = work_dir()
        profile = out_dir / "profiles" / "douyin"
        cmd = [
            node, str(_SCRIPT),
            "--keyword", kw,
            "--out", str(out_dir),
            "--delay", str(delay_ms),
            "--profile", str(profile),
        ]
        env = os.environ.copy()
        existing_node_path = env.get("NODE_PATH", "")
        env["NODE_PATH"] = str(_NODE_MODULES) + (os.pathsep + existing_node_path if existing_node_path else "")
        env["PYTHONIOENCODING"] = "utf-8"
        flags = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW：不弹黑色控制台
        _log(job, f"启动采集：核心词「{kw}」，{_PROBE_TOTAL} 个探针，间隔 {delay_ms}ms")
        _log(job, "正在打开抖音首页（会弹出一个 Chrome 窗口，请勿关闭）…")
        job["phase"] = "browser"
        proc = subprocess.Popen(
            cmd, cwd=str(out_dir), stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL, env=env, creationflags=flags,
        )
        job["proc"] = proc
        job["pid"] = proc.pid
        _procs.add(proc)
        _persist()
        assert proc.stdout is not None
        lines: "queue.Queue[str | None]" = queue.Queue()

        def _pump() -> None:
            try:
                for raw in proc.stdout:  # type: ignore[union-attr]
                    lines.put(raw.decode("utf-8", errors="replace").rstrip())
            except Exception:  # noqa: BLE001 - 管道被关闭
                pass
            finally:
                lines.put(None)

        threading.Thread(target=_pump, daemon=True, name=f"longtail-pump-{job_id}").start()
        while True:
            try:
                line = lines.get(timeout=_stall_seconds())
            except queue.Empty:
                raise RuntimeError(
                    f"采集引擎超过 {_stall_seconds()} 秒没有任何进展（Chrome 窗口可能被关闭或网络中断），已自动终止"
                )
            if line is None:
                break
            if not line.strip():
                continue
            m = _RE_TOTAL.search(line)
            if m:
                job["total"] = int(m.group(1))
                job["phase"] = "ready"
                _log(job, f"引擎就绪：将执行 {job['total']} 次搜索探测")
                _persist()
                continue
            m = _RE_PROBE.search(line)
            if m:
                job["done"] = int(m.group(1))
                job["phase"] = "mining"
                _persist()
                continue
            if "[拦截成功]" in line:
                cnt = re.search(r"捕获\s*(\d+)\s*个", line)
                if cnt:
                    job["captured"] = int(job.get("captured") or 0) + int(cnt.group(1))
                continue
            m = _RE_DBCOUNT.search(line)
            if m:
                job["unique"] = int(m.group(1))
                _log(job, f"去重后词库总量：{m.group(1)} 个")
                continue
            if "[Miner]" in line or "[警告]" in line or "[恢复]" in line:
                _log(job, line.replace("[Miner]", "").strip())
        code = proc.wait()
        _procs.discard(proc)
        job.pop("proc", None)
        if job.get("_stopReq"):
            with _lock:
                job.pop("pid", None)
                _refresh_partial(job)
                job.update(status="stopped", phase="stopped", stoppedAt=_now_iso(), finishedAt=_now_iso())
                _log(job, f"已停止采集，已找到 {job['partial']['words']} 个长尾词，等待确认是否存入知识库")
            _persist()
            return
        job.pop("pid", None)
        if code != 0:
            tail = " / ".join((job.get("logs") or [])[-3:])
            raise RuntimeError(f"采集进程异常退出（code {code}）。{tail}")
        job["phase"] = "saving"
        job["done"] = job["total"]
        _log(job, "采集完成，正在聚合词条并写入知识库…")
        _persist()
        collected = _collect_words(out_dir, kw)
        if not collected["words"]:
            raise RuntimeError("本次没有捕获到有效联想词：可能是页面被验证码/登录弹窗拦截，请稍后重试")
        mined_at = _now_iso()
        result = _merge_into_kb(industry, kw, collected, mined_at)
        with _lock:
            job.update(status="done", result=result, finishedAt=mined_at, phase="done")
            if _active.get(industry) == job_id:
                _active.pop(industry, None)
        _log(job, f"已写入知识库「{industry}」：新增 {result['added']} 个，更新 {result['updated']} 个")
        _persist()
    except Exception as exc:  # noqa: BLE001 - 任务级隔离，错误信息回传前端
        with _lock:
            job.pop("proc", None)
            job.pop("pid", None)
            if job.get("_stopReq"):
                # 停止过程中读线程 / 等待抛出的异常不算失败
                _refresh_partial(job)
                job.update(status="stopped", phase="stopped", stoppedAt=_now_iso(), finishedAt=_now_iso())
                _log(job, f"已停止采集，已找到 {job['partial']['words']} 个长尾词，等待确认是否存入知识库")
            else:
                job["status"] = "error"
                job["error"] = str(exc)[:300]
                job["phase"] = "error"
                job["finishedAt"] = _now_iso()
                if _active.get(industry) == job_id:
                    _active.pop(industry, None)
                _refresh_partial(job)
                _log(job, f"采集失败：{exc}")
            _persist()
        if proc is not None:
            try:
                if proc.poll() is None:
                    _kill_pid_tree(proc.pid)
            except OSError:
                pass
            try:
                _procs.discard(proc)
            except Exception:  # noqa: BLE001
                pass
    finally:
        with _lock:
            _threads.pop(job_id, None)
            if _active.get(industry) == job_id and job.get("status") != "running":
                _active.pop(industry, None)
        _persist()


def _cleanup() -> None:
    for p in list(_procs):
        try:
            if p.poll() is None:
                p.kill()
        except OSError:
            pass


atexit.register(_cleanup)
