# -*- coding: utf-8 -*-
"""把 ops-admin/ 顶层源码（main.js / preload.js / *.html）同步进已安装的 运营后台 的 app.asar。

用法（在 nanxi-ai-leads 目录执行）：
    python ops-admin/patch_asar.py [标签]
目标（存在才处理）：
    D:/软件下载/nanxi-ops-admin/resources/app.asar
    output/运营后台-win-x64/resources/app.asar
改完重启「运营后台」软件生效。
"""
import datetime
import hashlib
import json
import shutil
import struct
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
TAG = sys.argv[1] if len(sys.argv) > 1 else datetime.datetime.now().strftime("%Y%m%d-%H%M")
REPL = {f.name: f.read_bytes() for f in HERE.iterdir()
        if f.is_file() and (f.suffix in {".js", ".html"} and ".bak" not in f.name)}
TARGETS = [
    Path("D:/软件下载/nanxi-ops-admin/resources/app.asar"),
    ROOT / "output" / "运营后台-win-x64" / "resources" / "app.asar",
]


def parse(raw):
    hs = struct.unpack("<I", raw[4:8])[0]
    slen = struct.unpack("<I", raw[12:16])[0]
    return json.loads(raw[16: 16 + slen].decode("utf-8")), 8 + hs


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
        blocks = [hashlib.sha256(content[i: i + block]).hexdigest()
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


def patch(p):
    raw = p.read_bytes()
    hdr, ds = parse(raw)
    files = walk(hdr)
    assert not [1 for _, m in files if m.get("unpacked")], "asar 含 unpacked 条目"
    ordered = sorted(files, key=lambda x: int(x[1]["offset"]))
    fb, changed = [], []
    for name, meta in ordered:
        off, size = int(meta["offset"]), meta["size"]
        content = raw[ds + off: ds + off + size]
        assert len(content) == size, (name, "size mismatch")
        if name in REPL and REPL[name] != content:
            changed.append((name, size, len(REPL[name])))
            content = REPL[name]
        fb.append((name, meta, content))
    if not changed:
        print(f"  {p}: 无差异")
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
        got = raw2[ds2 + int(mm["offset"]): ds2 + int(mm["offset"]) + mm["size"]]
        assert got == content, ("回读不一致", name)
        if "integrity" in mm:
            assert hashlib.sha256(got).hexdigest() == mm["integrity"]["hash"], ("哈希不一致", name)
    print(f"  {p}: {len(raw)} -> {len(out)} bytes，替换 {changed}，备份 {bak.name}")


if __name__ == "__main__":
    for t in TARGETS:
        if t.is_file():
            patch(t)
        else:
            print(f"  跳过（不存在）: {t}")
