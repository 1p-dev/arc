from __future__ import annotations

import asyncio
import json
import logging
import time

from fastapi import WebSocket
from starlette.websockets import WebSocketDisconnect

from voice_bot.auth import DEFAULT_AUTH_MODE, log_safe, refuse, verify_tunnel_auth
from voice_bot.tunnel.connection import TunnelConnection
from voice_bot.tunnel.registry import get_registry
from voice_bot.version import get_version

logger = logging.getLogger(__name__)

PING_INTERVAL = 30.0
PONG_TIMEOUT = 10.0


async def tunnel_endpoint(ws: WebSocket, *, auth_mode: str = DEFAULT_AUTH_MODE) -> None:
    """WebSocket handler for /tunnel -- accepts persistent gateway connections."""
    await ws.accept()

    # ---- Auth handshake ----
    try:
        raw = await asyncio.wait_for(ws.receive_text(), timeout=10.0)
        msg = json.loads(raw)
    except (asyncio.TimeoutError, json.JSONDecodeError, WebSocketDisconnect):
        await ws.close(code=4001, reason="auth timeout or invalid")
        return

    if not isinstance(msg, dict) or msg.get("type") != "auth" or not msg.get("gatewayId"):
        await ws.close(code=4001, reason="expected auth message with gatewayId")
        return

    gateway_id = str(msg["gatewayId"]).strip()
    log_id = log_safe(gateway_id)

    # A gateway id is accepted with the secret it is derived from (voice_bot/auth.py).
    auth = verify_tunnel_auth(msg, gateway_id)
    if not auth.verified and refuse(auth_mode, "tunnel", auth.reason or "unverified", gateway_id):
        await ws.close(code=4001, reason="tunnel authentication failed")
        return

    conn = TunnelConnection(
        gateway_id,
        ws,
        verified=auth.verified,
        credential=auth.credential,  # secret-scan-ok: derived at runtime
        capabilities=auth.capabilities,
    )
    registry = get_registry()
    if not registry.register(gateway_id, conn, auth_mode=auth_mode):
        await ws.close(code=4001, reason="tunnel authentication failed")
        return

    # ---- Heartbeat task ----
    async def _heartbeat() -> None:
        try:
            while True:
                await asyncio.sleep(PING_INTERVAL)
                try:
                    await ws.send_text(json.dumps({"type": "ping"}))
                except Exception:
                    break
                # Check pong staleness
                if time.monotonic() - conn.last_pong > PING_INTERVAL + PONG_TIMEOUT:
                    logger.warning("tunnel %s: pong timeout, closing", log_id)
                    await ws.close(code=4002, reason="pong timeout")
                    break
        except asyncio.CancelledError:
            pass

    # From here the connection is registered, so every exit, including a
    # client that drops before auth_ok reaches it, must unregister it.
    heartbeat_task: asyncio.Task | None = None
    try:
        await ws.send_text(json.dumps({
            "type": "auth_ok",
            "gatewayId": gateway_id,
            "version": get_version(),
            "capabilities": ["preparation-ack-v1"],
        }))
        logger.info("tunnel authenticated: gateway=%s verified=%s", log_id, auth.verified)

        heartbeat_task = asyncio.create_task(_heartbeat())

        # ---- Message loop ----
        while True:
            raw = await ws.receive_text()
            await conn.dispatch(raw)
    except WebSocketDisconnect:
        logger.info("tunnel disconnected: gateway=%s", log_id)
    except Exception:
        logger.exception("tunnel error: gateway=%s", log_id)
    finally:
        if heartbeat_task is not None:
            heartbeat_task.cancel()
        conn.fail_all(f"tunnel disconnected for gateway {log_id}")
        registry.unregister(gateway_id, conn)
