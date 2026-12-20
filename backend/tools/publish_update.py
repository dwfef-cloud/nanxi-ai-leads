# -*- coding: utf-8 -*-
"""生成客户端自动更新清单 latest.json，并把安装包一起发布到 COS 下载桶。

用法（包根目录执行）：
  backend/.venv/Scripts/python.exe backend/tools/publish_update.py \
      "desktop/dist/红豆铺AI获客-1.0.22-setup.exe" --notes "修复…；新增…" [--force] [--no-upload]

说明：
- 安装包以 ASCII 键名 hongdoupu-setup-<版本>.exe 上传到 COS 桶根目录，
  URL 走 https://doudouai.top/download/hongdoupu-setup-<版本>.exe（与下载页同域，免 Basic Auth）。
- latest.json 写到安装包同目录并上传为桶根目录 latest.json；
  客户端启动约 10 秒后自动拉取 https://doudouai.top/download/latest.json 检查更新。
- 上传需要环境变量 COS_SECRET_ID / COS_SECRET_KEY（沿用 _dbg/cos_tool.py）。
- 先传 exe、后传 latest.json，避免客户端拿到清单却下不到安装包。
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
COS_TOOL = ROOT / "_dbg" / "cos_tool.py"
DOWNLOAD_BASE = "https://doudouai.top/download/"


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_version(exe: Path) -> str:
    m = re.search(r"(\d+\.\d+\.\d+)", exe.name)
    return m.group(1) if m else ""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("exe", help="electron-builder 生成的 setup.exe 路径")
    ap.add_argument("--version", default="", help="版本号（默认从文件名解析）")
    ap.add_argument("--notes", default="", help="更新说明（显示在更新弹窗正文）")
    ap.add_argument("--title", default="更新说明", help="更新弹窗小标题")
    ap.add_argument("--force", action="store_true", help="强制更新（不显示「以后再说」）")
    ap.add_argument("--no-upload", action="store_true", help="只生成 latest.json，不上传")
    ap.add_argument("--out", default="", help="latest.json 输出路径（默认安装包同目录）")
    args = ap.parse_args()

    exe = Path(args.exe).resolve()
    if not exe.is_file():
        print("安装包不存在:", exe)
        return 1
    version = (args.version or parse_version(exe)).strip()
    if not version:
        print("无法从文件名解析版本号，请传 --version")
        return 1

    key = f"hongdoupu-setup-{version}.exe"
    url = DOWNLOAD_BASE + key
    manifest = {
        "version": version,
        "url": url,
        "title": args.title,
        "notes": args.notes or f"新版本 v{version} 已发布，建议尽快更新。",
        "force": bool(args.force),
        "sha256": sha256_of(exe),
        "size": exe.stat().st_size,
    }
    out = Path(args.out).resolve() if args.out else exe.parent / "latest.json"
    out.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print("MANIFEST:", out)
    print(json.dumps(manifest, ensure_ascii=False, indent=2))

    if args.no_upload:
        return 0
    if not (os.environ.get("COS_SECRET_ID") and os.environ.get("COS_SECRET_KEY")):
        print("\n[未上传] 缺少环境变量 COS_SECRET_ID / COS_SECRET_KEY。")
        print("设置后重新运行，或手动执行：")
        print(f'  python _dbg/cos_tool.py put "{exe}" {key}')
        print(f'  python _dbg/cos_tool.py put "{out}" latest.json')
        return 2

    py = sys.executable
    for local, cos_key in ((str(exe), key), (str(out), "latest.json")):
        print(f"\n==> 上传 {cos_key} ...", flush=True)
        r = subprocess.run([py, str(COS_TOOL), "put", local, cos_key])
        if r.returncode != 0:
            print("上传失败:", cos_key)
            return 1
    print("\n发布完成：", url)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
