from __future__ import annotations

import asyncio
import json
import logging
import time

from fastapi import WebSocket
from starlette.websockets import WebSocketDisconnect

from voice_bot.tunnel.connection import TunnelConnection
from voice_bot.tunnel.registry import get_registry
from voice_bot.version import get_version

logger = logging.getLogger(__name__)

PING_INTERVAL = 30.0
PONG_TIMEOUT = 10.0


async def tunnel_endpoint(ws: WebSocket) -> None:
    """WebSocket handler for /tunnel -- accepts persistent gateway connections."""
    await ws.accept()

    # ---- Auth handshake ----
    try:
        raw = await asyncio.wait_for(ws.receive_text(), timeout=10.0)
        msg = json.loads(raw)
    except (asyncio.TimeoutError, json.JSONDecodeError, WebSocketDisconnect):
        await ws.close(code=4001, reason="auth timeout or invalid")
        return

    if msg.get("type") != "auth" or not msg.get("gatewayId"):
        await ws.close(code=4001, reason="expected auth message with gatewayId")
        return

    gateway_id = str(msg["gatewayId"]).strip()

    conn = TunnelConnection(gateway_id, ws)
    registry = get_registry()
    registry.register(gateway_id, conn)

    await ws.send_text(json.dumps({
        "type": "auth_ok",
        "gatewayId": gateway_id,
        "version": get_version(),
        "capabilities": ["preparation-ack-v1"],
    }))
    logger.info("tunnel authenticated: gateway=%s", gateway_id)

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
                    logger.warning("tunnel %s: pong timeout, closing", gateway_id)
                    await ws.close(code=4002, reason="pong timeout")
                    break
        except asyncio.CancelledError:
            pass

    heartbeat_task = asyncio.create_task(_heartbeat())

    # ---- Message loop ----
    try:
        while True:
            raw = await ws.receive_text()
            await conn.dispatch(raw)
    except WebSocketDisconnect:
        logger.info("tunnel disconnected: gateway=%s", gateway_id)
    except Exception:
        logger.exception("tunnel error: gateway=%s", gateway_id)
    finally:
        heartbeat_task.cancel()
        conn.fail_all(f"tunnel disconnected for gateway {gateway_id}")
        registry.unregister(gateway_id)
