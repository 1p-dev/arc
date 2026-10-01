import json
import os
import unittest
from unittest.mock import patch

from pipecat.services.openai.realtime import events as realtime_events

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

    def test_fast_voice_transcribes_the_caller_with_gpt_4o_mini_transcribe(self):
        def input_transcription(service):
            return service._settings.session_properties.audio.input.transcription.model

        # The runtime sends its live transcription model, gpt-transcribe, as a
        # Fast voice call's stt_model. Pipecat cannot read OpenAI's session
        # reply for it (see PipecatRealtimeSessionReplyTests), so the realtime
        # session names gpt-4o-mini-transcribe whatever the session asks for.
        for requested in ("gpt-transcribe", "gpt-live-transcribe"):
            service = build_realtime_service(openai_session(stt_model=requested), app_config())
            self.assertEqual(input_transcription(service), "gpt-4o-mini-transcribe", requested)

    def test_a_chained_call_still_transcribes_with_gpt_transcribe(self):
        service = build_stt_service(openai_session(stt_model="gpt-transcribe"), app_config())
        self.assertEqual(service._settings.model, "gpt-transcribe")


class PipecatRealtimeSessionReplyTests(unittest.TestCase):
    """Why Fast voice does not transcribe the caller with gpt-transcribe yet."""

    @staticmethod
    def session_updated(transcription):
        return json.dumps(
            {
                "type": "session.updated",
                "event_id": "event_1",
                "session": {"type": "realtime", "audio": {"input": {"transcription": transcription}}},
            }
        )

    def test_pipecat_cannot_read_a_session_reply_that_carries_languages(self):
        # OpenAI answers a session that names gpt-transcribe with `languages`
        # under audio.input.transcription. Pipecat's InputAudioTranscription
        # takes only model, language and prompt, so the reply fails to parse
        # and the realtime receiver stops: every Fast voice call went silent
        # about 2 s in (mai, v0.3.278). When this assertion fails, the pinned
        # Pipecat reads `languages`: move OPENAI_REALTIME_INPUT_TRANSCRIPTION
        # back to the session's live transcription model.
        with self.assertRaisesRegex(Exception, "languages"):
            realtime_events.parse_server_event(
                self.session_updated({"model": "gpt-transcribe", "languages": ["en"]})
            )

    def test_pipecat_reads_the_reply_for_the_model_fast_voice_uses(self):
        event = realtime_events.parse_server_event(
            self.session_updated({"model": speech_models.OPENAI_REALTIME_INPUT_TRANSCRIPTION, "language": "en"})
        )
        self.assertEqual(
            event.session.audio.input.transcription.model, speech_models.OPENAI_REALTIME_INPUT_TRANSCRIPTION
        )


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
