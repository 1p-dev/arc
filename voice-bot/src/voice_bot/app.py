from __future__ import annotations

import asyncio
import logging
import sys
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import BackgroundTasks, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, RedirectResponse, Response

from voice_bot.bot import run_voice_session
from voice_bot.config import AppConfig, build_config_summary, load_config
from voice_bot.control.openclaw import OpenClawControlError, end_voice_session, start_voice_session
from voice_bot.models import SessionDescriptor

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

try:
    from pipecat_ai_small_webrtc_prebuilt.frontend import SmallWebRTCPrebuiltUI
    from pipecat.transports.smallwebrtc.connection import IceServer, SmallWebRTCConnection
    from pipecat.transports.smallwebrtc.request_handler import (
        IceCandidate,
        SmallWebRTCPatchRequest,
        SmallWebRTCRequest,
        SmallWebRTCRequestHandler,
    )
except ImportError as exc:  # pragma: no cover - surfaced via app boot.
    raise RuntimeError("Pipecat WebRTC dependencies are not installed correctly") from exc


def _build_request_handler(app_config: AppConfig) -> SmallWebRTCRequestHandler:
    ice_servers = [IceServer(urls=url) for url in app_config.runtime.ice_servers]
    return SmallWebRTCRequestHandler(
        ice_servers=ice_servers or None,
    )


small_webrtc_handler = _build_request_handler(config)
active_sessions: dict[str, dict[str, Any]] = {}
_running_tasks: set[asyncio.Task] = set()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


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
        try:
            await asyncio.wait_for(small_webrtc_handler.close(), timeout=1.0)
        except (asyncio.TimeoutError, asyncio.CancelledError, Exception) as exc:
            logger.debug("webrtc handler close interrupted: %s", exc)


app = FastAPI(title="Agency Agent Voice Bot", lifespan=lifespan)

if config.runtime.prebuilt_ui_enabled:
    app.mount("/client", SmallWebRTCPrebuiltUI)


@app.get("/health")
async def health() -> dict[str, object]:
    return {
        "ok": True,
        "summary": build_config_summary(config),
    }


@app.get("/", include_in_schema=False)
async def root() -> Response:
    if config.runtime.prebuilt_ui_enabled:
        return RedirectResponse(url="client/")
    return JSONResponse({"ok": True, "message": "voice-bot is running"})


@app.post("/start")
async def start_session(request: Request) -> dict[str, object]:
    payload = await request.json()
    session_id = str(uuid4())
    body = payload.get("body", {}) if isinstance(payload, dict) else {}
    prepared_session = bool(payload.get("preparedSession")) if isinstance(payload, dict) else False
    session = SessionDescriptor.from_payload(body, config)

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
    public_session = session.public_dict()

    result: dict[str, object] = {
        "sessionId": session_id,
        "session": public_session,
        "sessionKey": session.session_key,
        "callId": session.call_id,
    }
    if config.runtime.ice_servers:
        result["iceConfig"] = {
            "iceServers": [{"urls": [url]} for url in config.runtime.ice_servers]
        }
    return result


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
            await end_voice_session(session, config)
        except OpenClawControlError as exc:
            if exc.status_code != 404:
                raise HTTPException(status_code=502, detail=str(exc)) from exc

    active_sessions.pop(matched_session_id, None)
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
    result: dict[str, object] = {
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
    if config.runtime.ice_servers:
        result["iceConfig"] = {
            "iceServers": [{"urls": [url]} for url in config.runtime.ice_servers]
        }
    return result


@app.post("/api/offer")
async def offer(request: SmallWebRTCRequest, background_tasks: BackgroundTasks):
    if config.runtime.boot_mode != "live":
        raise HTTPException(status_code=503, detail="VOICE_BOOT_MODE is not live")

    async def webrtc_connection_callback(connection: SmallWebRTCConnection):
        session = SessionDescriptor.from_payload(request.request_data, config)
        session_id = str(request.request_data.get("sessionId") or "")
        if session_id:
            _record_session_event(
                session_id,
                "webrtc_offer_accepted",
                message="WebRTC offer accepted by voice-bot",
                status="connecting",
            )

        def report_phase(
            phase: str,
            *,
            message: str | None = None,
            data: dict[str, Any] | None = None,
            status: str | None = None,
        ) -> None:
            if session_id:
                _record_session_event(
                    session_id,
                    phase,
                    message=message,
                    data=data,
                    status=status,
                )

        t = asyncio.create_task(run_voice_session(connection, session, config, report_phase))
        _running_tasks.add(t)
        t.add_done_callback(_running_tasks.discard)

    return await small_webrtc_handler.handle_web_request(
        request=request,
        webrtc_connection_callback=webrtc_connection_callback,
    )


@app.patch("/api/offer")
async def patch_offer(request: SmallWebRTCPatchRequest) -> dict[str, str]:
    await small_webrtc_handler.handle_patch_request(request)
    return {"status": "success"}


@app.api_route(
    "/sessions/{session_id}/{path:path}",
    methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
)
async def proxy_session_request(
    session_id: str,
    path: str,
    request: Request,
    background_tasks: BackgroundTasks,
):
    active_session = active_sessions.get(session_id)
    if active_session is None:
        return Response(content="Invalid or not-yet-ready session_id", status_code=404)

    if path.endswith("api/offer"):
        request_data = await request.json()

        if request.method == "POST":
            webrtc_request = SmallWebRTCRequest(
                sdp=request_data["sdp"],
                type=request_data["type"],
                pc_id=request_data.get("pc_id"),
                restart_pc=request_data.get("restart_pc"),
                request_data=request_data.get("request_data")
                or request_data.get("requestData")
                or {
                    **active_session,
                    "sessionId": session_id,
                },
            )
            return await offer(webrtc_request, background_tasks)

        if request.method == "PATCH":
            patch_request = SmallWebRTCPatchRequest(
                pc_id=request_data["pc_id"],
                candidates=[IceCandidate(**candidate) for candidate in request_data.get("candidates", [])],
            )
            return await patch_offer(patch_request)

    return Response(status_code=200)
