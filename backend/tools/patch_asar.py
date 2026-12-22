# -*- coding: utf-8 -*-
"""把 desktop/ 下的 JS 同步进两份 app.asar（含 SHA256 integrity 重算）。

为什么需要：打包版的桌面壳代码在 resources/app.asar 里，不是明文目录。
改完 desktop/*.js 只同步 resources/backend、resources/ui 是不够的，
Electron 仍然加载 asar 里的旧模块（私信、点赞等写动作全部走这里）。

用法（在包根目录执行）：
    backend/.venv/Scripts/python.exe backend/tools/patch_asar.py [标签]

脚本会：
  1. 找出 desktop/ 顶层所有 .js，与 asar 内同名文件比对；
  2. 只替换内容不同的文件，重新计算每个文件的 offset / size / integrity；
  3. 覆盖前备份 app.asar.bak-<标签>，回读校验内容与哈希；
  4. 同时处理 dist/win-unpacked 与 %LOCALAPPDATA% 安装版两份。

注意：asar 是启动时加载的，改完必须重启桌面壳才生效。
"""
import struct
import json
import hashlib
import shutil
import sys
import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DEV = ROOT / "desktop"
TAG = sys.argv[1] if len(sys.argv) > 1 else datetime.datetime.now().strftime("%Y%m%d-%H%M")


def parse(raw):
    hs = struct.unpack("<I", raw[4:8])[0]
    slen = struct.unpack("<I", raw[12:16])[0]
    return json.loads(raw[16 : 16 + slen].decode("utf-8")), 8 + hs


def walk(node, prefix=""):
    out = []
    for k, v in node.get("files", {}).items():
        out += walk(v, prefix + k + "/") if "files" in v else [(prefix + k, v)]
    return out


def build(hdr, fb):
    offset, buf = 0, bytearray()
    for _name, meta, content in fb:
        meta["offset"] = str(offset)
        meta["size"] = len(content)
        block = meta.get("integrity", {}).get("blockSize", 4194304)
        h = hashlib.sha256(content).hexdigest()
        blocks = [hashlib.sha256(content[i : i + block]).hexdigest()
                  for i in range(0, len(content), block)] or [h]
        if "integrity" in meta:
            meta["integrity"] = {"algorithm": "SHA256", "hash": h,
                                 "blockSize": block, "blocks": blocks}
        buf += content
        offset += len(content)
    jb = json.dumps(hdr, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    pad = (4 - (len(jb) % 4)) % 4
    payload = 4 + len(jb) + pad
    hb = struct.pack("<I", payload) + struct.pack("<I", len(jb)) + jb + b"\0" * pad
    return struct.pack("<I", 4) + struct.pack("<I", len(hb)) + hb + bytes(buf)


def patch(path, repl):
    p = Path(path)
    raw = p.read_bytes()
    hdr, ds = parse(raw)
    files = walk(hdr)
    assert not [1 for _, m in files if m.get("unpacked")], "asar 含 unpacked 条目，需单独处理"
    ordered = sorted(files, key=lambda x: int(x[1]["offset"]))
    # 版本号以 desktop/package.json 为准同步进 asar：否则增量补丁覆盖 asar 后
    # app.getVersion() 仍是旧版本，客户端会反复弹出同一个更新提示。
    dev_version = str(json.loads((DEV / "package.json").read_text(encoding="utf-8")).get("version") or "").strip()
    if dev_version:
        for _name, _meta in ordered:
            if _name == "package.json":
                _c = raw[ds + int(_meta["offset"]) : ds + int(_meta["offset"]) + _meta["size"]]
                _obj = json.loads(_c.decode("utf-8"))
                if _obj.get("version") != dev_version:
                    _obj["version"] = dev_version
                    repl = dict(repl)
                    repl["package.json"] = (json.dumps(_obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
                break
    fb, changed, added = [], [], []
    names = set()
    for name, meta in ordered:
        off, size = int(meta["offset"]), meta["size"]
        content = raw[ds + off : ds + off + size]
        assert len(content) == size, (name, "size mismatch")
        names.add(name)
        if name in repl and repl[name] != content:
            changed.append((name, size, len(repl[name])))
            content = repl[name]
        fb.append((name, meta, content))
    # desktop/ 下新增的 .js（asar 里原本没有的）：只补主进程真正 require 到的模块，
    # 不把开发/构建脚本（_probe_ui.js、prepare-python-runtime.js 等）一股脑塞进去。
    import re as _re
    needed = set()
    for _data in repl.values():
        for _m in _re.finditer(rb"""require\(\s*["']\./([^"']+)["']\s*\)""", _data):
            _p = _m.group(1).decode("utf-8", "ignore")
            if not _p.endswith(".js"):
                _p += ".js"
            needed.add(_p)
    for name in sorted(repl):
        if name in names or name not in needed:
            continue
        content = repl[name]
        block = 4194304
        meta = {
            "size": len(content),
            "offset": "0",
            "integrity": {
                "algorithm": "SHA256",
                "hash": hashlib.sha256(content).hexdigest(),
                "blockSize": block,
                "blocks": [hashlib.sha256(content[i : i + block]).hexdigest()
                           for i in range(0, len(content), block)]
                          or [hashlib.sha256(content).hexdigest()],
            },
        }
        hdr.setdefault("files", {})[name] = meta
        fb.append((name, meta, content))
        added.append((name, len(content)))
        changed.append((name, 0, len(content)))
    if not changed:
        print(f"  {p.name}: 无差异，跳过")
        return
    out = build(hdr, fb)
    bak = Path(str(p) + ".bak-" + TAG)
    shutil.copy2(p, bak)
    p.write_bytes(out)
    raw2 = p.read_bytes()
    hdr2, ds2 = parse(raw2)
    m2 = dict(walk(hdr2))
    for name, _meta, content in fb:
        mm = m2[name]
        got = raw2[ds2 + int(mm["offset"]) : ds2 + int(mm["offset"]) + mm["size"]]
        assert got == content, ("回读不一致", name)
        if "integrity" in mm:
            assert hashlib.sha256(got).hexdigest() == mm["integrity"]["hash"], ("哈希不一致", name)
    for name, a, b in changed:
        if a == 0:
            print(f"  新增 {name}: {b} bytes")
        else:
            print(f"  替换 {name}: {a} -> {b} bytes")
    print(f"  {p.name}: {len(raw)} -> {len(out)} bytes，校验通过，备份 {bak.name}")


repl = {f.name: f.read_bytes() for f in DEV.glob("*.js") if f.is_file()}
targets = [
    ROOT / "desktop/dist/win-unpacked/resources/app.asar",
    Path.home() / "AppData/Local/Programs/nanxi-desktop-shell/resources/app.asar",
    # 现场实际在跑的绿色副本（快速启动器指向这里，不在默认打包输出目录）
    Path("D:/软件下载/nanxi-desktop-shell/resources/app.asar"),
]
for t in targets:
    if t.exists():
        print("==>", t, flush=True)
        patch(t, repl)
    else:
        print("  缺失，跳过:", t)
