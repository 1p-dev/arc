from __future__ import annotations

import asyncio
import logging
import sys
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from starlette.websockets import WebSocketDisconnect

from voice_bot.config import AppConfig, build_config_summary, load_config
from voice_bot.control.openclaw import OpenClawControlError, end_voice_session, start_voice_session
from voice_bot.models import SessionDescriptor
from voice_bot.tunnel.endpoint import tunnel_endpoint
from voice_bot.tunnel.registry import get_registry
from voice_bot.version import get_version

config = load_config()

_log_handlers: list[logging.Handler] = [logging.StreamHandler()]
_file_handler: logging.FileHandler | None = None
if config.runtime.log_path:
    log_path = Path(config.runtime.log_path)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    _file_handler = logging.FileHandler(log_path, encoding="utf-8")
    _log_handlers.append(_file_handler)

logging.basicConfig(
    level=getattr(logging, config.runtime.log_level.upper(), logging.INFO),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
    handlers=_log_handlers,
    force=True,
)

# Silence high-frequency RTP/websocket frame logging from third-party libs.
# Keep httpx at INFO so HTTP request/response status lines remain visible.
for _noisy in ("aiortc", "aioice", "websockets", "openai", "httpcore"):
    logging.getLogger(_noisy).setLevel(logging.WARNING)
logging.getLogger("httpx").setLevel(logging.INFO)
logging.getLogger("uvicorn.access").setLevel(logging.WARNING)

# Pipecat uses loguru instead of stdlib logging. Route loguru output into
# our log file so TTS/STT errors are captured alongside everything else.
try:
    from loguru import logger as _loguru

    _loguru.remove()  # Remove loguru's default stderr sink.

    # Throttle repetitive warnings (e.g. "No audio frame received") so they
    # log the first occurrence, then once every 30 seconds instead of every 2s.
    _throttled_messages: dict[str, float] = {}
    _THROTTLE_INTERVAL = 30.0  # seconds between repeated identical warnings

    def _throttle_filter(record) -> bool:
        import time as _time

        if record["level"].name != "WARNING":
            return True
        msg = record["message"]
        now = _time.monotonic()
        last = _throttled_messages.get(msg)
        if last is not None and now - last < _THROTTLE_INTERVAL:
            return False
        _throttled_messages[msg] = now
        return True

    _log_format = "{time:YYYY-MM-DD HH:mm:ss,SSS} {level} pipecat.{name} {message}"
    _loguru.add(sys.stderr, format=_log_format, level="DEBUG", filter=_throttle_filter)
    if _file_handler:
        _loguru.add(
            _file_handler.baseFilename,
            format=_log_format,
            level="DEBUG",
            rotation=None,
            filter=_throttle_filter,
        )
except ImportError:
    pass

logger = logging.getLogger(__name__)

active_sessions: dict[str, dict[str, Any]] = {}
_running_tasks: set[asyncio.Task] = set()
# Maps session_key → (session_id, asyncio.Task) so we can cancel stale pipelines.
# Keyed by session_key (globally unique) rather than agent_id to avoid
# cross-tenant collisions in a shared deployment.
_session_tasks: dict[str, tuple[str, asyncio.Task]] = {}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _verify_voice_token(secret: str, session_key: str, token: str, expires: int) -> bool:
    """Verify an HMAC voice token: HMAC-SHA256(secret, sessionKey:expires)."""
    import hashlib
    import hmac as _hmac
    now = int(datetime.now(timezone.utc).timestamp())
    if expires < now:
        return False
    if expires - now > 300:
        return False
    message = f"{session_key}:{expires}"
    expected = _hmac.new(secret.encode(), message.encode(), hashlib.sha256).hexdigest()
    return _hmac.compare_digest(expected, token)


def _record_session_event(
    session_id: str,
    phase: str,
    *,
    message: str | None = None,
    data: dict[str, Any] | None = None,
    status: str | None = None,
) -> None:
    session = active_sessions.get(session_id)
    if session is None:
        return

    event: dict[str, Any] = {
        "timestamp": _now_iso(),
        "phase": phase,
    }
    if message:
        event["message"] = message
    if data:
        event["data"] = data

    events = session.setdefault("events", [])
    events.append(event)
    if len(events) > 50:
        del events[:-50]

    session["last_phase"] = phase
    session["updated_at"] = event["timestamp"]
    if status:
        session["status"] = status


def _match_session(
    *,
    session_id: str | None = None,
    session_key: str | None = None,
    call_id: str | None = None,
) -> tuple[str, dict[str, Any]] | tuple[None, None]:
    if session_id:
        session = active_sessions.get(session_id)
        return (session_id, session) if session else (None, None)

    for existing_session_id, session in active_sessions.items():
        if session_key and session.get("session_key") == session_key:
            return existing_session_id, session
        if call_id and session.get("call_id") == call_id:
            return existing_session_id, session

    return None, None


@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("voice-bot starting with %s", build_config_summary(config))

    # Eagerly warm up heavy imports and cached resources in a thread so the
    # event loop stays responsive while PyTorch/Silero/ffmpeg load.
    import time as _time
    t0 = _time.monotonic()

    def _warmup():
        # 1. Import bot module (triggers pipecat + torch + silero imports).
        from voice_bot.bot import _decode_hold_sound, _decode_send_beep  # noqa: F401
        # 2. Pre-decode audio assets (caches the result for all sessions).
        _decode_hold_sound()
        _decode_send_beep()
        # 3. Pre-load Silero VAD model so first session doesn't pay the cost.
        try:
            from pipecat.audio.vad.silero import SileroVADAnalyzer
            from pipecat.audio.vad.vad_analyzer import VADParams
            _vad = SileroVADAnalyzer(params=VADParams(start_secs=0.5))
            del _vad
        except Exception:
            logger.warning("failed to pre-load Silero VAD model", exc_info=True)

    await asyncio.get_event_loop().run_in_executor(None, _warmup)
    elapsed = (_time.monotonic() - t0) * 1000
    logger.info("warmup completed in %.0fms", elapsed)

    try:
        yield
    except asyncio.CancelledError:
        logger.info("lifespan cancelled during shutdown")
    finally:
        if _running_tasks:
            logger.info("cancelling %d active voice session(s)", len(_running_tasks))
            for t in _running_tasks:
                t.cancel()
            await asyncio.wait(_running_tasks, timeout=2.0)
            _running_tasks.clear()


app = FastAPI(title="Easy Voice Bot", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
async def health() -> dict[str, object]:
    return {
        "ok": True,
        "version": get_version(),
        "summary": build_config_summary(config),
    }


@app.get("/", include_in_schema=False)
async def root() -> Response:
    return JSONResponse({"ok": True, "message": "voice-bot is running"})


@app.websocket("/tunnel")
async def tunnel_ws(ws: WebSocket):
    await tunnel_endpoint(ws)


@app.get("/tunnel/status")
async def tunnel_status() -> dict[str, object]:
    return {"tunnels": get_registry().status()}


@app.post("/start")
async def start_session(request: Request) -> dict[str, object]:
    if config.runtime.boot_mode != "live":
        raise HTTPException(status_code=503, detail="VOICE_BOOT_MODE is not live")

    payload = await request.json()
    session_id = str(uuid4())
    body = payload.get("body", {}) if isinstance(payload, dict) else {}
    prepared_session = bool(payload.get("preparedSession")) if isinstance(payload, dict) else False
    session = SessionDescriptor.from_payload(body, config)

    # Verify voice token (HMAC signed with shared VOICE_AUTH_SECRET).
    voice_token = body.get("voiceToken") or body.get("voice_token")
    voice_expires = body.get("voiceExpires") or body.get("voice_expires")
    auth_secret = config.runtime.auth_secret
    if auth_secret:
        if not voice_token or not voice_expires:
            raise HTTPException(status_code=401, detail="Voice token required")
        try:
            expires_int = int(voice_expires)
        except (ValueError, TypeError):
            raise HTTPException(status_code=401, detail="Invalid voice token expiry")
        if not _verify_voice_token(auth_secret, session.session_key, str(voice_token), expires_int):
            raise HTTPException(status_code=401, detail="Invalid or expired voice token")

    # Redact API keys but log everything else for debugging.
    safe_body = {k: ("***" if "key" in k.lower() or "secret" in k.lower() or "token" in k.lower() else v) for k, v in body.items()} if body else {}
    logger.info("start session: prepared=%s body=%s", prepared_session, safe_body)
    logger.info(
        "start session: ttsVoiceId=%r tts_voice_id=%r voiceId=%r → session.tts_voice_id=%r (default=%r)",
        body.get("ttsVoiceId"),
        body.get("tts_voice_id"),
        body.get("voiceId"),
        session.tts_voice_id,
        config.defaults.tts_voice_id,
    )

    if config.chat.target == "openclaw" and not prepared_session:
        try:
            session = await start_voice_session(session, config)
        except OpenClawControlError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    active_sessions[session_id] = {
        **session.model_dump(exclude_none=True),
        "status": "created",
        "created_at": _now_iso(),
        "updated_at": _now_iso(),
        "events": [],
    }
    _record_session_event(
        session_id,
        "session_created",
        message=f"Voice session prepared for agent {session.agent_id}",
        data={
            "agentId": session.agent_id,
            "sttProvider": session.stt_provider,
            "ttsProvider": session.tts_provider,
        },
        status="created",
    )

    # Cancel any existing pipeline for this session key to avoid leaked streams.
    prev = _session_tasks.pop(session.session_key, None)
    if prev:
        prev_sid, prev_task = prev
        if not prev_task.done():
            logger.warning(
                "cancelling stale pipeline for session_key %s (session %s) before starting new one",
                session.session_key, prev_sid,
            )
            prev_task.cancel()
            # Wait for the old pipeline to actually shut down so we don't
            # have two sessions sending audio simultaneously.
            try:
                await asyncio.wait_for(asyncio.shield(prev_task), timeout=3.0)
            except (asyncio.TimeoutError, asyncio.CancelledError, Exception):
                pass
        active_sessions.pop(prev_sid, None)

    public_session = session.public_dict()

    return {
        "sessionId": session_id,
        "session": public_session,
        "sessionKey": session.session_key,
        "callId": session.call_id,
        "wsUrl": f"/ws/{session_id}",
    }


@app.websocket("/ws/{session_id}")
async def websocket_endpoint(ws: WebSocket, session_id: str):
    active_session = active_sessions.get(session_id)
    if not active_session:
        await ws.close(code=4004, reason="unknown session")
        return

    await ws.accept()

    session = SessionDescriptor.from_payload(active_session, config)

    def report_phase(
        phase: str,
        *,
        message: str | None = None,
        data: dict[str, Any] | None = None,
        status: str | None = None,
    ) -> None:
        _record_session_event(session_id, phase, message=message, data=data, status=status)

    # Track the handler task so stale pipelines can be cancelled from /start.
    handler_task = asyncio.current_task()
    if handler_task:
        _running_tasks.add(handler_task)
        _session_tasks[session.session_key] = (session_id, handler_task)

    # Application-level keepalive. The browser client closes the socket after
    # 15s without RECEIVING any frame (its dead-link heartbeat), and during
    # natural silence -- nobody speaking, no transcription events -- the
    # pipeline sends nothing, so every quiet stretch killed and reconnected
    # the call (~18s flap cycle). WebSocket protocol pings cannot fix this:
    # browsers handle them transparently and they never reach JS. A small
    # JSON text frame does reach onmessage and feeds the heartbeat; the
    # client ignores unknown message types.
    async def _keepalive() -> None:
        try:
            while True:
                await asyncio.sleep(5)
                await ws.send_text('{"label": "keepalive"}')
        except Exception:
            return  # socket closed -- the handler's own teardown deals with it

    keepalive_task = asyncio.create_task(_keepalive())

    try:
        from voice_bot.bot import run_voice_session

        logger.info("starting voice pipeline for session %s (voice_id=%s)", session_id, session.tts_voice_id)
        await run_voice_session(
            websocket=ws,
            session=session,
            config=config,
            reporter=report_phase,
        )
        logger.info("voice pipeline returned normally for session %s", session_id)
    except WebSocketDisconnect as exc:
        logger.info("WebSocket disconnected for session %s: code=%s reason=%s", session_id, getattr(exc, 'code', '?'), getattr(exc, 'reason', '?'))
    except asyncio.CancelledError:
        logger.info("WebSocket handler cancelled for session %s", session_id)
    except Exception:
        logger.exception("unexpected error in voice pipeline for session %s", session_id)
    finally:
        keepalive_task.cancel()
        if handler_task:
            _running_tasks.discard(handler_task)
        prev = _session_tasks.get(session.session_key)
        if prev and prev[0] == session_id:
            _session_tasks.pop(session.session_key, None)
        active_sessions.pop(session_id, None)


@app.post("/end")
async def end_session(request: Request) -> dict[str, object]:
    payload = await request.json()
    session_id = payload.get("sessionId") if isinstance(payload, dict) else None
    session_key = payload.get("sessionKey") if isinstance(payload, dict) else None
    call_id = payload.get("callId") if isinstance(payload, dict) else None

    matched_session_id, active_session = _match_session(
        session_id=str(session_id).strip() if session_id else None,
        session_key=str(session_key).strip() if session_key else None,
        call_id=str(call_id).strip() if call_id else None,
    )
    if not matched_session_id or not active_session:
        raise HTTPException(status_code=404, detail="Voice session not found")

    session = SessionDescriptor.from_payload(active_session, config)
    if config.chat.target == "openclaw":
        try:
            await end_voice_session(session)
        except OpenClawControlError as exc:
            if exc.status_code != 404:
                raise HTTPException(status_code=502, detail=str(exc)) from exc

    active_sessions.pop(matched_session_id, None)
    # Clean up session task tracking.
    prev = _session_tasks.get(session.session_key)
    if prev and prev[0] == matched_session_id:
        _session_tasks.pop(session.session_key, None)
    return {
        "ok": True,
        "sessionId": matched_session_id,
        "callId": session.call_id,
        "sessionKey": session.session_key,
    }


@app.get("/calls/{call_id}")
async def get_call(call_id: str) -> dict[str, object]:
    matched_session_id, active_session = _match_session(call_id=call_id)
    if not matched_session_id or not active_session:
        raise HTTPException(status_code=404, detail="Voice session not found")

    session = SessionDescriptor.from_payload(active_session, config)
    return {
        "sessionId": matched_session_id,
        "session": session.public_dict(),
        "sessionKey": session.session_key,
        "callId": session.call_id or call_id,
        "status": active_session.get("status", "prepared"),
        "events": active_session.get("events", []),
        "lastPhase": active_session.get("last_phase"),
        "createdAt": active_session.get("created_at"),
        "updatedAt": active_session.get("updated_at"),
    }
