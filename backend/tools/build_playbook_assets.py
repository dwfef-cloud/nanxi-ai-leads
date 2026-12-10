"""构建系统内置话术库数据资产（可重复运行）。

来源（相对包根解析，不含盘符绝对路径）：
  1. ui/industry-playbook/data/data.js
     —— 33 行业 / 198 关键词 / 1200 条评论 / 33 交付方案 / 7 合规 / 20 来源
  2. <工作区>/output/persona-scripts-20261207/stage2/formatted-智能体人设与评论话术方案.html
     —— 4 张人设卡 + 3 行业 × 12 条精选评论话术

产出（随包分发）：
  backend/app/playbook_data/playbook.json   全量库（后端读取）
  backend/app/playbook_data/presets.json    人设卡 + 精选话术（后端预置）
  ui/industry-playbook/data/playbook.json  前端静态兜底副本

源表或文档更新后，重跑本脚本即可重建资产。
"""
from __future__ import annotations

import html
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]          # nanxi-ai-leads/
WORKSPACE = ROOT.parent                             # 获客系统开发/
DATA_JS = ROOT / "ui" / "industry-playbook" / "data" / "data.js"
DOC_HTML = (WORKSPACE / "output" / "persona-scripts-20261207" / "stage2"
            / "formatted-智能体人设与评论话术方案.html")
OUT_DIR = ROOT / "backend" / "app" / "playbook_data"
UI_OUT = ROOT / "ui" / "industry-playbook" / "data" / "playbook.json"


def _clean(text: str) -> str:
    return html.unescape(re.sub(r"<[^>]+>", "", text)).strip()


def build_library() -> dict:
    raw = DATA_JS.read_text(encoding="utf-8")
    body = raw[raw.index("=") + 1:].strip().rstrip(";").strip()
    data = json.loads(body)
    required = ("industries", "keywords", "comments", "delivery", "compliance", "sources")
    missing = [k for k in required if not isinstance(data.get(k), list) or not data[k]]
    if missing:
        raise ValueError(f"data.js 缺少数据段：{missing}")
    return {
        "version": "2026-12-08.2",
        "source": "抖音获客系统行业话术关键词汇总表",
        **{k: data[k] for k in required},
    }


CARD_RE = re.compile(
    r'<h2 id="s2c(\d+)">([^<]*)</h2>\s*'
    r'<table class="kv-table">\s*<tbody>(.*?)</tbody>\s*</table>\s*'
    r'<p><strong>提示词全文：</strong>(.*?)</p>', re.S)
KV_RE = re.compile(r"<tr><td>([^<]*)</td><td>([^<]*)</td></tr>")
SECTION_RE = re.compile(r'<h2>([^（<]+)（12 条）</h2>\s*<table>.*?<tbody>(.*?)</tbody>', re.S)
ROW_RE = re.compile(r"<tr><td>([^<]*)</td><td>([^<]*)</td></tr>")

PERSONA_FALLBACK_IDS = {
    "智能体获客": "persona_playbook_通用获客顾问",
    "家装整装": "persona_playbook_家装整装",
    "口腔牙科": "persona_playbook_口腔牙科",
    "招商加盟": "persona_playbook_招商加盟",
}


def build_presets() -> dict:
    doc = DOC_HTML.read_text(encoding="utf-8")
    personas = []
    for num, title, kv_block, prompt in CARD_RE.findall(doc):
        fields = {_clean(k): _clean(v) for k, v in KV_RE.findall(kv_block)}
        name = fields.get("人设别名", "")
        if not name:
            continue
        goal = "；".join(x for x in (fields.get("目标人群"), fields.get("核心需求")) if x)
        personas.append({
            "matchName": name,                       # 预置时按名称升级已有卡，避免重复
            "fallbackId": PERSONA_FALLBACK_IDS.get(name, f"persona_playbook_{name}"),
            "title": _clean(title),
            "category": "custom",
            "name": name,
            "subtitle": "",
            "role": fields.get("身份/职业", ""),
            "goal": goal,
            "style": fields.get("评论风格设定", ""),
            "prompt": _clean(prompt),
            "firstPostGoal": "",
            "firstPostStyle": "",
            "fields": fields,
        })
    if len(personas) != 4:
        raise ValueError(f"人设卡解析异常：期望 4 张，实际 {len(personas)} 张")

    scripts = []
    start = doc.index('id="s3"')
    end = doc.index('id="s4"')
    for industry, body in SECTION_RE.findall(doc[start:end]):
        for kind, text in ROW_RE.findall(body):
            kind, text = _clean(kind), _clean(text)
            if kind and text:
                scripts.append({"industry": _clean(industry), "type": kind, "text": text})
    if len(scripts) != 36:
        raise ValueError(f"精选话术解析异常：期望 36 条，实际 {len(scripts)} 条")

    return {
        "version": "2026-12-08.2",
        "source": "智能体人设与评论话术方案",
        "personas": personas,
        "scripts": scripts,
    }


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    library = build_library()
    presets = build_presets()
    (OUT_DIR / "playbook.json").write_text(
        json.dumps(library, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    (OUT_DIR / "presets.json").write_text(
        json.dumps(presets, ensure_ascii=False, indent=2), encoding="utf-8")
    UI_OUT.write_text(
        json.dumps(library, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print("playbook.json :", len(library["industries"]), "行业 /",
          len(library["keywords"]), "关键词 /", len(library["comments"]), "评论 /",
          len(library["delivery"]), "交付 /", len(library["compliance"]), "合规 /",
          len(library["sources"]), "来源")
    print("presets.json  :", len(presets["personas"]), "人设卡 /",
          len(presets["scripts"]), "精选话术")
    print("输出目录      :", OUT_DIR)


if __name__ == "__main__":
    main()
