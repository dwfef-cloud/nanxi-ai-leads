# -*- coding: utf-8 -*-
"""知识库 · 采集长尾词：停止 / 保存 / 丢弃 / 中断恢复（2026-12-28）。

- 停止：结束采集引擎进程树，已抓到的联想词先保留（partial），等用户选择是否存入知识库；
- 保存：把已找到的词合并进对应行业 keywords；丢弃：直接作废，不再提示；
- 中断：后端重启 / 采集线程异常退出后，任务状态从 running 自动收尾为 interrupted 并保留已找到的词；
- 持久化：任务状态落盘 jobs.json，重启后 status 仍能查到上次任务。
"""
from __future__ import annotations

import json
import os
import sqlite3
import sys
import time
from pathlib import Path

import pytest

from app import longtail_miner as lm

FAKE_MINER = r'''
import os, sqlite3, sys, time

def arg(name):
    return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else ""

kw = arg("--keyword")
out = arg("--out")
mode = os.environ.get("FAKE_MINER_MODE", "ok")
print("[Miner] 将执行 51 次搜索探测", flush=True)
db = os.path.join(out, "keywords.db")
con = sqlite3.connect(db)
con.execute("CREATE TABLE IF NOT EXISTS keyword_suggestions (suggestion TEXT, root_keyword TEXT, source_query TEXT, captured_at TEXT, rank INTEGER)")
con.execute("DELETE FROM keyword_suggestions WHERE root_keyword=?", (kw,))
for w, q, r in [(kw + "加盟", kw, 2), (kw + "多少钱", kw + " 怎么", 1), (kw + " a", kw + " a", 1)]:
    con.execute("INSERT INTO keyword_suggestions VALUES (?,?,?,?,?)", (w, kw, q, "2026-12-28T14:26:21.000Z", r))
con.commit()
con.close()
print("[拦截成功] '%s' -> 捕获 2 个长尾词 (例如: %s加盟)" % (kw, kw), flush=True)
print("\n[Miner] 探测 (1/51): %s" % kw, flush=True)
if mode == "hang":
    time.sleep(30)
else:
    print("\n[Miner] 探测 (2/51): %s 怎么" % kw, flush=True)
    print("[Miner] 数据库中 '%s' 相关的去重长尾词库总量为: 2 个。" % kw, flush=True)
'''

INDUSTRY = "获客截流（自用）"


@pytest.fixture
def env(tmp_path, monkeypatch):
    fake = tmp_path / "fake_miner.py"
    fake.write_text(FAKE_MINER, encoding="utf-8")
    work = tmp_path / "longtail"
    monkeypatch.setenv("LONGTAIL_WORK_DIR", str(work))
    monkeypatch.setenv("LONGTAIL_STALL_SECONDS", "30")
    monkeypatch.setattr(lm, "_SCRIPT", fake)
    monkeypatch.setattr(lm, "_env_ok", lambda: (True, ""))
    monkeypatch.setattr(lm, "_find_node", lambda: sys.executable)
    monkeypatch.setattr(lm, "_jobs", {})
    monkeypatch.setattr(lm, "_job_order", [])
    monkeypatch.setattr(lm, "_active", {})
    monkeypatch.setattr(lm, "_procs", set())
    monkeypatch.setattr(lm, "_threads", {})
    monkeypatch.setattr(lm, "_loaded", False)
    merged = []
    monkeypatch.setattr(
        lm, "_merge_into_kb",
        lambda industry, core, collected, mined_at: (merged.append((industry, core, collected)) or {
            "added": len(collected["words"]), "updated": 0, "keywords": 10,
            "unique": len(collected["words"]), "filtered": collected["filtered"],
            "rows": collected["rows"], "probesHit": collected["probesHit"],
        }),
    )
    yield {"work": work, "merged": merged}
    for proc in list(lm._procs):
        try:
            if proc.poll() is None:
                lm._kill_pid_tree(proc.pid)
        except Exception:
            pass


def _wait(pred, timeout=12.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if pred():
            return True
        time.sleep(0.05)
    return False


def test_normal_run_marks_done_and_persists(env):
    job = lm.start_mine(INDUSTRY, "获客", 500)
    assert job["status"] == "running"
    assert _wait(lambda: lm.status(industry=INDUSTRY)["status"] == "done")
    view = lm.status(industry=INDUSTRY)
    assert view["result"]["added"] == 2  # 「获客 a」属探针回声被过滤
    assert view["partial"]["available"] is False
    assert len(env["merged"]) == 1
    data = json.loads((env["work"] / "jobs.json").read_text(encoding="utf-8"))
    assert data["jobs"][job["id"]]["status"] == "done"
    assert data["active"] == {}


def test_stop_keeps_partial_and_save_writes_kb(env, monkeypatch):
    monkeypatch.setenv("FAKE_MINER_MODE", "hang")
    lm.start_mine(INDUSTRY, "获客", 500)
    assert _wait(lambda: (lm.status(industry=INDUSTRY) or {}).get("done", 0) >= 1)
    view = lm.stop_mine(industry=INDUSTRY)
    assert view["status"] == "stopped"
    assert view["partial"]["available"] is True
    assert view["partial"]["words"] == 2
    assert view["partial"]["probesHit"] == 3
    assert env["merged"] == []  # 停止时不自动入库

    saved = lm.save_partial(job_id=view["id"])
    assert saved["status"] == "done"
    assert saved["result"]["added"] == 2
    assert saved["partial"]["available"] is False
    assert env["merged"][0][0] == INDUSTRY
    assert env["merged"][0][1] == "获客"
    assert {w["w"] for w in env["merged"][0][2]["words"]} == {"获客加盟", "获客多少钱"}
    # 保存后不允许重复保存
    with pytest.raises(RuntimeError):
        lm.save_partial(job_id=view["id"])


def test_stop_then_discard_marks_cancelled(env, monkeypatch):
    monkeypatch.setenv("FAKE_MINER_MODE", "hang")
    lm.start_mine(INDUSTRY, "获客", 500)
    assert _wait(lambda: (lm.status(industry=INDUSTRY) or {}).get("done", 0) >= 1)
    view = lm.stop_mine(industry=INDUSTRY)
    assert view["status"] == "stopped"
    out = lm.discard_partial(industry=INDUSTRY)
    assert out["status"] == "cancelled"
    assert out["partial"]["available"] is False
    with pytest.raises(RuntimeError):
        lm.save_partial(industry=INDUSTRY)


def test_restart_with_running_job_is_marked_interrupted_and_salvageable(env, monkeypatch):
    monkeypatch.setenv("FAKE_MINER_MODE", "hang")
    monkeypatch.setattr(lm, "_kill_if_node", lambda pid: lm._kill_pid_tree(int(pid)))
    job = lm.start_mine(INDUSTRY, "获客", 500)
    assert _wait(lambda: (lm.status(industry=INDUSTRY) or {}).get("done", 0) >= 1)
    # 模拟后端重启：内存清空、jobs.json 仍是 running
    for obj in ("_jobs", "_job_order", "_active", "_procs", "_threads"):
        monkeypatch.setattr(lm, obj, {} if obj in ("_jobs", "_active", "_threads") else ([] if obj == "_job_order" else set()))
    monkeypatch.setattr(lm, "_loaded", False)

    view = lm.status(industry=INDUSTRY)
    assert view["id"] == job["id"]
    assert view["status"] == "interrupted"
    assert "重启" in view["error"]
    assert view["partial"]["available"] is True
    assert view["partial"]["words"] == 2

    saved = lm.save_partial(industry=INDUSTRY)
    assert saved["status"] == "done"
    assert saved["result"]["added"] == 2
    assert env["merged"][0][1] == "获客"


def test_dead_thread_running_record_becomes_interrupted(env):
    # 构造一条「running 但没有采集线程」的残留任务：status 应自动转为 interrupted 并保留已找到的词
    work = env["work"]
    work.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(work / "keywords.db"))
    con.execute("CREATE TABLE keyword_suggestions (suggestion TEXT, root_keyword TEXT, source_query TEXT, captured_at TEXT, rank INTEGER)")
    con.execute("INSERT INTO keyword_suggestions VALUES ('获客加盟','获客','获客',?,1)", ("2026-12-28T14:26:21.000Z",))
    con.commit()
    con.close()
    (work / "jobs.json").write_text(json.dumps({
        "order": ["lt_x"], "active": {INDUSTRY: "lt_x"},
        "jobs": {"lt_x": {"id": "lt_x", "industry": INDUSTRY, "keyword": "获客", "status": "running", "startedTs": time.time()}},
    }, ensure_ascii=False), encoding="utf-8")
    view = lm.status(industry=INDUSTRY)
    assert view["status"] in ("interrupted",)
    assert view["partial"]["available"] is True
    assert view["partial"]["words"] == 1


def test_salvage_by_keyword_reads_db(env):
    work = env["work"]
    work.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(work / "keywords.db"))
    con.execute("CREATE TABLE keyword_suggestions (suggestion TEXT, root_keyword TEXT, source_query TEXT, captured_at TEXT, rank INTEGER)")
    con.execute("INSERT INTO keyword_suggestions VALUES ('获客加盟','获客','获客',?,1)", ("2026-12-28T14:26:21.000Z",))
    con.execute("INSERT INTO keyword_suggestions VALUES ('沉香手串','沉香','沉香',?,1)", ("2026-12-28T14:26:21.000Z",))
    con.commit()
    con.close()

    info = lm.salvage_status("获客")
    assert info == {"available": True, "words": 1, "probesHit": 1, "rows": 1}
    assert lm.salvage_status("不存在")["available"] is False
    assert lm.salvage_status("")["available"] is False

    result = lm.salvage_save(INDUSTRY, "获客")
    assert result["added"] == 1
    assert env["merged"][0][1] == "获客"
    with pytest.raises(RuntimeError):
        lm.salvage_save(INDUSTRY, "不存在")


def test_stop_without_running_job_returns_existing_state(env):
    assert lm.stop_mine(industry=INDUSTRY) is None
    job = lm.start_mine(INDUSTRY, "获客", 500)
    assert _wait(lambda: lm.status(industry=INDUSTRY)["status"] == "done")
    view = lm.stop_mine(industry=INDUSTRY)
    assert view["status"] == "done"
    assert view["id"] == job["id"]
