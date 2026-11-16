"""The voice-bot never writes a reply or a transcript to its log.

A log line may carry lengths, counts and reasons; the words of a caller or of
the agent are message content and stay out of it, at every level. That holds
for bot.py's own lines and for Pipecat's loguru output alike.
"""

import asyncio
import io
import logging
import unittest
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from loguru import logger as loguru_logger
from pipecat.frames.frames import (
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    TextFrame,
    TranscriptionFrame,
    TTSTextFrame,
    UserStoppedSpeakingFrame,
)
from pipecat.processors.frame_processor import FrameDirection
from pipecat.services.tts_service import TTSService

from voice_bot.bot import NonSpeechFilter, SayFilterProcessor, _InterruptedTextTracker
from voice_bot.pipecat_logging import configure_pipecat_logging
from voice_bot.turn_admission import AssistantTurnActivity, TranscriptAdmissionProcessor
import voice_bot.app as app_module

LOGGER = "voice_bot.bot"


class LogPrivacyTest(unittest.IsolatedAsyncioTestCase):
    async def _logged(self, run) -> str:
        with self.assertLogs(LOGGER, level=logging.DEBUG) as logs:
            logging.getLogger(LOGGER).debug("probe")
            await run()
        return "\n".join(logs.output)

    async def test_the_non_speech_guard_logs_lengths_and_never_the_reply(self) -> None:
        reply = "Tell nobody about the zebra password. [e:say]...[/e:say]"

        async def run() -> None:
            say_filter = SayFilterProcessor()
            say_filter.push_frame = AsyncMock()
            await say_filter.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            await say_filter.process_frame(TextFrame(text=reply), FrameDirection.DOWNSTREAM)
            await say_filter.process_frame(LLMFullResponseEndFrame(), FrameDirection.DOWNSTREAM)

        output = await self._logged(run)
        self.assertIn("dropped a non-speech chunk", output)
        self.assertIn(f"reply was {len(reply)} chars", output)
        self.assertNotIn("zebra", output)
        self.assertNotIn("password", output)

    async def test_a_dropped_chunk_logs_its_length_and_never_its_text(self) -> None:
        async def run() -> None:
            say_filter = SayFilterProcessor()
            say_filter.push_frame = AsyncMock()
            say_filter._spoken = "?!"
            await say_filter._emit_spoken(FrameDirection.DOWNSTREAM, flush_tail=True)

        output = await self._logged(run)
        self.assertRegex(output, r"dropping non-speech chunk \(\d+ chars\)")
        self.assertNotIn("?", output)
        self.assertNotIn("!", output)

    async def test_a_dropped_or_cleaned_transcription_logs_lengths_only(self) -> None:
        async def run() -> None:
            non_speech = NonSpeechFilter(interrupted_tracker=_InterruptedTextTracker())
            non_speech.push_frame = AsyncMock()
            for text in ("(coughing)", "My zebra password is hunter2 (coughing)"):
                frame = TranscriptionFrame(text=text, user_id="u", timestamp="2026-11-13T00:00:00Z")
                await non_speech.process_frame(frame, FrameDirection.DOWNSTREAM)

        output = await self._logged(run)
        self.assertIn("dropping non-speech transcription (10 chars)", output)
        self.assertIn("stripped noise from transcription (39 -> 28 chars)", output)
        self.assertNotIn("zebra", output)
        self.assertNotIn("hunter2", output)
        self.assertNotIn("coughing", output)

    async def test_a_client_reported_interruption_logs_its_length_only(self) -> None:
        async def run() -> None:
            _InterruptedTextTracker().set("the zebra password is hunter2")

        output = await self._logged(run)
        self.assertIn("client reported interruption (29 chars)", output)
        self.assertNotIn("zebra", output)
        self.assertNotIn("hunter2", output)

    async def test_a_dropped_caller_word_logs_its_length_only(self) -> None:
        # One word while the reply is due is held, then dropped when nothing follows it.
        admission = TranscriptAdmissionProcessor(AssistantTurnActivity(), hold_seconds=0.01)
        admission.push_frame = AsyncMock()
        self.addAsyncCleanup(admission.cleanup)
        with self.assertLogs("voice_bot.turn_admission", level=logging.DEBUG) as logs:
            logging.getLogger("voice_bot.turn_admission").debug("probe")
            await admission.process_frame(UserStoppedSpeakingFrame(), FrameDirection.UPSTREAM)
            frame = TranscriptionFrame(text="Zebra", user_id="u", timestamp="2026-11-15T00:00:00Z")
            await admission.process_frame(frame, FrameDirection.DOWNSTREAM)
            await asyncio.sleep(0.05)
        output = "\n".join(logs.output)
        self.assertIn("voice transcript candidate dropped: chars=5", output)
        self.assertNotIn("zebra", output.lower())

    async def test_a_start_request_logs_its_field_names_and_sizes_only(self) -> None:
        # The body carries the operator's notes in the realtime instructions, and the tools.
        notes = "You are Ada. The operator's notes: the zebra password is hunter2."
        body = {
            "agentId": "main",
            "realtimeMode": True,
            "realtimeInstructions": notes,
            "realtimeTools": [{"name": "look_up", "description": "Search the vault notes.", "parameters": {}}],
            "sttApiKey": "sk-live-abc",  # pragma: allowlist secret
            "voiceTokenV2": "signed-token",  # pragma: allowlist secret
        }
        self.assertEqual(
            app_module.describe_start_body(body),
            f"agentId(4) realtimeInstructions({len(notes)}) realtimeMode(bool) realtimeTools(1) sttApiKey(set) voiceTokenV2(set)",
        )

        class Request:
            async def json(self):
                return {"preparedSession": True, "body": body}

        live = replace(app_module.config, runtime=replace(app_module.config.runtime, boot_mode="live"))
        with (
            patch.object(app_module, "config", live),
            patch.object(app_module, "_authorise_start"),
            # Stop the start right after its log lines.
            patch.object(app_module, "validate_voice_session_configuration", side_effect=RuntimeError("stop")),
            self.assertLogs("voice_bot.app", level=logging.DEBUG) as logs,
        ):
            with self.assertRaises(RuntimeError):
                await app_module.start_session(Request())
        output = "\n".join(logs.output)
        self.assertIn("start session: prepared=True fields=agentId(4)", output)
        for word in ("Ada", "zebra", "hunter2", "look_up", "vault", "sk-live", "signed-token"):
            self.assertNotIn(word, output)


class PipecatLogPrivacyTest(unittest.TestCase):
    def tearDown(self) -> None:
        loguru_logger.remove()

    def test_pipecat_output_carries_no_call_content_once_the_app_has_set_it_up(self) -> None:
        captured = io.StringIO()
        # As app.py does at startup; a debug setting lowers only the bot's own lines.
        configure_pipecat_logging("debug", [captured])
        transcript = "my zebra password is hunter2"
        reply = "the vault code is 4471"

        # Pipecat's DEBUG lines print the words outright.
        loguru_logger.debug(f"Transcription: [{transcript}]")
        loguru_logger.debug(f"ElevenLabsTTSService#0: Generating TTS [{reply}]")
        # Some of its INFO-and-above lines print a whole frame (base_output.py:
        # "Error writing {frame} to transport").
        for frame in (TextFrame(text=reply), TranscriptionFrame(text=transcript, user_id="u", timestamp="t")):
            loguru_logger.error(f"FastAPIWebsocketOutputTransport#0 Error writing {frame} to transport: closed")
        # Pipecat 1.16's TTS service warns with the words it did not speak.
        speech = SimpleNamespace(held_frames=[TTSTextFrame(reply, text_type="word")])
        asyncio.run(TTSService._release_held_frames_without_audio("TTS#0", "ctx-1", speech))
        loguru_logger.warning(f"TTS#0: service is no longer usable, not speaking [{reply}]")
        # And its text sequencer with a word it could not place.
        loguru_logger.warning(f"TTS#0::sequencer Dropping word '{transcript}' not recognised by any slot.")
        # A diagnostic with no content still gets through whole.
        loguru_logger.info("Switching TTS voice to: [voice-1]")
        with self.assertLogs("voice_bot.bot", level=logging.DEBUG) as bot_logs:
            logging.getLogger("voice_bot.bot").debug("client reported interruption (29 chars)")

        output = captured.getvalue()
        for word in ("zebra", "hunter2", "vault", "4471"):
            self.assertNotIn(word, output)
        self.assertIn("Error writing TextFrame", output)
        self.assertIn("text: [withheld]", output)
        self.assertIn("produced no audio, not adding [[withheld]", output)
        self.assertIn("not speaking [[withheld]", output)
        self.assertIn("Dropping word '[withheld]", output)
        self.assertIn("Switching TTS voice to: [voice-1]", output)
        self.assertNotIn("DEBUG", output)
        # The bot's own diagnostics are untouched.
        self.assertIn("client reported interruption (29 chars)", "\n".join(bot_logs.output))


if __name__ == "__main__":
    unittest.main()
