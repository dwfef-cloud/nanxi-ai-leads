"""熟人白名单判定单测（2026-12-19）。

只测纯函数 familiar_blocks / _familiar_sec_uids / _familiar_skip_actions，
不碰真机、不对外发消息。
"""
from app.runtime.autoreply import (
    familiar_blocks,
    _familiar_sec_uids,
    _familiar_skip_actions,
)


UID_A = "MS4wLjABAAAA_friend_sec_uid_001"
UID_B = "another_person_sec_uid_002"


def cfg(**kw):
    return kw


def test_empty_list_allows_everything():
    c = cfg(familiarList="", familiarSkipActions={"send-dm-chat": True})
    assert familiar_blocks(c, UID_A, "send-dm-chat") is False


def test_default_is_skip_all_when_unconfigured():
    # 用户选「全部默认跳过」：配了熟人名单但没勾动作时，所有动作都跳过。
    c = cfg(familiarList=UID_A)
    assert familiar_blocks(c, UID_A, "send-dm-chat") is True
    assert familiar_blocks(c, UID_A, "like-comment") is True
    c2 = cfg(familiarList=UID_A, familiarSkipActions={})
    assert familiar_blocks(c2, UID_A, "send-dm-chat") is True


def test_empty_skip_list_allows_nothing_blocked():
    # 显式给一个非空但不含目标动作的列表才放行（用户手动全取消）。
    c = cfg(familiarList=UID_A, familiarSkipActions=["like-comment"])
    assert familiar_blocks(c, UID_A, "send-dm-chat") is False


def test_exact_sec_uid_blocked_when_checked():
    c = cfg(familiarList=UID_A, familiarSkipActions={"send-dm-chat": True})
    assert familiar_blocks(c, UID_A, "send-dm-chat") is True
    # 没勾的动作不拦
    assert familiar_blocks(c, UID_A, "like-comment") is False


def test_other_person_not_blocked():
    c = cfg(familiarList=UID_A, familiarSkipActions={"send-dm-chat": True})
    assert familiar_blocks(c, UID_B, "send-dm-chat") is False


def test_profile_url_extracted():
    url = f"https://www.douyin.com/user/{UID_A}"
    c = cfg(familiarList=url, familiarSkipActions={"send-dm-chat": True})
    assert UID_A.casefold() in _familiar_sec_uids(c)
    assert familiar_blocks(c, UID_A, "send-dm-chat") is True


def test_profile_url_with_query_and_trailing_slash():
    url = f"https://www.douyin.com/user/{UID_A}?from_tab=1"
    c = cfg(familiarList=url + "\n" + f"https://www.douyin.com/user/{UID_B}/",
            familiarSkipActions=["send-dm-chat", "reply-comment"])
    assert familiar_blocks(c, UID_A, "send-dm-chat") is True
    assert familiar_blocks(c, UID_B, "reply-comment") is True
    assert familiar_blocks(c, UID_B, "like-comment") is False


def test_case_insensitive():
    c = cfg(familiarList=UID_A.upper(),
            familiarSkipActions={"send-dm-chat": True})
    assert familiar_blocks(c, UID_A.lower(), "send-dm-chat") is True


def test_uid_with_prefix_or_query_normalized():
    c = cfg(familiarList=UID_A, familiarSkipActions={"send-dm-chat": True})
    assert familiar_blocks(c, f"/user/{UID_A}", "send-dm-chat") is True
    assert familiar_blocks(c, f"{UID_A}?x=1", "send-dm-chat") is True


def test_empty_uid_never_blocks_even_if_listed():
    # 读不到主页标识时不拦（宁可照常走判定，也不能因读不到就乱跳过）
    c = cfg(familiarList=UID_A, familiarSkipActions={"send-dm-chat": True})
    assert familiar_blocks(c, "", "send-dm-chat") is False


def test_skip_actions_accepts_bool_true_only_in_dict():
    c = cfg(familiarSkipActions={"send-dm-chat": True, "reply-comment": False})
    s = _familiar_skip_actions(c)
    assert "send-dm-chat" in s
    assert "reply-comment" not in s
