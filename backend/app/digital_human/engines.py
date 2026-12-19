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
    """聚合 AI 平台（ggai.quantv.com）数字人口播引擎。

    接口契约见 docs/quantv-api-contract.md（2026-12-19 用真实 key 实测整理）。
    鉴权统一 Bearer <api_key>；接口地址默认 https://ggai.quantv.com/models-api。

    流程：上传形象视频与配音音频拿到 CDN URL → POST generate-video 提交任务
    （扣积分）→ 轮询 video-tasks 到 completed → 从 results 取成片直链下载到本机。

    为什么提交时不补 __dhWorkspace：那是前端 UI 状态快照，服务端只认
    source_video_url / source_audio_url / duration 三个字段（历史任务实证）。
    """

    key = "quantv"
    label = "聚合 AI 平台"
    DEFAULT_BASE = "https://ggai.quantv.com/models-api"
    DEFAULT_MODEL_ID = "cmqj69rtt0002pd8wkyvdzhm1"  # 平台「数字人」模型

    def __init__(self, config: dict):
        self.config = config or {}
        raw_base = str(self.config.get("quantv_base_url") or "").strip().rstrip("/")
        self.base_url = raw_base or self.DEFAULT_BASE
        self.api_key = str(self.config.get("quantv_api_key") or "").strip()
        # quantv_figure_id 复用为 modelId，允许平台升级后手填覆盖
        self.model_id = str(self.config.get("quantv_figure_id") or "").strip() or self.DEFAULT_MODEL_ID

    def _headers(self) -> dict:
        return {
            "Authorization": "Bearer " + self.api_key,
            "Accept": "application/json",
        }

    def probe(self) -> dict:
        if not self.api_key:
            return {"available": False, "reason": "未配置 API 密钥（系统设置 → 数字人平台）"}
        try:
            resp = httpx.get(
                self.base_url + "/digital-human-config",
                headers=self._headers(),
                timeout=8.0,
            )
        except httpx.HTTPError as exc:
            return {"available": False, "reason": "连接平台失败：" + str(exc)[:120]}
        if resp.status_code in (401, 403):
            return {"available": False, "reason": "API 密钥无效或已过期（HTTP " + str(resp.status_code) + "）"}
        if resp.status_code >= 400:
            return {"available": False, "reason": "平台返回 HTTP " + str(resp.status_code)}
        try:
            data = resp.json()
        except ValueError:
            return {"available": False, "reason": "平台返回的不是 JSON，请检查接口地址"}
        if not isinstance(data, dict):
            return {"available": False, "reason": "平台返回格式异常"}
        return {
            "available": True,
            "reason": "",
            "baseUrl": self.base_url,
            "modelId": self.model_id,
        }

    def run(
        self,
        task: dict,
        on_log: Callable[[str], None] | None = None,
        on_stage: Callable[[str, int], None] | None = None,
        should_stop: Callable[[], bool] | None = None,
    ) -> str:
        log = on_log or (lambda _line: None)
        stage = on_stage or (lambda _text, _pct: None)
        if not self.api_key:
            raise EngineUnavailable("未配置 API 密钥，无法提交平台任务")

        avatar = _expand(task.get("avatar_path") or "")
        audio = _expand(task.get("audio_path") or "")
        for label, path in (("形象视频", avatar), ("配音音频", audio)):
            if not path or not os.path.isfile(path):
                raise EngineUnavailable(f"{label}文件不存在：{path or '（未选择）'}")

        timeout = httpx.Timeout(60.0, read=600.0, write=600.0, connect=15.0)
        with httpx.Client(timeout=timeout) as client:
            # 1) 上传素材到平台 CDN（不扣积分）
            stage("上传素材", 25)
            video_url = self._upload(client, avatar, "video", log)
            audio_url = self._upload(client, audio, "audio", log)
            if should_stop and should_stop():
                raise EngineUnavailable("任务已取消")

            # 2) 提交口播任务（扣积分，业务错误直接回显）
            stage("提交平台任务", 35)
            params = {
                "duration": int(self.config.get("quantv_duration") or 2),
                "source_video_url": video_url,
                "source_audio_url": audio_url,
            }
            payload = {"modelId": self.model_id, "params": params}
            resp = client.post(
                self.base_url + "/digital-human/generate-video",
                headers=self._headers(),
                json=payload,
            )
            self._raise_business(resp, "提交任务失败")
            data = resp.json()
            task_id = str(data.get("id") or "")
            if not task_id:
                raise RuntimeError("平台提交成功但没有返回任务 id")
            log(f"平台任务 id = {task_id}")
            stage("平台合成中", 45)

            # 3) 轮询到完成
            result_url = self._wait_task(client, task_id, log, should_stop)
            if should_stop and should_stop():
                raise EngineUnavailable("任务已取消")

            # 4) 下载成片到本机
            stage("下载成片", 90)
            target = self._target_path(str(task.get("id") or ""))
            self._download(client, result_url, target, log)
            stage("完成", 100)
            return target

    def _upload(self, client: httpx.Client, path: str, kind: str, log: Callable[[str], None]) -> str:
        name = os.path.basename(path)
        if kind == "video":
            endpoint = "/content-replace/upload-video"
            fields = {"file": (name, open(path, "rb"), "application/octet-stream")}
        else:
            endpoint = "/digital-human/audio-history/upload"
            fields = {
                "file": (name, open(path, "rb"), "application/octet-stream"),
                "name": (None, name),
            }
        try:
            resp = client.post(self.base_url + endpoint, headers=self._headers(), files=fields)
        finally:
            for value in fields.values():
                try:
                    value[1].close()
                except (AttributeError, OSError):
                    pass
        self._raise_business(resp, "上传素材失败")
        data = resp.json()
        # 视频返回 {url}；音频返回 {audioUrl} 或 {url}
        url = str(data.get("url") or data.get("audioUrl") or "")
        if not url:
            raise RuntimeError(f"上传{kind}后平台没有返回地址")
        log(f"uploaded {kind} {name} -> {url[:120]}")
        return url

    def _wait_task(
        self,
        client: httpx.Client,
        task_id: str,
        log: Callable[[str], None],
        should_stop: Callable[[], bool] | None,
    ) -> str:
        import time as _time

        poll = max(2, int(self.config.get("quantv_poll_seconds") or 5))
        deadline = _time.monotonic() + 3600  # 平台合成最多等 1 小时
        tick = 0
        while _time.monotonic() < deadline:
            if should_stop and should_stop():
                raise EngineUnavailable("任务已取消")
            resp = client.get(
                self.base_url + "/digital-human/video-tasks",
                headers=self._headers(),
                params={"taskId": task_id},
            )
            self._raise_business(resp, "查询任务失败")
            data = resp.json()
            items = data.get("items") if isinstance(data, dict) else None
            item = items[0] if isinstance(items, list) and items else {}
            status = str(item.get("status") or "")
            if status == "completed":
                results = item.get("results")
                if isinstance(results, str):
                    import json as _json

                    try:
                        results = _json.loads(results)
                    except ValueError:
                        results = []
                url = ""
                if isinstance(results, list) and results:
                    url = str(results[0] or "")
                if not url:
                    raise RuntimeError("平台任务完成但没有返回成片地址")
                return url
            if status in ("failed", "error", "canceled"):
                raise RuntimeError("平台任务失败：" + str(item.get("errorMsg") or status)[:300])
            tick += 1
            if tick % 6 == 1:
                log(f"平台任务状态 {status or 'queued'}，已轮询 {tick} 次")
            _time.sleep(poll)
        raise RuntimeError("平台合成超时（超过 1 小时）")

    def _download(self, client: httpx.Client, url: str, target: str, log: Callable[[str], None]) -> None:
        # results 里的直链在 cdn.quantv.com，无需鉴权；先试直链，失败再走 download-asset
        with client.stream("GET", url) as resp:
            if resp.status_code >= 400:
                raise RuntimeError(f"下载成片失败：HTTP {resp.status_code}")
            with open(target, "wb") as handle:
                for chunk in resp.iter_bytes(1024 * 1024):
                    handle.write(chunk)
        log(f"downloaded -> {target}")

    @staticmethod
    def _raise_business(resp: httpx.Response, prefix: str) -> None:
        """把平台的业务错误（含积分不足）原样回显，别吞成通用异常。"""
        if resp.status_code < 400:
            return
        try:
            data = resp.json()
            msg = str(data.get("message") or data.get("error") or "")
        except ValueError:
            msg = resp.text[:200]
        raise EngineUnavailable(f"{prefix}：{msg or ('HTTP ' + str(resp.status_code))}")

    def _target_path(self, task_id: str) -> str:
        from app.paths import DATA_DIR

        folder = Path(DATA_DIR) / "digital_human"
        folder.mkdir(parents=True, exist_ok=True)
        return str(folder / f"{task_id or int(time.time() * 1000)}.mp4")
