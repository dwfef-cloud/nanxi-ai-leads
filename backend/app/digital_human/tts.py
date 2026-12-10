"""本机配音：把文案合成为 16kHz 单声道 wav。

为什么用系统自带的 SAPI 而不是接云端 TTS
----------------------------------------
1. 零成本、零密钥：口播视频真正的变量是形象与文案，音色先跑通链路；
2. 离线可用：这套系统装在内网/自建机器上时不会因为断网卡死在配音这一步；
3. 不引入新依赖：python-runtime 里没有 requests，也没有任何 TTS SDK。

代价是音色机械（惠惠/康康/瑶瑶三档），所以前端必须如实标注「本机音色」，
不能和平台的真人音色混在一起展示。后续接云端 TTS 时，只要实现同样的
list_voices() / synthesize() 两个函数，前端与编排层都不用动。

实现走 SAPI 的 COM 接口（SpVoice + SpFileStream），不依赖 Add-Type 编译，
避免在受限环境里被拦；合成后统一用 ffmpeg 重采样到 16kHz，
因为 MuseTalk 只吃 16k 单声道，22k 会直接导致口型漂移。
"""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from functools import lru_cache
from pathlib import Path

_SCRIPT = Path(__file__).with_name("sapi_tts.ps1")
_CREATE_NO_WINDOW = 0x08000000

# SAPI 只会给出英文描述，这里做一层人话映射；没命中的原样展示，不隐藏。
_VOICE_ALIAS = {
    "huihui": ("女声 · 惠惠", "zh-CN"),
    "kangkang": ("男声 · 康康", "zh-CN"),
    "yaoyao": ("女声 · 瑶瑶", "zh-CN"),
    "zira": ("女声 · Zira", "en-US"),
}


class TtsUnavailable(RuntimeError):
    """配音不可用，message 直接给用户看。"""


def _run(args: list[str], timeout: int = 180) -> str:
    if not _SCRIPT.is_file():
        raise TtsUnavailable(f"缺少配音脚本：{_SCRIPT}")
    cmd = [
        "powershell.exe", "-NoProfile", "-NonInteractive",
        "-ExecutionPolicy", "Bypass", "-File", str(_SCRIPT), *args,
    ]
    try:
        proc = subprocess.run(
            cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=timeout, creationflags=_CREATE_NO_WINDOW,
        )
    except FileNotFoundError as exc:
        raise TtsUnavailable("找不到 powershell.exe，本机配音不可用") from exc
    except subprocess.TimeoutExpired as exc:
        raise TtsUnavailable(f"配音超时（>{timeout}s），文案可能过长") from exc
    out = (proc.stdout or "") + (proc.stderr or "")
    if proc.returncode != 0 or "OK" not in (proc.stdout or ""):
        raise TtsUnavailable(f"配音失败：{out.strip()[:300] or '未知错误'}")
    return out


@lru_cache(maxsize=1)
def _voices_raw() -> tuple[dict, ...]:
    """枚举本机已安装音色。结果进程内缓存：装音色需要重启服务。"""
    try:
        out = _run(["-Action", "list"], timeout=25)
    except TtsUnavailable:
        return ()
    items = []
    for line in out.splitlines():
        line = line.strip()
        if not line or line == "OK" or "|" not in line:
            continue
        parts = [p.strip() for p in line.split("|")]
        if len(parts) < 3:
            continue
        desc, culture, gender = parts[0], parts[1], parts[2]
        key = _match_key(desc)
        if not key:
            continue
        label, lang = _VOICE_ALIAS.get(key, (desc, culture or "zh-CN"))
        items.append({
            "key": key, "label": label, "desc": desc,
            "lang": lang, "gender": gender or "Female",
        })
    # 中文优先，同语言内按 label 稳定排序，避免每次刷新顺序乱跳
    items.sort(key=lambda v: (0 if str(v["lang"]).lower().startswith("zh") else 1, v["key"]))
    return tuple(items)


def _match_key(desc: str) -> str:
    low = (desc or "").lower()
    for key in ("huihui", "kangkang", "yaoyao", "zira"):
        if key in low:
            return key
    return ""


def list_voices() -> list[dict]:
    return [dict(item) for item in _voices_raw()]


def voices_status() -> dict:
    items = list_voices()
    return {
        "available": bool(items),
        "voices": items,
        "reason": "" if items else "本机没有可用的中文语音包（Windows 设置 → 时间和语言 → 语音 里添加）",
    }


def _clamp(value: int, low: int, high: int) -> int:
    return max(low, min(high, int(value)))


def synthesize(
    text: str,
    out_path: str,
    *,
    voice: str = "huihui",
    rate_percent: int = 100,
    volume_percent: int = 100,
) -> dict:
    """把 text 合成为 16kHz/16bit/单声道 wav，返回 {path, duration, voice}。"""
    body = str(text or "").strip()
    if not body:
        raise TtsUnavailable("文案是空的，没有可配音的内容")
    if len(body) > 3000:
        raise TtsUnavailable(f"文案 {len(body)} 字，超过单次配音上限 3000 字，请分段")
    if not _voices_raw():
        raise TtsUnavailable("本机没有可用的中文语音包，无法配音")

    key = _match_key(voice) or str(voice or "").lower()
    if key not in {v["key"] for v in _voices_raw()}:
        key = _voices_raw()[0]["key"]

    target = Path(out_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    raw_wav = target.with_name(target.stem + ".sapi.wav")

    with tempfile.TemporaryDirectory(prefix="dh_tts_") as tmp:
        text_file = Path(tmp) / "text.txt"
        text_file.write_text(body, encoding="utf-8")
        # SAPI 的 Rate 是 -10..10 的相对档位，前端给的是百分比
        rate = _clamp(round((_clamp(rate_percent, 50, 200) - 100) / 12), -10, 10)
        _run([
            "-Action", "speak",
            "-TextFile", str(text_file),
            "-OutFile", str(raw_wav),
            "-VoiceName", key,
            "-Rate", str(rate),
            "-Volume", str(_clamp(volume_percent, 0, 100)),
        ], timeout=300)

    if not raw_wav.is_file() or raw_wav.stat().st_size < 1024:
        raise TtsUnavailable("配音没有产出有效音频，请换一个音色再试")

    # 统一重采样：22k → 16k 单声道，MuseTalk 只吃这一种
    ffmpeg = ffmpeg_path()
    if ffmpeg:
        ok = subprocess.run(
            [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", str(raw_wav),
             "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", str(target)],
            capture_output=True, text=True, creationflags=_CREATE_NO_WINDOW,
        )
        if ok.returncode == 0 and target.is_file():
            raw_wav.unlink(missing_ok=True)
        else:
            shutil.move(str(raw_wav), str(target))
    else:
        shutil.move(str(raw_wav), str(target))

    return {
        "path": str(target),
        "duration": audio_duration(str(target)),
        "voice": key,
        "chars": len(body),
    }


def audio_duration(path: str) -> float:
    """用 ffprobe 读时长；读不到返回 0，交给上层决定是否阻断。"""
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        ffmpeg = ffmpeg_path()
        ffprobe = str(Path(ffmpeg).with_name("ffprobe.exe")) if ffmpeg else ""
    if not ffprobe or not os.path.isfile(ffprobe):
        return 0.0
    try:
        proc = subprocess.run(
            [ffprobe, "-v", "error", "-show_entries", "format=duration",
             "-of", "default=nw=1:nk=1", path],
            capture_output=True, text=True, timeout=30,
            creationflags=_CREATE_NO_WINDOW,
        )
        return round(float((proc.stdout or "0").strip() or 0), 2)
    except (ValueError, subprocess.SubprocessError):
        return 0.0


@lru_cache(maxsize=1)
def ffmpeg_path() -> str:
    """找 ffmpeg：环境变量 → PATH → WinGet 的 Links 目录。"""
    candidates = [os.getenv("DH_FFMPEG", ""), shutil.which("ffmpeg") or ""]
    local = os.getenv("LOCALAPPDATA", "")
    if local:
        candidates.append(os.path.join(local, "Microsoft", "WinGet", "Links", "ffmpeg.exe"))
    for item in candidates:
        if item and os.path.isfile(item):
            return item
    return ""
