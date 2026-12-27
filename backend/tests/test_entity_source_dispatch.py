"""线索采集「采集来源」与壳指令的对齐（2026-12-25）。

前端采集来源值（index bundle 常量）：
  video_search / video_recommend / video_like / video_specific /
  author_profile / user / following / mutual / group_members / comment_visibility / live

当前 run_entity 真正实现的只有 video_search（MediaCrawler）、video_specific、
author_profile（壳 read-author-works），以及 comment_visibility 走 visibility。
本文件锁定：
1. author_profile（前端「指定博主」的实际值）必须进入 read-author-works 分支；
2. 分享文案粘贴进「指定视频」时只下发真实链接，不能把「9-」这类文字当视频地址。
"""
from __future__ import annotations

from app.runtime import runners

AUTHOR_URL = "https://www.douyin.com/user/MS4wLjABAAAAMcagxu0-joZAZwv5j_DEZYGkGu2TA6lE3azy0i2BCdI"
VIDEO_URL = "https://www.douyin.com/video/7301234567890123456"


def _ctx(tmp_path):
    return runners.Ctx(kind="entity", db_path=tmp_path / "x.db", task_id="t1",
                       name="线索采集", account_id="acc1", run_id="r1")


def _patch_store(monkeypatch):
    monkeypatch.setattr(runners, "log", lambda *a, **k: None)
    monkeypatch.setattr(runners, "_evt", lambda *a, **k: None)
    monkeypatch.setattr(runners, "_finish", lambda *a, **k: None)
    monkeypatch.setattr(runners.store, "cycle_begin", lambda *a, **k: 1)
    monkeypatch.setattr(runners.store, "cycle_end", lambda *a, **k: None)
    monkeypatch.setattr(runners.store, "entity_seen_ids", lambda *a, **k: set())
    monkeypatch.setattr(runners.store, "entity_seen_mark", lambda *a, **k: None)


def test_author_profile_source_uses_mediacrawler_creator(tmp_path, monkeypatch):
    """指定博主：改走 MediaCrawler creator 模式（不再下发壳 read-author-works）。"""
    from app.runtime import mediacrawler_engine as mc

    _patch_store(monkeypatch)
    leads = _patch_leads(monkeypatch)
    calls = []

    def fake_creator(ctx, author_urls, video_max, comment_limit, cfg, **kw):
        calls.append({"authorUrls": author_urls, "videoMax": video_max,
                      "commentLimit": comment_limit, "excludePinned": kw.get("exclude_pinned")})
        if kw.get("on_live_counts"):
            kw["on_live_counts"](1, 1)
        return {"ok": True, "items": [
            {"url": VIDEO_URL, "title": "作品一", "author": "某博主",
             "videoId": "7301234567890123456"}],
            "comments": [{"text": "怎么卖", "nickname": "潜客A", "videoId": "7301234567890123456",
                          "commentId": "c1", "videoUrl": VIDEO_URL}]}

    monkeypatch.setattr(mc, "run_creator", fake_creator)
    monkeypatch.setattr(runners.collector, "ingest_comments",
                        lambda *a, **k: {"inserted": 1, "duplicated": 0, "skipped": 0})
    monkeypatch.setattr(runners.collector, "lead_id_of", lambda c: "c1")
    monkeypatch.setattr(runners.collector, "promote", lambda *a, **k: None)
    monkeypatch.setattr(runners.monitor_engine, "resolve_video_url",
                        lambda url, timeout=8.0: AUTHOR_URL)
    rec = {"id": "t1", "name": "指定博主", "configSnapshot": {
        "sourceTypes": ["author_profile"],
        "selectedAccounts": ["acc1"],
        # 手机端主页分享文案：归一后只把真实主页链接交给 MediaCrawler
        "bloggerProfileUrls": "9- 长按复制此条消息，打开抖音搜索，查看TA的更多作品。 "
                              "https://v.douyin.com/BJmxxV0J4Tk/ 5@2.com :0pm",
        "bloggerWorkSelectMode": "count",
        "bloggerWorkCount": 3,
        "bloggerExcludePinned": True,
        "maxCommentsPerVideo": 5,
    }}
    ctx = _ctx(tmp_path)
    runners.run_entity(str(tmp_path / "x.db"), rec, ctx)

    assert calls and calls[0]["authorUrls"] == [AUTHOR_URL]
    assert calls[0]["videoMax"] == 3
    assert calls[0]["commentLimit"] == 5
    assert calls[0]["excludePinned"] is True
    assert any(l["source"] == "entity_author" and l["nickname"] == "某博主" for l in leads)
    assert ctx.stats.get("videos") == 1 and ctx.stats.get("comments") == 1
    assert ctx.stats.get("leads", 0) >= 1


def test_video_specific_share_text_only_sends_real_urls(tmp_path, monkeypatch):
    """指定视频：改走 MediaCrawler detail 模式，分享文案里只把真实链接交出去。"""
    from app.runtime import mediacrawler_engine as mc

    _patch_store(monkeypatch)
    _patch_leads(monkeypatch)
    calls = []

    def fake_detail(ctx, urls, comment_limit, cfg, **kw):
        calls.append({"urls": list(urls), "commentLimit": comment_limit})
        return {"ok": True, "items": [], "comments": []}

    monkeypatch.setattr(mc, "run_detail", fake_detail)
    monkeypatch.setattr(runners.monitor_engine, "resolve_video_url", lambda url, timeout=8.0: url)
    rec = {"id": "t1", "name": "指定视频", "configSnapshot": {
        "sourceTypes": ["video_specific"],
        "selectedAccounts": ["acc1"],
        "specifiedUrls": ("9- 长按复制此条消息，打开抖音搜索，查看TA的更多作品。 "
                          "https://v.douyin.com/BJmxxV0J4Tk/ 5@2.com :0pm"),
        "maxCommentsPerVideo": 5,
    }}
    runners.run_entity(str(tmp_path / "x.db"), rec, _ctx(tmp_path))

    assert calls, "应调用 MediaCrawler detail 模式"
    assert calls[0]["urls"] == ["https://v.douyin.com/BJmxxV0J4Tk/"]
    assert calls[0]["commentLimit"] == 5
    assert all("9-" not in u and "长按" not in u for u in calls[0]["urls"])


# --------------------------------------------------------------------------
# 2026-12-25 补齐的 6 类来源：推荐页 / 喜欢列表 / 搜索用户 / 关注列表 /
# 相互关注 / 群成员 / 直播间
# --------------------------------------------------------------------------
def _patch_leads(monkeypatch):
    leads: list[dict] = []

    def fake_insert(db_path, **kw):
        leads.append(kw)
        return kw["lead_id"] not in {x["lead_id"] for x in leads[:-1]}

    monkeypatch.setattr(runners.store, "insert_lead", fake_insert)
    monkeypatch.setattr(runners, "_notify_leads_changed", lambda *a, **k: None)
    return leads


def test_recommend_source_reads_feed_then_comments(tmp_path, monkeypatch):
    _patch_store(monkeypatch)
    leads = _patch_leads(monkeypatch)
    calls = []

    def fake_execute(cmd, **kw):
        calls.append(cmd)
        if cmd["type"] == "read-source-videos":
            return {"ok": True, "items": [
                {"videoId": "7300000000000000001", "url": "https://www.douyin.com/video/7300000000000000001",
                 "title": "推荐视频一", "author": "作者甲", "authorUrl": "https://www.douyin.com/user/MS4wAjia"},
                {"videoId": "7300000000000000002", "url": "https://www.douyin.com/video/7300000000000000002",
                 "title": "广告视频", "author": "作者乙", "isAd": True},
            ]}
        if cmd["type"] == "read-comments":
            return {"ok": True, "comments": [{"text": "怎么收费", "nickname": "潜客A",
                                              "videoId": cmd["videoUrls"][0].rsplit("/", 1)[-1]}]}
        return {"ok": False, "error": "unexpected " + cmd["type"]}

    monkeypatch.setattr(runners.browser, "execute", fake_execute)
    monkeypatch.setattr(runners.collector, "ingest_comments",
                        lambda *a, **k: {"inserted": 1, "duplicated": 0, "skipped": 0})
    monkeypatch.setattr(runners.collector, "lead_id_of", lambda c: "ld_x")
    monkeypatch.setattr(runners.collector, "promote", lambda *a, **k: None)
    rec = {"id": "t1", "name": "推荐页", "configSnapshot": {
        "sourceTypes": ["video_recommend"], "selectedAccounts": ["acc1"],
        "videoMax": 5, "maxCommentsPerVideo": 10,
    }}
    ctx = _ctx(tmp_path)
    runners.run_entity(str(tmp_path / "x.db"), rec, ctx)

    src = [c for c in calls if c["type"] == "read-source-videos"]
    assert src and src[0]["source"] == "recommend" and src[0]["limit"] == 5
    rc = [c for c in calls if c["type"] == "read-comments"]
    assert rc, "推荐页读到的非广告视频应继续读评论"
    assert rc[0]["videoUrls"] == ["https://www.douyin.com/video/7300000000000000001"]
    assert any(l.get("source") == "entity_author" and l.get("nickname") == "作者甲" for l in leads)
    assert ctx.stats.get("video") == 1 and ctx.stats.get("comments") == 1
    assert ctx.stats.get("leads", 0) >= 1


def test_like_source_uses_like_entry(tmp_path, monkeypatch):
    _patch_store(monkeypatch)
    _patch_leads(monkeypatch)
    calls = []

    def fake_execute(cmd, **kw):
        calls.append(cmd)
        if cmd["type"] == "read-source-videos":
            return {"ok": True, "items": [
                {"videoId": "7300000000000000003", "url": "https://www.douyin.com/video/7300000000000000003",
                 "title": "喜欢视频", "author": "", "authorUrl": ""}]}
        if cmd["type"] == "read-comments":
            return {"ok": True, "comments": []}
        return {"ok": False, "error": "unexpected " + cmd["type"]}

    monkeypatch.setattr(runners.browser, "execute", fake_execute)
    rec = {"id": "t1", "name": "喜欢列表", "configSnapshot": {
        "sourceTypes": ["video_like"], "selectedAccounts": ["acc1"], "maxCommentsPerVideo": 5}}
    runners.run_entity(str(tmp_path / "x.db"), rec, _ctx(tmp_path))
    src = [c for c in calls if c["type"] == "read-source-videos"]
    assert src and src[0]["source"] == "like"
    assert any(c["type"] == "read-comments" and c["videoUrls"] == ["https://www.douyin.com/video/7300000000000000003"]
               for c in calls)


def test_user_following_mutual_group_sources_insert_profile_leads(tmp_path, monkeypatch):
    _patch_store(monkeypatch)
    leads = _patch_leads(monkeypatch)
    calls = []

    def fake_execute(cmd, **kw):
        calls.append(cmd)
        t = cmd["type"]
        if t == "search-users":
            assert cmd["keywords"] == ["茶"]
            return {"ok": True, "items": [
                {"secUid": "MS4wUser1", "nickname": "茶友甲", "signature": "爱喝茶",
                 "profileUrl": "https://www.douyin.com/user/MS4wUser1", "followers": "1.2万粉丝"},
                {"secUid": "MS4wUser2", "nickname": "茶商乙", "signature": "",
                 "profileUrl": "https://www.douyin.com/user/MS4wUser2", "followers": "800粉丝"},
            ]}
        if t == "read-following":
            if cmd.get("mutualOnly"):
                return {"ok": True, "items": [
                    {"secUid": "MS4wMut1", "nickname": "互关甲", "signature": "", "mutual": True}]}
            return {"ok": True, "items": [
                {"secUid": "MS4wFol1", "nickname": "关注甲", "signature": "简介", "mutual": False},
                {"secUid": "MS4wMut1", "nickname": "互关甲", "signature": "", "mutual": True},
            ]}
        if t == "read-group-members":
            return {"ok": True, "groups": [
                {"name": cmd["groupNames"][0], "found": True, "members": [
                    {"nickname": "群主大人", "role": "owner"},
                    {"nickname": "管理小A", "role": "admin"},
                    {"nickname": "普通群友", "role": "member"},
                ]}]}
        return {"ok": False, "error": "unexpected " + t}

    monkeypatch.setattr(runners.browser, "execute", fake_execute)
    rec = {"id": "t1", "name": "多来源", "configSnapshot": {
        "sourceTypes": ["user", "following", "mutual", "group_members"],
        "selectedAccounts": ["acc1"],
        "keywords": "茶",
        "userFanCount": "2",
        "groupNames": "茶友群",
        "excludeGroupOwner": True,
        "excludeGroupAdmins": True,
    }}
    ctx = _ctx(tmp_path)
    runners.run_entity(str(tmp_path / "x.db"), rec, ctx)

    types = [c["type"] for c in calls]
    assert "search-users" in types and "read-following" in types and "read-group-members" in types
    assert any(c["type"] == "read-following" and c.get("mutualOnly") is True for c in calls)
    assert any(c["type"] == "read-following" and not c.get("mutualOnly") for c in calls)
    by_src: dict[str, list[dict]] = {}
    for l in leads:
        by_src.setdefault(l["source"], []).append(l)
    # 搜索用户：粉丝档位「2」= 1000-1w，1.2万(档3) 被筛掉，只剩 800 粉(档1)? 800 属档1不符;
    # 这里 1.2万→档3、800→档1，均不符合档2 → 0 条；放开筛选再校验来源
    assert not by_src.get("entity_user")
    assert [l["nickname"] for l in by_src.get("entity_following", [])] == ["关注甲", "互关甲"]
    assert [l["nickname"] for l in by_src.get("entity_mutual", [])] == ["互关甲"]
    assert [l["nickname"] for l in by_src.get("entity_group", [])] == ["普通群友"]
    assert ctx.stats.get("following") == 2 and ctx.stats.get("mutual") == 1
    assert ctx.stats.get("group_members") == 1


def test_user_source_keeps_keywords_and_fan_filter(tmp_path, monkeypatch):
    _patch_store(monkeypatch)
    leads = _patch_leads(monkeypatch)
    calls = []

    def fake_execute(cmd, **kw):
        calls.append(cmd)
        if cmd["type"] == "search-users":
            return {"ok": True, "items": [
                {"secUid": "MS4wUser1", "nickname": "茶友甲", "signature": "爱喝茶",
                 "profileUrl": "https://www.douyin.com/user/MS4wUser1", "followers": "1.2万粉丝"},
                {"secUid": "MS4wUser2", "nickname": "茶商乙", "signature": "",
                 "profileUrl": "https://www.douyin.com/user/MS4wUser2", "followers": "800粉丝"},
            ]}
        return {"ok": False, "error": "unexpected " + cmd["type"]}

    monkeypatch.setattr(runners.browser, "execute", fake_execute)
    rec = {"id": "t1", "name": "搜索用户", "configSnapshot": {
        "sourceTypes": ["user"], "selectedAccounts": ["acc1"], "keywords": "茶",
        "userFanCount": "0", "videoMax": 10}}
    ctx = _ctx(tmp_path)
    runners.run_entity(str(tmp_path / "x.db"), rec, ctx)

    assert [c["type"] for c in calls] == ["search-users"]
    assert len(leads) == 2
    assert leads[0]["comment_user_id"] == "MS4wUser1"
    assert leads[0]["source"] == "entity_user"
    assert leads[0]["nickname"] == "茶友甲"
    assert "video_url" not in leads[0] and "video_id" not in leads[0]
    assert ctx.stats.get("user") == 2 and ctx.stats.get("leads") == 2


def test_group_auto_mode_reads_group_list_then_members(tmp_path, monkeypatch):
    _patch_store(monkeypatch)
    _patch_leads(monkeypatch)
    calls = []

    def fake_execute(cmd, **kw):
        calls.append(cmd)
        if cmd["type"] == "read-group-list":
            return {"ok": True, "groups": [{"name": "一群"}, {"name": "二群"}, {"name": "三群"}]}
        if cmd["type"] == "read-group-members":
            return {"ok": True, "groups": [{"name": n, "found": True,
                                            "members": [{"nickname": n + "成员", "role": "member"}]}
                                           for n in cmd["groupNames"]]}
        return {"ok": False, "error": "unexpected " + cmd["type"]}

    monkeypatch.setattr(runners.browser, "execute", fake_execute)
    rec = {"id": "t1", "name": "群成员", "configSnapshot": {
        "sourceTypes": ["group_members"], "selectedAccounts": ["acc1"],
        "groupSelectionMode": "auto", "groupCount": 2}}
    ctx = _ctx(tmp_path)
    runners.run_entity(str(tmp_path / "x.db"), rec, ctx)
    assert calls[0]["type"] == "read-group-list"
    assert calls[1]["type"] == "read-group-members"
    assert calls[1]["groupNames"] == ["一群", "二群"]
    assert ctx.stats.get("group_members") == 2


def test_live_source_ingests_comments_and_stops_when_all_ended(tmp_path, monkeypatch):
    _patch_store(monkeypatch)
    leads = _patch_leads(monkeypatch)
    calls = []

    def fake_execute(cmd, **kw):
        calls.append(cmd)
        if cmd["type"] == "read-live-events":
            if len([c for c in calls if c["type"] == "read-live-events"]) == 1:
                return {"ok": True, "rooms": [{
                    "url": "https://live.douyin.com/123", "finalUrl": "https://live.douyin.com/123",
                    "status": "live", "title": "直播间A",
                    "events": [{"kind": "comment", "nickname": "观众甲", "content": "多少钱", "key": "k1"},
                               {"kind": "enter", "nickname": "观众乙", "content": "", "key": "k2"}],
                }]}
            return {"ok": True, "rooms": [{"url": "https://live.douyin.com/123",
                                           "finalUrl": "https://live.douyin.com/123",
                                           "status": "ended", "events": []}]}
        return {"ok": False, "error": "unexpected " + cmd["type"]}

    monkeypatch.setattr(runners.browser, "execute", fake_execute)
    monkeypatch.setattr(runners, "_sleep_stop", lambda ctx, s: True)
    rec = {"id": "t1", "name": "直播间", "configSnapshot": {
        "sourceTypes": ["live"], "selectedAccounts": ["acc1"],
        "liveUrls": "https://live.douyin.com/123", "liveDurationSeconds": 0,
        "liveEventTypes": ["enter", "comment"]}}
    ctx = _ctx(tmp_path)
    runners.run_entity(str(tmp_path / "x.db"), rec, ctx)

    live_calls = [c for c in calls if c["type"] == "read-live-events"]
    assert live_calls and live_calls[0]["liveUrls"] == ["https://live.douyin.com/123"]
    live_leads = [l for l in leads if l["source"] == "entity_live"]
    assert len(live_leads) == 1
    assert live_leads[0]["nickname"] == "观众甲" and live_leads[0]["comment"] == "多少钱"
    assert ctx.stats.get("live") == 1 and ctx.stats.get("leads") == 1
    assert len(live_calls) >= 2, "全部下播后应自动结束轮询"


def test_recommend_persona_mode_filters_videos(tmp_path, monkeypatch):
    from app.execution import live_leadgen

    _patch_store(monkeypatch)
    _patch_leads(monkeypatch)
    calls = []

    def fake_execute(cmd, **kw):
        calls.append(cmd)
        if cmd["type"] == "read-source-videos":
            return {"ok": True, "items": [
                {"videoId": "7300000000000000011", "url": "https://www.douyin.com/video/7300000000000000011",
                 "title": "茶叶礼盒测评", "author": "作者"},
                {"videoId": "7300000000000000012", "url": "https://www.douyin.com/video/7300000000000000012",
                 "title": "游戏直播", "author": "作者"},
            ]}
        if cmd["type"] == "read-comments":
            return {"ok": True, "comments": []}
        return {"ok": False, "error": "unexpected " + cmd["type"]}

    monkeypatch.setattr(runners.browser, "execute", fake_execute)
    monkeypatch.setattr(runners.monitor_engine, "persona_payload",
                        lambda *a, **k: {"aiRole": "茶商", "aiPrompt": "卖茶"})
    monkeypatch.setattr(live_leadgen, "classify_intent",
                        lambda db, payload, cand, **kw: {"matched": "茶" in cand.get("title", ""),
                                                          "reason": "测试"})
    rec = {"id": "t1", "name": "推荐页人设", "configSnapshot": {
        "sourceTypes": ["video_recommend"], "selectedAccounts": ["acc1"],
        "recommendFilterMode": "persona", "maxCommentsPerVideo": 5}}
    ctx = _ctx(tmp_path)
    runners.run_entity(str(tmp_path / "x.db"), rec, ctx)
    rc = [c for c in calls if c["type"] == "read-comments"]
    assert rc and rc[0]["videoUrls"] == ["https://www.douyin.com/video/7300000000000000011"]
    assert ctx.stats.get("filtered") == 1


# --------------------------------------------------------------------------
# 2026-12-25 用户反馈：指定博主采集时日志不像关键词采集那样实时出评论，
# 启动日志还印「关键词 无，指定视频 0 条」。锁定：逐条视频下发 → 实时逐条
# 评论日志 + 实时入库 + 实时计数；启动日志按实际来源写。
# --------------------------------------------------------------------------
def test_entity_comments_logged_and_ingested_live_per_video(tmp_path, monkeypatch):
    logs: list[tuple[str, str]] = []
    stats_seen: list[dict] = []

    def fake_log(ctx, message, level="normal"):
        logs.append((level, message))

    monkeypatch.setattr(runners, "log", fake_log)
    monkeypatch.setattr(runners, "_evt", lambda ctx, kind, **p: stats_seen.append(dict(p.get("stats") or {})) if kind == "stats" else None)
    monkeypatch.setattr(runners, "_finish", lambda *a, **k: None)
    monkeypatch.setattr(runners.store, "cycle_begin", lambda *a, **k: 1)
    monkeypatch.setattr(runners.store, "cycle_end", lambda *a, **k: None)
    monkeypatch.setattr(runners.store, "entity_seen_ids", lambda *a, **k: set())
    monkeypatch.setattr(runners.store, "entity_seen_mark", lambda *a, **k: None)
    _patch_leads(monkeypatch)

    calls = []
    v1 = "https://www.douyin.com/video/7300000000000000101"
    v2 = "https://www.douyin.com/video/7300000000000000102"

    def fake_execute(cmd, **kw):
        calls.append(cmd)
        if cmd["type"] == "read-source-videos":
            return {"ok": True, "items": [
                {"url": v1, "title": "推荐一", "author": "作者甲"},
                {"url": v2, "title": "推荐二", "author": "作者乙"},
            ]}
        if cmd["type"] == "read-comments":
            vid = cmd["videoUrls"][0].rsplit("/", 1)[-1]
            if vid.endswith("101"):
                return {"ok": True, "comments": [
                    {"text": f"怎么卖{v}", "nickname": f"潜客{v}", "commentId": f"c{v}",
                     "videoId": vid} for v in range(4)]}
            return {"ok": True, "comments": [
                {"text": f"多少钱{i}", "nickname": f"买家{i}", "commentId": f"d{i}",
                 "videoId": vid} for i in range(6)]}
        return {"ok": False, "error": "unexpected " + cmd["type"]}

    monkeypatch.setattr(runners.browser, "execute", fake_execute)
    ingested_batches: list[int] = []

    def fake_ingest(db, rows, keyword, task_id=None, account=None):
        ingested_batches.append(len(rows))
        return {"inserted": len(rows), "duplicated": 0, "skipped": 0}

    monkeypatch.setattr(runners.collector, "ingest_comments", fake_ingest)
    monkeypatch.setattr(runners.collector, "lead_id_of", lambda c: str(c.get("commentId") or ""))
    monkeypatch.setattr(runners.collector, "promote", lambda *a, **k: None)
    monkeypatch.setattr(runners.collector, "intent_fields",
                        lambda text: {"score": 80 if "卖" in text else 20,
                                      "intent_level": "A", "intent_category": "询价"})

    rec = {"id": "t1", "name": "推荐页逐条实时", "configSnapshot": {
        "sourceTypes": ["video_recommend"], "selectedAccounts": ["acc1"],
        "videoMax": 2, "maxCommentsPerVideo": 5}}
    ctx = _ctx(tmp_path)
    runners.run_entity(str(tmp_path / "x.db"), rec, ctx)

    read_calls = [c for c in calls if c["type"] == "read-comments"]
    # 逐条视频下发：每条命令只带 1 个视频，读完一条就能实时回传日志/入库
    assert [c["videoUrls"] for c in read_calls] == [[v1], [v2]]

    msgs = [m for _, m in logs]
    # 启动日志按实际来源写，不再出现「关键词 无，指定视频 0 条」
    start = next(m for m in msgs if m.startswith("开始线索采集"))
    assert "推荐页" in start and "关键词 无" not in start and "指定视频 0 条" not in start

    # 评论逐条进日志（带意向度；高意向标 success）
    commented = [(lv, m) for lv, m in logs if m.startswith("评论 @")]
    assert len(commented) == 10
    assert any(lv == "success" and "评论 @潜客0（意向度 80 分 · A 级 · 询价）：怎么卖0" == m
               for lv, m in commented)
    assert any("评论 @买家5（意向度 20 分 · A 级 · 询价）：多少钱5" == m for _, m in commented)
    # 每满 10 条打一次进度
    assert any("采集进度：已采评论 10 条（高意向 4 条，覆盖视频 2 条）" in m for m in msgs)

    # 实时入库：两批分别入库，不是最后一次性补入
    assert ingested_batches == [4, 6]
    # 统计实时更新（不是最后一次性写）：中途就能看到 comments=4
    assert any(s.get("comments") == 4 for s in stats_seen)
    assert final_ctx_stats(ctx)["comments"] == 10
    # 10 条评论线索 + 2 位作者线索（entity_author）
    assert final_ctx_stats(ctx)["leads"] == 12
    assert any(m == "入库：新增 10 条，重复跳过 0 条" for m in msgs)


def final_ctx_stats(ctx):
    return ctx.stats


def test_video_specific_zero_items_marks_failed(tmp_path, monkeypatch):
    """指定视频 0 条产出不能当「正常完成」：要记失败原因（2026-12-25 实锤空跑）。"""
    from app.runtime import mediacrawler_engine as mc

    logs: list[tuple[str, str]] = []
    monkeypatch.setattr(runners, "log", lambda ctx, msg, level="normal": logs.append((level, msg)))
    monkeypatch.setattr(runners, "_evt", lambda *a, **k: None)
    monkeypatch.setattr(runners, "_finish", lambda *a, **k: None)
    monkeypatch.setattr(runners.store, "cycle_begin", lambda *a, **k: 1)
    monkeypatch.setattr(runners.store, "cycle_end", lambda *a, **k: None)
    monkeypatch.setattr(runners.store, "entity_seen_ids", lambda *a, **k: set())
    monkeypatch.setattr(runners.store, "entity_seen_mark", lambda *a, **k: None)
    monkeypatch.setattr(runners.monitor_engine, "resolve_video_url", lambda url, timeout=8.0: url)
    monkeypatch.setattr(mc, "run_detail", lambda *a, **k: {"ok": True, "items": [], "comments": []})
    rec = {"id": "t1", "name": "指定视频", "configSnapshot": {
        "sourceTypes": ["video_specific"],
        "selectedAccounts": ["acc1"],
        "specifiedUrls": "https://www.douyin.com/note/7722130804797144051",
        "maxCommentsPerVideo": 5,
    }}
    ctx = _ctx(tmp_path)
    runners.run_entity(str(tmp_path / "x.db"), rec, ctx)

    assert ctx.stats.get("failed") == 1
    assert "未解析出有效视频" in str(ctx.stats.get("lastError") or "")
    assert any(lv == "error" and "未解析出有效视频" in m for lv, m in logs)
    # _finish 的判定：failed>0 且无任何产出 → status=failed（任务显示失败，不再「正常完成」）
    assert (ctx.stats.get("leads") or ctx.stats.get("matched") or 0) == 0


def test_video_specific_zero_items_but_comments_is_not_failed(tmp_path, monkeypatch):
    """视频详情为 0 但评论已采到（图文笔记实测）：不能误报「未解析出有效视频」。"""
    from app.runtime import mediacrawler_engine as mc

    logs: list[tuple[str, str]] = []
    monkeypatch.setattr(runners, "log", lambda ctx, msg, level="normal": logs.append((level, msg)))
    monkeypatch.setattr(runners, "_evt", lambda *a, **k: None)
    monkeypatch.setattr(runners, "_finish", lambda *a, **k: None)
    monkeypatch.setattr(runners.store, "cycle_begin", lambda *a, **k: 1)
    monkeypatch.setattr(runners.store, "cycle_end", lambda *a, **k: None)
    monkeypatch.setattr(runners.store, "entity_seen_ids", lambda *a, **k: set())
    monkeypatch.setattr(runners.store, "entity_seen_mark", lambda *a, **k: None)
    monkeypatch.setattr(runners.monitor_engine, "resolve_video_url", lambda url, timeout=8.0: url)
    _patch_leads(monkeypatch)
    monkeypatch.setattr(runners.collector, "ingest_comments",
                        lambda *a, **k: {"inserted": 0, "duplicated": 1, "skipped": 0})
    monkeypatch.setattr(runners.collector, "lead_id_of", lambda c: "c1")
    monkeypatch.setattr(runners.collector, "promote", lambda *a, **k: None)
    monkeypatch.setattr(runners.store, "insert_lead", lambda *a, **k: False)
    monkeypatch.setattr(mc, "run_detail", lambda *a, **k: {
        "ok": True, "items": [],
        "comments": [{"text": "怎么合作", "nickname": "潜客A", "commentId": "c1",
                      "videoId": "7722130804797144051", "videoUrl": "https://www.douyin.com/video/7722130804797144051"}]})
    rec = {"id": "t1", "name": "指定视频", "configSnapshot": {
        "sourceTypes": ["video_specific"],
        "selectedAccounts": ["acc1"],
        "specifiedUrls": "https://www.douyin.com/video/7722130804797144051",
        "maxCommentsPerVideo": 5,
    }}
    ctx = _ctx(tmp_path)
    runners.run_entity(str(tmp_path / "x.db"), rec, ctx)

    assert not ctx.stats.get("failed"), ctx.stats
    assert not any("未解析出有效视频" in m for _, m in logs)
    assert ctx.stats.get("comments") == 1
