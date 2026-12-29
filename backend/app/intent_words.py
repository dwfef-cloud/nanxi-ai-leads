"""知识库 · 评论意向词（评论意向判断）+ AI 意图研判 + 回写线索库。

需求（2026-12-28 用户确认）：
  - 知识库行业详情新增「评论意向词」：针对已采集在线索库（leads 表）里的评论做统计，
    按 IP 人设分开算（人设 → 绑定账号 → leads.account；未绑定账号单独一组）。
  - 统计候选词：内置意向词表 + 行业已有意向词/任务意向词 + 从评论里按「高意向提升度」
    挖出的高频短语；每个词给出 出现评论数 / 其中高意向（S/A）数 / 等级分布 / 平均分 /
    来源搜索关键词 Top / 代表评论。
  - AI 意图研判：调用已配置主模型（ai_personas.model_config_chain），逐个候选词判
    isIntent / 意图类型 / 意向等级 S-A-B-C / 理由；结果带缓存存回知识库
    （industry.intentWords），重扫只研判新增或未研判的词。
  - 可编辑并同步线索库：
      * 改某个意向词的 AI意图（类型/等级/理由）→ 该 IP 下评论包含该词的线索，
        「AI意向」等级/理由/分数（leads.intent_level / score / insight_json.aiIntentAnalysis）
        一并更新（线索库列表的「AI意向」列随之变化）；
      * 点开某词的关联线索，可逐条改某条线索的 AI意图，直接写回该线索。
  - 无模型凭据时仍可完成统计，只是不产生 AI 研判；AI 调用失败不会动已有结果。
"""
from __future__ import annotations

import json
import re
import sqlite3
import threading
import time
from collections import Counter
from datetime import datetime, timezone
from typing import Any

from app import paths

# ── 常量 ──────────────────────────────────────────────────────────────────
_LEVELS = ("S", "A", "B", "C")
_LEVEL_RANK = {"S": 0, "A": 1, "B": 2, "C": 3}
_LEVEL_SCORE = {"S": 90, "A": 80, "B": 60, "C": 20}
_LEVEL_LABEL = {"S": "极高意向", "A": "高意向", "B": "中意向", "C": "低意向"}
UNBOUND_KEY = "__unbound__"
UNBOUND_NAME = "未绑定人设"

_MAX_WORDS_PER_IP = 160     # 每个 IP 最多保留的候选/意向词数
_MINE_TOP = 36              # 每个 IP 从评论里挖出的候选词上限
_MINE_MIN_DF = 3            # 挖掘词最少命中评论数
_MINE_MIN_HI = 2            # 挖掘词最少命中高意向评论数
_MINE_MIN_LIFT = 1.6        # 高意向提升度阈值（相对本 IP 基线）
_BATCH_SIZE = 14            # 每次 AI 调用研判的词数
_KEEP_JOBS = 20
_MAX_LOG = 30

# 同步来源标记（写进 insight_json.aiIntentAnalysis.source，便于区分谁改的）
SRC_WORD_EDIT = "kb_intent_word"
SRC_WORD_RESTORE = "kb_intent_word_ai"
SRC_LEAD_EDIT = "kb_manual_lead"


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _now_text() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def _db_path():
    return paths.DB_PATH


# ── 意向词种子词表（通用 + 获客/知识付费语境；行业已有词与任务意向词会动态并入） ──
_LEXICON: tuple[tuple[str, str], ...] = (
    # 价格 / 费用
    ("多少钱", "价格询问"), ("怎么收费", "价格询问"), ("收费", "价格询问"), ("价格", "价格询问"),
    ("报价", "价格询问"), ("费用", "价格询问"), ("贵不贵", "价格询问"), ("什么价", "价格询问"),
    ("怎么卖", "价格询问 / 同行探价"), ("优惠", "价格询问"), ("便宜点", "价格询问"),
    # 购买 / 资料工具索取 / 同行探价
    ("求软件", "资料/工具索取"), ("求工具", "资料/工具索取"), ("求代码", "资料/工具索取"),
    ("求链接", "资料/工具索取"), ("求资料", "资料/工具索取"), ("求教程", "求带索取 / 求教程"),
    ("求模板", "资料/工具索取"), ("求推荐", "需求表达"), ("发我", "资料/工具索取"),
    ("发一份", "资料/工具索取"), ("给我一份", "资料/工具索取"), ("领取", "资料/工具索取"),
    ("源码", "同行探价"), ("贴牌", "同行探价"), ("软件", "购买信号 / 省略式提问"),
    ("工具", "购买信号 / 省略式提问"), ("脚本", "购买信号 / 省略式提问"),
    ("系统", "购买信号 / 省略式提问"), ("插件", "购买信号 / 省略式提问"),
    ("模板", "资料/工具索取"), ("代购", "购买信号"), ("购买", "购买信号"),
    # 求带 / 想学 / 方法追问
    ("求带", "求带索取"), ("带带我", "求带索取"), ("带带", "求带索取"), ("带带我吧", "求带索取"),
    ("想学", "求带索取 / 想学"), ("教教我", "方法追问 / 想学"), ("教我", "方法追问 / 想学"),
    ("怎么做的", "方法追问"), ("怎么弄的", "方法追问"), ("怎么做", "方法追问"),
    ("怎么弄", "方法追问"), ("怎么用", "方法追问"), ("怎么操作", "方法追问"),
    ("怎么开始", "方法追问"), ("怎么入手", "方法追问"), ("如何做", "方法追问"),
    ("怎么搞", "方法追问"), ("怎么实现", "方法追问"), ("怎么变现", "方法追问"),
    ("教程", "求带索取 / 求教程"), ("学习", "求带索取 / 想学"), ("分享", "资料/工具索取"),
    # 合作 / 联系 / 下单
    ("怎么合作", "合作咨询"), ("合作", "合作咨询"), ("怎么加入", "合作咨询"), ("报名", "合作咨询"),
    ("怎么联系", "联系/下单"), ("联系", "联系/下单"), ("私信", "联系/下单"), ("怎么加", "联系/下单"),
    ("哪里买", "联系/下单"), ("怎么买", "联系/下单"), ("在哪买", "联系/下单"),
    ("怎么下单", "联系/下单"), ("下单", "联系/下单"), ("链接", "联系/下单"),
    # 需求表达 / 效果求证
    ("需要", "需求表达"), ("想要", "需求表达"), ("想了解", "需求表达"), ("了解一下", "需求表达"),
    ("感兴趣", "需求表达"), ("推荐一下", "需求表达"), ("有没有", "需求表达"),
    ("可以吗", "效果求证 / 询问"), ("能不能", "效果求证 / 询问"), ("效果怎么样", "效果求证"),
    ("好用吗", "效果求证"), ("有用吗", "效果求证"), ("管用吗", "效果求证"), ("靠谱吗", "效果求证"),
    # 弱信号占位
    ("111", "弱信号占位"), ("1111", "弱信号占位"), ("蹲", "弱信号占位"), ("蹲一个", "弱信号占位"),
    ("码住", "弱信号占位"), ("先码", "弱信号占位"), ("mark", "弱信号占位"), ("1", "弱信号占位"),
)

# 挖掘 n-gram 的停用词（非意向的泛词 / 平台文案 / 口头禅）
_MINE_STOP = frozenset("""
视频 作品 作者 老师 主播 博主 这个 那个 我们 你们 他们 可以 没有 什么 为什么 是不是 真的 假的
知道 觉得 就是 还是 但是 因为 所以 如果 现在 已经 一个 一下 这种 那种 这样 那样 时候 东西 问题
喜欢 感谢 谢谢 分享 支持 关注 点赞 收藏 评论 抖音 豆包 剪映 直播 直播间 粉丝 流量 播放 浏览
完播 热门 推荐 官方 平台 数据 内容 视频号 小伙伴 家人 朋友 老板 老师好 学到了 学会了 明白了 懂了
确实 非常 特别 厉害 牛逼 牛批 好用 实用 不错 哈哈 哈哈哈 呵呵 笑死 太棒了 太好了 太牛了 加油
支持一下 干货 受益 匪浅 先赞后看 路过 打卡 来了 沙发 前排 围观 吃瓜 666 888 999 233 更新 催更
下期 什么时候 完整版 哪里看 完整 看完了 看完 重复 表情 符号 数字 一些 这些 那些 事情 的话 一样
一直 不会 不能 不是 不要 不到 不过 不太 我在 我是 我也 我也要 我也想要 回复 回复过 作者回复 作者回复过
什么 怎么 怎样 为啥 哪里 哪个 多少 几个 是不是 有没有 这个思路 按照这个 按照 思路 帮我 生成 给我
""".split())

_ZERO_WIDTH = re.compile(r"[\u200b-\u200f\u2060\ufeff]")
# 挖掘候选的边缘停用字：n-gram 以这些虚词/代词/助词开头或结尾基本是切碎的碎片
# （如「的文」「个是」「把这」「按照这」「我生成」）；疑问前缀 怎/什/哪/多/谁 不算，
# 否则会误杀「怎么下载」「什么软件」「哪里买」这类真实意向短语。
_MINE_EDGE_STOP = frozenset("的了是不我你他她它这那哪个把被就也都还在有和与及或而之其于以为对从到给让用能会要想要说看去来上下里中吗呢吧啊呀哦嘛很太更最再又只才刚已曾将地得着过们些每各某本该此么没别")
_URL_RE = re.compile(r"https?://\S+|www\.\S+", re.I)
_MENTION_RE = re.compile(r"@[^\s@]+")
_HAN = re.compile(r"[\u4e00-\u9fa5]+")


def _clean_comment(value: Any) -> str:
    text = _ZERO_WIDTH.sub("", str(value or "")).strip()
    return text


def _norm_account(value: Any) -> str:
    return str(value or "").strip().lower().replace("（", "(").replace("）", ")")


_RX_CACHE: dict[str, re.Pattern] = {}


def _word_rx(word: str) -> re.Pattern:
    """词的匹配正则：中文按子串；ASCII/数字词要求两侧不是字母数字（避免 1 命中 111 / AI 命中 said）。"""
    w = str(word or "").strip().lower()
    rx = _RX_CACHE.get(w)
    if rx is None:
        body = re.escape(w)
        pre = r"(?<![a-z0-9])" if re.match(r"[a-z0-9]", w) else ""
        post = r"(?![a-z0-9])" if re.search(r"[a-z0-9]$", w) else ""
        rx = re.compile(pre + body + post, re.I)
        _RX_CACHE[w] = rx
    return rx


# ── 人设 / 账号 / 线索读取 ────────────────────────────────────────────────
def _persona_context(db_path) -> dict[str, Any]:
    """读 task_config 里的人设与账号绑定，生成 账号别名 → IP key 映射。"""
    personas: list[tuple[str, str]] = []
    bound: dict[str, str] = {}
    accounts: list[tuple[str, str, str]] = []
    try:
        con = sqlite3.connect(str(db_path), timeout=15)
        try:
            con.row_factory = sqlite3.Row
            row = con.execute(
                "SELECT value FROM system_settings WHERE category='task_config' AND key='payload'"
            ).fetchone()
            cfg = json.loads(row["value"]) if row and row["value"] else {}
            if isinstance(cfg, dict):
                for p in cfg.get("personas") or []:
                    if not isinstance(p, dict):
                        continue
                    pid = str(p.get("id") or "").strip()
                    if pid:
                        personas.append((pid, str(p.get("name") or "").strip() or "未命名人设"))
                raw_bound = cfg.get("accountPersonas")
                if isinstance(raw_bound, dict):
                    bound = {str(k).strip(): str(v or "").strip() for k, v in raw_bound.items()}
            try:
                for a in con.execute("SELECT id, name, nickname FROM accounts"):
                    accounts.append((str(a["id"] or "").strip(), str(a["name"] or "").strip(),
                                     str(a["nickname"] or "").strip()))
            except sqlite3.Error:
                accounts = []
        finally:
            con.close()
    except (sqlite3.Error, ValueError, TypeError):
        pass
    persona_ids = {pid for pid, _ in personas}
    alias: dict[str, str] = {}
    for aid, name, nick in accounts:
        ref = bound.get(aid, "")
        target = ref if ref in persona_ids else UNBOUND_KEY
        names = [name, nick]
        if name and nick and name != nick:
            names += [f"{name}·{nick}", f"{name} ({nick})"]
        for n in names:
            if n:
                alias[_norm_account(n)] = target
    return {"personas": personas, "alias": alias}


def _lead_ip_key(account: Any, ctx: dict[str, Any]) -> str:
    acc = str(account or "").strip()
    if not acc:
        return UNBOUND_KEY
    return ctx["alias"].get(_norm_account(acc), UNBOUND_KEY)


# ── 账号绑定人设 → 知识库「评论意向词」（评论获客任务命中用） ───────────────
def _task_config_payload(db_path=None) -> dict:
    """读本机 task_config/payload（账号绑定关系与「我的人设」）；读不到返回空 dict。"""
    path = str(db_path or _db_path())
    if not path:
        return {}
    try:
        con = sqlite3.connect(path, timeout=5)
        try:
            row = con.execute(
                "SELECT value FROM system_settings WHERE category='task_config' AND key='payload'"
            ).fetchone()
        finally:
            con.close()
    except sqlite3.Error:
        return {}
    try:
        cfg = json.loads(row[0]) if row and row[0] else {}
    except (ValueError, TypeError):
        return {}
    return cfg if isinstance(cfg, dict) else {}


_GOAL_TOKEN_RE = re.compile(r"留言[「“\"]([^」”\"]*)[」”\"]也算")


def persona_selected_words(goal: Any) -> list[str]:
    """人设页「评论意向词」里选中的词（点选后写进目标描述的「留言「a / b」也算」）。"""
    out: list[str] = []
    for m in _GOAL_TOKEN_RE.finditer(str(goal or "")):
        for t in str(m.group(1) or "").split("/"):
            t = t.strip()
            if t and t not in out:
                out.append(t)
    return out


def bound_persona(account_id: Any, payload: Any = None, db_path=None) -> dict | None:
    """账号绑定的人设：优先任务 payload 里的 personas/accountPersonas，缺了回退本机 task_config。

    返回 {id, name, industry, goal}；goal 优先取本机最新人设配置（任务 payload 里可能是旧快照），
    人设页选中的评论意向词就记在 goal 的「留言「a / b」也算」里。
    """
    aid = str(account_id or "").strip()
    if not aid:
        return None

    def lookup(cfg: Any):
        if not isinstance(cfg, dict):
            return None, None, False
        bound = cfg.get("accountPersonas") if isinstance(cfg.get("accountPersonas"), dict) else {}
        if aid not in bound:
            return None, None, False
        pid = str(bound.get(aid) or "").strip()
        if not pid or pid == "none":
            return "", None, True
        personas = [p for p in (cfg.get("personas") or []) if isinstance(p, dict)]
        rec = next((p for p in personas if str(p.get("id") or "").strip() == pid), None)
        return pid, rec, True

    pid, rec, has = lookup(payload)
    disk_cfg = None
    if not has:
        disk_cfg = _task_config_payload(db_path)
        pid, rec, has = lookup(disk_cfg)
    if not has or not pid:
        return None
    # 补全人设详情 / 取最新 goal（人设页选中的评论意向词随 goal 保存）
    if disk_cfg is None:
        disk_cfg = _task_config_payload(db_path)
    disk_rec = next((p for p in (disk_cfg.get("personas") or [])
                     if isinstance(p, dict) and str(p.get("id") or "").strip() == pid), None)
    payload_rec = rec if isinstance(rec, dict) else {}
    if isinstance(disk_rec, dict):
        rec = {**payload_rec, **{k: v for k, v in disk_rec.items() if v not in (None, "")}}
    else:
        rec = payload_rec
    name = str(rec.get("name") or "").strip()
    industry = str(rec.get("playbookIndustry") or rec.get("industry") or "").strip()
    if not industry and pid.startswith("persona_playbook_"):
        industry = pid[len("persona_playbook_"):]
    return {"id": pid, "name": name, "industry": industry, "goal": str(rec.get("goal") or "")}


def kb_persona_intent_words(persona_id: Any = "", persona_name: Any = "", industry: Any = "") -> list[dict]:
    """按人设取知识库「评论意向词」里选中的意向词（isIntent=True）。

    取词顺序与 IP 人设页一致：
      1. 该人设自己的分组（intentWords.ips[] 里 key/id = 人设 id，含「设为人设」并入的词）；
      2. 没有自己的分组时按人设名匹配同名分组；
      3. 仍没有时退回该人设关联行业方案在知识库里统计出的汇总意向词（所有分组去重合并）。
    返回 [{text, level, type, industry}]，按 S→A→B→C 排序；知识库不存在时返回 []。
    """
    try:
        from app import playbook_library as pl
        store = pl._read_store()
    except Exception:  # noqa: BLE001 - 读不到知识库不影响任务运行
        store = None
    if not isinstance(store, dict):
        return []
    pid = str(persona_id or "").strip()
    pname = str(persona_name or "").strip()
    ind_name = str(industry or "").strip()
    industries = [x for x in (store.get("industries") or []) if isinstance(x, dict)]

    def is_persona_group(ip: dict) -> bool:
        k = str(ip.get("key") or ip.get("id") or "").strip()
        return bool(k) and k != UNBOUND_KEY and not k.startswith(ACCT_PREFIX)

    def group_words(ip: dict, ind: dict) -> list[dict]:
        out: list[dict] = []
        for w in (ip.get("words") or []):
            if not isinstance(w, dict) or w.get("isIntent") is not True:
                continue
            text = str(w.get("text") or "").strip()
            if text:
                out.append({"text": text, "level": str(w.get("level") or "").strip().upper(),
                            "type": str(w.get("type") or "").strip(),
                            "industry": str(ind.get("name") or "").strip()})
        return out

    picked: list[dict] = []
    if pid:
        for ind in industries:
            iw = ind.get("intentWords")
            if not isinstance(iw, dict):
                continue
            for ip in (iw.get("ips") or []):
                if isinstance(ip, dict) and is_persona_group(ip) \
                        and str(ip.get("key") or ip.get("id") or "").strip() == pid:
                    picked.extend(group_words(ip, ind))
    if not picked and pname:
        for ind in industries:
            iw = ind.get("intentWords")
            if not isinstance(iw, dict):
                continue
            for ip in (iw.get("ips") or []):
                if isinstance(ip, dict) and is_persona_group(ip) \
                        and str(ip.get("name") or "").strip() == pname:
                    picked.extend(group_words(ip, ind))
    if not picked and ind_name:
        ind = next((x for x in industries if str(x.get("name") or "").strip() == ind_name
                    and isinstance(x.get("intentWords"), dict)), None)
        if ind is not None:
            for ip in (ind["intentWords"].get("ips") or []):
                if isinstance(ip, dict):
                    picked.extend(group_words(ip, ind))
    merged: dict[str, dict] = {}
    for w in picked:
        key = w["text"].lower()
        old = merged.get(key)
        if old is None:
            merged[key] = dict(w)
        elif _LEVEL_RANK.get(w["level"], 9) < _LEVEL_RANK.get(old["level"], 9):
            old["level"] = w["level"] or old["level"]
            old["type"] = w["type"] or old["type"]
    return sorted(merged.values(), key=lambda w: (_LEVEL_RANK.get(w["level"], 9), w["text"]))


def for_account(account_id: Any, payload: Any = None, db_path=None) -> dict[str, Any]:
    """执行账号 → 绑定人设 → 人设页选中的评论意向词（没选过则退回该人设在知识库里的意向词）。"""
    persona = bound_persona(account_id, payload, db_path)
    if not persona:
        return {"personaId": "", "personaName": "", "industry": "", "source": "", "words": []}
    selected = persona_selected_words(persona.get("goal"))
    if selected:
        words = [{"text": t, "level": "", "type": "", "industry": persona["industry"]} for t in selected]
        return {"personaId": persona["id"], "personaName": persona["name"], "industry": persona["industry"],
                "source": "persona_selected", "words": words}
    words = kb_persona_intent_words(persona["id"], persona["name"], persona["industry"])
    return {"personaId": persona["id"], "personaName": persona["name"], "industry": persona["industry"],
            "source": "kb_persona" if words else "", "words": words}


def match_text(text: Any, words: Any) -> str:
    """评论原文命中了哪个意向词：中文按子串；ASCII/数字按词边界（1 不会命中 111，AI 不会命中 said）。"""
    t = str(text or "").lower()
    if not t:
        return ""
    for w in (words or []):
        w = str(w or "").strip()
        if w and _word_rx(w).search(t):
            return w
    return ""


# ── 统计范围（抖音账号 / IP 人设） ───────────────────────────────────────────
ACCT_PREFIX = "acct:"   # 未绑定人设的抖音账号单独成组时的分组 key 前缀


def _scope_clean(scope: Any) -> dict[str, list[str]]:
    """规范化统计范围 → {ipKeys:[人设id|__unbound__], accounts:[normalized 抖音账号]}；两项都空 = 全部线索。"""
    out: dict[str, list[str]] = {"ipKeys": [], "accounts": []}
    if not isinstance(scope, dict):
        return out
    for k in scope.get("ipKeys") if isinstance(scope.get("ipKeys"), list) else []:
        k = str(k or "").strip()
        if k and k not in out["ipKeys"]:
            out["ipKeys"].append(k)
    for a in scope.get("accounts") if isinstance(scope.get("accounts"), list) else []:
        a = _norm_account(a)
        if a and a not in out["accounts"]:
            out["accounts"].append(a)
    return out


def _scope_has(scope: Any) -> bool:
    return bool(isinstance(scope, dict) and ((scope.get("ipKeys") or []) or (scope.get("accounts") or [])))


def _ip_match(account: Any, ip_key: str, ctx: dict[str, Any]) -> bool:
    """线索 account 是否属于统计分组 ip_key：人设 id / __unbound__ / acct:<抖音账号>。"""
    if ip_key.startswith(ACCT_PREFIX):
        return _lead_ip_key(account, ctx) == UNBOUND_KEY and _norm_account(account) == ip_key[len(ACCT_PREFIX):]
    return _lead_ip_key(account, ctx) == ip_key


def _lead_level(intent_level: Any, score: Any, insight_json: Any) -> str:
    """线索当前 AI意向等级归一为 S/A/B/C：优先 insight.aiIntentAnalysis，再看 leads.intent_level。"""
    try:
        insight = json.loads(insight_json or "{}")
        if isinstance(insight, dict):
            a = insight.get("aiIntentAnalysis")
            if isinstance(a, dict) and a.get("status") == "completed":
                lv = str(a.get("intentLevel") or "").strip().upper()
                if lv in _LEVELS:
                    return lv
    except (TypeError, ValueError):
        pass
    raw = str(intent_level or "").strip().lower()
    mapped = {"s": "S", "a": "A", "b": "B", "c": "C", "high": "A", "hot": "A",
              "medium": "B", "low": "C", "normal": "C"}.get(raw, "")
    if mapped:
        return mapped
    try:
        return "A" if int(score or 0) >= 60 else "C"
    except (TypeError, ValueError):
        return "C"


def _int(value: Any) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _load_all(db_path, scope: Any = None) -> tuple[list[dict], list[dict], dict[str, Any], list[dict]]:
    """读线索 → (范围过滤后的分组, 带评论文本的线索行, 人设上下文, 全部抖音账号统计)。

    scope = {"ipKeys": [...], "accounts": [...]}：IP 人设、抖音账号两个条件同时生效（AND），
    哪项为空就不限哪项；两项都空 = 全部线索，此时未绑定人设的账号汇总成「未绑定人设」一组。
    选了具体抖音账号时，未绑定人设的账号各自成组（key = acct:<账号>），不再混进「未绑定人设」。
    """
    ctx = _persona_context(db_path)
    sc = _scope_clean(scope)
    want_ips = set(sc["ipKeys"])
    want_accts = set(sc["accounts"])
    persona_name = {pid: pname for pid, pname in ctx["personas"]}
    acct_stats: dict[str, list[Any]] = {}   # norm -> [显示名, 线索数, 有评论数, 人设key]
    groups_stats: dict[str, list[int]] = {}
    rows: list[dict] = []
    con = sqlite3.connect(str(db_path), timeout=20)
    try:
        cur = con.execute(
            "SELECT id, account, comment, intent_level, score, source_keyword, insight_json, created_at FROM leads")
        for lead_id, account, comment, intent_level, score, kw, insight_json, created in cur:
            ak = _norm_account(account)
            raw = str(account or "").strip()
            key = _lead_ip_key(account, ctx)
            text = _clean_comment(comment)
            has_text = bool(text)
            if ak:
                st = acct_stats.setdefault(ak, [raw, 0, 0, key])
                st[1] += 1
                if has_text:
                    st[2] += 1
            if want_ips and key not in want_ips:
                continue
            if want_accts and ak not in want_accts:
                continue
            gk = (ACCT_PREFIX + ak) if (key == UNBOUND_KEY and want_accts) else key
            st = groups_stats.setdefault(gk, [0, 0])
            st[0] += 1
            if not has_text:
                continue
            st[1] += 1
            rows.append({
                "id": lead_id, "ipKey": gk, "text": text, "t": text.lower(),
                "lvl": _lead_level(intent_level, score, insight_json),
                "score": _int(score), "kw": str(kw or "").strip(),
                "at": str(created or ""),
            })
    finally:
        con.close()
    groups: list[dict] = []
    for gk, st in groups_stats.items():
        if gk.startswith(ACCT_PREFIX):
            info = acct_stats.get(gk[len(ACCT_PREFIX):])
            disp = (info[0] if info and info[0] else "") or gk[len(ACCT_PREFIX):] or "未知账号"
            groups.append({"key": gk, "id": gk, "name": disp, "bound": False, "kind": "account",
                           "leadCount": st[0], "commentCount": st[1]})
        elif gk == UNBOUND_KEY:
            groups.append({"key": gk, "id": gk, "name": UNBOUND_NAME, "bound": False, "kind": "persona",
                           "leadCount": st[0], "commentCount": st[1]})
        else:
            groups.append({"key": gk, "id": gk, "name": persona_name.get(gk, gk), "bound": True, "kind": "persona",
                           "leadCount": st[0], "commentCount": st[1]})
    groups.sort(key=lambda g: (0 if g.get("bound") else 1, -g["leadCount"], g["name"]))
    pid_order = {pid: i for i, (pid, _) in enumerate(ctx["personas"])}
    accounts: list[dict] = []
    for ak, (disp, leads, cmts, pid) in acct_stats.items():
        accounts.append({
            "key": ak, "name": disp or ak, "leadCount": leads, "commentCount": cmts,
            "personaId": pid, "personaName": persona_name.get(pid, UNBOUND_NAME), "bound": pid != UNBOUND_KEY,
        })
    accounts.sort(key=lambda a: (0 if a["bound"] else 1, pid_order.get(a["personaId"], 999), -a["leadCount"], a["name"]))
    return groups, rows, ctx, accounts


# ── 统计：词频 / 高意向占比 / 来源关键词 / 样例 ──────────────────────────────
def _stats_for(rows: list[dict], word: str) -> dict[str, Any]:
    rx = _word_rx(word)
    hits = hi = score_sum = 0
    levels = {"S": 0, "A": 0, "B": 0, "C": 0}
    kwc: Counter = Counter()
    hi_samples: list[tuple[int, str]] = []
    any_samples: list[tuple[int, str]] = []
    for r in rows:
        if not rx.search(r["t"]):
            continue
        hits += 1
        lv = r["lvl"]
        levels[lv] = levels.get(lv, 0) + 1
        score_sum += r["score"]
        if r["kw"]:
            kwc[r["kw"]] += 1
        text = r["text"].replace("\r", " ").replace("\n", " ").strip()
        if 2 <= len(text) <= 80:
            if lv in ("S", "A"):
                hi_samples.append((len(text), text))
            elif len(any_samples) < 40:
                any_samples.append((len(text), text))
        if lv in ("S", "A"):
            hi += 1
    samples: list[str] = []
    for pool in (hi_samples, any_samples):
        for _, text in sorted(pool, key=lambda x: x[0]):
            if text not in samples:
                samples.append(text)
            if len(samples) >= 3:
                break
        if len(samples) >= 3:
            break
    return {
        "hits": hits, "high": hi,
        "highRate": round(hi / hits, 3) if hits else 0.0,
        "levels": levels,
        "avg": round(score_sum / hits) if hits else 0,
        "kw": [[k, c] for k, c in kwc.most_common(4)],
        "smp": [s[:120] for s in samples],
    }


def _mining_text(text: str) -> list[str]:
    """评论文本 → 仅保留汉字片段（去掉链接、@提及、平台文案），用于 n-gram 挖掘。"""
    t = str(text or "").lower()
    t = _URL_RE.sub(" ", t)
    t = _MENTION_RE.sub(" ", t)
    for junk in ("作者回复过", "作者赞过", "作者回复", "回复过"):
        if junk in t:
            t = t.replace(junk, " ")
    return _HAN.findall(t)


def _mine_words(rows: list[dict]) -> list[str]:
    """按「高意向提升度」挖候选短语：命中够多、高意向占比显著高于本 IP 基线。

    先统计 2~10 字 n-gram，再只保留「最长」的候选（被更长候选大部分覆盖的碎片丢弃），
    避免把「整理成思维导图」切成「成思维导」「理成思维」这类残片。
    """
    n = len(rows)
    if n < 5:
        return []
    hi_tot = sum(1 for r in rows if r["lvl"] in ("S", "A"))
    base = hi_tot / n
    if base <= 0:
        return []
    long_stop = tuple(s for s in _MINE_STOP if len(s) >= 3)
    df: Counter = Counter()
    hidf: Counter = Counter()
    for r in rows:
        is_hi = r["lvl"] in ("S", "A")
        seen: set[str] = set()
        for seg in _mining_text(r["text"]):
            L = len(seg)
            if L < 2:
                continue
            for size in range(2, min(10, L) + 1):
                for i in range(0, L - size + 1):
                    g = seg[i:i + size]
                    if g in seen or g in _MINE_STOP:
                        continue
                    if g[0] in _MINE_EDGE_STOP or g[-1] in _MINE_EDGE_STOP:
                        continue
                    if long_stop and any(s in g for s in long_stop):
                        continue
                    seen.add(g)
        for g in seen:
            df[g] += 1
            if is_hi:
                hidf[g] += 1
    cands: list[tuple[str, int, int]] = []
    for g, c in df.items():
        if c < _MINE_MIN_DF:
            continue
        h = hidf.get(g, 0)
        if h < _MINE_MIN_HI:
            continue
        if (h / c) / base < _MINE_MIN_LIFT:
            continue
        cands.append((g, c, h))
    # 长词优先：若更长候选覆盖了该词 ≥ 75% 的命中与高意向命中，判为碎片丢弃
    cands.sort(key=lambda x: (-len(x[0]), -x[2], -x[1]))
    kept: list[tuple[str, int, int]] = []
    for g, c, h in cands:
        if any(len(k[0]) > len(g) and g in k[0] and k[2] >= 0.75 * h and k[1] >= 0.75 * c for k in kept):
            continue
        kept.append((g, c, h))
    kept.sort(key=lambda x: (-x[2], -x[1], x[0]))
    return [g for g, _, _ in kept[:_MINE_TOP]]


# ── 行业口径 / 种子词 ─────────────────────────────────────────────────────
def _prior_words(industry_doc: dict, db_path) -> list[dict[str, Any]]:
    """候选词来源：行业已有关键词（带人工口径） + 内置词表 + 任务意向词。"""
    out: list[dict[str, Any]] = []
    seen: set[str] = set()

    def add(text: Any, typ: str, level: str, src: str) -> None:
        w = str(text or "").strip()
        if not w or len(w) > 24:
            return
        key = w.lower()
        if key in seen:
            return
        seen.add(key)
        out.append({"text": w, "type": typ, "level": level, "src": src})

    for k in industry_doc.get("keywords") or []:
        if isinstance(k, dict):
            add(k.get("text"), str(k.get("type") or ""), str(k.get("level") or ""), "kb")
    for w, typ in _LEXICON:
        add(w, typ, "", "lexicon")
    try:
        cfg = _task_config_words(db_path)
    except Exception:  # noqa: BLE001
        cfg = []
    for w in cfg:
        add(w, "", "", "config")
    return out


def _task_config_words(db_path) -> list[str]:
    try:
        con = sqlite3.connect(str(db_path), timeout=10)
        try:
            row = con.execute(
                "SELECT value FROM system_settings WHERE category='task_config' AND key='payload'").fetchone()
        finally:
            con.close()
        cfg = json.loads(row[0]) if row and row[0] else {}
        raw = cfg.get("intentionKeywords") if isinstance(cfg, dict) else ""
        if isinstance(raw, (list, tuple)):
            return [str(x).strip() for x in raw if str(x).strip()]
        return [x.strip() for x in re.split(r"[,，、\n]+", str(raw or "")) if x.strip()]
    except (sqlite3.Error, ValueError, TypeError):
        return []


def _word_sort_key(w: dict) -> tuple:
    if w.get("isIntent") is True:
        r = _LEVEL_RANK.get(str(w.get("level") or "C"), 3)
    elif w.get("isIntent") is None:
        r = 4
    else:
        r = 5
    return (r, -_int(w.get("high")), -_int(w.get("hits")), str(w.get("text") or ""))


def _cap_words(words: list[dict]) -> list[dict]:
    must = [w for w in words if w.get("by") == "manual" or w.get("isIntent") is not None]
    rest = [w for w in words if not (w.get("by") == "manual" or w.get("isIntent") is not None)]
    must.sort(key=_word_sort_key)
    rest.sort(key=lambda x: (-_int(x.get("hits")), str(x.get("text") or "")))
    return sorted((must + rest)[:_MAX_WORDS_PER_IP], key=_word_sort_key)


def _ip_snapshot(group: dict, rows: list[dict], prior: list[dict], old_ip: dict | None) -> dict[str, Any]:
    old_words = {str(w.get("text") or ""): w for w in (old_ip or {}).get("words") or [] if isinstance(w, dict)}
    cand: dict[str, list[str]] = {}

    def add(text: str, src: str) -> None:
        t = str(text or "").strip()
        if not t:
            return
        srcs = cand.setdefault(t, [])
        if src not in srcs:
            srcs.append(src)

    for p in prior:
        add(p["text"], p["src"] if p["src"] in ("kb", "config") else "lexicon")
    for w in _mine_words(rows):
        add(w, "mined")
    for text, old in old_words.items():
        if old.get("by") == "manual" or old.get("isIntent") is not None:
            add(text, "kept")

    total = len(rows)
    high = sum(1 for r in rows if r["lvl"] in ("S", "A"))
    words: list[dict] = []
    for text, srcs in cand.items():
        src = "+".join(srcs)
        if srcs == ["mined"]:
            rx = _word_rx(text)
            # 纯挖掘候选：命中不足阈值不收（保持表干净）
            if sum(1 for r in rows if rx.search(r["t"])) < _MINE_MIN_DF:
                continue
        st = _stats_for(rows, text)
        if st["hits"] <= 0:
            continue
        entry: dict[str, Any] = {"text": text, "src": src, **st}
        old = old_words.get(text)
        if old:
            for k in ("isIntent", "type", "level", "reason", "by", "at", "model"):
                if k in old:
                    entry[k] = old[k]
            if isinstance(old.get("ai"), dict):
                entry["ai"] = old["ai"]
        else:
            entry.update({"isIntent": None, "type": "", "level": "", "reason": "", "by": "", "at": "", "model": ""})
        words.append(entry)
    words = _cap_words(words)
    return {
        "key": group["key"], "id": group["id"], "name": group["name"],
        "bound": bool(group.get("bound", True)), "kind": str(group.get("kind") or "persona"),
        "statsAt": _now_iso(), "leadCount": group["leadCount"], "total": total,
        "high": high, "highRate": round(high / total, 3) if total else 0.0,
        "words": words,
    }



# ── 手工调整（删除分组 / 删除词 / 设为⼈设绑定）：随快照持久化，重新统计时自动重放 ─────
_OV_KEYS = ("bindings", "wordMoves", "removedGroups", "removedWords")


def _ov_from(iw: Any) -> dict[str, Any]:
    """从快照里取手工调整账本：{bindings, wordMoves, removedGroups, removedWords}。"""
    iw = iw if isinstance(iw, dict) else {}
    bindings: dict[str, dict[str, str]] = {}
    raw_b = iw.get("bindings") if isinstance(iw.get("bindings"), dict) else {}
    for k, v in raw_b.items():
        if isinstance(v, dict) and str(v.get("id") or "").strip():
            tid = str(v.get("id")).strip()
            bindings[str(k)] = {"id": tid, "name": str(v.get("name") or tid).strip() or tid}
    moves: dict[str, dict[str, dict[str, str]]] = {}
    raw_m = iw.get("wordMoves") if isinstance(iw.get("wordMoves"), dict) else {}
    for k, v in raw_m.items():
        if not isinstance(v, dict):
            continue
        m = {str(t): {"id": str(x.get("id")).strip(), "name": str(x.get("name") or x.get("id")).strip()}
             for t, x in v.items()
             if str(t or "").strip() and isinstance(x, dict) and str(x.get("id") or "").strip()}
        if m:
            moves[str(k)] = m
    rg = []
    if isinstance(iw.get("removedGroups"), list):
        rg = [str(x).strip() for x in iw.get("removedGroups") if str(x or "").strip()]
    rw: dict[str, list[str]] = {}
    raw_r = iw.get("removedWords") if isinstance(iw.get("removedWords"), dict) else {}
    for k, v in raw_r.items():
        lst = [str(t).strip() for t in (v if isinstance(v, list) else []) if str(t or "").strip()]
        if lst:
            rw[str(k)] = lst
    return {"bindings": bindings, "wordMoves": moves,
            "removedGroups": list(dict.fromkeys(rg)), "removedWords": rw}


def _ov_has(ov: dict[str, Any]) -> bool:
    return bool(ov.get("bindings") or ov.get("wordMoves") or ov.get("removedGroups") or ov.get("removedWords"))


def _ip_src_keys(ip: dict) -> list[str]:
    """分组对应的线索侧原始分组 key（未绑定 / 设为人设合并前）。"""
    ks = [str(x).strip() for x in (ip.get("srcKeys") or []) if str(x or "").strip()]
    if ks:
        return ks
    k = str(ip.get("srcKey") or ip.get("key") or "").strip()
    return [k] if k else []


def _word_srcs(ip: dict, text: str) -> list[str]:
    """某个词在线索侧归属的原始分组 key：从别处迁来的词按 movedFrom 记的来源算，否则按分组自身。"""
    out = []
    for pair in ip.get("movedFrom") or []:
        if isinstance(pair, (list, tuple)) and len(pair) >= 2:
            sk, t = str(pair[0] or "").strip(), str(pair[1] or "")
            if sk and t == text and sk not in out:
                out.append(sk)
    return out or _ip_src_keys(ip)


def _copy_judge(dst: dict, src: Any) -> None:
    """新快照里该词还没有判定（非人工改过）时，沿用旧快照里同词的 AI / 人工判定。"""
    if not isinstance(src, dict) or not isinstance(dst, dict):
        return
    if dst.get("isIntent") is not None or str(dst.get("by") or ""):
        return
    for k in ("isIntent", "type", "level", "reason", "by", "at", "model"):
        if k in src:
            dst[k] = src[k]
    if isinstance(src.get("ai"), dict):
        dst["ai"] = src["ai"]


def _merge_group_words(base: dict, add: dict) -> None:
    """把一个分组的词 / 统计并入另一个（同名词：命中、高意向相加，取更优判定）。"""
    seen = {str(w.get("text")): w for w in base.get("words") or [] if isinstance(w, dict)}
    for w in add.get("words") or []:
        if not isinstance(w, dict):
            continue
        t = str(w.get("text") or "")
        old = seen.get(t)
        if old is None:
            nw = dict(w)
            base.setdefault("words", []).append(nw)
            seen[t] = nw
            continue
        old["hits"] = _int(old.get("hits")) + _int(w.get("hits"))
        old["high"] = _int(old.get("high")) + _int(w.get("high"))
        old["highRate"] = round(old["high"] / old["hits"], 3) if old["hits"] else 0.0
        if w.get("isIntent") is True:
            ol = _LEVEL_RANK.get(str(old.get("level") or "C"), 3)
            nl = _LEVEL_RANK.get(str(w.get("level") or "C"), 3)
            if old.get("isIntent") is not True or nl < ol:
                for k in ("isIntent", "type", "level", "reason", "by", "at", "model"):
                    if k in w:
                        old[k] = w[k]
                if isinstance(w.get("ai"), dict):
                    old["ai"] = w["ai"]
    base["leadCount"] = _int(base.get("leadCount")) + _int(add.get("leadCount"))
    base["total"] = _int(base.get("total")) + _int(add.get("total"))
    base["high"] = _int(base.get("high")) + _int(add.get("high"))
    base["highRate"] = round(base["high"] / base["total"], 3) if base["total"] else 0.0
    base["words"] = _cap_words(base.get("words") or [])


def _apply_overrides(ips: list[dict], ov: dict[str, Any], prev_iw: Any = None) -> list[dict]:
    """把手工调整重放到新统计结果上：删组 / 删词 / 整组设为人设 / 单词迁到人设。"""
    prev: dict[str, dict] = {}
    if isinstance(prev_iw, dict):
        for x in prev_iw.get("ips") or []:
            if isinstance(x, dict) and str(x.get("key") or "").strip():
                prev[str(x.get("key"))] = x
    rem_g = set(ov.get("removedGroups") or [])
    bindings = ov.get("bindings") or {}
    moves = ov.get("wordMoves") or {}
    rem_w = ov.get("removedWords") or {}
    targets: dict[str, dict] = {}

    def target_of(t: dict) -> dict:
        tid = str(t.get("id") or "").strip()
        tg = targets.get(tid)
        if tg is None:
            tg = {"key": tid, "id": tid, "name": str(t.get("name") or tid).strip() or tid,
                  "bound": True, "kind": "persona", "statsAt": _now_iso(),
                  "leadCount": 0, "total": 0, "high": 0, "highRate": 0.0,
                  "words": [], "srcKeys": [], "movedFrom": []}
            targets[tid] = tg
        return tg

    def prev_word(tid: str, text: str) -> Any:
        for x in (prev.get(tid) or {}).get("words") or []:
            if str(x.get("text")) == text:
                return x
        return None

    out: list[dict] = []
    for raw in ips:
        if not isinstance(raw, dict):
            continue
        sk = str(raw.get("key") or "").strip()
        if not sk or sk in rem_g:
            continue
        g = dict(raw)
        g["srcKey"] = sk
        g["srcKeys"] = [sk]
        drop = {str(t).lower() for t in (rem_w.get(sk) or []) if str(t or "").strip()}
        mv = moves.get(sk) if isinstance(moves.get(sk), dict) else {}
        bind = bindings.get(sk) if isinstance(bindings.get(sk), dict) else None
        if bind:
            tg = target_of(bind)
            if sk not in tg["srcKeys"]:
                tg["srcKeys"].append(sk)
            words: list[dict] = []
            for w in g.get("words") or []:
                if not isinstance(w, dict):
                    continue
                t = str(w.get("text") or "")
                if t.lower() in drop:
                    continue
                ww = dict(w)
                tw = mv.get(t)
                if isinstance(tw, dict) and str(tw.get("id") or "").strip() and str(tw.get("id")) != str(bind.get("id")):
                    otg = target_of(tw)
                    _copy_judge(ww, prev_word(str(tw.get("id")), t))
                    otg["movedFrom"].append([sk, t])
                    _merge_group_words(otg, {"words": [ww], "leadCount": 0, "total": 0, "high": 0})
                    continue
                words.append(ww)
            g["words"] = words
            tg["leadCount"] = _int(tg.get("leadCount")) + _int(g.get("leadCount"))
            tg["total"] = _int(tg.get("total")) + _int(g.get("total"))
            tg["high"] = _int(tg.get("high")) + _int(g.get("high"))
            _merge_group_words(tg, {"words": words, "leadCount": 0, "total": 0, "high": 0})
            continue
        keep: list[dict] = []
        for w in g.get("words") or []:
            if not isinstance(w, dict):
                continue
            t = str(w.get("text") or "")
            if t.lower() in drop:
                continue
            tw = mv.get(t)
            if isinstance(tw, dict) and str(tw.get("id") or "").strip():
                tg = target_of(tw)
                ww = dict(w)
                _copy_judge(ww, prev_word(str(tw.get("id")), t))
                tg["movedFrom"].append([sk, t])
                _merge_group_words(tg, {"words": [ww], "leadCount": 0, "total": 0, "high": 0})
                continue
            keep.append(w)
        g["words"] = keep
        out.append(g)

    for tid, tg in targets.items():
        if _int(tg.get("leadCount")) <= 0:
            hits = sum(_int(w.get("hits")) for w in tg.get("words") or [])
            tg["leadCount"] = hits
            tg["total"] = hits
            tg["high"] = sum(_int(w.get("high")) for w in tg.get("words") or [])
        tg["highRate"] = round(_int(tg.get("high")) / _int(tg.get("total")), 3) if _int(tg.get("total")) else 0.0
        tg["words"] = _cap_words(tg.get("words") or [])
        ex = next((x for x in out if str(x.get("key")) == tid), None)
        if ex is not None:
            for sk in tg["srcKeys"]:
                if sk not in ex["srcKeys"]:
                    ex["srcKeys"].append(sk)
            ex["movedFrom"] = (ex.get("movedFrom") or []) + tg["movedFrom"]
            _merge_group_words(ex, {"words": tg["words"], "leadCount": tg["leadCount"], "total": tg["total"], "high": tg["high"]})
            if not ex.get("movedFrom"):
                ex.pop("movedFrom", None)
        else:
            if not tg["movedFrom"]:
                tg.pop("movedFrom", None)
            out.append(tg)
    out.sort(key=lambda g: (0 if g.get("bound") is not False else 1, -_int(g.get("leadCount")), str(g.get("name") or "")))
    return out


def _save_iw_overrides(iw: dict, ov: dict[str, Any]) -> dict:
    for k in _OV_KEYS:
        iw.pop(k, None)
    for k in _OV_KEYS:
        if ov.get(k):
            iw[k] = ov[k]
    # 没记过线索侧来源 key 的老分组补上（设为人设 / 删除分组时按它记账）
    for ip in iw.get("ips") or []:
        if isinstance(ip, dict) and "srcKeys" not in ip and not ip.get("movedFrom"):
            k = str(ip.get("key") or "").strip()
            if k:
                ip["srcKey"] = k
                ip["srcKeys"] = [k]
    iw["updatedAt"] = _now_iso()
    return iw


# ── 知识库快照读写 ────────────────────────────────────────────────────────
def _find_industry(db: dict, name: str) -> dict | None:
    return next((x for x in db.get("industries") or [] if isinstance(x, dict) and x.get("name") == name), None)


def scan_industry(industry: str, scope: Any = None) -> dict[str, Any]:
    """按所选范围重新统计该行业的评论意向词（保留已有 AI / 人工判定），写入知识库。

    scope = {"ipKeys": [...], "accounts": [...]}；两项都空 = 全部线索；
    scope=None 表示沿用上次保存的范围（人工改词后自动重算时用，避免把范围冲掉）。
    """
    from app import playbook_library as pl

    name = str(industry or "").strip()
    if not name:
        raise ValueError("缺少行业名称")
    db_path = _db_path()
    if not db_path.is_file():
        raise RuntimeError("找不到线索库数据库（lead_system.db）")
    with pl.KB_LOCK:
        payload = pl.knowledge_base_payload()
        db = payload["db"]
        ind = _find_industry(db, name)
        if ind is None:
            raise ValueError(f"知识库里找不到行业「{name}」")
        old = ind.get("intentWords") if isinstance(ind.get("intentWords"), dict) else {}
        ov = _ov_from(old)
        # 旧快照里设为人设的分组 key 是人设 id，按 srcKeys（线索侧原始 key）也建一份索引，
        # 重新统计（按线索侧原始分组 key 重建）时才能把已有的 AI / 人工判定接回来
        old_ips: dict[str, dict] = {}
        for x in (old.get("ips") or []):
            if not isinstance(x, dict):
                continue
            for sk in _ip_src_keys(x):
                old_ips.setdefault(sk, x)
            old_ips.setdefault(str(x.get("key") or ""), x)
        if scope is None and _scope_has(old.get("scope")):
            eff = _scope_clean(old.get("scope"))
        else:
            eff = _scope_clean(scope)
        groups, rows, _ctx, accounts = _load_all(db_path, eff)
        prior = _prior_words(ind, db_path)
        now = _now_iso()
        by_ip: dict[str, list[dict]] = {}
        for r in rows:
            by_ip.setdefault(r["ipKey"], []).append(r)
        ips = [_ip_snapshot(g, by_ip.get(g["key"], []), prior, old_ips.get(g["key"])) for g in groups]
        ips = _apply_overrides(ips, ov, old)
        snap: dict[str, Any] = {"updatedAt": now, "statsAt": now, "ips": ips}
        if _scope_has(eff):
            snap["scope"] = eff
        for k in _OV_KEYS:
            if ov.get(k):
                snap[k] = ov[k]
        ind["intentWords"] = snap
        saved = pl.save_knowledge_base(db)
        saved_ind = _find_industry(saved.get("db") or {}, name) or {}
        out_snap = saved_ind.get("intentWords") or snap
        return {
            "intentWords": out_snap,
            "groups": [{k: g[k] for k in ("key", "id", "name", "bound", "kind", "leadCount", "commentCount")} for g in groups],
            "accounts": accounts,
            "revision": (saved.get("meta") or {}).get("revision"),
        }


def overview(industry: str) -> dict[str, Any]:
    from app import playbook_library as pl

    name = str(industry or "").strip()
    if not name:
        raise ValueError("缺少行业名称")
    db_path = _db_path()
    groups: list[dict] = []
    accounts: list[dict] = []
    if db_path.is_file():
        try:
            groups, _rows, _ctx, accounts = _load_all(db_path)
        except sqlite3.Error:
            groups, accounts = [], []
        groups = [{k: g[k] for k in ("key", "id", "name", "bound", "kind", "leadCount", "commentCount")} for g in groups]
    ind = None
    try:
        ind = _find_industry(pl.knowledge_base_payload()["db"], name)
    except (OSError, ValueError):
        ind = None
    return {
        "industry": name,
        "intentWords": (ind or {}).get("intentWords") if isinstance((ind or {}).get("intentWords"), dict) else None,
        "groups": groups,
        "accounts": accounts,
        "ai": ai_status(db_path),
        "job": status(industry=name),
    }


def ai_status(db_path=None) -> dict[str, Any]:
    try:
        from app import ai_personas
        chain = [c for c in ai_personas.model_config_chain(db_path or _db_path())
                 if str(c.get("api_key") or "").strip()]
    except Exception:  # noqa: BLE001
        chain = []
    if not chain:
        return {"configured": False, "model": "", "label": ""}
    return {"configured": True, "model": str(chain[0].get("model") or ""),
            "label": str(chain[0].get("label") or "主模型")}


# ── AI 研判（提示词 / 解析 / 应用） ─────────────────────────────────────────
def _prompt_prior(prior: list[dict]) -> str:
    rows = []
    for p in prior:
        if p["src"] not in ("kb", "config"):
            continue
        bit = p["text"]
        if p["type"]:
            bit += f"={p['type']}"
        if p["level"]:
            bit += f"·{p['level']}"
        rows.append(bit)
    return "；".join(rows[:40])


def _judge_prompt(industry_doc: dict, ip: dict, batch: list[dict], prior_text: str) -> str:
    note = str(industry_doc.get("note") or "").strip()[:600]
    cand_lines = []
    for i, w in enumerate(batch, 1):
        smp = " / ".join(f"“{s[:36]}”" for s in (w.get("smp") or [])[:2]) or "（无样例）"
        cand_lines.append(f"{i}. {w['text']}｜{w.get('hits', 0)}｜{w.get('high', 0)}｜{smp}")
    return (
        "你是抖音评论区「意向词」研判员。下面是从线索库已采集评论里统计出的候选词，"
        "请逐个判断它是不是意向词，并给出意图类型和意向等级。\n\n"
        "【背景】\n"
        f"- 知识库行业：{industry_doc.get('name', '')}\n"
        f"- 当前 IP 人设：{ip.get('name', '')}\n"
        f"- 行业口径备注：{note or '（无）'}\n"
        f"- 该行业已有人工意向词（词=类型·层级）：{prior_text or '（无）'}\n\n"
        "【候选词】（序号. 词｜命中评论数｜其中高意向数｜样例评论）\n"
        + "\n".join(cand_lines)
        + "\n\n【判定标准】\n"
        "1. isIntent：这个词出现在评论里时，本身是否表达购买/询价/求带/想学/求方法/要资料/求合作/联系等意向，"
        "或属于上面口径里的意向信号。只是视频主题名词、平台提示文案（如「作者回复过」）、"
        "对 AI 助手的口令（如「帮我生成」「按照这个思路」）、纯寒暄/情绪/与获客无关的词 → isIntent=false。\n"
        "2. type：意图类型，优先从这些里选：购买信号、价格询问、方法追问、求带索取、资料/工具索取、"
        "合作咨询、联系/下单、效果求证、同行探价、弱信号占位、非意向；可用「/ 细分」补充。\n"
        "3. level：S=极高意向（明确询价/购买/下单/合作/要报价）；A=高意向（求带/求方法/想学/求工具资料/要方案）；"
        "B=中意向（轻信号或语义模糊，如 111、蹲、码住）；C=低意向、非意向或同行探价。\n"
        "4. 口径里已有人工定级的词优先沿用它的定级；若样例明显不符，可在 reason 说明。\n"
        "5. reason：不超过 50 字，说明判定依据并引用样例里的说法。\n\n"
        "只输出 JSON，不要解释："
        '{"items":[{"word":"候选词原词","isIntent":true,"type":"意图类型","level":"A","reason":"依据"}]}；'
        f"items 必须覆盖全部 {len(batch)} 个候选词且 word 与候选词原词一致。"
    )


def _parse_verdicts(text: str) -> dict[str, dict[str, Any]]:
    from app import ai_personas

    body = ai_personas._strip_fence(text or "")
    data: Any = None
    a, b = body.find("{"), body.rfind("}")
    if a >= 0 and b > a:
        try:
            data = json.loads(body[a:b + 1])
        except ValueError:
            data = None
    if data is None:
        m = re.search(r"\[.*\]", body, re.S)
        if m:
            try:
                data = json.loads(m.group(0))
            except ValueError:
                data = None
    if isinstance(data, dict):
        items = data.get("items") or data.get("list") or data.get("data") or []
    elif isinstance(data, list):
        items = data
    else:
        items = []
    out: dict[str, dict[str, Any]] = {}
    for it in items if isinstance(items, list) else []:
        if not isinstance(it, dict):
            continue
        w = str(it.get("word") or it.get("text") or "").strip()
        if not w:
            continue
        raw_intent = it.get("isIntent")
        if isinstance(raw_intent, str):
            raw_intent = raw_intent.strip().lower() in ("true", "1", "yes", "是")
        is_intent = raw_intent if raw_intent is None or isinstance(raw_intent, bool) else None
        lvl = str(it.get("level") or "").strip().upper()[:1]
        if lvl not in _LEVELS:
            lvl = "C"
        if is_intent is False:
            lvl = "C"
        typ = str(it.get("type") or "").strip()[:40] or ("非意向" if is_intent is False else "未分类")
        reason = str(it.get("reason") or "").strip()[:240]
        out[w] = {"isIntent": is_intent, "type": typ, "level": lvl, "reason": reason}
    return out


def _apply_verdicts(ip: dict, batch: list[dict], verdicts: dict[str, dict], model: str) -> int:
    lower = {k.strip().lower(): v for k, v in verdicts.items()}
    applied = 0
    now = _now_iso()
    for entry in batch:
        v = verdicts.get(entry["text"]) or lower.get(str(entry["text"]).strip().lower())
        if not v or v.get("isIntent") is None:
            continue
        entry["isIntent"] = bool(v["isIntent"])
        entry["type"] = v["type"]
        entry["level"] = v["level"]
        entry["reason"] = v["reason"]
        entry["by"] = "ai"
        entry["at"] = now
        entry["model"] = model
        entry["ai"] = {"isIntent": bool(v["isIntent"]), "type": v["type"], "level": v["level"],
                       "reason": v["reason"], "at": now, "model": model}
        applied += 1
    return applied


def _judge_batch(industry_doc: dict, ip: dict, batch: list[dict], prior_text: str, cfg: dict) -> dict[str, dict]:
    from app import ai_personas

    prompt = _judge_prompt(industry_doc, ip, batch, prior_text)
    call_cfg = {**cfg, "timeout": min(_int(cfg.get("timeout")) or 120, 120)}
    text = ai_personas._call_chat(call_cfg, prompt, attempts=2)
    return _parse_verdicts(text)


def _merge_disk_manual(snap: dict, disk_iw: Any) -> None:
    """持久化内存快照前，把磁盘上更新的人工编辑合并回来（避免研判期间的人工修改被覆盖）。"""
    if not isinstance(disk_iw, dict):
        return
    disk_ips = {str(x.get("key")): x for x in (disk_iw.get("ips") or []) if isinstance(x, dict)}
    for ip in snap.get("ips") or []:
        dip = disk_ips.get(str(ip.get("key")))
        if not dip:
            continue
        dw = {str(w.get("text")): w for w in (dip.get("words") or []) if isinstance(w, dict)}
        for w in ip.get("words") or []:
            d = dw.get(str(w.get("text")))
            if d and d.get("by") == "manual" and str(d.get("at") or "") >= str(w.get("at") or ""):
                for k in ("isIntent", "type", "level", "reason", "by", "at", "model", "ai"):
                    if k in d:
                        w[k] = d[k]


def _persist_snapshot(industry: str, snap: dict) -> dict:
    from app import playbook_library as pl

    with pl.KB_LOCK:
        db = pl.knowledge_base_payload()["db"]
        ind = _find_industry(db, industry)
        if ind is None:
            raise RuntimeError(f"知识库里找不到行业「{industry}」")
        _merge_disk_manual(snap, ind.get("intentWords"))
        snap["updatedAt"] = _now_iso()
        ind["intentWords"] = snap
        saved = pl.save_knowledge_base(db)
        return (_find_industry(saved.get("db") or {}, industry) or {}).get("intentWords") or snap


# ── AI 研判任务（后台线程 + 进度轮询） ──────────────────────────────────────
_JOBS: dict[str, dict[str, Any]] = {}
_JOB_ORDER: list[str] = []
_ACTIVE: dict[str, str] = {}
_JOB_LOCK = threading.RLock()


def _job_view(job: dict) -> dict:
    out = {k: v for k, v in job.items() if k != "startedTs"}
    out["elapsed"] = int(time.time() - job.get("startedTs", time.time()))
    return out


def _log(job: dict, line: str) -> None:
    line = str(line or "").strip()
    if not line:
        return
    with _JOB_LOCK:
        logs = job.setdefault("logs", [])
        logs.append(line[:300])
        if len(logs) > _MAX_LOG:
            del logs[: len(logs) - _MAX_LOG]


def _trim_jobs() -> None:
    while len(_JOB_ORDER) > _KEEP_JOBS:
        old = _JOB_ORDER.pop(0)
        if _JOBS.get(old, {}).get("status") != "running":
            _JOBS.pop(old, None)


def status(industry: str | None = None, job_id: str | None = None) -> dict | None:
    with _JOB_LOCK:
        if job_id and job_id in _JOBS:
            return _job_view(_JOBS[job_id])
        if industry:
            jid = _ACTIVE.get(industry)
            if jid and jid in _JOBS:
                return _job_view(_JOBS[jid])
            for jid in reversed(_JOB_ORDER):
                j = _JOBS.get(jid)
                if j and j.get("industry") == industry:
                    return _job_view(j)
    return None


def start_judge(industry: str, ip_key: str | None = None, rejudge: bool = False, scope: Any = None) -> dict[str, Any]:
    """启动「统计 + AI 研判」后台任务；已有运行中的任务直接返回它。

    scope 同 scan_industry：{"ipKeys": [...], "accounts": [...]}；两项都空 = 全部线索；None = 沿用上次保存的范围。
    """
    from app import playbook_library as pl

    name = str(industry or "").strip()
    if not name:
        raise ValueError("缺少行业名称")
    db_path = _db_path()
    if not db_path.is_file():
        raise RuntimeError("找不到线索库数据库（lead_system.db）")
    try:
        ind = _find_industry(pl.knowledge_base_payload()["db"], name)
    except (OSError, ValueError):
        ind = None
    if ind is None:
        raise ValueError(f"知识库里找不到行业「{name}」")
    with _JOB_LOCK:
        cur_id = _ACTIVE.get(name)
        if cur_id and _JOBS.get(cur_id, {}).get("status") == "running":
            return _job_view(_JOBS[cur_id])
        job_id = f"iw_{int(time.time() * 1000)}_{len(_JOBS) + 1}"
        job: dict[str, Any] = {
            "id": job_id, "industry": name, "ipKey": str(ip_key or ""),
            "scope": None if scope is None else _scope_clean(scope),
            "status": "running", "phase": "queued",
            "total": 0, "done": 0, "ok": 0, "failed": 0, "batches": 0,
            "current": "", "logs": [], "result": None, "error": "",
            "startedAt": _now_iso(), "startedTs": time.time(),
        }
        _JOBS[job_id] = job
        _JOB_ORDER.append(job_id)
        _ACTIVE[name] = job_id
        _trim_jobs()
    t = threading.Thread(target=_run_judge, args=(job_id, bool(rejudge)), daemon=True, name="intent-words-judge")
    t.start()
    return _job_view(job)


def _run_judge(job_id: str, rejudge: bool) -> None:
    job = _JOBS[job_id]
    industry = job["industry"]
    ip_key = str(job.get("ipKey") or "")
    try:
        from app import ai_personas, playbook_library as pl

        db_path = _db_path()
        chain = [c for c in ai_personas.model_config_chain(db_path) if str(c.get("api_key") or "").strip()]
        job["phase"] = "scanning"
        sc = job.get("scope")
        if _scope_has(sc):
            _log(job, f"正在统计线索库评论（按所选范围：{len(sc.get('ipKeys') or [])} 个 IP 人设 / {len(sc.get('accounts') or [])} 个抖音账号）…")
        else:
            _log(job, "正在统计线索库评论（全部线索，按 IP 人设分组）…")
        snap = scan_industry(industry, sc if isinstance(sc, dict) else None)["intentWords"]
        if not chain:
            raise RuntimeError("未配置 AI 模型：本次只完成统计。请先在「模型设置」填好模型凭据，再点「AI 研判」")
        cfg = chain[0]
        model = str(cfg.get("model") or "")
        ind_doc = _find_industry(pl.knowledge_base_payload()["db"], industry) or {"name": industry}
        prior_text = _prompt_prior(_prior_words(ind_doc, db_path))
        targets: list[tuple[dict, list[dict]]] = []
        for ip in snap["ips"]:
            if ip_key and ip.get("key") != ip_key:
                continue
            words = [w for w in ip["words"]
                     if w.get("isIntent") is None or (rejudge and w.get("by") != "manual")]
            if words:
                targets.append((ip, words))
        total = sum(len(ws) for _, ws in targets)
        job["total"] = total
        if total == 0:
            job.update(status="done", phase="done",
                       result={"judged": 0, "failed": 0, "batches": 0, "ips": 0, "model": model,
                               "msg": "所有候选词都已有判定，无需再研判"})
            _log(job, "所有候选词都已有判定，无需再研判")
            return
        job["phase"] = "judging"
        _log(job, f"开始 AI 研判：{len(targets)} 个 IP 共 {total} 个候选词（{model}）")
        ok = failed = batches = processed = 0
        for ip, words in targets:
            for i in range(0, len(words), _BATCH_SIZE):
                batch = words[i:i + _BATCH_SIZE]
                job["current"] = f"{ip['name']} · 「{batch[0]['text']}」等 {len(batch)} 词"
                verdicts = None
                used_model = model
                batch_errors: list[str] = []
                tried = 0
                for chain_cfg in chain:
                    tried += 1
                    try:
                        verdicts = _judge_batch(ind_doc, ip, batch, prior_text, chain_cfg)
                        used_model = str(chain_cfg.get("model") or model)
                        break
                    except Exception as exc:  # noqa: BLE001 - 单批失败自动切下一个模型
                        batch_errors.append(str(exc))
                        if (getattr(exc, "permanent", False)
                                and not getattr(exc, "provider_scoped", False)):
                            break
                if verdicts is None:
                    failed += len(batch)
                    processed += len(batch)
                    job["failed"] = failed
                    job["done"] = processed
                    _log(job, f"⚠ {ip['name']} 一批研判失败（已尝试 {tried} 个模型）："
                              f"{(batch_errors[-1] if batch_errors else '模型不可用')[:120]}")
                    continue
                applied = _apply_verdicts(ip, batch, verdicts, used_model)
                ok += applied
                failed += len(batch) - applied
                batches += 1
                processed += len(batch)
                job["ok"] = ok
                job["failed"] = failed
                job["batches"] = batches
                job["done"] = processed
                # 只把当前内存快照写盘，不回填（回填会换成新对象，后续批次改到已脱离的旧对象上）
                _persist_snapshot(industry, snap)
            _log(job, f"「{ip['name']}」研判完成：累计成功 {ok} 个")
        result = {"judged": ok, "failed": failed, "batches": batches, "ips": len(targets), "model": model}
        job["result"] = result
        job.update(status="done", phase="done", current="")
        _log(job, f"AI 研判完成：成功 {ok} 个，未判定 {failed} 个")
    except Exception as exc:  # noqa: BLE001 - 任务级隔离，错误回传前端
        with _JOB_LOCK:
            job["status"] = "error"
            job["phase"] = "error"
            job["error"] = str(exc)[:300]
            job["current"] = ""
        _log(job, f"研判失败：{exc}")
    finally:
        with _JOB_LOCK:
            if _ACTIVE.get(industry) == job_id:
                _ACTIVE.pop(industry, None)


# ── 写回线索库（同步 AI意向） ───────────────────────────────────────────────
def _ai_analysis_for(template: Any, level: str, typ: str, reason: str, source: str, word: str = "") -> dict:
    """构造写回 insight_json.aiIntentAnalysis 的新分析对象（保留原 customerNeed / tags）。"""
    a = dict(template) if isinstance(template, dict) else {}
    tags: list[str] = []
    raw_tags = a.get("tags")
    if isinstance(raw_tags, list):
        tags = [str(t).strip() for t in raw_tags if str(t).strip()]
    if typ:
        tags = [typ] + [t for t in tags if t != typ]
    now = _now_iso()
    a.update({
        "status": "completed",
        "intentLevel": level,
        "reason": str(reason or "")[:300],
        "tags": tags[:6],
        "type": typ or str(a.get("type") or ""),
        "category": typ or str(a.get("category") or ""),
        "source": source,
        "score": _LEVEL_SCORE.get(level, 20),
        "updatedAt": now,
        "by": "manual",
    })
    if word:
        a["word"] = word
    a.setdefault("customerNeed", "")
    return a


def _sync_word_to_leads(ip_key: str, word: str, level: str, typ: str, reason: str, source: str) -> int:
    """把某个意向词的判定同步到该 IP 下评论包含该词的全部线索。返回更新条数。"""
    db_path = _db_path()
    ctx = _persona_context(db_path)
    rx = _word_rx(word)
    now = _now_text()
    updated = 0
    con = sqlite3.connect(str(db_path), timeout=30)
    try:
        con.row_factory = sqlite3.Row
        rows = con.execute(
            "SELECT id, account, comment, insight_json, customer_need FROM leads"
        ).fetchall()
        pending: list[tuple[str, str, int, str, str]] = []
        for r in rows:
            if not _ip_match(r["account"], ip_key, ctx):
                continue
            text = _clean_comment(r["comment"])
            if not text or not rx.search(text.lower()):
                continue
            try:
                insight = json.loads(r["insight_json"] or "{}")
            except (TypeError, ValueError):
                insight = {}
            if not isinstance(insight, dict):
                insight = {}
            old_a = insight.get("aiIntentAnalysis") if isinstance(insight.get("aiIntentAnalysis"), dict) else {}
            a = _ai_analysis_for(old_a, level, typ, reason, source, word=word)
            if not a.get("customerNeed"):
                a["customerNeed"] = str(r["customer_need"] or "")
            insight["aiIntentAnalysis"] = a
            insight["kbIntentSync"] = {"word": word, "level": level, "type": typ, "aspect": source, "at": _now_iso()}
            pending.append((
                json.dumps(insight, ensure_ascii=False), level, _LEVEL_SCORE.get(level, 20), now, r["id"],
            ))
        if pending:
            with con:
                con.executemany(
                    "UPDATE leads SET insight_json=?, intent_level=?, score=?, updated_at=? WHERE id=?", pending)
            updated = len(pending)
    finally:
        con.close()
    return updated


def _entry_reason(word: str, typ: str, level: str, note: str) -> str:
    head = f"知识库意向词「{word}」人工判定：{typ or '意向词'} · {level} {_LEVEL_LABEL.get(level, '')}"
    tail = str(note or "").strip()
    return (head + ("。" + tail if tail else ""))[:300]


def save_word(industry: str, ip_key: str, word: str, intent_type: str = "",
              intent_level: str = "", reason: str = "", sync: bool = True) -> dict[str, Any]:
    """人工编辑某意向词的 AI意图：存回知识库，并同步到该 IP 下含该词的线索。"""
    from app import playbook_library as pl

    name = str(industry or "").strip()
    w = str(word or "").strip()
    ip_key = str(ip_key or "").strip()
    level = str(intent_level or "").strip().upper()[:1]
    typ = str(intent_type or "").strip()[:40]
    note = str(reason or "").strip()[:240]
    if not name or not w or not ip_key:
        raise ValueError("缺少行业 / IP / 意向词")
    if level not in _LEVELS:
        raise ValueError("意向等级只能是 S / A / B / C")
    if not typ:
        raise ValueError("请填写意图类型")
    synced = 0
    with pl.KB_LOCK:
        db = pl.knowledge_base_payload()["db"]
        ind = _find_industry(db, name)
        if ind is None:
            raise ValueError(f"知识库里找不到行业「{name}」")
        iw = ind.get("intentWords") if isinstance(ind.get("intentWords"), dict) else None
        if not iw:
            raise ValueError("该行业还没有评论意向词数据，请先点「开始统计」")
        ip = next((x for x in (iw.get("ips") or []) if isinstance(x, dict) and x.get("key") == ip_key), None)
        if ip is None:
            raise ValueError("找不到该 IP 的统计分组，请重新统计")
        entry = next((x for x in (ip.get("words") or []) if isinstance(x, dict) and x.get("text") == w), None)
        if entry is None:
            raise ValueError("找不到该意向词，请重新统计后再试")
        entry["isIntent"] = True
        entry["type"] = typ
        entry["level"] = level
        entry["reason"] = note
        entry["by"] = "manual"
        entry["at"] = _now_iso()
        iw["updatedAt"] = _now_iso()
        ind["intentWords"] = iw
        pl.save_knowledge_base(db)
        if sync:
            synced = _sync_word_to_leads(ip_key, w, level, typ, _entry_reason(w, typ, level, note), SRC_WORD_EDIT)
    # 线索等级变了 → 重新统计一次（保留刚保存的人工判定），让表里的高意向/占比同步刷新
    scan = scan_industry(name)
    return {"success": True, "word": w, "level": level, "type": typ, "synced": synced,
            "intentWords": scan["intentWords"], "groups": scan["groups"]}


def restore_word(industry: str, ip_key: str, word: str) -> dict[str, Any]:
    """放弃人工修改，恢复该词最近一次 AI 判定，并把线索同步回 AI 结果。"""
    from app import playbook_library as pl

    name = str(industry or "").strip()
    w = str(word or "").strip()
    ip_key = str(ip_key or "").strip()
    ai: dict | None = None
    with pl.KB_LOCK:
        db = pl.knowledge_base_payload()["db"]
        ind = _find_industry(db, name)
        if ind is None:
            raise ValueError(f"知识库里找不到行业「{name}」")
        iw = ind.get("intentWords") if isinstance(ind.get("intentWords"), dict) else None
        ip = next((x for x in ((iw or {}).get("ips") or []) if isinstance(x, dict) and x.get("key") == ip_key), None)
        entry = next((x for x in ((ip or {}).get("words") or []) if isinstance(x, dict)
                      and x.get("text") == w), None) if ip else None
        if not iw or entry is None:
            raise ValueError("找不到该意向词，请重新统计后再试")
        if not isinstance(entry.get("ai"), dict) or entry["ai"].get("isIntent") is None:
            raise ValueError("该词还没有 AI 判定记录，无法恢复")
        ai = entry["ai"]
        entry["isIntent"] = bool(ai.get("isIntent"))
        entry["type"] = str(ai.get("type") or "")
        entry["level"] = str(ai.get("level") or "C")
        entry["reason"] = str(ai.get("reason") or "")
        entry["by"] = "ai"
        entry["at"] = _now_iso()
        entry["model"] = str(ai.get("model") or entry.get("model") or "")
        iw["updatedAt"] = _now_iso()
        ind["intentWords"] = iw
        pl.save_knowledge_base(db)
    synced = 0
    if entry.get("isIntent"):
        typ = str(entry.get("type") or "")
        lvl = str(entry.get("level") or "C")
        synced = _sync_word_to_leads(
            ip_key, w, lvl, typ, f"知识库意向词「{w}」恢复 AI 判定：{typ} · {lvl} {_LEVEL_LABEL.get(lvl, '')}",
            SRC_WORD_RESTORE)
    scan = scan_industry(name)
    return {"success": True, "word": w, "synced": synced, "intentWords": scan["intentWords"], "groups": scan["groups"]}


def delete_items(industry: str, group_keys: Any = None, words: Any = None) -> dict[str, Any]:
    """从评论意向词统计里删除所选：整个分组（IP 人设 / 未绑定人设 / 抖音账号）或分组里的词。

    删除会被记住（随快照存 removedGroups / removedWords），之后「重新统计 / 统计并 AI 研判」
    也不会把删掉的分组或词再生成出来；只改知识库统计，不动线索库里的线索。
    """
    from app import playbook_library as pl

    name = str(industry or "").strip()
    gks = [str(x).strip() for x in (group_keys if isinstance(group_keys, list) else []) if str(x or "").strip()]
    wl: list[tuple[str, str]] = []
    for it in (words if isinstance(words, list) else []):
        if isinstance(it, dict) and str(it.get("text") or "").strip():
            wl.append((str(it.get("ipKey") or "").strip(), str(it.get("text")).strip()))
    if not name or (not gks and not wl):
        raise ValueError("缺少行业或要删除的所选分组 / 词")
    with pl.KB_LOCK:
        db = pl.knowledge_base_payload()["db"]
        ind = _find_industry(db, name)
        if ind is None:
            raise ValueError(f"知识库里找不到行业「{name}」")
        iw = ind.get("intentWords") if isinstance(ind.get("intentWords"), dict) else None
        if not iw or not isinstance(iw.get("ips"), list):
            raise ValueError("该行业还没有评论意向词数据，请先统计")
        ov = _ov_from(iw)
        rg: list[str] = ov["removedGroups"]
        bindings = ov["bindings"]
        moves = ov["wordMoves"]
        rw = ov["removedWords"]
        n_g = n_w = 0
        keep: list[dict] = []
        for ip in iw.get("ips") or []:
            if not isinstance(ip, dict):
                continue
            k = str(ip.get("key") or "").strip()
            if k not in gks:
                keep.append(ip)
                continue
            n_g += 1
            for sk in _ip_src_keys(ip):
                # 整组删除：来源分组不再生成（含设为人设的绑定一起撤掉）
                if sk not in rg:
                    rg.append(sk)
                bindings.pop(sk, None)
                moves.pop(sk, None)
                rw.pop(sk, None)
            # 从别处迁进本组的词：记到来源组的删除账上，避免重算又冒回来源组
            for pair in ip.get("movedFrom") or []:
                if isinstance(pair, (list, tuple)) and len(pair) >= 2:
                    sk, text = str(pair[0] or "").strip(), str(pair[1] or "").strip()
                    if sk and text:
                        lst = rw.setdefault(sk, [])
                        if text not in lst:
                            lst.append(text)
                        mv = moves.get(sk)
                        if isinstance(mv, dict) and str((mv.get(text) or {}).get("id") or "") == k:
                            mv.pop(text, None)
                            if not mv:
                                moves.pop(sk, None)
        by_key = {str(ip.get("key") or ""): ip for ip in keep if isinstance(ip, dict)}
        for ipk, text in wl:
            ip = by_key.get(ipk)
            if ip is None:
                continue
            words = ip.get("words") or []
            hit = next((w for w in words if isinstance(w, dict) and str(w.get("text") or "") == text), None)
            if hit is None:
                continue
            ip["words"] = [w for w in words if w is not hit]
            n_w += 1
            for sk in _word_srcs(ip, text):
                lst = rw.setdefault(sk, [])
                if text not in lst:
                    lst.append(text)
                mv = moves.get(sk)
                if isinstance(mv, dict) and text in mv and str((mv.get(text) or {}).get("id") or "") == ipk:
                    mv.pop(text, None)
                    if not mv:
                        moves.pop(sk, None)
            mf = ip.get("movedFrom")
            if isinstance(mf, list):
                ip["movedFrom"] = [p for p in mf if not (isinstance(p, (list, tuple)) and len(p) >= 2 and str(p[1]) == text)]
        if not n_g and not n_w:
            raise ValueError("所选的分组 / 词已不在当前统计里，请刷新后再试")
        # 设为人设产生的临时分组（没有自己的线索来源）词被删空后直接移除
        keep = [ip for ip in keep if (ip.get("words") or _ip_src_keys(ip) or ip.get("movedFrom"))]
        iw["ips"] = keep
        _save_iw_overrides(iw, {"bindings": bindings, "wordMoves": moves, "removedGroups": rg, "removedWords": rw})
        ind["intentWords"] = iw
        saved = pl.save_knowledge_base(db)
        out_snap = (_find_industry(saved.get("db") or {}, name) or {}).get("intentWords") or iw
    return {"success": True, "intentWords": out_snap, "deletedGroups": n_g, "deletedWords": n_w}


def assign_items(industry: str, target: Any, group_keys: Any = None, words: Any = None) -> dict[str, Any]:
    """把所选分组 / 所选词「设为人设」：绑定到「我的人设」里的某个人设（可现建）。

    - 整个分组：该分组归到这个人设名下（之后该人设在 IP 定位里同步显示这些评论意向词）；
    - 分组里的词：只把所选词迁到这个人设，原分组其余词不动。
    绑定随快照记住（bindings / wordMoves），重新统计后仍然生效。
    """
    from app import playbook_library as pl

    name = str(industry or "").strip()
    t = target if isinstance(target, dict) else {}
    tid = str(t.get("id") or "").strip()
    tname = str(t.get("name") or tid).strip() or tid
    gks = [str(x).strip() for x in (group_keys if isinstance(group_keys, list) else []) if str(x or "").strip()]
    wl: list[tuple[str, str]] = []
    for it in (words if isinstance(words, list) else []):
        if isinstance(it, dict) and str(it.get("text") or "").strip():
            wl.append((str(it.get("ipKey") or "").strip(), str(it.get("text")).strip()))
    if not name:
        raise ValueError("缺少行业名称")
    if not tid:
        raise ValueError("请选择要绑定到的人设")
    if not gks and not wl:
        raise ValueError("请先勾选要设为人设的分组或词")
    with pl.KB_LOCK:
        db = pl.knowledge_base_payload()["db"]
        ind = _find_industry(db, name)
        if ind is None:
            raise ValueError(f"知识库里找不到行业「{name}」")
        iw = ind.get("intentWords") if isinstance(ind.get("intentWords"), dict) else None
        if not iw or not isinstance(iw.get("ips"), list):
            raise ValueError("该行业还没有评论意向词数据，请先统计")
        ov = _ov_from(iw)
        bindings, moves, rw = ov["bindings"], ov["wordMoves"], ov["removedWords"]
        tg = {"id": tid, "name": tname}
        ips: list[dict] = [ip for ip in (iw.get("ips") or []) if isinstance(ip, dict)]
        n_g = n_w = 0

        def dest_group() -> dict:
            for x in ips:
                if str(x.get("key") or "") == tid:
                    return x
            g: dict[str, Any] = {"key": tid, "id": tid, "name": tname, "bound": True, "kind": "persona",
                                 "statsAt": _now_iso(), "leadCount": 0, "total": 0, "high": 0,
                                 "highRate": 0.0, "words": [], "srcKeys": [], "movedFrom": []}
            ips.append(g)
            return g

        for k in gks:
            if k == tid:
                continue  # 已经是这个人设自己的分组
            ip = next((x for x in ips if str(x.get("key") or "") == k), None)
            if ip is None:
                continue
            n_g += 1
            srcs = _ip_src_keys(ip)
            for sk in srcs:
                bindings[sk] = tg
                moves.pop(sk, None)
            for pair in ip.get("movedFrom") or []:
                if isinstance(pair, (list, tuple)) and len(pair) >= 2:
                    sk, text = str(pair[0] or "").strip(), str(pair[1] or "").strip()
                    if sk and text:
                        moves.setdefault(sk, {})[text] = tg
                        lst = rw.get(sk)
                        if isinstance(lst, list) and text in lst:
                            lst.remove(text)
            ips.remove(ip)
            d = dest_group()
            _merge_group_words(d, ip)
            sk_list = d.setdefault("srcKeys", [])
            for sk in srcs:
                if sk not in sk_list:
                    sk_list.append(sk)

        for ipk, text in wl:
            ip = next((x for x in ips if str(x.get("key") or "") == ipk), None)
            if ip is None:
                continue
            words = ip.get("words") or []
            w = next((x for x in words if isinstance(x, dict) and str(x.get("text") or "") == text), None)
            if w is None:
                continue
            ip["words"] = [x for x in words if x is not w]
            n_w += 1
            srcs = _word_srcs(ip, text) or [ipk]
            for sk in srcs:
                moves.setdefault(sk, {})[text] = tg
                lst = rw.get(sk)
                if isinstance(lst, list) and text in lst:
                    lst.remove(text)
            mf = ip.get("movedFrom")
            if isinstance(mf, list):
                ip["movedFrom"] = [p for p in mf if not (isinstance(p, (list, tuple)) and len(p) >= 2 and str(p[1]) == text)]
            d = dest_group()
            hits = _int(w.get("hits"))
            _merge_group_words(d, {"words": [dict(w)], "leadCount": hits, "total": hits, "high": _int(w.get("high"))})
            d.setdefault("movedFrom", []).append([srcs[0], text])

        if not n_g and not n_w:
            raise ValueError("所选的分组 / 词已不在当前统计里，请刷新后再试")
        ips = [g for g in ips if g.get("words") or _ip_src_keys(g) or g.get("movedFrom")]
        for g in ips:
            if isinstance(g, dict) and g.get("movedFrom") == []:
                g.pop("movedFrom", None)
        iw["ips"] = ips
        _save_iw_overrides(iw, {"bindings": bindings, "wordMoves": moves, "removedGroups": ov["removedGroups"], "removedWords": rw})
        ind["intentWords"] = iw
        saved = pl.save_knowledge_base(db)
        out_snap = (_find_industry(saved.get("db") or {}, name) or {}).get("intentWords") or iw
    return {"success": True, "intentWords": out_snap, "boundGroups": n_g, "boundWords": n_w, "target": tg}


def _analysis_of(insight_json: Any, intent_level: Any, score: Any) -> dict[str, Any]:
    """线索当前 AI意向展示值（与 ipc_bridge._lead_public 同口径的简化版）。"""
    lv = _lead_level(intent_level, score, insight_json)
    out = {"level": lv, "label": _LEVEL_LABEL.get(lv, ""), "type": "", "reason": "",
           "man": False, "source": "", "score": _int(score)}
    try:
        insight = json.loads(insight_json or "{}")
    except (TypeError, ValueError):
        insight = {}
    a = insight.get("aiIntentAnalysis") if isinstance(insight, dict) else None
    if isinstance(a, dict) and a.get("status") == "completed":
        out["type"] = str(a.get("type") or a.get("category") or "")
        out["reason"] = str(a.get("reason") or "")
        out["source"] = str(a.get("source") or "")
        out["man"] = a.get("by") == "manual"
        out["score"] = _int(a.get("score")) or out["score"]
    return out


def leads_for_word(industry: str, ip_key: str, word: str, limit: int = 80, offset: int = 0) -> dict[str, Any]:
    """某 IP 下评论包含该意向词的线索明细（用于抽屉里逐条查看 / 编辑 AI意图）。"""
    _ = industry  # 行业只作上下文标记；线索归属按 IP 分组口径
    w = str(word or "").strip()
    ip_key = str(ip_key or "").strip()
    if not w or not ip_key:
        raise ValueError("缺少 IP / 意向词")
    db_path = _db_path()
    ctx = _persona_context(db_path)
    rx = _word_rx(w)
    con = sqlite3.connect(str(db_path), timeout=20)
    try:
        con.row_factory = sqlite3.Row
        rows = con.execute(
            "SELECT id, nickname, comment, account, intent_level, score, source_keyword, insight_json, "
            "created_at, customer_need FROM leads").fetchall()
    finally:
        con.close()
    items: list[dict[str, Any]] = []
    for r in rows:
        if not _ip_match(r["account"], ip_key, ctx):
            continue
        text = _clean_comment(r["comment"])
        if not text or not rx.search(text.lower()):
            continue
        a = _analysis_of(r["insight_json"], r["intent_level"], r["score"])
        items.append({
            "leadId": r["id"], "nickname": str(r["nickname"] or "未知用户"),
            "comment": text[:500], "account": str(r["account"] or ""),
            "keyword": str(r["source_keyword"] or ""),
            "level": a["level"], "levelLabel": a["label"], "type": a["type"],
            "reason": a["reason"][:300], "man": a["man"], "source": a["source"],
            "score": a["score"], "at": str(r["created_at"] or "")[:16],
        })
    items.sort(key=lambda x: (_LEVEL_RANK.get(x["level"], 9), -x["score"], x["at"]), reverse=False)
    items.sort(key=lambda x: (_LEVEL_RANK.get(x["level"], 9), -x["score"]))
    total = len(items)
    limit = max(1, min(int(limit or 80), 500))
    offset = max(0, int(offset or 0))
    page = items[offset:offset + limit]
    lv_count = Counter(x["level"] for x in items)
    return {"word": w, "ipKey": ip_key, "total": total, "limit": limit, "offset": offset,
            "levels": {k: lv_count.get(k, 0) for k in _LEVELS}, "items": page}


def save_lead_intent(lead_id: str, level: str, reason: str = "", intent_type: str = "") -> dict[str, Any]:
    """逐条改某条线索的 AI意图，直接写回线索库（leads 行）。"""
    lid = str(lead_id or "").strip()
    lv = str(level or "").strip().upper()[:1]
    if not lid:
        raise ValueError("缺少线索 ID")
    if lv not in _LEVELS:
        raise ValueError("意向等级只能是 S / A / B / C")
    note = str(reason or "").strip()[:300]
    typ = str(intent_type or "").strip()[:40]
    db_path = _db_path()
    con = sqlite3.connect(str(db_path), timeout=30)
    try:
        con.row_factory = sqlite3.Row
        row = con.execute(
            "SELECT id, nickname, comment, insight_json, customer_need, intent_level, score FROM leads WHERE id=?",
            (lid,)).fetchone()
        if row is None:
            raise ValueError("线索不存在（可能已被删除）")
        try:
            insight = json.loads(row["insight_json"] or "{}")
        except (TypeError, ValueError):
            insight = {}
        if not isinstance(insight, dict):
            insight = {}
        old_a = insight.get("aiIntentAnalysis") if isinstance(insight.get("aiIntentAnalysis"), dict) else {}
        a = _ai_analysis_for(old_a, lv, typ or str(old_a.get("type") or ""),
                             note or str(old_a.get("reason") or ""), SRC_LEAD_EDIT)
        if not a.get("customerNeed"):
            a["customerNeed"] = str(row["customer_need"] or "")
        insight["aiIntentAnalysis"] = a
        insight["kbLeadEdit"] = {"at": _now_iso(), "level": lv}
        now = _now_text()
        with con:
            con.execute(
                "UPDATE leads SET insight_json=?, intent_level=?, score=?, updated_at=? WHERE id=?",
                (json.dumps(insight, ensure_ascii=False), lv, _LEVEL_SCORE.get(lv, 20), now, lid))
    finally:
        con.close()
    return {"success": True, "leadId": lid, "level": lv, "levelLabel": _LEVEL_LABEL.get(lv, ""),
            "reason": a.get("reason") or "", "type": a.get("type") or "", "man": True,
            "score": _LEVEL_SCORE.get(lv, 20), "updatedAt": a.get("updatedAt") or ""}


def _cleanup() -> None:
    """进程退出：标记运行中的任务（后台线程为守护线程，随之结束）。"""
    with _JOB_LOCK:
        for job in _JOBS.values():
            if job.get("status") == "running":
                job["status"] = "error"
                job["error"] = "服务已停止，任务中断"
