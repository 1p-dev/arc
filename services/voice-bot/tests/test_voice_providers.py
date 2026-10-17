import json
import os
import subprocess
import sys
import unittest
from pathlib import Path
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

    def test_fast_voice_transcribes_the_caller_with_gpt_transcribe(self):
        def input_transcription(service):
            return service._settings.session_properties.audio.input.transcription.model

        # The runtime sends its live transcription model, gpt-transcribe, as a
        # Fast voice call's stt_model, and the realtime session names it (#12).
        # A model a server-VAD session does not take, or the one Fast voice
        # used before, falls back to the same default.
        for requested in ("gpt-transcribe", "gpt-live-transcribe", "gpt-4o-mini-transcribe"):
            service = build_realtime_service(openai_session(stt_model=requested), app_config())
            self.assertEqual(input_transcription(service), "gpt-transcribe", requested)

    def test_fast_voice_sends_only_the_transcription_settings_it_sets(self):
        # The patch that lets Pipecat read OpenAI's reply adds nothing to the
        # session the voice-bot sends.
        service = build_realtime_service(openai_session(stt_model="gpt-transcribe"), app_config())
        sent = realtime_events.SessionUpdateEvent(session=service._settings.session_properties).model_dump(
            exclude_none=True
        )
        self.assertEqual(
            sent["session"]["audio"]["input"]["transcription"], {"model": "gpt-transcribe", "language": "en"}
        )

    def test_a_chained_call_still_transcribes_with_gpt_transcribe(self):
        service = build_stt_service(openai_session(stt_model="gpt-transcribe"), app_config())
        self.assertEqual(service._settings.model, "gpt-transcribe")


class PipecatRealtimeSessionReplyTests(unittest.TestCase):
    """Pipecat reads OpenAI's session reply for the model Fast voice transcribes with.

    voice_bot.providers, imported above, applies pipecat_transcription_patch.
    """

    @staticmethod
    def session_updated(transcription):
        return json.dumps(
            {
                "type": "session.updated",
                "event_id": "event_1",
                "session": {"type": "realtime", "audio": {"input": {"transcription": transcription}}},
            }
        )

    def test_pipecat_reads_a_session_reply_that_carries_languages(self):
        # OpenAI answers a session that names gpt-transcribe with `languages`
        # under audio.input.transcription. Unpatched, Pipecat 0.0.105's
        # InputAudioTranscription takes only model, language and prompt, so
        # the reply failed to parse and the realtime receiver stopped: every
        # Fast voice call went silent about 2 s in (mai, v0.3.278, #12).
        event = realtime_events.parse_server_event(
            self.session_updated({"model": "gpt-transcribe", "languages": ["en"]})
        )
        self.assertIsInstance(event, realtime_events.SessionUpdatedEvent)
        self.assertEqual(event.session.audio.input.transcription.model, "gpt-transcribe")

    def test_pipecat_reads_the_other_keys_the_upstream_fix_adds(self):
        event = realtime_events.parse_server_event(
            self.session_updated(
                {"model": "gpt-transcribe", "language": "en", "languages": ["en"], "keywords": [], "delay": "low"}
            )
        )
        self.assertEqual(event.session.audio.input.transcription.model, "gpt-transcribe")
        self.assertEqual(event.session.audio.input.transcription.language, "en")

    def test_importing_providers_is_what_lets_pipecat_read_it(self):
        # In a fresh interpreter, so no other test's call to the patch can
        # stand in for the one providers makes at import.
        script = "\n".join(
            [
                "import sys",
                "from pipecat.services.openai.realtime import events",
                f"reply = {self.session_updated({'model': 'gpt-transcribe', 'languages': ['en']})!r}",
                "try:",
                "    events.parse_server_event(reply)",
                "    sys.exit('read before providers was imported')",
                "except Exception:",
                "    pass",
                "import voice_bot.providers",
                "print(events.parse_server_event(reply).session.audio.input.transcription.model)",
            ]
        )
        env = {**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src")}
        result = subprocess.run(
            [sys.executable, "-c", script], capture_output=True, text=True, env=env, timeout=120, check=False
        )
        self.assertEqual(result.returncode, 0, result.stderr[-2000:])
        self.assertEqual(result.stdout.strip().splitlines()[-1], "gpt-transcribe")

    def test_pipecat_still_refuses_a_key_the_patch_does_not_name(self):
        # The patch is narrow: it sets aside the keys it names, not any key.
        with self.assertRaisesRegex(Exception, "unexpected"):
            realtime_events.parse_server_event(self.session_updated({"model": "gpt-transcribe", "surprise": 1}))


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
