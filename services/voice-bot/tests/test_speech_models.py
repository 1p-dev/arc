"""The voice-bot's speech model ids have one home, speech_models.

The runtime's canon (runtime/src/canon/voice-speech-models.ts) owns the values
and pins this module to them; these tests pin that the voice-bot reads them
from here and nowhere else. They need no pipecat.
"""

import os
import re
import unittest
from pathlib import Path
from unittest.mock import patch

from voice_bot import speech_models
from voice_bot.config import load_config

SRC = Path(__file__).resolve().parents[1] / "src" / "voice_bot"
MODEL_ID = re.compile(r"""["'](gpt-[a-z0-9.-]+|whisper-1|eleven_[a-z0-9_]+|scribe_[a-z0-9_]+)["']""")


class SpeechModelsTests(unittest.TestCase):
    def test_no_other_module_spells_a_model_id(self):
        offenders = []
        for path in sorted(SRC.rglob("*.py")):
            if path.name == "speech_models.py":
                continue
            for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
                if MODEL_ID.search(line):
                    offenders.append(f"{path.relative_to(SRC)}:{number}: {line.strip()}")
        self.assertEqual(offenders, [])

    def test_env_defaults_come_from_speech_models(self):
        with patch.dict(os.environ, {}, clear=True):
            defaults = load_config().defaults
        self.assertEqual(defaults.stt_model, speech_models.ELEVENLABS_STT)
        self.assertEqual(defaults.tts_model, speech_models.ELEVENLABS_REPLY_TTS)

    def test_openai_stt_takes_only_what_a_server_vad_session_takes(self):
        for model in speech_models.OPENAI_STT_SERVER_VAD:
            self.assertEqual(speech_models.openai_stt_model(model), model)
        # gpt-live-transcribe does not support server VAD: it would open the
        # socket and never transcribe.
        for requested in ("gpt-live-transcribe", "gpt-realtime-whisper", "", None):
            self.assertEqual(speech_models.openai_stt_model(requested), speech_models.OPENAI_STT)

    def test_the_openai_defaults_are_models_their_sessions_take(self):
        self.assertIn(speech_models.OPENAI_STT, speech_models.OPENAI_STT_SERVER_VAD)
        self.assertIn(speech_models.OPENAI_REALTIME_INPUT_TRANSCRIPTION, speech_models.OPENAI_STT_SERVER_VAD)

    def test_realtime_input_transcription_takes_the_sessions_model_when_it_serves_committed_turns(self):
        # A fast-voice call carries the runtime's live transcription model as
        # its stt_model: the operator's choice, or the catalogue's default.
        for model in speech_models.OPENAI_STT_SERVER_VAD:
            self.assertEqual(speech_models.openai_realtime_input_transcription_model(model), model)
        other = "another-committed-turn-model"
        with patch.object(speech_models, "OPENAI_STT_SERVER_VAD", speech_models.OPENAI_STT_SERVER_VAD | {other}):
            self.assertEqual(speech_models.openai_realtime_input_transcription_model(other), other)
        # gpt-live-transcribe is not served on the file endpoint the input
        # transcription runs through; an ElevenLabs id is another provider's.
        for requested in ("gpt-live-transcribe", "scribe_v2_realtime", "", None):
            self.assertEqual(
                speech_models.openai_realtime_input_transcription_model(requested),
                speech_models.OPENAI_REALTIME_INPUT_TRANSCRIPTION,
            )

    def test_realtime_model_falls_back_to_the_default(self):
        self.assertEqual(speech_models.openai_realtime_model(None), speech_models.OPENAI_REALTIME)
        self.assertEqual(speech_models.openai_realtime_model(""), speech_models.OPENAI_REALTIME)
        self.assertEqual(speech_models.openai_realtime_model("gpt-realtime-2.1"), "gpt-realtime-2.1")


if __name__ == "__main__":
    unittest.main()
