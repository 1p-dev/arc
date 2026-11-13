"""The voice-bot never writes a reply or a transcript to its log.

A log line may carry lengths, counts and reasons; the words of a caller or of
the agent are message content and stay out of it, at every level. That holds
for bot.py's own lines and for Pipecat's loguru output alike.
"""

import io
import logging
import unittest
from unittest.mock import AsyncMock

from loguru import logger as loguru_logger
from pipecat.frames.frames import (
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    TextFrame,
    TranscriptionFrame,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor

from voice_bot.bot import NonSpeechFilter, SayFilterProcessor, _InterruptedTextTracker
from voice_bot.pipecat_logging import configure_pipecat_logging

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
        # One of its ERROR lines prints a whole frame (frame_processor._check_started).
        FrameProcessor()._check_started(TextFrame(text=reply))
        FrameProcessor()._check_started(TranscriptionFrame(text=transcript, user_id="u", timestamp="t"))
        # A diagnostic with no content still gets through whole.
        loguru_logger.info("Switching TTS voice to: [voice-1]")
        with self.assertLogs("voice_bot.bot", level=logging.DEBUG) as bot_logs:
            logging.getLogger("voice_bot.bot").debug("client reported interruption (29 chars)")

        output = captured.getvalue()
        for word in ("zebra", "hunter2", "vault", "4471"):
            self.assertNotIn(word, output)
        self.assertIn("Trying to process TextFrame", output)
        self.assertIn("text: [withheld]", output)
        self.assertIn("Switching TTS voice to: [voice-1]", output)
        self.assertNotIn("DEBUG", output)
        # The bot's own diagnostics are untouched.
        self.assertIn("client reported interruption (29 chars)", "\n".join(bot_logs.output))


if __name__ == "__main__":
    unittest.main()
