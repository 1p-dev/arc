from __future__ import annotations

from typing import Any
from urllib.parse import quote

import httpx
from openai import AsyncOpenAI
from pipecat.services.openai.base_llm import OpenAILLMSettings
from pipecat.services.openai.llm import OpenAILLMService

from voice_bot.camera import CameraFrameTracker, with_camera_frame
from voice_bot.config import AppConfig
from voice_bot.models import SessionDescriptor
from voice_bot.wire import (
    TUNNEL_API_KEY,
    VOICE_CAMERA_HEADER,
    VOICE_RESUME_HEADER,
    VOICE_RESUME_HEARD_HEADER,
    gateway_headers,
    is_player_one_target,
)

# The user message a resume runs on (bot.py NonSpeechFilter). The runtime never
# reads it as the caller's words: a request carrying VOICE_RESUME_HEADER runs on
# its own typed entry, and this voice-bot sends that header only while this
# message is the context's last user one, so a retry of the same request
# (FirstTokenTrackerProcessor) carries it too.
RESUME_PLACEHOLDER = "[[e:voice-resume]]"
# How much of what the caller last heard the request carries: the end of it.
RESUME_HEARD_MAX_CHARS = 600


def _message_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(part.get("text", "") for part in content if isinstance(part, dict))
    return ""


def resume_headers(messages: list[dict[str, Any]] | None, heard: str | None) -> dict[str, str]:
    """The headers a request carries when it is a resume: its last user message is RESUME_PLACEHOLDER."""
    last_user = next((m for m in reversed(messages or []) if m.get("role") == "user"), None)
    if not last_user or _message_text(last_user.get("content")).strip() != RESUME_PLACEHOLDER:
        return {}
    headers = {VOICE_RESUME_HEADER: "1"}
    said = (heard or "").strip()[-RESUME_HEARD_MAX_CHARS:]
    if said:
        headers[VOICE_RESUME_HEARD_HEADER] = quote(said, safe="")
    return headers


class TunnelLLMService(OpenAILLMService):
    """OpenAILLMService that routes HTTP through a gateway tunnel.

    Only a caller's interruption stops the run behind a reply (operator,
    2026-11-13). Pipecat ends a reply in flight two ways, and both cancel this
    service's frame-processing task: an InterruptionFrame (the caller barged
    in) through `_start_interruption`, and a CancelFrame (the call ended, the
    pipeline was cancelled) through the processor's cancel. The interruption
    is marked here while Pipecat cancels and awaits that task, so the reply's
    tunnel stream, released as the task unwinds, sends the runtime a cancel
    then and at no other time (tunnel/connection.py).

    One narrowing (Frank, 2026-11-16): a resume after a reconnect mid-reply
    (RESUME_PLACEHOLDER) has the runtime stop the cut turn while it only writes
    text, so the rest is spoken at once; that is the runtime's to do
    (runtime/src/voice/voice-resume.ts abortCutVoiceRuns), and nothing here
    sends a cancel for it.
    """

    def __init__(self, gateway_id: str, **kwargs):
        self._gateway_id = gateway_id
        self._interrupting = False
        self._resume_heard: str | None = None
        # The caller's camera, while it is on (camera.py): its latest still rides with the next turn.
        self.camera = CameraFrameTracker()
        super().__init__(**kwargs)

    def set_resume_heard(self, heard: str | None) -> None:
        """What the caller last heard before the drop, for the resume request that follows."""
        self._resume_heard = heard

    def build_chat_completion_params(self, params_from_context):
        params = super().build_chat_completion_params(params_from_context)
        headers = resume_headers(params.get("messages"), self._resume_heard)
        camera = getattr(self, "camera", None)
        # Only a fresh turn carries a still: a resume runs on the runtime's typed
        # entry, never on these messages, so a still there is unused base64 on
        # the tunnel, and one the runtime cannot read would fail the resume.
        if not headers and camera is not None and params.get("messages"):
            messages = params["messages"]
            params["messages"] = with_camera_frame(messages, camera.fresh())
            if params["messages"] is not messages:
                headers = {VOICE_CAMERA_HEADER: "1"}
        if headers:
            params["extra_headers"] = {**(params.get("extra_headers") or {}), **headers}
        return params

    def _is_interrupting(self) -> bool:
        return self._interrupting

    async def _start_interruption(self):
        self._interrupting = True
        try:
            await super()._start_interruption()
        finally:
            self._interrupting = False

    def create_client(self, *, api_key, base_url, **kwargs):
        from voice_bot.tunnel.registry import get_registry
        from voice_bot.tunnel.transport import TunnelTransport

        transport = TunnelTransport(self._gateway_id, get_registry(), interrupted=self._is_interrupting)
        return AsyncOpenAI(
            api_key=api_key,
            base_url=base_url,
            http_client=httpx.AsyncClient(transport=transport),
            default_headers=kwargs.get("default_headers"),
        )


def build_llm_service(session: SessionDescriptor, config: AppConfig) -> OpenAILLMService:
    if is_player_one_target(config.chat.target):
        if not session.gateway_id:
            raise ValueError("gateway_id is required for Player One voice sessions")

        headers = gateway_headers(session, include_voice_model=True)

        # The Model Router owns the model for a spoken turn, so send the agent
        # form and let routing decide. A provider-qualified id
        # ("anthropic/claude-...") counts as an explicit override on the
        # runtime's OpenAI-compatible endpoint and silently wins over every
        # routing rule -- a stale VOICE_CHAT_DEFAULT_MODEL pinned voice calls to
        # Haiku while the operator's voice route said otherwise. Only a model
        # pinned on the call itself still overrides.
        model = session.voice_model or session.llm_model or f"agent:{session.agent_id}"

        return TunnelLLMService(
            gateway_id=session.gateway_id,
            api_key=TUNNEL_API_KEY,
            base_url=f"http://tunnel.{session.gateway_id}/v1",
            settings=OpenAILLMSettings(
                model=model,
            ),
            default_headers=headers,
        )

    model = session.llm_model or config.chat.default_model
    if not model:
        raise ValueError(
            "VOICE_CHAT_DEFAULT_MODEL is required when VOICE_CHAT_TARGET is not 'player-one'"
        )
    return OpenAILLMService(
        api_key=config.chat.api_key or "openai-compatible",
        base_url=config.chat.api_base_url,
        settings=OpenAILLMSettings(
            model=model,
        ),
    )
