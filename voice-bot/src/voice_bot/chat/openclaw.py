from __future__ import annotations

import httpx
from openai import AsyncOpenAI
from pipecat.services.openai.base_llm import OpenAILLMSettings
from pipecat.services.openai.llm import OpenAILLMService

from voice_bot.config import AppConfig
from voice_bot.models import SessionDescriptor


class TunnelLLMService(OpenAILLMService):
    """OpenAILLMService that routes HTTP through a gateway tunnel."""

    def __init__(self, gateway_id: str, **kwargs):
        self._gateway_id = gateway_id
        super().__init__(**kwargs)

    def create_client(self, *, api_key, base_url, **kwargs):
        from voice_bot.tunnel.registry import get_registry
        from voice_bot.tunnel.transport import TunnelTransport

        transport = TunnelTransport(self._gateway_id, get_registry())
        return AsyncOpenAI(
            api_key=api_key,
            base_url=base_url,
            http_client=httpx.AsyncClient(transport=transport),
            default_headers=kwargs.get("default_headers"),
        )


def build_llm_service(session: SessionDescriptor, config: AppConfig) -> OpenAILLMService:
    if config.chat.target == "openclaw":
        if not session.gateway_id:
            raise ValueError("gateway_id is required for OpenClaw voice sessions")

        headers = {
            "x-openclaw-session-key": session.session_key,
            "x-openclaw-agent-id": session.agent_id,
            "x-openclaw-transport": "voice",
        }

        if session.voice_model:
            headers["x-openclaw-voice-model"] = session.voice_model
            if session.voice_model_provider:
                headers["x-openclaw-voice-model-provider"] = session.voice_model_provider

        # Voice always uses passthrough (direct model), not the agent pipeline.
        # Model priority: session voice_model > config default_model > haiku fallback.
        model = session.voice_model or session.llm_model or config.chat.default_model

        return TunnelLLMService(
            gateway_id=session.gateway_id,
            api_key="openclaw-tunnel",
            base_url=f"http://tunnel.{session.gateway_id}/v1",
            settings=OpenAILLMSettings(
                model=model,
            ),
            default_headers=headers,
        )

    model = session.llm_model or config.chat.default_model
    return OpenAILLMService(
        api_key=config.chat.api_key or "openai-compatible",
        base_url=config.chat.api_base_url,
        settings=OpenAILLMSettings(
            model=model,
        ),
    )
