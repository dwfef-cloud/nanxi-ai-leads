import json
from pathlib import Path

base = Path(r"D:\workbuddy\3、获客系统\获客系统开发\nanxi-ai-leads\ui-demo\industry-playbook\data")
files = {
    "industries": "industries.json",
    "keywords": "keywords.json",
    "comments": "comments.json",
    "delivery": "delivery.json",
    "compliance": "compliance.json",
    "sources": "sources.json",
}

payload = {}
for key, name in files.items():
    with (base / name).open("r", encoding="utf-8") as f:
        payload[key] = json.load(f)

out = base / "data.js"
with out.open("w", encoding="utf-8") as f:
    f.write("window.PLAYBOOK_DATA = ")
    json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    f.write(";\n")

print(f"data.js: {out.stat().st_size} bytes")
