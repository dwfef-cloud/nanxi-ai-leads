"""成片剪辑：画布、字幕、背景音乐、首尾静音裁剪，全部走本机 ffmpeg。

为什么不自己做合成
------------------
剪辑这一层没有"聪明"的部分，全是确定的像素与时间轴操作，ffmpeg 一条命令
就够；自己写只会把字体、编码、音画同步这些坑重新踩一遍。

字幕为什么自己生成 .ass 而不是烧 .srt
-------------------------------------
`srt` 走 libass 转换时样式受默认 PlayRes 影响，同一套字号在 9:16 和 16:9 上
视觉大小差一倍。这里直接写 .ass，把 PlayRes 设成实际画布，字号按画布高度
换算，用户改"字幕大小"时看到的差异才是线性的。

命令一律在临时目录里执行、用相对文件名，避免 Windows 盘符里的冒号在
filter 参数里需要转义——那种转义写法一换语言/一换版本就炸。
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Callable

from app.digital_human.tts import ffmpeg_path

_CREATE_NO_WINDOW = 0x08000000

CANVAS = {
    "9:16": (1080, 1920),
    "16:9": (1920, 1080),
    "1:1": (1080, 1080),
    "3:4": (1080, 1440),
}

BGM_VOLUME_DEFAULT = 30
FONT_SIZE_DEFAULT = 30

# 字幕样式：只做三种最常用的，多了用户也分不清
SUBTITLE_STYLES = {
    "default": {"label": "默认样式", "desc": "白字 + 黑色描边"},
    "block": {"label": "黑底块", "desc": "深色底板，暗背景更清楚"},
    "bold": {"label": "加重黄字", "desc": "黄色粗体，适合促销口播"},
}


class EditError(RuntimeError):
    """剪辑失败，message 直接给用户看。"""


def probe() -> dict:
    ffmpeg = ffmpeg_path()
    return {
        "available": bool(ffmpeg),
        "path": ffmpeg,
        "reason": "" if ffmpeg else "没有找到 ffmpeg，请安装后重启（或设置环境变量 DH_FFMPEG）",
        "canvas": [{"key": k, "label": k, "size": list(v)} for k, v in CANVAS.items()],
        "styles": [{"key": k, **v} for k, v in SUBTITLE_STYLES.items()],
        "font_size_default": FONT_SIZE_DEFAULT,
        "bgm_volume_default": BGM_VOLUME_DEFAULT,
    }


def _ffmpeg() -> str:
    path = ffmpeg_path()
    if not path:
        raise EditError("没有找到 ffmpeg，无法剪辑成片")
    return path


def _run(args: list[str], cwd: str, timeout: int = 1800) -> str:
    proc = subprocess.run(
        [_ffmpeg(), "-y", "-hide_banner", "-loglevel", "error", *args],
        cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=timeout, creationflags=_CREATE_NO_WINDOW,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip().splitlines()
        raise EditError("ffmpeg 失败：" + ("; ".join(detail[-3:]) if detail else "未知错误"))
    return proc.stdout or ""


# ---------------------------------------------------------------- 时间轴

_SENT_SPLIT = re.compile(r"(?<=[。！？!?；;\n])")


def split_sentences(text: str, max_len: int = 20) -> list[str]:
    """把口播稿切成字幕行。长句按逗号再切，保证一行不超过 max_len 个字。"""
    body = re.sub(r"\s+", "", str(text or "")).strip()
    if not body:
        return []
    chunks: list[str] = []
    for piece in _SENT_SPLIT.split(body):
        piece = piece.strip()
        if not piece:
            continue
        while len(piece) > max_len:
            cut = max(piece.rfind("，", 0, max_len), piece.rfind(",", 0, max_len))
            cut = cut + 1 if cut > max_len // 3 else max_len
            chunks.append(piece[:cut])
            piece = piece[cut:]
        if piece:
            chunks.append(piece)
    return chunks


def build_ass(
    text: str,
    duration: float,
    *,
    canvas: str = "9:16",
    font_size: int = FONT_SIZE_DEFAULT,
    style: str = "default",
    highlight: str = "",
) -> str:
    """按字数占比分配时间，生成 .ass 字幕内容。

    字数占比而不是等分：口播稿里长句本来就读得久，等分会让字幕越跑越偏。
    没有逐字时间戳时这是误差最小的估算，也是唯一不需要 ASR 的做法。
    """
    width, height = CANVAS.get(str(canvas), CANVAS["9:16"])
    size = max(18, round(int(font_size) * height / 768))
    # 每行字数按画布宽度反算：竖屏 1080 宽、字号 75px 时一行 12 个字左右。
    # 让 libass 自己折行不可靠（中文没有空格，个别版本会直接溢出画布），
    # 这里先切好，字幕就不会被两侧裁掉。
    max_chars = max(6, int((width - 130) / max(1, size)))
    lines = split_sentences(text, max_len=max_chars)
    if not lines or duration <= 0:
        return ""
    total_chars = sum(len(line) for line in lines) or 1
    style_key = style if style in SUBTITLE_STYLES else "default"

    primary = "&H0000FFFF&" if style_key == "bold" else "&H00FFFFFF&"
    border = "3" if style_key == "bold" else "1"
    back = "&H80000000&" if style_key == "block" else "&H00000000&"
    margin_v = max(24, round(height * 0.08))

    head = (
        "[Script Info]\nScriptType: v4.00+\n"
        f"PlayResX: {width}\nPlayResY: {height}\nWrapStyle: 0\n"
        "ScaledBorderAndShadow: yes\n\n"
        "[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, "
        "BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, "
        "BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n"
        f"Style: DH,Microsoft YaHei,{size},{primary},&H00FFFFFF&,&H00000000&,{back},"
        f"-1,0,0,0,100,100,1,0,{border},2,1,2,60,60,{margin_v},1\n\n"
        "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    )

    events, cursor = [], 0.0
    for index, line in enumerate(lines):
        span = duration * len(line) / total_chars
        start = cursor
        end = duration if index == len(lines) - 1 else cursor + span
        cursor = end
        text_line = _escape_ass(line)
        if highlight:
            text_line = _mark_highlight(text_line, highlight, primary)
        events.append(
            f"Dialogue: 0,{_ass_time(start)},{_ass_time(end)},DH,,0,0,0,,{text_line}"
        )
    return head + "\n".join(events) + "\n"


def _escape_ass(text: str) -> str:
    return text.replace("\\", "\\\\").replace("{", "(").replace("}", ")").replace("\n", " ")


def _mark_highlight(text: str, highlight: str, primary: str) -> str:
    words = [w for w in re.split(r"[,,、\s]+", str(highlight or "")) if w]
    for word in words[:6]:
        if word and word in text:
            text = text.replace(word, f"{{\\c&H0000FFFF&}}{word}{{\\c{primary}}}", 1)
    return text


def _ass_time(seconds: float) -> str:
    seconds = max(0.0, float(seconds))
    hours = int(seconds // 3600)
    minutes = int((seconds % 3600) // 60)
    secs = seconds % 60
    return f"{hours:d}:{minutes:02d}:{secs:05.2f}"


# ---------------------------------------------------------------- 剪辑

def trim_silence(
    src: str, dst: str, *, threshold_db: int = -35, min_silence: float = 0.4,
    on_log: Callable[[str], None] | None = None,
) -> str:
    """裁掉首尾静音（不处理中间停顿，避免剪断气口）。"""
    write = on_log or (lambda _m: None)
    duration = duration_of(src)
    if duration <= 0:
        raise EditError("读不到视频时长，无法裁剪静音")
    with tempfile.TemporaryDirectory(prefix="dh_trim_") as tmp:
        proc = subprocess.run(
            [_ffmpeg(), "-hide_banner", "-i", Path(src).resolve().as_posix(),
             "-af", f"silencedetect=noise={int(threshold_db)}dB:d={min_silence}",
             "-f", "null", "-"],
            cwd=tmp, capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=900, creationflags=_CREATE_NO_WINDOW,
        )
        events = _parse_silence(proc.stderr or "")
    if not events:
        write("没有检测到静音段，跳过裁剪")
        return src

    start, end = 0.0, duration
    starts = sorted(v for k, v in events if k == "start")
    ends = sorted(v for k, v in events if k == "end")
    # 开头的静音：第一段 silence_start 落在 0 附近，就用它对应的 silence_end 当起点
    if starts and starts[0] <= 0.05 and ends:
        start = ends[0]
    # 结尾的静音：最后一段 silence_start 之后没有对应的 silence_end
    if starts and starts[-1] > 0.05 and (not ends or ends[-1] <= starts[-1]):
        end = starts[-1]
    start = max(0.0, min(start, max(0.0, duration - 0.5)))
    end = max(start + 0.5, min(end, duration))
    if end - start >= duration - 0.05:
        write("首尾没有可裁剪的静音")
        return src

    write(f"裁剪首尾静音：{start:.2f}s ~ {end:.2f}s（原长 {duration:.2f}s）")
    with tempfile.TemporaryDirectory(prefix="dh_trim2_") as tmp:
        _run([
            "-ss", f"{start:.3f}", "-to", f"{end:.3f}", "-i", Path(src).resolve().as_posix(),
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
            "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", Path(dst).resolve().as_posix(),
        ], cwd=tmp)
    return dst


def _parse_silence(stderr: str) -> list[tuple[str, float]]:
    out: list[tuple[str, float]] = []
    for match in re.finditer(r"silence_(start|end):\s*(-?[\d.]+)", stderr):
        out.append((match.group(1), float(match.group(2))))
    return out


def render(
    src: str,
    dst: str,
    *,
    canvas: str = "9:16",
    subtitle_text: str = "",
    font_size: int = FONT_SIZE_DEFAULT,
    style: str = "default",
    highlight: str = "",
    bgm: str = "",
    bgm_volume: int = BGM_VOLUME_DEFAULT,
    on_log: Callable[[str], None] | None = None,
) -> str:
    """画布 + 字幕 + 背景音乐一次成片。没有可做的事就返回原片，不假装处理过。"""
    write = on_log or (lambda _m: None)
    if not os.path.isfile(src):
        raise EditError(f"源视频不存在：{src}")

    width, height = CANVAS.get(str(canvas), CANVAS["9:16"])
    duration = duration_of(src) if (subtitle_text or bgm) else 0.0
    has_audio = has_audio_stream(src)

    with tempfile.TemporaryDirectory(prefix="dh_render_") as tmp:
        filters: list[str] = [
            f"[0:v]scale={width}:{height}:force_original_aspect_ratio=decrease,"
            f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=0x0b1220,setsar=1[v]"
        ]
        if subtitle_text and duration > 0:
            ass = build_ass(subtitle_text, duration, canvas=canvas,
                            font_size=font_size, style=style, highlight=highlight)
            if ass:
                Path(tmp, "sub.ass").write_text(ass, encoding="utf-8")
                filters[-1] = filters[-1][:-3] + ",ass=sub.ass[v]"
                write(f"字幕 {len(split_sentences(subtitle_text))} 行，字号 {font_size}")

        args: list[str] = ["-i", Path(src).resolve().as_posix()]
        audio_label = "0:a" if has_audio else ""
        if bgm and os.path.isfile(bgm):
            args += ["-stream_loop", "-1", "-i", Path(bgm).resolve().as_posix()]
            vol = max(0, min(100, int(bgm_volume))) / 100
            if has_audio:
                filters.append(f"[1:a]volume={vol:.2f}[bg]")
                filters.append(f"[0:a][bg]amix=inputs=2:duration=first:dropout_transition=0[a]")
            else:
                filters.append(f"[1:a]volume={vol:.2f}[a]")
            audio_label = "a"
            write(f"背景音乐音量 {int(bgm_volume)}%")
        elif not has_audio:
            # 没有音轨又没有配乐：补一条静音，避免某些播放器直接把视频当无声音轨处理
            filters.append(f"anullsrc=r=48000:cl=stereo,atrim=duration={duration:.2f}[a]")
            audio_label = "a"
            write("源视频没有音轨，已补静音轨")

        args += ["-filter_complex", ";".join(filters),
                 "-map", "[v]"]
        if audio_label:
            # "0:a" 是输入流（不能加方括号），"a" 是 filter_complex 的输出标签（必须加）
            args += ["-map", "[a]" if audio_label == "a" else audio_label, "-c:a", "aac", "-b:a", "160k"]
        args += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
                 "-pix_fmt", "yuv420p", "-movflags", "+faststart"]
        if duration > 0:
            args += ["-shortest"]
        args.append(Path(dst).resolve().as_posix())
        _run(args, cwd=tmp)

    size_mb = round(os.path.getsize(dst) / 1024 / 1024, 2)
    write(f"成片 {width}x{height}，{duration_of(dst):.1f}s，{size_mb}MB")
    return dst


def has_audio_stream(path: str) -> bool:
    info = _ffprobe(path)
    return "Audio:" in info


def duration_of(path: str) -> float:
    info = _ffprobe(path)
    match = re.search(r"Duration:\s*(\d+):(\d+):([\d.]+)", info)
    if not match:
        return 0.0
    hours, minutes, seconds = match.groups()
    return round(int(hours) * 3600 + int(minutes) * 60 + float(seconds), 2)


def _ffprobe(path: str) -> str:
    ffmpeg = _ffmpeg()
    probe = str(Path(ffmpeg).with_name("ffprobe.exe"))
    if not os.path.isfile(probe):
        probe = shutil.which("ffprobe") or ""
    if not probe:
        raise EditError("找不到 ffprobe，无法读取视频信息")
    proc = subprocess.run(
        [probe, "-hide_banner", "-i", path],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=120, creationflags=_CREATE_NO_WINDOW,
    )
    # ffprobe 把信息写在 stderr，退出码非 0 也常有可用信息
    return (proc.stderr or "") + (proc.stdout or "")
