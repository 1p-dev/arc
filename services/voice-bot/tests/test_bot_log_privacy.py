"""bot.py never writes a reply or a transcript to its log.

A log line may carry lengths, counts and reasons; the words of a caller or of
the agent are message content and stay out of it, at every level.
"""

import logging
import unittest
from unittest.mock import AsyncMock

from pipecat.frames.frames import (
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    TextFrame,
    TranscriptionFrame,
)
from pipecat.processors.frame_processor import FrameDirection

from voice_bot.bot import NonSpeechFilter, SayFilterProcessor, _InterruptedTextTracker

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


if __name__ == "__main__":
    unittest.main()
