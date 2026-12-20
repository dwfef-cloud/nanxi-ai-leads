"""平台路由：/api/platform/*（客户门户）与 /api/platform/admin/*（运营后台）。

鉴权：
  · 客户门户：Authorization: Bearer <平台会话 token>（也接受 X-Platform-Token）
  · 运营后台：X-Admin-Token（复用现有管理后台登录 /admin/api/login）
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import unquote

from fastapi import APIRouter, Body, Depends, Header, HTTPException, Query, Request
from fastapi.responses import FileResponse
from starlette.concurrency import run_in_threadpool

from app.admin import auth as admin_auth
from app.admin import keys as admin_keys
from app.admin.store import (
    LICENSE_STATUSES as ALS_STATUSES,
    PLANS as ALS_PLANS,
    AdminStore as AlsStore,
    now_iso as als_now_iso,
    plan_label as als_plan_label,
)
from app.platform import service, store
from app.platform.service import PlatformError


def _platform_guard(request: Request) -> None:
    """机器码 + 令牌双重校验（挂在平台路由的所有非公开接口前）。

    客户门户请求必须带 X-Platform-Machine（<img>/<video> 等无法加头的文件地址用 ?m=）；
    已绑定机器的账号，令牌换到别的机器上访问会被拒绝。
    """
    path = (request.url.path.rstrip("/") or "/")
    if path in _PUBLIC_PATHS or path.startswith("/api/platform/recharge/qr"):
        return
    tok = _token(request.headers.get("authorization"), request.headers.get("x-platform-token"))
    if not tok:
        tq = request.query_params.get("t")
        tok = tq.strip() if tq else ""
    machine = request.headers.get("x-platform-machine") or request.query_params.get("m") or ""
    if service.user_by_token(tok, machine) is None:
        raise HTTPException(status_code=401, detail="登录已过期或本机未授权，请重新激活")


_PUBLIC_PATHS = {
    "/api/platform/config",
    "/api/platform/activate",
    "/api/platform/login",
    "/api/platform/device-auth",
    "/api/platform/logout",
    "/api/platform/recharge/qr",
}

router = APIRouter(prefix="/api/platform", tags=["platform"], dependencies=[Depends(_platform_guard)])
admin_router = APIRouter(prefix="/api/platform/admin", tags=["platform-admin"])


def _token(authorization: str | None, x_platform_token: str | None) -> str:
    t = (x_platform_token or "").strip()
    if not t and authorization and authorization.lower().startswith("bearer "):
        t = authorization[7:].strip()
    return t


def _auth(
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
    t: str | None = Query(default=None),
) -> tuple[dict[str, Any], str]:
    tok = _token(authorization, x_platform_token) or (t.strip() if isinstance(t, str) else "")
    user = service.user_by_token(tok)
    if user is None:
        raise HTTPException(status_code=401, detail="登录已过期，请重新登录")
    return user, tok


def _admin(x_admin_token: str | None = Header(default=None)) -> str:
    if not admin_auth.check_token(x_admin_token):
        raise HTTPException(status_code=401, detail="未登录或会话已过期")
    return x_admin_token or ""


def _err(exc: PlatformError) -> HTTPException:
    return HTTPException(status_code=exc.status, detail=exc.message)


# ======================================================================
# 公开 / 账号
# ======================================================================
@router.get("/config")
def config() -> dict[str, Any]:
    return service.public_config()


@router.post("/activate")
def activate(payload: dict = Body(default={})) -> dict[str, Any]:
    try:
        return service.activate(
            payload.get("code"),
            payload.get("name"),
            payload.get("password"),
            payload.get("machineCode") or payload.get("machine_code") or "",
        )
    except PlatformError as exc:
        raise _err(exc) from exc


@router.post("/login")
def login(payload: dict = Body(default={})) -> dict[str, Any]:
    try:
        return service.login(
            payload.get("code"),
            payload.get("password"),
            payload.get("machineCode") or payload.get("machine_code") or "",
        )
    except PlatformError as exc:
        raise _err(exc) from exc


@router.post("/device-auth")
def device_auth(payload: dict = Body(default={})) -> dict[str, Any]:
    """本机已激活过 → 凭机器码免密自动登录（再次打开软件不再显示登录页）。"""
    try:
        return service.device_login(payload.get("machineCode") or payload.get("machine_code") or "")
    except PlatformError as exc:
        raise _err(exc) from exc


@router.post("/logout")
def logout(
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    service.logout(_token(authorization, x_platform_token))
    return {"ok": True}


@router.get("/me")
def me(
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    try:
        return service.me(user["id"])
    except PlatformError as exc:
        raise _err(exc) from exc


# ======================================================================
# 充值 / 账本
# ======================================================================
@router.get("/packages")
def packages(
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> list[dict[str, Any]]:
    _auth(authorization, x_platform_token)
    return service.list_packages()


@router.get("/recharge/info")
def recharge_info(
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    return service.recharge_info(user["id"])


@router.get("/recharge/qr")
def recharge_qr() -> FileResponse:
    """兼容旧接口：返回第一张收款码。"""
    p = service.payment_qr_file()
    if p is None:
        raise HTTPException(status_code=404, detail="未设置收款码")
    return FileResponse(str(p), media_type=service.qr_media_type(p))


@router.get("/recharge/qr/{qr_id}")
def recharge_qr_by_id(qr_id: str) -> FileResponse:
    p = service.payment_qr_file_by_id(qr_id)
    if p is None:
        raise HTTPException(status_code=404, detail="收款码不存在")
    return FileResponse(str(p), media_type=service.qr_media_type(p))


@router.post("/recharge/orders")
def create_order(
    payload: dict = Body(default={}),
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    try:
        return service.create_order(user["id"], payload.get("packageId"))
    except PlatformError as exc:
        raise _err(exc) from exc


@router.get("/recharge/orders")
def list_orders(
    limit: int = Query(default=20),
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> list[dict[str, Any]]:
    user, _ = _auth(authorization, x_platform_token)
    return service.list_orders(user["id"], limit=limit)


@router.post("/recharge/orders/{order_id}/submit")
def submit_order(
    order_id: str,
    payload: dict = Body(default={}),
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    try:
        return service.submit_order(user["id"], order_id, payload.get("memo"))
    except PlatformError as exc:
        raise _err(exc) from exc


@router.post("/recharge/orders/{order_id}/cancel")
def cancel_order(
    order_id: str,
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    try:
        return service.cancel_order(user["id"], order_id)
    except PlatformError as exc:
        raise _err(exc) from exc


@router.post("/recharge/redeem")
def redeem(
    payload: dict = Body(default={}),
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    try:
        return service.redeem(user["id"], payload.get("code"))
    except PlatformError as exc:
        raise _err(exc) from exc


@router.get("/ledger")
def ledger(
    limit: int = Query(default=50),
    before_id: int | None = Query(default=None),
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> list[dict[str, Any]]:
    user, _ = _auth(authorization, x_platform_token)
    return service.ledger(user["id"], limit=limit, before_id=before_id)


# ======================================================================
# 模型 / 素材 / 生成 / 作品
# ======================================================================
@router.get("/models")
def models(
    module: str = Query(default="video"),
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> list[dict[str, Any]]:
    _auth(authorization, x_platform_token)
    try:
        return service.models_for_module(module)
    except PlatformError as exc:
        raise _err(exc) from exc


@router.post("/upload")
async def upload(
    request: Request,
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    kind = request.headers.get("x-file-kind", "image").strip().lower()
    name = unquote(request.headers.get("x-file-name", "file"))
    ctype = request.headers.get("content-type", "application/octet-stream")
    data = await request.body()
    try:
        return await run_in_threadpool(service.save_upload, user["id"], kind, name, ctype, data)
    except PlatformError as exc:
        raise _err(exc) from exc


@router.get("/assets/{asset_id}")
def get_asset(
    asset_id: str,
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
    t: str | None = Query(default=None),
) -> FileResponse:
    user, _ = _auth(authorization, x_platform_token, t)
    try:
        path, mime = service.asset_file(user["id"], asset_id)
    except PlatformError as exc:
        raise _err(exc) from exc
    return FileResponse(str(path), media_type=mime, headers={"Cache-Control": "private, max-age=3600"})


@router.post("/quote")
def quote(
    payload: dict = Body(default={}),
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    _auth(authorization, x_platform_token)
    try:
        return service.quote(
            str(payload.get("module") or "video"),
            str(payload.get("modelId") or ""),
            payload.get("params") or {},
            int(payload.get("segments") or 1),
        )
    except PlatformError as exc:
        raise _err(exc) from exc
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="参数格式不正确") from exc


@router.post("/generate")
def generate(
    payload: dict = Body(default={}),
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    try:
        return service.create_generation(
            user["id"],
            str(payload.get("module") or "video"),
            str(payload.get("modelId") or ""),
            payload.get("params") or {},
            title=str(payload.get("title") or ""),
            segments=int(payload.get("segments") or 1),
        )
    except PlatformError as exc:
        raise _err(exc) from exc
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="参数格式不正确") from exc


@router.get("/works")
def works(
    module: str | None = Query(default=None),
    limit: int = Query(default=30),
    offset: int = Query(default=0),
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    return service.list_works(user["id"], module=module or None, limit=limit, offset=offset)


@router.get("/works/{work_id}")
def work_detail(
    work_id: str,
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    try:
        return service.get_work(user["id"], work_id)
    except PlatformError as exc:
        raise _err(exc) from exc


@router.get("/works/{work_id}/file/{index}")
def work_file(
    work_id: str,
    index: int,
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
    t: str | None = Query(default=None),
) -> FileResponse:
    user, _ = _auth(authorization, x_platform_token, t)
    try:
        path, mime = service.work_file(user["id"], work_id, index)
    except PlatformError as exc:
        raise _err(exc) from exc
    return FileResponse(str(path), media_type=mime, headers={"Cache-Control": "private, max-age=600"})


@router.post("/works/{work_id}/delete")
def delete_work(
    work_id: str,
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    try:
        return service.delete_work(user["id"], work_id)
    except PlatformError as exc:
        raise _err(exc) from exc


@router.post("/stitch")
def stitch(
    payload: dict = Body(default={}),
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    try:
        return service.stitch_works(user["id"], payload.get("workIds") or [])
    except PlatformError as exc:
        raise _err(exc) from exc


# ======================================================================
# AI 辅助能力（走熊猫平台 Key；按 ai:* 价目表扣平台余额，失败自动退回）
# ======================================================================
@router.get("/ai/prices")
def ai_prices(
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    _auth(authorization, x_platform_token)
    try:
        return service.ai_prices()
    except PlatformError as exc:
        raise _err(exc) from exc


@router.get("/ai/tts-voices")
def ai_tts_voices(
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    _auth(authorization, x_platform_token)
    try:
        return service.ai_tts_voices()
    except PlatformError as exc:
        raise _err(exc) from exc


@router.get("/ai/tasks/{task_id}")
def ai_task(
    task_id: str,
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    try:
        return service.ai_task(user["id"], task_id)
    except PlatformError as exc:
        raise _err(exc) from exc


@router.post("/ai/video-script")
def ai_video_script(
    payload: dict = Body(default={}),
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    try:
        return service.ai_video_script(user["id"], payload or {})
    except PlatformError as exc:
        raise _err(exc) from exc


@router.post("/ai/store-analyze")
def ai_store_analyze(
    payload: dict = Body(default={}),
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    try:
        return service.ai_store_analyze(user["id"], payload or {})
    except PlatformError as exc:
        raise _err(exc) from exc


@router.post("/ai/store-script")
def ai_store_script(
    payload: dict = Body(default={}),
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    try:
        return service.ai_store_script(user["id"], payload or {})
    except PlatformError as exc:
        raise _err(exc) from exc


@router.post("/ai/avatar-copy")
def ai_avatar_copy(
    payload: dict = Body(default={}),
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    try:
        return service.ai_avatar_copy(user["id"], payload or {})
    except PlatformError as exc:
        raise _err(exc) from exc


@router.post("/ai/avatar-meta")
def ai_avatar_meta(
    payload: dict = Body(default={}),
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    try:
        return service.ai_avatar_meta(user["id"], payload or {})
    except PlatformError as exc:
        raise _err(exc) from exc


@router.post("/ai/avatar-tts")
def ai_avatar_tts(
    payload: dict = Body(default={}),
    authorization: str | None = Header(default=None),
    x_platform_token: str | None = Header(default=None),
) -> dict[str, Any]:
    user, _ = _auth(authorization, x_platform_token)
    try:
        return service.ai_avatar_tts(user["id"], payload or {})
    except PlatformError as exc:
        raise _err(exc) from exc


# ======================================================================
# 运营后台（X-Admin-Token）
# ======================================================================
@admin_router.get("/overview")
def admin_overview(x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    return service.admin_overview()


@admin_router.get("/codes")
def admin_codes(
    status: str | None = Query(default=None),
    q: str = Query(default=""),
    x_admin_token: str | None = Header(default=None),
) -> list[dict[str, Any]]:
    _admin(x_admin_token)
    return service.admin_list_codes(status=status or None, q=q)


@admin_router.post("/codes")
def admin_create_codes(payload: dict = Body(default={}), x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        items = service.admin_create_codes(
            count=int(payload.get("count") or 1), plan=str(payload.get("plan") or "standard"), note=str(payload.get("note") or "")
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="数量必须是整数") from exc
    except PlatformError as exc:
        raise _err(exc) from exc
    return {"items": items}


@admin_router.patch("/codes/{code}")
def admin_update_code(code: str, payload: dict = Body(default={}), x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_update_code(
            code,
            plan=payload.get("plan") if "plan" in payload else None,
            note=payload.get("note") if "note" in payload else None,
        )
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.post("/codes/batch")
def admin_batch_codes(payload: dict = Body(default={}), x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    """批量处理激活码：action=update 改版本/备注；action=disable 批量停用（仅未使用码）。"""
    _admin(x_admin_token)
    try:
        action = str(payload.get("action") or "update").strip().lower()
        codes = payload.get("codes") or []
        if action == "update":
            return service.admin_batch_update_codes(
                codes,
                plan=payload.get("plan") if "plan" in payload and payload.get("plan") is not None else None,
                note=payload.get("note") if "note" in payload and payload.get("note") is not None else None,
            )
        if action == "disable":
            return service.admin_batch_disable_codes(codes)
        raise PlatformError(400, "未知的批量操作类型")
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.delete("/codes/{code}")
def admin_disable_code(code: str, x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_disable_code(code)
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.get("/users")
def admin_users(q: str = Query(default=""), x_admin_token: str | None = Header(default=None)) -> list[dict[str, Any]]:
    _admin(x_admin_token)
    return service.admin_list_users(q=q)


@admin_router.post("/users/{user_id}/adjust")
def admin_adjust(
    user_id: str, payload: dict = Body(default={}), x_admin_token: str | None = Header(default=None)
) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_adjust_balance(user_id, int(payload.get("amountCents") or 0), str(payload.get("memo") or ""))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="调整金额必须是整数（分）") from exc
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.post("/users/{user_id}/status")
def admin_user_status(
    user_id: str, payload: dict = Body(default={}), x_admin_token: str | None = Header(default=None)
) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_set_user_status(user_id, str(payload.get("status") or ""))
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.post("/users/{user_id}/unbind")
def admin_unbind_user(user_id: str, x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_unbind_machine(user_id)
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.post("/users/{user_id}/reset-password")
def admin_reset_pw(
    user_id: str, payload: dict = Body(default={}), x_admin_token: str | None = Header(default=None)
) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_reset_password(user_id, str(payload.get("password") or ""))
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.get("/orders")
def admin_orders(status: str | None = Query(default=None), x_admin_token: str | None = Header(default=None)) -> list[dict[str, Any]]:
    _admin(x_admin_token)
    return service.admin_list_orders(status=status or None)


@admin_router.post("/orders/{order_id}/confirm")
def admin_confirm_order(order_id: str, x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.confirm_order(order_id, admin="admin")
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.post("/orders/{order_id}/reject")
def admin_reject_order(order_id: str, x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.reject_order(order_id, admin="admin")
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.get("/packages")
def admin_packages(x_admin_token: str | None = Header(default=None)) -> list[dict[str, Any]]:
    _admin(x_admin_token)
    return service.list_packages(include_disabled=True)


@admin_router.post("/packages")
def admin_upsert_package(payload: dict = Body(default={}), x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_upsert_package(payload)
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.delete("/packages/{pid}")
def admin_delete_package(pid: str, x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_delete_package(pid)
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.get("/redeem-codes")
def admin_redeem_codes(status: str | None = Query(default=None), x_admin_token: str | None = Header(default=None)) -> list[dict[str, Any]]:
    _admin(x_admin_token)
    return service.admin_list_redeem_codes(status=status or None)


@admin_router.post("/redeem-codes")
def admin_create_redeem(payload: dict = Body(default={}), x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        items = service.admin_create_redeem_codes(
            count=int(payload.get("count") or 1),
            amount_cents=int(payload.get("amountCents") or 0),
            bonus_cents=int(payload.get("bonusCents") or 0),
            note=str(payload.get("note") or ""),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="数量/金额必须是整数") from exc
    except PlatformError as exc:
        raise _err(exc) from exc
    return {"items": items}


@admin_router.delete("/redeem-codes/{code}")
def admin_disable_redeem(code: str, x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_disable_redeem_code(code)
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.get("/price-rules")
def admin_price_rules(x_admin_token: str | None = Header(default=None)) -> list[dict[str, Any]]:
    _admin(x_admin_token)
    return service.admin_list_price_rules()


@admin_router.post("/price-rules")
def admin_upsert_price_rule(payload: dict = Body(default={}), x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_upsert_price_rule(payload)
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.delete("/price-rules/{key:path}")
def admin_delete_price_rule(key: str, x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_delete_price_rule(key)
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.get("/upstream-keys")
def admin_upstream_keys(x_admin_token: str | None = Header(default=None)) -> list[dict[str, Any]]:
    _admin(x_admin_token)
    return service.admin_list_upstream_keys()


@admin_router.post("/upstream-keys")
def admin_add_upstream_key(payload: dict = Body(default={}), x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_add_upstream_key(str(payload.get("apiKey") or ""), str(payload.get("label") or ""), int(payload.get("priority") or 100))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="优先级必须是整数") from exc
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.post("/upstream-keys/{key_id}/status")
def admin_upstream_status(key_id: int, payload: dict = Body(default={}), x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_set_upstream_key_status(key_id, str(payload.get("status") or ""))
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.delete("/upstream-keys/{key_id}")
def admin_delete_upstream_key(key_id: int, x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_delete_upstream_key(key_id)
    except PlatformError as exc:
        raise _err(exc) from exc


# ---------------- 上游账户：熊猫积分余额 / 成本单价 / 低余额预警 ----------------
@admin_router.get("/upstream-account")
def admin_upstream_account(x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    return service.admin_upstream_account()


@admin_router.put("/upstream-account")
def admin_save_upstream_account(payload: dict = Body(default={}), x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_save_upstream_account(payload)
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.post("/upstream-account/refresh")
def admin_refresh_upstream_balance(x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    return service.admin_upstream_account(force_balance=True)


@admin_router.get("/settings")
def admin_get_settings(x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    return service.admin_get_settings()


@admin_router.put("/settings")
def admin_save_settings(payload: dict = Body(default={}), x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    return service.admin_save_settings(payload)


@admin_router.post("/settings/qr")
async def admin_upload_qr(request: Request, x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    data = await request.body()
    try:
        return await run_in_threadpool(
            service.admin_set_payment_qr,
            data,
            request.headers.get("content-type", ""),
            request.query_params.get("title", ""),
        )
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.patch("/settings/qr/{qr_id}")
def admin_rename_qr(qr_id: str, payload: dict = Body(default={}), x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_rename_payment_qr(qr_id, (payload or {}).get("title", ""))
    except PlatformError as exc:
        raise _err(exc) from exc


@admin_router.delete("/settings/qr/{qr_id}")
def admin_delete_qr(qr_id: str, x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    try:
        return service.admin_delete_payment_qr(qr_id)
    except PlatformError as exc:
        raise _err(exc) from exc


# ======================================================================
# 运营后台 · ALS 授权码（发行方密钥，走 admin_console.db）
# ----------------------------------------------------------------------
# 与「激活码」（HS- 平台账号码，走 platform.db）是两套体系：
#   · 激活码 HS-XXXX → 平台账户 + 余额 + 用量，客户在平台激活页用账号密码登录；
#   · ALS 授权码 → 软件「授权中心」框填入，离线/在线校验，发行方后台签发。
# 这里把 ALS 的签发与管理也接进运营后台，复用 app.admin.keys / AdminStore。
# ======================================================================
def _als_store() -> AlsStore:
    return AlsStore()


def _als_out(row: dict) -> dict[str, Any]:
    code = str(row.get("code") or "")
    parsed = admin_keys.parse_code(code) or {}
    expires = row.get("expires_at")
    days_left: int | None = None
    if expires:
        try:
            days_left = (datetime.fromisoformat(expires) - datetime.now(timezone.utc)).days
        except ValueError:
            days_left = None
    return {
        "code": code,
        "plan": row.get("plan"),
        "planLabel": als_plan_label(row.get("plan")),
        "planCode": parsed.get("plan"),
        "customerName": row.get("customer_name") or "",
        "customerContact": row.get("customer_contact") or "",
        "seats": row.get("seats"),
        "dailyQuota": row.get("daily_quota"),
        "status": row.get("status"),
        "issuedAt": row.get("issued_at"),
        "activatedAt": row.get("activated_at"),
        "expiresAt": expires,
        "daysLeft": days_left,
        "boundMachine": row.get("bound_machine") or "",
        "note": row.get("note") or "",
    }


@admin_router.get("/als-licenses")
def admin_als_licenses(
    status: str = Query(default=""),
    plan: str = Query(default=""),
    q: str = Query(default=""),
    page: int = Query(default=1, ge=1),
    size: int = Query(default=50, ge=1, le=200),
    x_admin_token: str | None = Header(default=None),
) -> dict[str, Any]:
    _admin(x_admin_token)
    if status and status not in ALS_STATUSES:
        raise HTTPException(status_code=400, detail="状态取值不合法")
    if plan and plan not in ALS_PLANS:
        raise HTTPException(status_code=400, detail="套餐取值不合法")
    rows, total = _als_store().list_licenses(status, q, plan, page, size)
    return {"items": [_als_out(r) for r in rows], "total": total, "page": page, "size": size}


@admin_router.post("/als-licenses")
def admin_als_create(
    payload: dict = Body(default={}),
    x_admin_token: str | None = Header(default=None),
) -> dict[str, Any]:
    _admin(x_admin_token)
    plan = str(payload.get("plan") or "ultimate")
    if plan not in ALS_PLANS:
        raise HTTPException(status_code=400, detail="套餐取值不合法")
    try:
        count = max(1, min(200, int(payload.get("count") or 1)))
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="数量必须是整数") from None
    try:
        valid_days = payload.get("validDays")
        valid_days = None if valid_days in (None, "", 0, "0") else int(valid_days)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="有效天数必须是整数") from None
    try:
        seats = max(1, int(payload.get("seats") or 1))
        quota = max(0, int(payload.get("dailyQuota") or 0))
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="席位数/配额必须是整数") from None

    s = _als_store()
    expires_at = admin_keys.expiry_from_days(valid_days)
    created: list[str] = []
    guard = 0
    while len(created) < count and guard < count * 20:
        guard += 1
        code = admin_keys.make_code(plan, datetime.fromisoformat(expires_at) if expires_at else None)
        if s.code_exists(code) or code in created:
            continue
        s.insert_license({
            "code": code,
            "plan": plan,
            "customer_name": str(payload.get("customerName") or ""),
            "customer_contact": str(payload.get("customerContact") or ""),
            "seats": seats,
            "daily_quota": quota,
            "status": "unused",
            "issued_at": als_now_iso(),
            "expires_at": expires_at,
            "note": str(payload.get("note") or ""),
        })
        created.append(code)
    if len(created) < count:
        raise HTTPException(status_code=500, detail="密钥生成冲突过多，请重试")
    s.audit("生成密钥", target=f"{count} 把", detail=f"套餐={als_plan_label(plan)} 有效期={valid_days or '永久'}天")
    return {"codes": created, "expiresAt": expires_at, "plan": plan}


@admin_router.patch("/als-licenses/{code}")
def admin_als_update(
    code: str,
    payload: dict = Body(default={}),
    x_admin_token: str | None = Header(default=None),
) -> dict[str, Any]:
    _admin(x_admin_token)
    s = _als_store()
    cur = s.get_license(code)
    if not cur:
        raise HTTPException(status_code=404, detail="密钥不存在")
    fields: dict[str, Any] = {}
    if "status" in payload:
        status = str(payload["status"])
        if status not in ALS_STATUSES:
            raise HTTPException(status_code=400, detail="状态取值不合法")
        fields["status"] = status
    if "note" in payload:
        fields["note"] = str(payload["note"] or "")
    if "customerName" in payload:
        fields["customer_name"] = str(payload["customerName"] or "")
    if "customerContact" in payload:
        fields["customer_contact"] = str(payload["customerContact"] or "")
    if "seats" in payload:
        fields["seats"] = max(1, int(payload["seats"] or 1))
    if "unbind" in payload and payload["unbind"]:
        fields["bound_machine"] = ""
    if "extendDays" in payload:
        try:
            days = int(payload["extendDays"] or 0)
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="延期天数必须是整数") from None
        base = datetime.now(timezone.utc)
        if cur.get("expires_at"):
            try:
                base = max(base, datetime.fromisoformat(cur["expires_at"]))
            except ValueError:
                pass
        fields["expires_at"] = (base.replace(microsecond=0) + timedelta(days=days)).isoformat()
    n = s.update_license(code, fields)
    s.audit("修改密钥", target=code, detail="、".join(fields) or "无变更")
    return {"ok": True, "updated": n, "license": _als_out(s.get_license(code) or {})}


@admin_router.delete("/als-licenses/{code}")
def admin_als_delete(code: str, x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _admin(x_admin_token)
    s = _als_store()
    if not s.get_license(code):
        raise HTTPException(status_code=404, detail="密钥不存在")
    s.delete_license(code)
    s.audit("删除密钥", target=code)
    return {"ok": True}


# 便于测试/排障：显式确保库已初始化
def init() -> None:
    store.ensure_db()
