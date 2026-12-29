"""M0 同源服务：南溪现有 /api 路由 + 新 IPC 桥 + 阿里山 renderer 静态页。

刻意不复用 app.main:app —— 它的 lifespan 会拉起 MediaCrawler 子进程并触发
自动备份（DESIGN-DOC.md §0.5 合规边界）。这里只复用路由表 api_router，
因此 34 个现有路由全部保留，但没有任何启动副作用、不产生平台请求。

启动（工作目录 = backend/）：
    .venv/Scripts/python.exe -m uvicorn bridge_server:app --host 127.0.0.1 --port 8899

访问：
    http://127.0.0.1:8899/ui/            15 页面（真桥接）
    http://127.0.0.1:8899/ui/?demo=1     15 页面（原演示假数据，便于对照/回退）
    http://127.0.0.1:8899/ipc/health     桥接自检
    http://127.0.0.1:8899/api/health     南溪现有后端自检
"""
from __future__ import annotations

import hmac
import ipaddress
import os
import time
from pathlib import Path

from fastapi import Body, FastAPI
from fastapi.responses import JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles

from app.admin import bootstrap as admin_bootstrap
from app.admin.api import router as admin_router
from app import scheduler
from app.api import license_local, profile_sync
from app.api.accounts_admin import router as accounts_admin_router
from app.api.execution_dashboard import execution_dashboard_router
from app.api.ipc_bridge import DB_PATH, RENDERER_DIR, router as ipc_router
from app.api.pipeline_api import pipeline_router
from app.api.router import api_router
from app.paths import DATA_DIR, EXPORT_DIR, ensure
from app.engagement.api import engagement_router
from app.engagement.pool_api import pool_router
from app.execution.api import execution_router
from app.api.offline_runs import router as offline_runs_router
from app.platform.api import admin_router as platform_admin_router, router as platform_router

app = FastAPI(title="Lead System + M0 Bridge", version="0.1.0+bridge")
REMOTE_BRIDGE_TOKEN = os.getenv("LEADS_REMOTE_TOKEN", "").strip()


def _is_local_client(host: str | None) -> bool:
    # Starlette's in-process test client uses this synthetic peer name.
    if host == "testclient":
        return True
    try:
        address = ipaddress.ip_address(host or "")
    except ValueError:
        return False
    return address.is_loopback


@app.middleware("http")
async def _guard_remote_access(request, call_next):
    """Keep the local desktop bridge local unless a private gateway token is configured.

    例外：平台客户门户（/api/platform/* 与 /ui/platform/*）本身就是集中部署给
    客户直接访问的 Web 服务，走自己的账号会话/管理口令鉴权，不受本地桥接守卫限制。
    """
    path = request.url.path
    if path.startswith("/api/platform") or path.startswith("/ui/platform") or path == "/platform":
        return await call_next(request)
    if not _is_local_client(request.client.host if request.client else None):
        if not REMOTE_BRIDGE_TOKEN:
            return JSONResponse(status_code=403, content={"detail": "Remote access is disabled"})
        supplied = request.headers.get("x-leads-bridge-token", "")
        if not hmac.compare_digest(supplied, REMOTE_BRIDGE_TOKEN):
            return JSONResponse(status_code=401, content={"detail": "Invalid gateway token"})
    return await call_next(request)


@app.middleware("http")
async def _revalidate_desktop_assets(request, call_next):
    response = await call_next(request)
    if request.url.path.startswith("/ui/"):
        # Extracted bundles retain their historical filenames during local fixes.
        # A fresh desktop navigation must revalidate them instead of running an
        # older cached task-start handler against the new backend.
        response.headers["Cache-Control"] = "no-cache"
    return response


# 客户版平台代理：桌面壳打包版默认注入 PLATFORM_REMOTE_BASE=https://doudouai.top（集中部署的
# 平台服务）；本机 /api/platform/* 请求由后端反向代理过去，UI 仍走同源、不用改路径，
# 也绕开浏览器跨域。发行方本机（本地 platform.db 已有账号）自动保持本地直连。
PLATFORM_REMOTE_BASE = os.getenv("PLATFORM_REMOTE_BASE", "").strip().rstrip("/")
_PLATFORM_REMOTE_OFF = {"", "local", "off", "0", "none", "false"}


def _platform_proxy_enabled() -> bool:
    base = PLATFORM_REMOTE_BASE
    if base.lower() in _PLATFORM_REMOTE_OFF or not base.startswith(("http://", "https://")):
        return False
    try:
        import sqlite3

        from app.platform import store as platform_store

        db = platform_store.db_path()
        if db.is_file():
            con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
            try:
                if con.execute("SELECT 1 FROM users LIMIT 1").fetchone():
                    return False
            finally:
                con.close()
    except Exception:
        pass
    return True


@app.middleware("http")
async def _proxy_remote_platform(request, call_next):
    path = request.url.path
    if not path.startswith("/api/platform") or path.startswith("/api/platform/admin"):
        return await call_next(request)
    if not _platform_proxy_enabled():
        return await call_next(request)

    import httpx
    from fastapi.responses import StreamingResponse
    from starlette.background import BackgroundTask

    fwd: dict[str, str] = {}
    for name in ("content-type", "accept", "range", "if-range", "if-none-match", "if-modified-since",
                 "x-platform-machine", "x-file-kind", "x-file-name", "x-admin-token"):
        value = request.headers.get(name)
        if value:
            fwd[name] = value
    # 网关可能清掉 Authorization（Basic Auth 用），统一转成 X-Platform-Token 透传（后端两种都认）
    tok = (request.headers.get("x-platform-token") or "").strip()
    auth = (request.headers.get("authorization") or "").strip()
    if not tok and auth.lower().startswith("bearer "):
        tok = auth[7:].strip()
    if tok:
        fwd["x-platform-token"] = tok

    body = b"" if request.method in ("GET", "HEAD") else await request.body()
    query = request.url.query
    url = f"{PLATFORM_REMOTE_BASE}{path}" + (f"?{query}" if query else "")
    client = httpx.AsyncClient(timeout=httpx.Timeout(300.0, connect=10.0, read=None), follow_redirects=False)
    try:
        upstream = await client.send(client.build_request(request.method, url, headers=fwd, content=body), stream=True)
    except Exception as exc:  # noqa: BLE001 —— 网络失败给可读提示而非 500 堆栈
        await client.aclose()
        return JSONResponse(status_code=502, content={"detail": f"平台服务暂不可用，请检查网络后重试（{type(exc).__name__}）"})

    headers = {}
    for name in ("content-type", "content-length", "content-range", "accept-ranges", "content-disposition",
                 "cache-control", "etag", "last-modified", "content-encoding"):
        value = upstream.headers.get(name)
        if value:
            headers[name] = value

    async def _close() -> None:
        await upstream.aclose()
        await client.aclose()

    async def _body():
        async for chunk in upstream.aiter_raw():
            yield chunk

    return StreamingResponse(_body(), status_code=upstream.status_code, headers=headers,
                             background=BackgroundTask(_close))

# 现有能力：一个不改，全部 /api/* 保持可用
app.include_router(api_router)

# M0 新增：/ipc/health、/ipc/events、/ipc/{channel}
app.include_router(ipc_router)

# M1 编排器（D22）：/api/pipeline/* 全流水线 + 断点续跑
app.include_router(pipeline_router)

# 账号资料同步（对标阿里山：真实昵称回写 + 创作者中心每日快照）
app.include_router(profile_sync.router)

# W1 执行层（采集→筛选流水线）+ W2 互动层（点赞/评论 + 配额账本 + 账号租约）
app.include_router(execution_router)
app.include_router(offline_runs_router)
app.include_router(engagement_router)
# M6 账号池 v2（D23）：状态机 + 风控事件
app.include_router(pool_router)

# D26 管理面收尾：漏斗 / 合规页对接执行侧真实数据
app.include_router(execution_dashboard_router)

# 账号池管理（/accounts）：多选 / 全选 / 批量删除 / 状态复位。
# 壳是编译产物，塞不进复选框，这里给一个同 token 的轻量管理面。
app.include_router(accounts_admin_router)

# 平台客户门户（集中部署）：/api/platform/* 客户账号/充值/计费/作品；/api/platform/admin/* 运营接口。
# 独立库 platform.db，不动业务三库；公网路径已在上方守卫里放行。
app.include_router(platform_router)
app.include_router(platform_admin_router)


@app.get("/platform", include_in_schema=False)
def platform_redirect() -> RedirectResponse:
    return RedirectResponse(url="/ui/platform/", status_code=307)

# 授权与运营后台（/admin/api/*）：密钥签发 + 多用户使用监控。
# 与业务三库隔离，独立 admin_console.db；ADMIN_ENABLED=0 可整体关闭（交付客户时用）。
ADMIN_ENABLED = os.getenv("ADMIN_ENABLED", "1") != "0"
if ADMIN_ENABLED:
    app.include_router(admin_router)

# 前端静态产物（index.html 仅多加载一行 live-bridge.js，bundle/样式零改动）
# 注意：不给 /ui/ 加 COEP 头 —— 实测宿主带 COEP 会拦掉不带 CORP 的跨源 iframe
#（含 www.douyin.com / creator.douyin.com）；不带 COEP 时两个抖音页 iframe 均可加载。
if RENDERER_DIR.is_dir():
    app.mount("/ui", StaticFiles(directory=str(RENDERER_DIR), html=True), name="ui")

# 南溪管理面（工作台/线索池/互动/客户 + 漏斗/报表/合规）。
# 定位：辅助验证面，非交付主线——真正给用户用的界面是 /ui（阿里山壳）。
# 设置 LEGACY_MANAGE=0 可在正式交付时关闭本挂载。
_MANAGE_DIR = Path(__file__).resolve().parents[1] / "frontend"
if _MANAGE_DIR.is_dir() and os.getenv("LEGACY_MANAGE", "1") != "0":
    app.mount("/manage", StaticFiles(directory=str(_MANAGE_DIR), html=True), name="manage")

# 数据导出下载（export_service 把 CSV 落在 data/exports，返回 /exports/xxx）
_EXPORT_DIR = ensure(EXPORT_DIR)
app.mount("/exports", StaticFiles(directory=str(_EXPORT_DIR)), name="exports")

# 数字人成片（/dh-output/<task>.mp4）：给前端 <video> 预览与下载。
# 用 StaticFiles 而不是逐条 FileResponse —— 拖进度条要 Range 支持，它现成。
_DH_OUTPUT_DIR = ensure(Path(DATA_DIR) / "digital_human")
app.mount("/dh-output", StaticFiles(directory=str(_DH_OUTPUT_DIR)), name="dh-output")

# 运营后台前端（/admin/）。先注册 /admin 的跳转，再挂静态目录——
# Starlette 按注册顺序匹配，admin_router 已在其前面注册，/admin/api/* 不会被静态目录截走。
if ADMIN_ENABLED:
    _ADMIN_WEB = Path(__file__).resolve().parent / "app" / "admin" / "web"
    if _ADMIN_WEB.is_dir():
        admin_bootstrap()

        @app.get("/admin", include_in_schema=False)
        def admin_redirect() -> RedirectResponse:
            return RedirectResponse(url="/admin/", status_code=307)

        app.mount("/admin", StaticFiles(directory=str(_ADMIN_WEB), html=True), name="admin")


# 账号池管理页静态资源（/accounts/）。路由已在上面注册，静态目录负责页面本身。
_ACCOUNTS_WEB = Path(__file__).resolve().parent / "app" / "api" / "accounts_web"
if _ACCOUNTS_WEB.is_dir():
    app.mount("/accounts", StaticFiles(directory=str(_ACCOUNTS_WEB), html=True),
              name="accounts")


@app.get("/")
def home() -> RedirectResponse:
    return RedirectResponse(url="/ui/", status_code=307)


@app.on_event("startup")
async def _initialize_database() -> None:
    """桌面 bridge 不走 app.main 的 lifespan，因此需在启动时建表和迁移。"""
    from app.api import ipc_bridge
    from app.db.init import init_db

    init_db(ipc_bridge.DB_PATH)


@app.on_event("startup")
async def _tune_threadpool() -> None:
    """放大同步路由的线程池。

    为什么必须调：本服务同时跑两类同步路由——
      · 高频短请求：桌面壳每 1.2s 一次 /desktop/command（还要拿队列锁）
      · 长等待：采集/探针在 wait_result 里等壳回传，一次几十秒到几分钟
    anyio 默认只有 40 个 token。几个长等待一占，壳的轮询就开始排队；
    排队一久壳侧超时断开，服务端又要处理断开，越排越死——
    实测表现是「探针一发出去，连 /bridge-info 都 3s 超时」。
    放大到 200 后两类请求互不饿死。
    """
    try:
        import anyio.to_thread

        limiter = anyio.to_thread.current_default_thread_limiter()
        limiter.total_tokens = 200
    except Exception:  # noqa: BLE001 拿不到就用默认值，不影响功能
        pass


@app.on_event("startup")
async def _reap_stale_runtime_runs() -> None:
    """启动时收尾上一个进程遗留的「运行中」记录。

    进程退出（关软件 / taskkill / 崩溃）不会写 ended_ms，runtime_runs 里那行
    就永远停在 running。页面据此显示「运行中」、执行历史堆僵尸记录，用户看到的
    是「养号卡住了」。启动即收尾，宁可写「已中断」也不留假运行。
    """
    try:
        from app.paths import DB_PATH
        from app.runtime import store

        n = store.reap_stale_runs(DB_PATH)
        if n:
            print(f"[bridge] 已收尾 {n} 条上次中断的运行记录（aborted）", flush=True)
    except Exception as exc:  # noqa: BLE001 收尾失败不能挡住服务启动
        print(f"[bridge] 运行记录收尾跳过：{exc}", flush=True)


@app.on_event("startup")
async def _reap_stale_leadgen_runs() -> None:
    """后端重启后收尾遗留的「运行中」获客账号，避免幽灵 running 与看门狗空等。

    进程退出不会给 task_runner 的执行线程写收尾记录，leadgen_tasks.records 里
    就会留下 status=running 的假运行；看门狗要等 ghostGraceSeconds 才把它当幽灵。
    启动即统一化为 interrupted(backend_restart)，看门狗下一轮就能直接拉起，
    且证据表里已确认成功的进度会由重启载荷继承，不会从头重算。
    """
    try:
        from app import leadgen_pools
        from app.api import ipc_bridge

        now_ms = int(time.time() * 1000)
        records = leadgen_pools.load_records(ipc_bridge.DB_PATH)
        changed = 0
        for tid, rec in records.items():
            if not isinstance(rec, dict):
                continue
            runs = rec.get("runs") or []
            stale_runs = [r for r in runs if isinstance(r, dict)
                          and r.get("status") == "running" and r.get("endedAt") is None]
            if rec.get("status") != "running" and not stale_runs:
                continue
            for r in stale_runs:
                r.update({"status": "interrupted", "endedAt": now_ms,
                          "endReason": "backend_restart",
                          "message": "后台服务已重启，本次运行中断，等待自动恢复"})
            leadgen_pools.update_task_record(ipc_bridge.DB_PATH, tid, {
                "status": "interrupted",
                "runs": runs[-30:],
                "endedAt": now_ms,
                "endReason": "backend_restart",
                "lastMessage": "后台服务已重启，本次运行中断，等待自动恢复",
            })
            changed += 1
        if changed:
            print(f"[bridge] 已收尾 {changed} 条上次中断的获客任务（backend_restart）", flush=True)
    except Exception as exc:  # noqa: BLE001 收尾失败不能挡住服务启动
        print(f"[bridge] 获客任务收尾跳过：{exc}", flush=True)


@app.on_event("shutdown")
def _stop_comment_like_workers() -> None:
    from app.comment_likes import shutdown_all

    shutdown_all()


@app.on_event("startup")
async def _silence_connection_reset() -> None:
    """吞掉 Windows 上的 ConnectionResetError 噪声。

    为什么必须处理：客户端（桌面壳 / 验收脚本）超时或关闭窗口时主动断开，
    asyncio 的 proactor 在收尾阶段必然抛一次 ConnectionResetError，默认走
    loop 的异常处理器**打完整 traceback 到 stderr**。壳每 1.2s 轮询一次、
    断一次就打一屏，几秒内就把事件循环挤满 —— 之后所有请求（连 curl 测
    /bridge-info）全部超时，看起来像「后端挂了」，实际是被自己的日志拖死的。
    这类异常不是服务端故障，静默；其余异常照常打印。
    """
    import asyncio

    loop = asyncio.get_running_loop()
    quiet = (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)

    def handler(loop_: "asyncio.AbstractEventLoop", context: dict) -> None:
        exc = context.get("exception")
        if isinstance(exc, quiet):
            return
        loop_.default_exception_handler(context)

    loop.set_exception_handler(handler)


# 构建产物里 index.html 引用了 /vite.svg 作为站点图标。渲染层保护产物不可改，
# 这里补一个同路径响应，避免浏览器控制台出现一条 404（验收线要求零 console 报错）。
_FAVICON = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">'
    '<rect width="32" height="32" rx="8" fill="#111827"/>'
    '<path d="M9 21V11h4l3 6 3-6h4v10" stroke="#60A5FA" stroke-width="2.5"'
    ' fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>'
)


@app.get("/vite.svg", include_in_schema=False)
def favicon() -> Response:
    return Response(content=_FAVICON, media_type="image/svg+xml",
                    headers={"Cache-Control": "public, max-age=86400"})


# ---- 本地演示授权 REST 入口（与 /ipc/{channel} 等价，便于 CLI / 手工验收） ----
# 明确标注：非商业授权、不可分发、不解锁任何采集/自动化能力。
@app.get("/license/status")
def license_status() -> dict:
    return license_local.status()


@app.post("/license/demo-code")
def license_demo_code(payload: dict = Body(default={})) -> dict:
    hours = payload.get("ttlHours") or payload.get("ttl_hours")
    return license_local.issue_demo_code(
        ttl_hours=int(hours) if hours else None,
        note=str(payload.get("note") or ""),
    )


@app.post("/license/activate")
def license_activate(payload: dict = Body(default={})) -> dict:
    return license_local.activate(payload)


@app.post("/license/revoke")
def license_revoke(payload: dict = Body(default={})) -> dict:
    return license_local.revoke(payload)


@app.post("/license/reset")
def license_reset() -> dict:
    return license_local.reset()


@app.get("/bridge-info")
def bridge_info() -> dict:
    # rendererSource：builtin = 走随包的 ../ui/；external = 被 RENDERER_DIR 覆盖。
    # 排查「界面没出来」时先看这个字段，再看 rendererMounted。
    builtin = Path(RENDERER_DIR).resolve() == (Path(__file__).resolve().parent.parent / "ui").resolve()
    return {
        "mode": "live",
        "ui": "/ui/",
        "demo": "/ui/?demo=1",
        "ipcHealth": "/ipc/health",
        "apiHealth": "/api/health",
        "renderer": str(RENDERER_DIR),
        "rendererSource": "builtin" if builtin else "external",
        "rendererMounted": RENDERER_DIR.is_dir(),
        "mediaCrawlerAutostart": False,
        "scheduler": scheduler.status(DB_PATH)["running"],
        "note": "本服务不启动 MediaCrawler、不触发任何平台请求",
    }


# ---- 定时排期执行器 ----------------------------------------------------------
# 壳只负责算「下次 09:00」并展示，到点没有任何东西去消费它（见 app/scheduler.py
# 顶部说明）。这里拉起常驻 tick；SCHEDULER_OFF=1 可整体关闭（测试与验收沙箱用）。
# 非阻塞：起一个 daemon 线程，不参与 uvicorn 的启动/关闭流程，也不影响端口占用。
if scheduler.start(DB_PATH):
    _sched_interval = scheduler.DEFAULT_INTERVAL_S
    print(f"[scheduler] 定时排期执行器已启动（每 {_sched_interval:g}s 检查一次）")
else:
    print("[scheduler] 定时排期执行器未启动（SCHEDULER_OFF=1）")

# ---- 空闲自动清理缓存 --------------------------------------------------------
# 设置页「自动清理缓存（空闲时）」：低频检查，有任务在跑就跳过。
# 只清后端缓存目录（data/cache、data/tmp），不碰库 / 导出 / 备份 / 账号分区。
from app.api import app_settings as _app_settings  # noqa: E402 - 放在排期之后，避免启动顺序耦合

if _app_settings.start_auto_cleanup(DB_PATH):
    print(f"[cache] 空闲自动清理已启用（每 {_app_settings.AUTO_INTERVAL_S:g}s 检查一次）")
else:
    print("[cache] 空闲自动清理未启用（AUTO_CACHE_CLEANUP_OFF=1 或已启动）")
