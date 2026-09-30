import os
import unittest
from unittest.mock import patch

from voice_bot import speech_models
from voice_bot.config import load_config
from voice_bot.models import SessionDescriptor
from voice_bot.providers import GuardedElevenLabsTTSService, build_realtime_service, build_stt_service


def openai_session(**overrides):
    values = {
        "agent_id": "main",
        "session_key": "agent:main:voice:abc",
        "gateway_id": "gw-1",
        "llm_provider": "openai-compatible",
        "stt_provider": "openai",
        "stt_model": speech_models.OPENAI_STT,
        "stt_language": "en",
        "stt_api_key": "sk-test",  # pragma: allowlist secret
        "tts_provider": "openai",
        "tts_model": "tts-test",
        "tts_api_key": "sk-test",  # pragma: allowlist secret
    }
    values.update(overrides)
    return SessionDescriptor(**values)


def app_config():
    with patch.dict(os.environ, {}, clear=True):
        return load_config()


class OpenAISpeechModelTests(unittest.TestCase):
    """The OpenAI services take their model ids from speech_models."""

    def test_stt_keeps_a_server_vad_model_and_replaces_any_other(self):
        # A server-VAD model that is not the default, so keeping it is visible.
        other = "another-server-vad-model"
        with patch.object(speech_models, "OPENAI_STT_SERVER_VAD", speech_models.OPENAI_STT_SERVER_VAD | {other}):
            kept = build_stt_service(openai_session(stt_model=other), app_config())
        self.assertEqual(kept._settings.model, other)
        replaced = build_stt_service(openai_session(stt_model="gpt-live-transcribe"), app_config())
        self.assertEqual(replaced._settings.model, speech_models.OPENAI_STT)

    def test_realtime_defaults_to_the_speech_models_conversation_model(self):
        service = build_realtime_service(openai_session(), app_config())
        self.assertEqual(service._settings.model, speech_models.OPENAI_REALTIME)

    def test_realtime_transcribes_the_caller_with_the_sessions_live_model(self):
        def input_transcription(service):
            return service._settings.session_properties.audio.input.transcription.model

        # The runtime's live transcription model, when it serves committed turns.
        other = "another-committed-turn-model"
        with patch.object(speech_models, "OPENAI_STT_SERVER_VAD", speech_models.OPENAI_STT_SERVER_VAD | {other}):
            kept = build_realtime_service(openai_session(stt_model=other), app_config())
        self.assertEqual(input_transcription(kept), other)
        # Anything else takes the default.
        replaced = build_realtime_service(openai_session(stt_model="gpt-live-transcribe"), app_config())
        self.assertEqual(input_transcription(replaced), speech_models.OPENAI_REALTIME_INPUT_TRANSCRIPTION)


class GuardedElevenLabsTTSServiceTests(unittest.IsolatedAsyncioTestCase):
    async def test_recycle_uses_full_service_lifecycle(self):
        events = []

        class StubService:
            _live_ctxs = {"old-context"}
            _recent_closes = [1.0]
            _pending_close_ctx = "old-context"
            _interrupts_since_tts = 2

            async def _disconnect(self):
                events.append("disconnect")

            async def _connect(self):
                events.append("connect")

        service = StubService()

        await GuardedElevenLabsTTSService._recycle_websocket(service)

        self.assertEqual(events, ["disconnect", "connect"])
        self.assertEqual(service._live_ctxs, set())
        self.assertEqual(service._recent_closes, [])
        self.assertIsNone(service._pending_close_ctx)
        self.assertEqual(service._interrupts_since_tts, 0)


if __name__ == "__main__":
    unittest.main()
