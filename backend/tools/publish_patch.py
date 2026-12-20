# -*- coding: utf-8 -*-
"""
publish_patch.py -- 一键发布增量补丁到 COS（配合 build_patch.py / patch-updater.js）

流程：
  1. 调用 build_patch.py 生成 patch.json + files/（可选，--skip-build 跳过）
  2. 把 files/ 下所有文件 + patch.json 上传到 COS 的 patch/<version>/ 目录
  3. 生成 latest.json 指向 patch.json 并上传为桶根目录 latest.json（客户端据此增量更新）
  4. 可选：同时上传全量 setup.exe 作为兜底（--full-exe）

用法（包根目录执行）：
  backend/.venv/Scripts/python.exe backend/tools/publish_patch.py \
      --old <旧resources> --new <新resources> --version 1.0.24 \
      --notes "增量更新说明" [--force] [--full-exe desktop/dist/红豆铺AI获客-1.0.24-setup.exe]

  build_patch.py 已生成好补丁时：
  ... publish_patch.py --patch-dir <build_patch 的 --out 目录> --version 1.0.24 [--notes ...]

COS 键名：
  patch/<version>/patch.json
  patch/<version>/files/<target>/<path>
  latest.json                       -> 指向 patch/<version>/patch.json（增量）
  hongdoupu-setup-<version>.exe     -> 可选全量兜底

上传需要环境变量 COS_SECRET_ID / COS_SECRET_KEY。
先传文件、后传 latest.json，避免客户端拿到清单却下不到补丁。
"""
import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
COS_TOOL = ROOT / "_dbg" / "cos_tool.py"
BUILD_SCRIPT = ROOT / "backend" / "tools" / "build_patch.py"
DOWNLOAD_BASE = "https://doudouai.top/download/"
COS_PATCH_BASE = DOWNLOAD_BASE + "patch/"


def sha256_of(p: Path) -> str:
    import hashlib
    h = hashlib.sha256()
    with p.open("rb") as f:
        for c in iter(lambda: f.read(1 << 20), b""):
            h.update(c)
    return h.hexdigest()


def cos_put(py, local: Path, key: str) -> bool:
    print(f"  ==> {key} ...", flush=True)
    r = subprocess.run([py, str(COS_TOOL), "put", str(local), key])
    if r.returncode != 0:
        print("  上传失败:", key)
        return False
    return True


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--old", default="", help="旧版本 resources 目录（build_patch 用）")
    ap.add_argument("--new", default="", help="新版本 resources 目录（build_patch 用）")
    ap.add_argument("--patch-dir", default="", help="已生成好的补丁目录（跳过 build）")
    ap.add_argument("--version", required=True)
    ap.add_argument("--notes", default="")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--full-exe", default="", help="可选：全量安装包，作为兜底上传")
    ap.add_argument("--no-upload", action="store_true", help="只生成不上传")
    args = ap.parse_args()

    version = args.version.strip().lstrip("v")
    patch_dir = Path(args.patch_dir).resolve() if args.patch_dir else (ROOT / "backend" / "tools" / "_patch_build" / version)
    py = sys.executable

    if not args.patch_dir:
        if not (args.old and args.new):
            print("需要 --old 与 --new，或直接给 --patch-dir")
            return 1
        patch_dir.mkdir(parents=True, exist_ok=True)
        base_url = COS_PATCH_BASE + version
        cmd = [py, str(BUILD_SCRIPT), "--old", args.old, "--new", args.new,
               "--version", version, "--base-url", base_url, "--out", str(patch_dir)]
        if args.notes:
            cmd += ["--notes", args.notes]
        if args.force:
            cmd += ["--force"]
        print("== 生成补丁 ==")
        if subprocess.run(cmd).returncode != 0:
            return 1

    patch_json = patch_dir / "patch.json"
    if not patch_json.is_file():
        print("找不到 patch.json:", patch_json)
        return 1

    # 生成 latest.json 指向 patch.json
    latest = {
        "version": version,
        "kind": "patch",
        "url": COS_PATCH_BASE + version + "/patch.json",
        "notes": args.notes or ("增量更新 v" + version),
        "force": bool(args.force),
    }
    latest_path = patch_dir / "latest.json"
    latest_path.write_text(json.dumps(latest, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\n== latest.json ==")
    print(json.dumps(latest, ensure_ascii=False, indent=2))

    if args.no_upload:
        print("\n[未上传] --no-upload")
        return 0
    if not (os.environ.get("COS_SECRET_ID") and os.environ.get("COS_SECRET_KEY")):
        print("\n[未上传] 缺少 COS_SECRET_ID / COS_SECRET_KEY")
        return 2

    print("\n== 上传补丁文件 ==")
    files_root = patch_dir / "files"
    to_upload = []
    if files_root.exists():
        for fp in sorted(files_root.rglob("*")):
            if fp.is_file():
                rel = fp.relative_to(patch_dir).as_posix()
                to_upload.append((fp, "patch/" + version + "/" + rel))
    to_upload.append((patch_json, f"patch/{version}/patch.json"))

    # 可选全量兜底，先传（大文件慢），再传小文件，最后传 latest.json
    if args.full_exe:
        exe = Path(args.full_exe).resolve()
        if exe.is_file():
            print("\n== 上传全量兜底 ==")
            if not cos_put(py, exe, f"hongdoupu-setup-{version}.exe"):
                return 1

    for local, key in to_upload:
        if not cos_put(py, local, key):
            return 1

    print("\n== 上传 latest.json（最后，客户端据此检查更新） ==")
    if not cos_put(py, latest_path, "latest.json"):
        return 1

    print("\n发布完成：", latest["url"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
