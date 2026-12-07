import json
import os
from openpyxl import load_workbook

SRC = r"D:\workbuddy\3、获客系统\获客系统开发\抖音获客系统行业话术关键词汇总表.xlsx"
OUT = r"D:\workbuddy\3、获客系统\获客系统开发\nanxi-ai-leads\ui-demo\industry-playbook\data"

MAPPING = [
    ("行业总表", "industries.json"),
    ("关键词库", "keywords.json"),
    ("1200评论库", "comments.json"),
    ("产品化交付表", "delivery.json"),
    ("合规红线", "compliance.json"),
    ("来源", "sources.json"),
]

os.makedirs(OUT, exist_ok=True)
wb = load_workbook(SRC, read_only=True, data_only=True)

for sheet_name, filename in MAPPING:
    ws = wb[sheet_name]
    rows = ws.iter_rows(values_only=True)
    headers = [str(h) if h is not None else "" for h in next(rows)]
    records = []
    for row in rows:
        if all(v is None or v == "" for v in row):
            continue
        records.append({h: ("" if v is None else v) for h, v in zip(headers, row)})
    path = os.path.join(OUT, filename)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(records, f, ensure_ascii=False)
    print(f"{filename}: {len(records)} records, {os.path.getsize(path)} bytes")
