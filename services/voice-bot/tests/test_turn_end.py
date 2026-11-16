"""The call's pause before the caller's turn ends (voice_bot/turn_end.py, 2026-11-17).

The operator found the cut-off a bit short: a realtime call on xAI, left at
xAI's own default, posted his words in pieces at short pauses mid-sentence.
One value now ends the caller's words on every call path. The runtime sends it
with the call, and a call from a runtime that sends none takes the same
default (runtime/src/voice/turn-end.test.ts pins the two).
"""

import os
import unittest
from unittest.mock import patch

from pipecat.services.elevenlabs.stt import ElevenLabsRealtimeSTTService
from pipecat.services.openai.realtime import events as realtime_events
from pipecat.services.openai.stt import OpenAIRealtimeSTTService
from pipecat.services.xai.realtime import events as grok_events
from pipecat.services.xai.stt import XAISTTService

from voice_bot import speech_models
from voice_bot.config import load_config
from voice_bot.models import SessionDescriptor
from voice_bot.providers import build_realtime_service, build_stt_service
from voice_bot.turn_end import (
    DEFAULT_TURN_END_SILENCE_MS,
    TURN_END_SILENCE_MS_MAX,
    TURN_END_SILENCE_MS_MIN,
    openai_semantic_eagerness,
)


def app_config():
    with patch.dict(os.environ, {}, clear=True):
        return load_config()


def session(provider: str, **overrides) -> SessionDescriptor:
    models = {
        "elevenlabs": ("scribe_v2_realtime", "eleven_flash_v2_5"),
        "openai": (speech_models.OPENAI_STT, "gpt-4o-mini-tts"),
        "xai": ("grok-voice-transcribe-2.0", "grok-tts"),
    }[provider]
    values = {
        "agent_id": "main",
        "session_key": "agent:main:voice:turn-end",
        "llm_provider": "openai-compatible",
        "stt_provider": provider,
        "stt_model": models[0],
        "stt_language": "en",
        "stt_api_key": "stt-test",  # pragma: allowlist secret
        "tts_provider": provider,
        "tts_model": models[1],
        "tts_api_key": "tts-test",  # pragma: allowlist secret
    }
    values.update(overrides)
    return SessionDescriptor(**values)


def payload(**extra):
    return {
        "agentId": "main",
        "sessionKey": "agent:main:voice:turn-end",
        "sttProvider": "xai",
        "sttModel": "grok-voice-transcribe-2.0",
        "ttsProvider": "xai",
        "ttsModel": "grok-tts",
        **extra,
    }


class TheSessionsPauseTests(unittest.TestCase):
    def test_a_runtime_that_sends_none_gets_the_default_of_about_a_second(self):
        self.assertEqual(DEFAULT_TURN_END_SILENCE_MS, 1000)
        self.assertEqual(SessionDescriptor.from_payload(payload(), app_config()).turn_end_silence_ms, 1000)

    def test_the_runtime_s_pause_is_read_in_either_spelling(self):
        config = app_config()
        self.assertEqual(SessionDescriptor.from_payload(payload(turnEndSilenceMs=2000), config).turn_end_silence_ms, 2000)
        self.assertEqual(SessionDescriptor.from_payload(payload(turn_end_silence_ms=500), config).turn_end_silence_ms, 500)

    def test_a_pause_outside_what_every_server_takes_is_kept_inside_it(self):
        config = app_config()
        for given, kept in ((50, TURN_END_SILENCE_MS_MIN), (60_000, TURN_END_SILENCE_MS_MAX), (1234.6, 1235)):
            with self.subTest(given=given):
                self.assertEqual(
                    SessionDescriptor.from_payload(payload(turnEndSilenceMs=given), config).turn_end_silence_ms, kept
                )

    def test_a_value_that_is_no_pause_is_the_default(self):
        config = app_config()
        for junk in (True, "1500", -1, 0, float("nan"), float("inf"), [1000]):
            with self.subTest(junk=junk):
                self.assertEqual(
                    SessionDescriptor.from_payload(payload(turnEndSilenceMs=junk), config).turn_end_silence_ms,
                    DEFAULT_TURN_END_SILENCE_MS,
                )

    def test_the_pause_survives_the_voice_bot_s_own_copy_of_the_session(self):
        # app.py keeps model_dump(exclude_none=True) and reads it back with from_payload.
        config = app_config()
        first = SessionDescriptor.from_payload(payload(turnEndSilenceMs=2000), config)
        again = SessionDescriptor.from_payload(first.model_dump(exclude_none=True), config)
        self.assertEqual(again.turn_end_silence_ms, 2000)


class RealtimeCallsEndTheTurnOnThePauseTests(unittest.TestCase):
    def test_xai_s_server_vad_waits_the_call_s_pause_and_says_so_in_its_session_update(self):
        service = build_realtime_service(
            session("xai", realtime_mode=True, realtime_instructions="You are Fast Chat."), app_config()
        )
        properties = service._settings.session_properties
        self.assertEqual(properties.turn_detection.type, "server_vad")
        self.assertEqual(properties.turn_detection.silence_duration_ms, DEFAULT_TURN_END_SILENCE_MS)
        sent = grok_events.SessionUpdateEvent(session=properties).model_dump(exclude_none=True)
        self.assertEqual(
            sent["session"]["turn_detection"], {"type": "server_vad", "silence_duration_ms": DEFAULT_TURN_END_SILENCE_MS}
        )

    def test_openai_s_semantic_vad_waits_for_the_caller_at_the_default_and_is_as_before_on_a_short_pause(self):
        def eagerness(**overrides):
            service = build_realtime_service(session("openai", realtime_mode=True, **overrides), app_config())
            return service._settings.session_properties.audio.input.turn_detection.eagerness

        self.assertEqual(eagerness(), "low")
        self.assertEqual(eagerness(turn_end_silence_ms=500), "auto")
        self.assertEqual(eagerness(turn_end_silence_ms=2000), "low")
        self.assertEqual(openai_semantic_eagerness(799), "auto")
        self.assertEqual(openai_semantic_eagerness(800), "low")
        sent = realtime_events.SessionUpdateEvent(
            session=build_realtime_service(session("openai", realtime_mode=True), app_config())._settings.session_properties
        ).model_dump(exclude_none=True)
        self.assertEqual(sent["session"]["audio"]["input"]["turn_detection"]["type"], "semantic_vad")


class ChainedCallsEndTheCallersWordsOnThePauseTests(unittest.TestCase):
    def test_elevenlabs_commits_a_transcript_after_the_call_s_pause(self):
        stt = build_stt_service(session("elevenlabs"), app_config())
        self.assertIsInstance(stt, ElevenLabsRealtimeSTTService)
        self.assertEqual(stt._settings.vad_silence_threshold_secs, 1.0)
        longer = build_stt_service(session("elevenlabs", turn_end_silence_ms=2000), app_config())
        self.assertEqual(longer._settings.vad_silence_threshold_secs, 2.0)
        # The rest of its VAD is as it was.
        self.assertEqual(stt._settings.vad_threshold, 0.85)
        self.assertEqual(stt._settings.min_speech_duration_ms, 200)
        self.assertEqual(stt._settings.min_silence_duration_ms, 425)

    def test_openai_s_server_vad_ends_speech_on_the_call_s_pause(self):
        stt = build_stt_service(session("openai"), app_config())
        self.assertIsInstance(stt, OpenAIRealtimeSTTService)
        self.assertEqual(
            stt._turn_detection, {"type": "server_vad", "silence_duration_ms": DEFAULT_TURN_END_SILENCE_MS}
        )

    def test_xai_s_endpointing_is_the_call_s_pause(self):
        stt = build_stt_service(session("xai", turn_end_silence_ms=1500), app_config())
        self.assertIsInstance(stt, XAISTTService)
        self.assertEqual(stt._settings.endpointing, 1500)
