#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
build_patch.py -- 生成文件级增量更新包（配合 desktop/patch-updater.js）

用法：
  python build_patch.py \
      --old <旧版本 resources 目录> \
      --new <新版本 resources 目录> \
      --version 1.0.24 \
      --base-url https://hongdoupu-download-1490863071.cos.ap-guangzhou.myqcloud.com/patch/1.0.24 \
      --out <输出目录> \
      [--write-latest <latest.json 路径>] \
      [--full-exe-url https://doudouai.top/download/hongdoupu-setup-1.0.24.exe] \
      [--full-sha256 <sha256>] [--full-size 12345678] \
      [--notes "更新说明"] [--force]

输出目录结构（可直接整个上传 COS）：
  <out>/patch.json
  <out>/files/ui/<相对路径>
  <out>/files/backend/<相对路径>
  <out>/files/asar/app.asar

patch.json 中每个文件的 url = <base-url>/files/<target>/<相对路径>（路径用 / 分隔）。

--write-latest 会把 latest.json 写成指向 patch 清单的版本：
  patch.json 本体也上传到 <base-url>/patch.json，latest.json 的 url 指向它。
  若同时给了 --full-exe-url，则 latest.json 仍写全量安装包（patch 供手动/回退使用），
  此时 patch.json 里 kind=patch 但不上线为默认更新。

比较规则：
  - 只比较 ui/、backend/ 两个目录与 app.asar
  - backend 忽略 __pycache__/*.pyc、*.bak*、.venv 等噪声
  - 文件名相同但内容 sha256 不同 => 变更；新增文件也算变更
  - 删除的文件不处理（增量更新只做覆盖/新增，不做删除，避免误删数据）
"""
import argparse
import fnmatch
import hashlib
import json
import os
import shutil
import sys
from pathlib import Path

BACKEND_IGNORE_DIRS = {"__pycache__", ".venv", ".pytest_cache", "logs", "data"}
BACKEND_IGNORE_SUFFIX = (".pyc", ".bak", ".log", ".db")
UI_IGNORE_DIRS = {"_verify", "__pycache__"}
UI_IGNORE_SUFFIX = (".bak", ".old")

# backend/tools 下只有启动必需的脚本允许进补丁；测试脚本、密钥脚本、json 仍排除。
# 2026-12-21：prepare_live_stream_scope.py / prepare_comment_like_scope.py 曾被误判为测试脚本
# 从安装包和补丁中一并排除，导致客户机点「启动评论获客任务」报「任务配置校验失败」。
BACKEND_TOOLS_PATCH_ALLOW = ("tools/prepare_live_stream_scope.py",
                              "tools/prepare_comment_like_scope.py",
                              "tools/prepare_live_workflow_scope.py")


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def iter_files(root: Path, ignore_dirs, ignore_suffix):
    if not root.exists():
        return
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in ignore_dirs]
        for fn in filenames:
            if fn.endswith(ignore_suffix):
                continue
            fp = Path(dirpath) / fn
            rel = fp.relative_to(root).as_posix()
            yield rel, fp


def snapshot(root: Path, sub: str, ignore_dirs, ignore_suffix, tools_allow=None):
    base = root / sub
    snap = {}
    for rel, fp in iter_files(base, ignore_dirs, ignore_suffix):
        # tools 目录：默认整目录排除；显式给出 tools_allow 时只放行白名单脚本。
        if rel.startswith("tools/"):
            if tools_allow is None or rel not in tools_allow:
                continue
        try:
            snap[rel] = (sha256_file(fp), fp.stat().st_size, fp)
        except OSError:
            pass
    return snap


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--old", required=True, help="旧版本 resources 目录（含 ui/ backend/ app.asar）")
    ap.add_argument("--new", required=True, help="新版本 resources 目录")
    ap.add_argument("--version", required=True)
    ap.add_argument("--base-url", required=True, help="变更文件基址，如 https://.../patch/1.0.24")
    ap.add_argument("--out", required=True, help="输出目录")
    ap.add_argument("--write-latest", default="", help="可选：要写入的 latest.json 路径")
    ap.add_argument("--full-exe-url", default="", help="可选：全量安装包 URL（写 latest 时作为兜底）")
    ap.add_argument("--full-sha256", default="")
    ap.add_argument("--full-size", type=int, default=0)
    ap.add_argument("--notes", default="")
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()

    old = Path(args.old)
    new = Path(args.new)
    out = Path(args.out)
    base = args.base_url.rstrip("/")

    if not new.exists():
        print("ERROR: new dir not found:", new); return 2

    out.mkdir(parents=True, exist_ok=True)
    files_out = out / "files"
    for t in ("ui", "backend", "asar"):
        (files_out / t).mkdir(parents=True, exist_ok=True)

    manifest_files = []
    total_size = 0

    def add(target, rel, digest, size, src):
        nonlocal total_size
        dest = files_out / target / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dest)
        url = base + "/files/" + target + "/" + rel
        manifest_files.append({
            "target": target,
            "path": rel,
            "url": url,
            "sha256": digest,
            "size": size,
        })
        total_size += size
        print("  +", target, rel, size)

    print("== ui ==")
    old_ui = snapshot(old, "ui", UI_IGNORE_DIRS, UI_IGNORE_SUFFIX)
    new_ui = snapshot(new, "ui", UI_IGNORE_DIRS, UI_IGNORE_SUFFIX)
    for rel, (digest, size, src) in sorted(new_ui.items()):
        if rel not in old_ui or old_ui[rel][0] != digest:
            add("ui", rel, digest, size, src)

    print("== backend ==")
    old_be = snapshot(old, "backend", BACKEND_IGNORE_DIRS, BACKEND_IGNORE_SUFFIX, BACKEND_TOOLS_PATCH_ALLOW)
    new_be = snapshot(new, "backend", BACKEND_IGNORE_DIRS, BACKEND_IGNORE_SUFFIX, BACKEND_TOOLS_PATCH_ALLOW)
    for rel, (digest, size, src) in sorted(new_be.items()):
        if rel not in old_be or old_be[rel][0] != digest:
            add("backend", rel, digest, size, src)

    print("== asar ==")
    old_asar = old / "app.asar"
    new_asar = new / "app.asar"
    if new_asar.exists():
        nd = sha256_file(new_asar)
        od = sha256_file(old_asar) if old_asar.exists() else ""
        if nd != od:
            add("asar", "app.asar", nd, new_asar.stat().st_size, new_asar)
        else:
            print("  = app.asar unchanged")
    else:
        print("  ! new app.asar missing, skip")

    patch = {
        "version": args.version.strip().lstrip("v"),
        "kind": "patch",
        "notes": args.notes or ("增量更新 v" + args.version),
        "force": bool(args.force),
        "fileCount": len(manifest_files),
        "totalSize": total_size,
        "files": manifest_files,
    }
    patch_path = out / "patch.json"
    patch_path.write_text(json.dumps(patch, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\npatch.json ->", patch_path)
    print("files:", len(manifest_files), "total:", total_size, "bytes")

    if args.write_latest:
        latest = Path(args.write_latest)
        latest.parent.mkdir(parents=True, exist_ok=True)
        if args.full_exe_url:
            doc = {
                "version": args.version.strip().lstrip("v"),
                "url": args.full_exe_url,
                "sha256": args.full_sha256,
                "size": args.full_size,
                "notes": args.notes or ("v" + args.version),
                "force": bool(args.force),
            }
        else:
            # 默认走增量：latest 指向 patch.json（需把 patch.json 上传到 base-url/patch.json）
            doc = {
                "version": args.version.strip().lstrip("v"),
                "kind": "patch",
                "url": base + "/patch.json",
                "notes": args.notes or ("增量更新 v" + args.version),
                "force": bool(args.force),
            }
        latest.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
        print("latest.json ->", latest)

    return 0


if __name__ == "__main__":
    sys.exit(main())
