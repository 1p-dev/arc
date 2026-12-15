from __future__ import annotations

import asyncio
import itertools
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

from voice_bot.auth import constant_time_equal, log_refusal, log_safe, parse_voice_expires, verify_start_proof
from voice_bot.call_updates import tell_call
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
from voice_bot.pipecat_logging import configure_pipecat_logging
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

# Pipecat logs through loguru, not stdlib logging. Its output goes to stderr
# and our log file too, so TTS/STT errors are captured alongside everything
# else, but at INFO or above and with any call content withheld
# (voice_bot/pipecat_logging.py).
configure_pipecat_logging(
    config.runtime.log_level,
    [sys.stderr, _file_handler.baseFilename] if _file_handler else [sys.stderr],
)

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


# Every `/start` for a slot is a fresh attempt, and the newest attempt owns the
# slot's shared gateway (runtime) session. Each attempt's record carries a
# monotonic sequence so ownership survives timing: a dropped call's cleanup can
# only end the gateway session while it is still the newest attempt. Without
# this, an old pipeline's delayed 12s cleanup terminated the gateway session a
# reconnect had already reused for the same slot, and the reconnect's ack 404'd.
_attempt_sequence = itertools.count(1)


def _stamp_attempt(record: dict[str, Any]) -> None:
    """Order this attempt against every other attempt for its slot."""
    record["_attempt_seq"] = next(_attempt_sequence)


def _record_slot(record: dict[str, Any]) -> tuple[str, str]:
    return (record.get("gateway_id") or "", record.get("session_key") or "")


def _is_newest_slot_attempt(record: dict[str, Any]) -> bool:
    """True while no newer attempt exists for this record's slot."""
    my_seq = record.get("_attempt_seq")
    if my_seq is None:
        return True
    slot = _record_slot(record)
    for other in active_sessions.values():
        if other is record:
            continue
        other_seq = other.get("_attempt_seq")
        if other_seq is not None and other_seq > my_seq and _record_slot(other) == slot:
            return False
    return True


def _should_end_gateway_for(record: dict[str, Any]) -> bool:
    """Whether this attempt may end its slot's shared gateway session.

    Only when the attempt still wants it ended (an explicit, non-reconnect
    close) and it is still the newest attempt for its slot, so a stale cleanup
    never terminates a newer reconnect that now owns the gateway session.
    """
    return (
        record.get("_end_gateway_session", True) is not False
        and _is_newest_slot_attempt(record)
    )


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
            if is_player_one_target(config.chat.target) and _should_end_gateway_for(record):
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

    Only the runtime itself may. It signs each start with the credential its
    tunnel proved, over the gateway id, the agent, the chat and an expiry
    (`voiceTokenV2`, voice_bot/auth.py), so the gateway's tunnel must be
    connected for the signature to be checked; the call could not run without
    it either.
    """
    gateway_id = session.gateway_id
    tunnel = get_registry().get(gateway_id) if gateway_id else None
    if tunnel is None:
        log_refusal("start", "gateway_not_connected", gateway_id)
        raise HTTPException(
            status_code=503,
            detail="The runtime's voice tunnel is not connected to the voice bot; try again in a moment.",
        )

    expires = parse_voice_expires(body.get("voiceExpires"))
    gateway_token = body.get("voiceTokenV2")
    if not gateway_token or expires is None:
        log_refusal("start", "gateway_token_missing", gateway_id)
        raise HTTPException(status_code=401, detail="Voice token required")
    if not verify_start_proof(
        tunnel.credential,
        gateway_id=gateway_id,
        agent_id=session.agent_id,
        session_key=session.session_key,
        token=str(gateway_token),  # secret-scan-ok: the request's own field
        expires=expires,
    ):
        log_refusal("start", "gateway_token_invalid", gateway_id)
        raise HTTPException(status_code=401, detail="Invalid or expired voice token")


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

    # Eagerly warm up heavy imports and cached resources in a thread so the
    # event loop stays responsive while Pipecat and ffmpeg load. (No call runs
    # a local VAD any more, so the Silero model is not loaded; see
    # bot._build_context_aggregator.)
    import time as _time
    t0 = _time.monotonic()

    def _warmup():
        # 1. Import bot module (triggers the pipecat imports).
        from voice_bot.bot import _decode_hold_sound, _decode_send_beep  # noqa: F401
        # 2. Pre-decode audio assets (caches the result for all sessions).
        _decode_hold_sound()
        _decode_send_beep()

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
    await tunnel_endpoint(ws)


def _extract_bearer_token(request: Request) -> str | None:
    auth = request.headers.get("authorization")
    if not auth:
        return None
    scheme, _, bearer_value = auth.partition(" ")
    if scheme.lower() != "bearer":
        return None
    stripped = bearer_value.strip()
    return stripped or None


@app.get("/tunnel/status")
async def tunnel_status(request: Request) -> dict[str, object]:
    expected = config.runtime.status_token  # secret-scan-ok: configured env secret, not a literal
    if expected:
        provided = _extract_bearer_token(request)
        if not provided or not constant_time_equal(provided, expected):
            log_refusal("tunnel_status", "status_token_invalid", None)
            raise HTTPException(status_code=401, detail="Unauthorized")
        tunnels = get_registry().status()
        return {"ok": True, "count": len(tunnels), "tunnels": tunnels}
    # Without a configured status token, answer as a plain liveness check with
    # no tenant count or per-tunnel telemetry.
    return {"ok": True}


def describe_start_body(body: Any) -> str:
    """A `/start` body for the log: its field names and sizes, never a value.

    The body carries the call's keys, its realtime instructions (the
    operator's notes among them) and its tools. A key's size is left out too.
    """
    if not isinstance(body, dict):
        return type(body).__name__
    parts = []
    for name in sorted(body, key=str):
        value = body[name]
        lowered = str(name).lower()
        if any(word in lowered for word in ("key", "secret", "token")):
            size = "set" if value else "empty"
        elif isinstance(value, (str, list, dict)):
            size = str(len(value))
        else:
            size = type(value).__name__
        parts.append(f"{log_safe(name)}({size})")
    return " ".join(parts) or "empty"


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

    # Field names and sizes only: the body holds the operator's notes and the call's tools.
    logger.info("start session: prepared=%s fields=%s", prepared_session, describe_start_body(body))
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

    # The runtime's start carries credential IDs, never provider keys. Resolve
    # those IDs over its tunnel before validating or opening the audio socket.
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
    _stamp_attempt(pending_session)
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

        # Both browser-prepared calls and direct calls receive a runtime
        # preparation lease. Confirm either one only after the audio socket is
        # genuinely connected.
        if is_player_one_target(config.chat.target):
            try:
                await acknowledge_voice_session(session)
            except PlayerOneControlError:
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
            should_end_gateway_session=lambda: _should_end_gateway_for(active_session),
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

    # The call's own unguessable ids authorise ending it, not the session key
    # or call id (voice_bot/auth.py). Answered as not found, the same as an
    # unknown call.
    if not (session_id or instance_id):
        log_refusal("end", "missing_call_capability", None)
        raise HTTPException(status_code=404, detail="Voice session not found")

    matched_session_id, active_session = _match_session(
        session_id=session_id,
        session_key=str(session_key).strip() if session_key else None,
        call_id=str(call_id).strip() if call_id else None,
        instance_id=instance_id,
    )
    if not matched_session_id or not active_session:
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


@app.post("/calls/{call_id}/update")
async def update_call(call_id: str, request: Request) -> dict[str, object]:
    """An update from the agent for a live realtime call's caller (wire.CAPABILITY_FAST_VOICE_UPDATE).

    The runtime sends what the agent said on the call's chat that the voice
    model did not ask for (runtime voice/realtime-update.ts); the voice model
    tells the caller once. As for /end and the call's view, the call's
    instance id authorises it, and an unknown call is not found.
    """
    payload = await request.json()
    instance_id = payload.get("instanceId") if isinstance(payload, dict) else None
    text = payload.get("text") if isinstance(payload, dict) else None
    instance_id = str(instance_id).strip() if instance_id else None
    if not instance_id:
        log_refusal("update", "missing_call_capability", None)
        raise HTTPException(status_code=404, detail="Voice session not found")
    if not isinstance(text, str) or not text.strip():
        raise HTTPException(status_code=400, detail="An update needs its text.")
    matched_session_id, active_session = _match_session(call_id=call_id, instance_id=instance_id)
    if not matched_session_id or not active_session:
        raise HTTPException(status_code=404, detail="Voice session not found")
    told = await tell_call(instance_id, text.strip())
    if told is None:
        # The call is held but runs no realtime voice model now (chained, or not connected yet).
        return {"ok": True, "told": False}
    logger.info("fast voice: an update from the agent for call %s, told=%s", log_safe(call_id), told)
    return {"ok": True, "told": told}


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
    if not (session_id or instance_id):
        log_refusal("calls", "missing_call_capability", None)
        raise HTTPException(status_code=404, detail="Voice session not found")
    matched_session_id, active_session = _match_session(
        session_id=session_id,
        call_id=call_id,
        instance_id=instance_id,
    )
    if not matched_session_id or not active_session:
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
