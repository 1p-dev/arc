from __future__ import annotations

from pipecat.services.openai.base_llm import OpenAILLMSettings
from pipecat.services.openai.llm import OpenAILLMService

from voice_bot.config import AppConfig
from voice_bot.models import SessionDescriptor


def build_llm_service(session: SessionDescriptor, config: AppConfig) -> OpenAILLMService:
    if config.chat.target == "openclaw":
        headers = {
            "x-openclaw-session-key": session.session_key,
            "x-openclaw-agent-id": session.agent_id,
            "x-openclaw-transport": "voice",
        }

        if session.voice_model:
            headers["x-openclaw-voice-model"] = session.voice_model
            if session.voice_model_provider:
                headers["x-openclaw-voice-model-provider"] = session.voice_model_provider

        return OpenAILLMService(
            api_key=config.chat.api_key or "openclaw",
            base_url=config.chat.api_base_url,
            settings=OpenAILLMSettings(
                model=f"agent:{session.agent_id}",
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
