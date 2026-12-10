"""两个数字人执行引擎：本机 MuseTalk 与聚合 AI 平台。

两者只对外暴露 probe() / run()，service 不关心是谁在算，前端也不关心。
新增第三家引擎只要再实现这两个方法并登记到 ENGINES。

本机引擎为什么不用现成的 run_generation.py
------------------------------------------
那个脚本依赖 requests，而运行时的 python-runtime 里只有 httpx；且它把
MuseTalk 目录、默认素材、输出路径全写成盘符常量。这里按同一套 Gradio 协议
重写一遍（upload → call/inference → SSE），路径和地址全部来自配置。

MuseTalk 的 inference 入参
--------------------------
data 数组按 app.py 的函数签名顺序：音频、视频（含 subtitles）、bbox_shift、
extra_margin、parsing_mode、left_cheek_width、right_cheek_width。顺序错一位
就会把解析模式塞进数字参数里，所以这里不重排，直接照抄已验证通过的那份。
"""

from __future__ import annotations

import os
import shutil
import time
from pathlib import Path
from typing import Callable

import httpx

# 仅用于「自动探测」本机 MuseTalk 的候选位置。用户可在页面上改成任意目录，
# 代码不假定一定在 D 盘——探测不到就让用户手填，不会静默失败。
KNOWN_LOCATIONS = (
    r"D:\视频创作-fredtalk\数字人系统",
    r"~\视频创作-fredtalk\数字人系统",
)


class EngineUnavailable(RuntimeError):
    """引擎不可用（服务没起 / 密钥没配）。message 直接给用户看。"""


def _expand(path: str) -> str:
    return os.path.abspath(os.path.expanduser(str(path or "").strip()))


def detect_local_dir() -> str:
    for raw in (os.getenv("DH_LOCAL_DIR", ""), *KNOWN_LOCATIONS):
        if not raw:
            continue
        path = _expand(raw)
        if os.path.isfile(os.path.join(path, "run_generation.py")):
            return path
    return ""


class LocalMusetalkEngine:
    """本机 MuseTalk：零成本，效果取决于形象素材，且独占 GPU。"""

    key = "local"
    label = "本机 MuseTalk"

    def __init__(self, config: dict):
        self.config = config or {}
        self.base_url = str(self.config.get("local_base_url") or "http://127.0.0.1:7860").rstrip("/")
        self.local_dir = _expand(self.config.get("local_dir") or detect_local_dir())
        self.results_dir = _expand(
            self.config.get("local_results_dir")
            or (os.path.join(self.local_dir, "MuseTalk", "results", "output", "v15") if self.local_dir else "")
        )

    def probe(self) -> dict:
        if not self.local_dir or not os.path.isdir(self.local_dir):
            return {
                "available": False,
                "reason": "未找到本机数字人目录，请在上方填写「数字人系统」所在路径",
            }
        try:
            resp = httpx.get(self.base_url + "/", timeout=3.0)
        except httpx.HTTPError:
            return {
                "available": False,
                "reason": "本机数字人服务未启动：请先双击「启动数字人.bat」，等浏览器能打开 7860 端口",
            }
        if resp.status_code >= 400:
            return {"available": False, "reason": f"本机服务返回 HTTP {resp.status_code}"}
        return {"available": True, "reason": "", "baseUrl": self.base_url, "localDir": self.local_dir}

    def run(
        self,
        task: dict,
        on_log: Callable[[str], None] | None = None,
        on_stage: Callable[[str, int], None] | None = None,
        should_stop: Callable[[], bool] | None = None,
    ) -> str:
        log = on_log or (lambda _line: None)
        stage = on_stage or (lambda _text, _pct: None)
        avatar = _expand(task.get("avatar_path") or "")
        audio = _expand(task.get("audio_path") or "")
        for label, path in (("形象视频", avatar), ("配音音频", audio)):
            if not path or not os.path.isfile(path):
                raise EngineUnavailable(f"{label}文件不存在：{path or '（未选择）'}")

        state = self.probe()
        if not state["available"]:
            raise EngineUnavailable(state["reason"])

        timeout = httpx.Timeout(30.0, read=7200.0, write=600.0, connect=10.0)
        with httpx.Client(timeout=timeout) as client:
            stage("上传素材", 10)
            audio_remote = self._upload(client, audio, log)
            video_remote = self._upload(client, avatar, log)
            if should_stop and should_stop():
                raise EngineUnavailable("任务已取消")

            stage("提交推理", 20)
            payload = {
                "data": [
                    {"path": audio_remote, "meta": {"_type": "gradio.FileData"}},
                    {"video": {"path": video_remote, "meta": {"_type": "gradio.FileData"}},
                     "subtitles": None},
                    int(self.config.get("bbox_shift", 0)),
                    int(self.config.get("extra_margin", 10)),
                    str(self.config.get("parsing_mode", "jaw")),
                    int(self.config.get("left_cheek_width", 90)),
                    int(self.config.get("right_cheek_width", 90)),
                ]
            }
            resp = client.post(self.base_url + "/gradio_api/call/inference", json=payload)
            resp.raise_for_status()
            event_id = str(resp.json().get("event_id") or "")
            if not event_id:
                raise RuntimeError("本机服务没有返回 event_id，请检查 MuseTalk 是否正常加载")
            log(f"event_id = {event_id}")
            stage("合成中（GPU）", 40)

            result = self._wait(client, event_id, log, should_stop)
            stage("落盘", 85)
            return self._collect(client, result, task.get("id") or "", log, stage)

    def _upload(self, client: httpx.Client, path: str, log: Callable[[str], None]) -> str:
        name = os.path.basename(path)
        with open(path, "rb") as handle:
            resp = client.post(
                self.base_url + "/gradio_api/upload",
                files={"files": (name, handle, "application/octet-stream")},
            )
        resp.raise_for_status()
        data = resp.json()
        value = data[0] if isinstance(data, list) and data else ""
        if not value:
            raise RuntimeError(f"上传失败：{name}")
        log(f"uploaded {name} -> {value}")
        return str(value)

    def _wait(
        self,
        client: httpx.Client,
        event_id: str,
        log: Callable[[str], None],
        should_stop: Callable[[], bool] | None,
    ) -> list:
        """读 Gradio 的 SSE，直到 complete。中途取消就主动断开连接。"""
        result: list | None = None
        event = None
        with client.stream("GET", f"{self.base_url}/gradio_api/call/inference/{event_id}") as stream:
            stream.raise_for_status()
            for raw in stream.iter_lines():
                if should_stop and should_stop():
                    raise EngineUnavailable("任务已取消")
                if not raw:
                    continue
                if raw.startswith("event:"):
                    event = raw.split(":", 1)[1].strip()
                    continue
                if not raw.startswith("data:"):
                    continue
                data = raw.split(":", 1)[1].strip()
                if event == "error":
                    raise RuntimeError(f"本机推理报错：{data[:300]}")
                if event == "complete":
                    import json

                    result = json.loads(data)
                    break
                if event == "progress":
                    log(f"progress {data[:160]}")
        if result is None:
            raise RuntimeError("本机推理没有返回完成事件（可能被中断）")
        return result

    def _collect(
        self,
        client: httpx.Client,
        result: list,
        task_id: str,
        log: Callable[[str], None],
        stage: Callable[[str, int], None],
    ) -> str:
        first = result[0] if isinstance(result, list) and result else {}
        # 不同 Gradio 版本会把 outputs 多包一层，兼容一层嵌套，别让它静默变成"拿不到成片"
        if isinstance(first, list):
            first = first[0] if first else {}
        info = first.get("video") or {} if isinstance(first, dict) else {}
        server_path = str(info.get("path") or "")
        filename = os.path.basename(server_path) if server_path else ""
        target = self._target_path(task_id)

        if filename and self.results_dir:
            source = os.path.join(self.results_dir, filename)
            if os.path.isfile(source):
                shutil.copy2(source, target)
                log(f"copied {source} -> {target}")
                stage("完成", 100)
                return target

        url = str(info.get("url") or "")
        if url:
            log(f"downloading {url}")
            with client.stream("GET", url) as resp:
                resp.raise_for_status()
                with open(target, "wb") as handle:
                    for chunk in resp.iter_bytes(1024 * 1024):
                        handle.write(chunk)
            stage("完成", 100)
            return target

        raise RuntimeError("推理完成但拿不到成片：results 目录里没有该文件，返回里也没有下载地址")

    def _target_path(self, task_id: str) -> str:
        from app.paths import DATA_DIR

        folder = Path(DATA_DIR) / "digital_human"
        folder.mkdir(parents=True, exist_ok=True)
        return str(folder / f"{task_id or int(time.time() * 1000)}.mp4")


class QuantvEngine:
    """聚合 AI 平台（ggai.quantv.com）。

    目前只有配置与连通性探测。创建任务 / 查询任务 / 取成片的字段定义要等
    对接文档，这里不猜——猜出来的字段名一旦不对，失败会发生在"已经扣了积分"
    之后，比直接报未配置更难排查。
    """

    key = "quantv"
    label = "聚合 AI 平台"

    def __init__(self, config: dict):
        self.config = config or {}
        self.base_url = str(self.config.get("quantv_base_url") or "").rstrip("/")
        self.api_key = str(self.config.get("quantv_api_key") or "")

    def probe(self) -> dict:
        missing = []
        if not self.base_url:
            missing.append("接口地址")
        if not self.api_key:
            missing.append("API 密钥")
        if missing:
            return {"available": False, "reason": "未配置" + "、".join(missing)}
        return {
            "available": False,
            "reason": "接口字段待对接：请提供「创建任务 / 查询任务 / 取成片」的字段定义后启用",
        }

    def run(self, task: dict, **_kwargs) -> str:
        raise EngineUnavailable("平台接口尚未对接：缺少创建任务与查询任务的字段定义")
