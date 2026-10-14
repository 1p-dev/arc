from __future__ import annotations

import asyncio
import logging
import sys
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Annotated, Any
from uuid import uuid4

from fastapi import FastAPI, HTTPException, Query, Request, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from starlette.websockets import WebSocketDisconnect

from voice_bot.auth import (
    AUTH_MODE_ENFORCE,
    START_PROOF_CAPABILITY,
    log_safe,
    parse_voice_expires,
    refuse,
    verify_start_proof,
    verify_voice_token,
)
from voice_bot.config import AppConfig, build_config_summary, load_config
from voice_bot.control.player_one import (
    PlayerOneControlError,
    acknowledge_voice_session,
    end_voice_session,
    start_voice_session,
)
from voice_bot.failures import (
    VOICE_TERMINAL_CLOSE_CODE,
    VoiceConfigurationError,
    VoiceFailure,
    build_rtvi_error_message,
    classify_voice_failure,
    validate_voice_session_configuration,
)
from voice_bot.models import SessionDescriptor
from voice_bot.tunnel.endpoint import tunnel_endpoint
from voice_bot.tunnel.registry import get_registry
from voice_bot.version import get_version
from voice_bot.wire import is_player_one_target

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
# Maps a call's slot → (session_id, asyncio.Task) so we can cancel stale pipelines.
# A slot is the gateway and the session key together (`_call_slot`): session
# keys repeat across tenants (every runtime has an `agent:main:main`), so a key
# alone would let one runtime's call replace another's in a shared deployment.
_session_tasks: dict[tuple[str, str], tuple[str, asyncio.Task]] = {}
_pending_session_expiry_tasks: dict[str, asyncio.Task] = {}
_PENDING_SESSION_TTL_SECONDS = 120.0


def _call_slot(session: SessionDescriptor) -> tuple[str, str]:
    return (session.gateway_id or "", session.session_key)


def _cancel_pending_session_expiry(session_id: str) -> None:
    task = _pending_session_expiry_tasks.pop(session_id, None)
    if task and task is not asyncio.current_task() and not task.done():
        task.cancel()


def _arm_pending_session_expiry(
    session_id: str,
    session: SessionDescriptor,
    record: dict[str, Any],
) -> None:
    _cancel_pending_session_expiry(session_id)

    async def _expire() -> None:
        try:
            await asyncio.sleep(_PENDING_SESSION_TTL_SECONDS)
            if active_sessions.get(session_id) is not record:
                return
            active_sessions.pop(session_id, None)
            if (
                is_player_one_target(config.chat.target)
                and record.get("_end_gateway_session", True) is not False
            ):
                try:
                    await end_voice_session(session)
                except PlayerOneControlError as exc:
                    if exc.status_code != 404:
                        logger.warning(
                            "failed to expire pending gateway voice session status=%s",
                            exc.status_code,
                        )
                except Exception:
                    logger.exception("failed to expire pending gateway voice session")
        except asyncio.CancelledError:
            return
        finally:
            current = _pending_session_expiry_tasks.get(session_id)
            if current is asyncio.current_task():
                _pending_session_expiry_tasks.pop(session_id, None)

    _pending_session_expiry_tasks[session_id] = asyncio.create_task(_expire())


async def _claim_local_socket_session(
    session_id: str,
    session: SessionDescriptor,
    record: dict[str, Any],
    handler_task: asyncio.Task | None,
) -> bool:
    """Replace older local attempts only after gateway ACK proves ownership."""
    if active_sessions.get(session_id) is not record:
        return False

    slot = _call_slot(session)
    previous = _session_tasks.get(slot)
    for existing_id, existing in list(active_sessions.items()):
        if existing_id == session_id:
            continue
        if existing.get("session_key") != session.session_key:
            continue
        if existing.get("gateway_id") != session.gateway_id:
            continue
        # The exact runtime instance was just acknowledged for this socket.
        # Any other local wrapper is stale and must not end that shared call
        # while it is cancelled.
        existing["_end_gateway_session"] = False
        _cancel_pending_session_expiry(existing_id)
        active_sessions.pop(existing_id, None)

    if previous and previous[0] != session_id:
        previous_id, previous_task = previous
        if _session_tasks.get(slot) == previous:
            _session_tasks.pop(slot, None)
        if previous_task is not asyncio.current_task() and not previous_task.done():
            logger.warning(
                "cancelling stale pipeline for session_key %s (session %s) after gateway acknowledgement",
                session.session_key,
                previous_id,
            )
            previous_task.cancel()
            try:
                await asyncio.wait_for(
                    asyncio.shield(previous_task),
                    timeout=3.0,
                )
            except (asyncio.TimeoutError, asyncio.CancelledError, Exception):
                pass

    # Another socket may have acknowledged and claimed this key while the old
    # pipeline was shutting down. Only the still-current local record wins.
    if active_sessions.get(session_id) is not record:
        return False
    if handler_task:
        _session_tasks[slot] = (session_id, handler_task)
    return True


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _authorise_start(session: SessionDescriptor, body: dict[str, Any]) -> None:
    """Decide whether this `/start` may act for the gateway it names.

    A runtime that announced `start-proof-v1` on a verified tunnel signs the
    start with its own tunnel credential, over the gateway id, the agent and
    the chat (`voiceTokenV2`); nobody else can. Older runtimes send the
    shared-secret token (`voiceToken`), which is checked exactly as before, in
    every mode. Without either, `enforce` refuses rather than starting calls
    for anyone, and it starts a runtime's call only while that runtime's
    verified tunnel is connected, since the call cannot run without it and the
    tunnel is what says whether the runtime signs its starts
    (voice_bot/auth.py).
    """
    mode = config.runtime.auth_mode
    gateway_id = session.gateway_id
    raw_expires = body.get("voiceExpires") or body.get("voice_expires")
    expires = parse_voice_expires(raw_expires)
    voice_token = body.get("voiceToken") or body.get("voice_token")
    gateway_token = body.get("voiceTokenV2") or body.get("voice_token_v2")

    registry = get_registry()
    tunnel = registry.get(gateway_id) if gateway_id else None
    if gateway_id and tunnel is None and registry.get_for_call(gateway_id) is not None:
        # The id is a runtime's earlier one: calls in progress under it still
        # reach the runtime, but a new call is started only under the id the
        # runtime is connected with now. Refused in every mode.
        logger.warning(
            "voice-auth refused: check=start reason=earlier_gateway_id gateway=%s",
            log_safe(gateway_id),
        )
        raise HTTPException(
            status_code=503,
            detail="The runtime's voice tunnel is not connected to the voice bot; try again in a moment.",
        )
    verified_tunnel = tunnel if tunnel is not None and tunnel.verified else None
    if (
        verified_tunnel is not None
        and verified_tunnel.credential
        and gateway_token
        and expires is not None
        and verify_start_proof(
            verified_tunnel.credential,
            gateway_id=gateway_id or "",
            agent_id=session.agent_id,
            session_key=session.session_key,
            token=str(gateway_token),  # secret-scan-ok: the request's own field
            expires=expires,
        )
    ):
        return

    if verified_tunnel is None and is_player_one_target(config.chat.target):
        if refuse(mode, "start", "gateway_not_connected", gateway_id):
            raise HTTPException(
                status_code=503,
                detail="The runtime's voice tunnel is not connected to the voice bot; try again in a moment.",
            )

    if verified_tunnel is not None and START_PROOF_CAPABILITY in verified_tunnel.capabilities:
        # This gateway signs its own starts, so the shared-secret token does
        # not start calls on it.
        if refuse(mode, "start", "gateway_token_invalid" if gateway_token else "gateway_token_missing", gateway_id):
            raise HTTPException(status_code=401, detail="Invalid or expired voice token")

    auth_secret = config.runtime.auth_secret  # secret-scan-ok: read from the environment
    if auth_secret:
        if not voice_token or not raw_expires:
            raise HTTPException(status_code=401, detail="Voice token required")
        if expires is None:
            raise HTTPException(status_code=401, detail="Invalid voice token expiry")
        if not verify_voice_token(auth_secret, session.session_key, str(voice_token), expires):
            raise HTTPException(status_code=401, detail="Invalid or expired voice token")
        return

    if refuse(mode, "start", "no_auth_configured", gateway_id):
        raise HTTPException(
            status_code=503,
            detail=(
                "The voice bot has no VOICE_AUTH_SECRET and this runtime does not sign its "
                "calls, so the voice bot refuses the call (VOICE_AUTH_MODE=enforce)."
            ),
        )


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
    instance_id: str | None = None,
    require_safe_end_locator: bool = False,
) -> tuple[str, dict[str, Any]] | tuple[None, None]:
    candidates = (
        [(session_id, active_sessions.get(session_id))]
        if session_id
        else list(reversed(active_sessions.items()))
    )
    for existing_session_id, session in candidates:
        if not session:
            continue
        if session_key and session.get("session_key") != session_key:
            continue
        if call_id and session.get("call_id") != call_id:
            continue
        if instance_id and session.get("instance_id") != instance_id:
            continue
        if (
            require_safe_end_locator
            and session.get("instance_id_required") is True
            and not session_id
            and not instance_id
        ):
            # Stable chat/call locators are reused by later attempts. A
            # delayed legacy cleanup must not select the newest strict record
            # and then borrow its instance token for the runtime end request.
            continue
        if session_id or session_key or call_id or instance_id:
            return existing_session_id, session

    return None, None


def _should_end_gateway_session(payload: Any) -> bool:
    if not isinstance(payload, dict):
        return True
    raw = payload.get(
        "endGatewaySession",
        payload.get("end_gateway_session", True),
    )
    if isinstance(raw, str):
        return raw.strip().lower() not in {"0", "false", "no", "off"}
    return raw is not False


async def _close_terminal_websocket(ws: WebSocket) -> None:
    try:
        await ws.close(
            code=VOICE_TERMINAL_CLOSE_CODE,
            reason="terminal voice provider error",
        )
    except Exception:
        logger.debug("terminal voice socket was already closed", exc_info=True)


async def _send_terminal_failure(ws: WebSocket, failure: VoiceFailure) -> None:
    try:
        await ws.send_text(build_rtvi_error_message(failure))
    except Exception:
        logger.debug("could not send terminal voice error frame", exc_info=True)
    await _close_terminal_websocket(ws)


async def _rollback_unacknowledged_gateway_session(
    session: SessionDescriptor,
) -> None:
    # Use the same exact-instance, retrying and cancellation-safe path as every
    # other pipeline close. This covers the ambiguous case where ack reached
    # the runtime but its response was lost after clearing the preparation
    # lease.
    from voice_bot.bot import _end_gateway_session_safely

    await _end_gateway_session_safely(session)


@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("voice-bot starting with %s", build_config_summary(config))
    if config.runtime.auth_mode == AUTH_MODE_ENFORCE and not config.runtime.auth_secret:
        logger.warning(
            "VOICE_AUTH_MODE=enforce without VOICE_AUTH_SECRET: a runtime that does not sign "
            "its own calls (no start-proof-v1, which includes every runtime released before "
            "it) cannot start one"
        )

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
        for task in _pending_session_expiry_tasks.values():
            task.cancel()
        _pending_session_expiry_tasks.clear()


app = FastAPI(title="Player One Voice Bot", lifespan=lifespan)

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
    await tunnel_endpoint(ws, auth_mode=config.runtime.auth_mode)


@app.get("/tunnel/status")
async def tunnel_status() -> dict[str, object]:
    # Health only: gateway ids name tenants and address their calls, and this
    # endpoint answers anyone.
    tunnels = get_registry().status()
    return {"count": len(tunnels), "tunnels": tunnels}


@app.post("/start")
async def start_session(request: Request) -> dict[str, object]:
    if config.runtime.boot_mode != "live":
        raise HTTPException(status_code=503, detail="VOICE_BOOT_MODE is not live")

    payload = await request.json()
    session_id = str(uuid4())
    body = payload.get("body", {}) if isinstance(payload, dict) else {}
    prepared_session = bool(payload.get("preparedSession")) if isinstance(payload, dict) else False
    session = SessionDescriptor.from_payload(body, config)

    _authorise_start(session, body if isinstance(body, dict) else {})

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

    gateway_session_started = False
    needs_gateway_credentials = bool(
        (session.stt_credential_id or session.tts_credential_id)
        and (not session.stt_api_key or not session.tts_api_key)
    )
    if is_player_one_target(config.chat.target) and (
        not prepared_session or needs_gateway_credentials
    ):
        try:
            session = await start_voice_session(session, config)
            gateway_session_started = True
        except PlayerOneControlError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    # Browser-prepared callers carry credential IDs, never provider keys.
    # Resolve those IDs over the authenticated runtime tunnel before validating
    # or opening the audio socket. Legacy trusted callers that already carry
    # runtime keys continue to work during rollout.
    try:
        validate_voice_session_configuration(session, config)
    except VoiceConfigurationError as exc:
        logger.warning(
            "voice session configuration rejected (code=%s provider=%s)",
            exc.failure.code,
            exc.failure.provider or "unknown",
        )
        if gateway_session_started:
            try:
                await end_voice_session(session)
            except Exception:
                logger.exception("failed to roll back rejected direct voice session")
        raise HTTPException(status_code=422, detail=exc.failure.http_detail()) from exc

    pending_session = {
        **session.model_dump(exclude_none=True),
        "_prepared_session": prepared_session,
        "_socket_connected": False,
        "status": "created",
        "created_at": _now_iso(),
        "updated_at": _now_iso(),
        "events": [],
    }
    # Keep this attempt locally endable before returning its session ID. The
    # runtime preparation lease remains armed until the browser actually opens
    # the audio WebSocket and this service acknowledges it there.
    active_sessions[session_id] = pending_session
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

    _arm_pending_session_expiry(session_id, session, pending_session)
    public_session = session.public_dict()

    return {
        "sessionId": session_id,
        "session": public_session,
        "sessionKey": session.session_key,
        "callId": session.call_id,
        "instanceId": session.instance_id,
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
    active_session["_socket_connected"] = True
    _cancel_pending_session_expiry(session_id)
    terminal_failure_data: dict[str, Any] | None = None

    def report_phase(
        phase: str,
        *,
        message: str | None = None,
        data: dict[str, Any] | None = None,
        status: str | None = None,
    ) -> None:
        nonlocal terminal_failure_data
        if data and data.get("terminal") is True:
            terminal_failure_data = dict(data)
        _record_session_event(session_id, phase, message=message, data=data, status=status)

    # Track the task globally now, but claim the per-session slot only after
    # runtime ACK proves this exact instance is still current.
    handler_task = asyncio.current_task()
    if handler_task:
        _running_tasks.add(handler_task)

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

        # Both browser-prepared calls and direct calls now receive a runtime
        # preparation lease. Confirm either one only after the audio socket is
        # genuinely connected. Older runtimes reject control.ack with the
        # explicitly tolerated legacy 400 below.
        if is_player_one_target(config.chat.target):
            try:
                await acknowledge_voice_session(session)
            except PlayerOneControlError as exc:
                legacy_unknown_ack = (
                    exc.status_code == 400
                    and "unknown control action: ack" in str(exc).lower()
                )
                if not legacy_unknown_ack:
                    await _rollback_unacknowledged_gateway_session(session)
                    failure = VoiceFailure(
                        code="voice_session_expired",
                        message="The voice call expired before audio connected.",
                        guidance="Close voice mode and start the call again.",
                    )
                    report_phase(
                        "pipeline_error",
                        message=failure.message,
                        data=failure.client_data(),
                        status="error",
                    )
                    await _send_terminal_failure(ws, failure)
                    return
            except asyncio.CancelledError:
                if active_session.get("_end_gateway_session", True) is not False:
                    await _rollback_unacknowledged_gateway_session(session)
                raise
            except Exception:
                logger.exception("failed to acknowledge gateway voice session")
                await _rollback_unacknowledged_gateway_session(session)
                failure = VoiceFailure(
                    code="voice_session_acknowledgement_failed",
                    message="The voice call could not confirm its audio connection.",
                    guidance="Close voice mode and start the call again.",
                )
                report_phase(
                    "pipeline_error",
                    message=failure.message,
                    data=failure.client_data(),
                    status="error",
                )
                await _send_terminal_failure(ws, failure)
                return

        if not await _claim_local_socket_session(
            session_id,
            session,
            active_session,
            handler_task,
        ):
            return

        logger.info("starting voice pipeline for session %s (voice_id=%s)", session_id, session.tts_voice_id)
        await run_voice_session(
            websocket=ws,
            session=session,
            config=config,
            reporter=report_phase,
            should_end_gateway_session=lambda: (
                active_session.get("_end_gateway_session", True) is not False
            ),
        )
        logger.info("voice pipeline returned normally for session %s", session_id)
        if terminal_failure_data:
            await _close_terminal_websocket(ws)
    except WebSocketDisconnect as exc:
        logger.info("WebSocket disconnected for session %s: code=%s reason=%s", session_id, getattr(exc, 'code', '?'), getattr(exc, 'reason', '?'))
    except asyncio.CancelledError:
        logger.info("WebSocket handler cancelled for session %s", session_id)
    except Exception as exc:
        failure = classify_voice_failure(exc, session)
        logger.error(
            "voice pipeline failed for session %s (type=%s code=%s provider=%s)",
            session_id,
            type(exc).__name__,
            failure.code,
            failure.provider or "unknown",
        )
        report_phase(
            "pipeline_error",
            message=failure.message,
            data=failure.client_data(),
            status="error",
        )
        await _send_terminal_failure(ws, failure)
    finally:
        keepalive_task.cancel()
        if handler_task:
            _running_tasks.discard(handler_task)
        prev = _session_tasks.get(_call_slot(session))
        if prev and prev[0] == session_id:
            _session_tasks.pop(_call_slot(session), None)
        active_sessions.pop(session_id, None)
        _cancel_pending_session_expiry(session_id)


@app.post("/end")
async def end_session(request: Request) -> dict[str, object]:
    payload = await request.json()
    session_id = payload.get("sessionId") if isinstance(payload, dict) else None
    session_key = payload.get("sessionKey") if isinstance(payload, dict) else None
    call_id = payload.get("callId") if isinstance(payload, dict) else None
    instance_id = (
        payload.get("instanceId", payload.get("instance_id"))
        if isinstance(payload, dict)
        else None
    )
    end_gateway_session = _should_end_gateway_session(payload)
    session_id = str(session_id).strip() if session_id else None
    instance_id = str(instance_id).strip() if instance_id else None

    matched_session_id, active_session = _match_session(
        session_id=session_id,
        session_key=str(session_key).strip() if session_key else None,
        call_id=str(call_id).strip() if call_id else None,
        instance_id=instance_id,
        require_safe_end_locator=True,
    )
    if not matched_session_id or not active_session:
        raise HTTPException(status_code=404, detail="Voice session not found")
    # The call's own unguessable ids authorise ending it, not the session key
    # or call id. A match made with either id shows the caller holds it
    # (voice_bot/auth.py). Answered as not found, the same as an unknown call.
    if not (session_id or instance_id) and refuse(
        config.runtime.auth_mode,
        "end",
        "missing_call_capability",
        active_session.get("gateway_id"),
    ):
        raise HTTPException(status_code=404, detail="Voice session not found")

    session = SessionDescriptor.from_payload(active_session, config)
    _cancel_pending_session_expiry(matched_session_id)
    # The local pipeline reads this mutable policy during its shared cleanup.
    # A failed reconnect can therefore discard only its voice-bot attempt
    # without ending the runtime session that the original call still owns.
    active_session["_end_gateway_session"] = end_gateway_session

    if is_player_one_target(config.chat.target) and end_gateway_session:
        try:
            await end_voice_session(session)
        except PlayerOneControlError as exc:
            if exc.status_code != 404:
                raise HTTPException(status_code=502, detail=str(exc)) from exc
        # The control request above has already handled runtime cleanup. Avoid
        # sending it a second time from the pipeline's finally block.
        active_session["_end_gateway_session"] = False

    # Stop any socket/pipeline still attached to this local session. The
    # runtime cleanup policy above remains visible to its finally block.
    prev = _session_tasks.get(_call_slot(session))
    if prev and prev[0] == matched_session_id:
        _session_tasks.pop(_call_slot(session), None)
        task = prev[1]
        if task is not asyncio.current_task() and not task.done():
            task.cancel()
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=3.0)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                pass

    active_sessions.pop(matched_session_id, None)
    return {
        "ok": True,
        "sessionId": matched_session_id,
        "callId": session.call_id,
        "instanceId": session.instance_id or instance_id,
        "sessionKey": session.session_key,
        "gatewaySessionEnded": end_gateway_session,
    }


@app.get("/calls/{call_id}")
async def get_call(
    call_id: str,
    session_id: Annotated[str | None, Query(alias="sessionId")] = None,
    instance_id: Annotated[str | None, Query(alias="instanceId")] = None,
) -> dict[str, object]:
    # The view carries the call's transcript and its ids, so, as for /end, the
    # caller names one of the call's own unguessable ids (voice_bot/auth.py).
    session_id = (session_id or "").strip() or None
    instance_id = (instance_id or "").strip() or None
    matched_session_id, active_session = None, None
    if session_id or instance_id:
        matched_session_id, active_session = _match_session(
            session_id=session_id,
            call_id=call_id,
            instance_id=instance_id,
        )
        reason = "call_capability_mismatch"
    else:
        reason = "missing_call_capability"
    if not active_session:
        matched_session_id, active_session = _match_session(call_id=call_id)
        if not matched_session_id or not active_session:
            raise HTTPException(status_code=404, detail="Voice session not found")
        if refuse(config.runtime.auth_mode, "calls", reason, active_session.get("gateway_id")):
            raise HTTPException(status_code=404, detail="Voice session not found")

    session = SessionDescriptor.from_payload(active_session, config)
    return {
        "sessionId": matched_session_id,
        "session": session.public_dict(),
        "sessionKey": session.session_key,
        "callId": session.call_id or call_id,
        "instanceId": session.instance_id,
        "status": active_session.get("status", "prepared"),
        "events": active_session.get("events", []),
        "lastPhase": active_session.get("last_phase"),
        "createdAt": active_session.get("created_at"),
        "updatedAt": active_session.get("updated_at"),
    }
