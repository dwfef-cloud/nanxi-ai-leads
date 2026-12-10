"""文案与标题生成：把「IP 深度学习」那几步接上系统里已有的模型配置。

为什么不让模型自由发挥
----------------------
口播稿在抖音上有一条硬约束：不能出现联系方式、不能诱导站外、不能夸大承诺。
模型自由发挥时最爱写"官方""第一""保证"，这些既踩合规也踩平台风控。所以
prompt 里把禁用项写死，并且把产物限定成一个 JSON 结构——前端一次拿到
文案 / 标题 / 标签，不用分三次请求。

模型未配置时直接报「去系统设置里填模型」，不返回占位文案。用户看到假文案
会以为功能坏了，比看到明确的配置提示更糟。
"""

from __future__ import annotations

import json
import re

from app import ai_personas

KINDS = {
    "oral": "口播文案",
    "sales": "带货文案",
    "story": "故事文案",
    "knowledge": "干货文案",
}

STYLES = {
    "persona": "人设型（第一人称，讲自己的经历与判断）",
    "knowledge": "干货型（先给结论，再给 2-3 条可执行做法）",
    "emotion": "情绪型（先共情痛点，再给出口）",
}

_FORBIDDEN = (
    "禁止出现：手机号/微信号/二维码/任何联系方式、引导私信或加群、"
    "「第一」「最」「国家级」等极限词、收益承诺、医疗与金融效果承诺、"
    "emoji、话题标签（#）。"
)


def _cfg(db_path: str) -> dict:
    return ai_personas._llm_settings(db_path)


def model_ready(db_path: str) -> dict:
    cfg = _cfg(db_path)
    return {
        "configured": bool(str(cfg.get("api_key") or "").strip()),
        "model": cfg.get("model") or "",
        "reason": "" if cfg.get("api_key") else "还没有配置模型凭据（系统设置 → AI 模型）",
    }


def _ask(db_path: str, prompt: str, *, max_tokens_hint: str = "") -> dict:
    cfg = _cfg(db_path)
    if not str(cfg.get("api_key") or "").strip():
        return {"success": False, "error": "还没有配置模型凭据：请到「系统设置 → AI 模型」填写服务地址与密钥"}
    try:
        raw = ai_personas._call_chat(cfg, prompt)
    except Exception as exc:  # noqa: BLE001 - 模型侧错误已翻译成人话，直接把 message 透出
        return {"success": False, "error": str(exc) or "模型调用失败"}
    data = _parse_json(raw)
    if data is None:
        return {"success": False, "error": f"模型返回的不是 JSON（{max_tokens_hint}）：{raw[:160]}"}
    return {"success": True, "data": data, "raw": raw}


def _parse_json(raw: str) -> dict | None:
    text = str(raw or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z]*\n?", "", text)
        text = re.sub(r"\n?```$", "", text).strip()
    try:
        data = json.loads(text)
        return data if isinstance(data, dict) else None
    except ValueError:
        pass
    start, end = text.find("{"), text.rfind("}")
    if 0 <= start < end:
        try:
            data = json.loads(text[start:end + 1])
            return data if isinstance(data, dict) else None
        except ValueError:
            return None
    return None


def _clean(text: str, limit: int = 3000) -> str:
    body = str(text or "").replace("\r", "").strip()
    body = re.sub(r"#\S+", "", body)          # 话题标签由标题模块单独生成
    body = re.sub(r"\n{3,}", "\n\n", body)
    return body[:limit]


def generate_script(db_path: str, payload: dict) -> dict:
    """按行业/产品/卖点/风格生成口播稿，同时给 3 个备选标题。"""
    data = payload or {}
    kind = KINDS.get(str(data.get("kind") or "oral"), KINDS["oral"])
    style = STYLES.get(str(data.get("style") or "persona"), STYLES["persona"])
    target = max(80, min(3000, int(data.get("targetChars") or 300)))
    audience = str(data.get("audience") or "").strip()
    product = str(data.get("product") or "").strip()
    selling = str(data.get("selling") or "").strip()
    extra = str(data.get("extra") or "").strip()
    reference = str(data.get("reference") or "").strip()

    if not any((audience, product, selling)):
        return {"success": False, "error": "至少填「行业+人设」「产品/业务」「卖点+价格」里的两项，模型才有依据"}

    prompt = (
        f"你是一个给实体店老板写抖音{kind}的编导。写一条 {target} 字左右的口播稿。\n"
        f"行业与人设：{audience or '（未填）'}\n"
        f"产品或业务：{product or '（未填）'}\n"
        f"卖点与价格：{selling or '（未填）'}\n"
        f"其他要求：{extra or '（无）'}\n"
        f"表达风格：{style}\n"
    )
    if reference:
        prompt += f"参考对标文案（只学结构和语气，不要照抄句子）：\n{reference[:800]}\n"
    prompt += (
        "\n写作要求：\n"
        "1. 开头 2 秒必须给出钩子（具体场景或反常识结论），不要自我介绍开场；\n"
        "2. 全篇口语短句，一句不超过 25 字，按自然停顿断句；\n"
        "3. 中间给 2-3 个具体做法，带数字或时间；\n"
        "4. 结尾一句轻引导（邀请评论或关注），不硬推销；\n"
        f"5. {_FORBIDDEN}\n"
        '6. 只输出 JSON：{"script":"口播稿全文","titles":["标题1","标题2","标题3"]}，'
        "标题各不超过 22 字，不要加引号之外的说明。"
    )
    result = _ask(db_path, prompt, max_tokens_hint="script")
    if not result.get("success"):
        return result
    body = _clean(result["data"].get("script") or "")
    if len(body) < 20:
        return {"success": False, "error": "模型返回的文案太短，请重试或换一种风格"}
    titles = [str(t).strip()[:40] for t in (result["data"].get("titles") or []) if str(t).strip()][:3]
    return {"success": True, "script": body, "titles": titles, "chars": len(body), "model": _cfg(db_path).get("model")}


def generate_meta(db_path: str, payload: dict) -> dict:
    """生成标题 / 标签 / 四类关键词，供「标题标签关键词」卡片使用。"""
    script = str((payload or {}).get("script") or "").strip()
    if len(script) < 15:
        return {"success": False, "error": "先有口播稿，才有依据生成标题与关键词"}
    topic = str((payload or {}).get("audience") or "").strip()
    prompt = (
        "下面是一条抖音口播稿，请按平台习惯产出发布用的标题、标签和关键词。\n"
        f"账号定位：{topic or '（未填）'}\n"
        f"口播稿：\n{script[:1200]}\n\n"
        "要求：\n"
        "1. titles：3 条标题，每条不超过 22 字，口语化，不带极限词；\n"
        "2. tags：5 个话题标签，不带 # 号；\n"
        "3. keywords：分四类各 4 个——core（重点词/截流词）、desc（描述词）、"
        "action（行动词）、emotion（情感词），都从这条稿子的真实内容里取；\n"
        '4. 只输出 JSON：{"titles":[],"tags":[],"keywords":{"core":[],"desc":[],"action":[],"emotion":[]}}。'
    )
    result = _ask(db_path, prompt, max_tokens_hint="meta")
    if not result.get("success"):
        return result
    data = result["data"]
    keywords = data.get("keywords") or {}
    out = {
        "titles": [str(t).strip()[:40] for t in (data.get("titles") or [])][:3],
        "tags": [str(t).strip().lstrip("#")[:20] for t in (data.get("tags") or [])][:6],
        "keywords": {
            key: [str(w).strip()[:10] for w in (keywords.get(key) or []) if str(w).strip()][:6]
            for key in ("core", "desc", "action", "emotion")
        },
    }
    if not out["titles"] and not out["tags"]:
        return {"success": False, "error": "模型没有给出可用的标题，请重试"}
    return {"success": True, **out}


def polish(db_path: str, payload: dict) -> dict:
    """改写：保留信息点，压到目标字数，更口语。"""
    text = str((payload or {}).get("script") or "").strip()
    if len(text) < 15:
        return {"success": False, "error": "先把文案写出来（至少 15 字）再改写"}
    target = max(80, min(3000, int((payload or {}).get("targetChars") or len(text))))
    prompt = (
        f"把下面的口播稿改写到 {target} 字左右：保留全部信息点，句子更短更口语，"
        "去掉书面词与重复表达，不要加新事实。\n"
        f"原稿：\n{text[:2000]}\n\n"
        f"{_FORBIDDEN}\n"
        '只输出 JSON：{"script":"改写后的稿子"}。'
    )
    result = _ask(db_path, prompt, max_tokens_hint="polish")
    if not result.get("success"):
        return result
    body = _clean(result["data"].get("script") or "")
    if len(body) < 10:
        return {"success": False, "error": "改写结果为空，请重试"}
    return {"success": True, "script": body, "chars": len(body)}


def compliance(db_path: str, payload: dict) -> dict:
    """合规审查 + 直接给出改好的稿子（用户要的是能发的版本，不是一份报告）。"""
    text = str((payload or {}).get("script") or "").strip()
    if len(text) < 10:
        return {"success": False, "error": "先把文案写出来再审查"}
    prompt = (
        "你是抖音口播稿的合规审核。检查下面这段稿子是否踩线：极限词、收益承诺、"
        "联系方式或引流、医疗/金融效果承诺、未标注的广告代言口吻。\n"
        f"原稿：\n{text[:2000]}\n\n"
        '只输出 JSON：{"issues":["问题1","问题2"],"script":"改好的完整稿子"}；'
        "没问题时 issues 为空数组，script 原样返回。改写只能删改，不能新增事实。"
    )
    result = _ask(db_path, prompt, max_tokens_hint="compliance")
    if not result.get("success"):
        return result
    data = result["data"]
    issues = [str(i).strip()[:80] for i in (data.get("issues") or []) if str(i).strip()]
    body = _clean(data.get("script") or text)
    return {"success": True, "issues": issues, "script": body, "changed": body.strip() != text.strip()}
