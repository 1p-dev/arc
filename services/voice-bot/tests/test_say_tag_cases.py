"""The say filter reads the single-bracket tag spelling as well as the double.

Haiku 5.5 wrote `[e:say]` on a live call and the whole reply went unspoken,
because only `[[e:say]]` opened a block. The same table runs through the chat
UI's parseSayBlocks and the telephony filter (runtime/src/voice/telephony/
spoken-stream.ui-parity.test.ts), so the three readers cannot drift.
"""

import json
import logging
import unittest
from pathlib import Path
from unittest.mock import AsyncMock

from pipecat.frames.frames import (
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    TextFrame,
)
from pipecat.processors.frame_processor import FrameDirection

from voice_bot.bot import SayFilterProcessor

CASES = json.loads((Path(__file__).parent / "say_tag_cases.json").read_text(encoding="utf-8"))["cases"]


def feed(chunks: list[str]) -> tuple[str, bool]:
    """Stream the chunks through a filter; return (spoken text, whether a block opened)."""
    say_filter = SayFilterProcessor()
    spoken = "".join(say_filter._consume(chunk) for chunk in chunks)
    return spoken, say_filter._saw_say


class SayTagCasesTest(unittest.TestCase):
    def test_every_case(self) -> None:
        for case in CASES:
            with self.subTest(case["name"]):
                self.assertEqual(feed(case["chunks"]), (case["spoken"], case["sawSay"]))

    def test_every_case_at_every_split(self) -> None:
        for case in CASES:
            joined = "".join(case["chunks"])
            for cut in range(len(joined) + 1):
                with self.subTest(case["name"], cut=cut):
                    self.assertEqual(feed([joined[:cut], joined[cut:]]), (case["spoken"], case["sawSay"]))

    def test_every_case_one_character_at_a_time(self) -> None:
        for case in CASES:
            with self.subTest(case["name"]):
                self.assertEqual(feed(list("".join(case["chunks"]))), (case["spoken"], case["sawSay"]))


class SilentReplyLogTest(unittest.IsolatedAsyncioTestCase):
    async def _reply(self, text: str) -> list[str]:
        say_filter = SayFilterProcessor()
        say_filter.push_frame = AsyncMock()
        with self.assertLogs("voice_bot.bot", level=logging.INFO) as logs:
            logging.getLogger("voice_bot.bot").info("probe")
            await say_filter.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            await say_filter.process_frame(TextFrame(text=text), FrameDirection.DOWNSTREAM)
            await say_filter.process_frame(LLMFullResponseEndFrame(), FrameDirection.DOWNSTREAM)
        return logs.output

    async def test_a_reply_without_a_say_block_logs_its_length_and_never_its_text(self) -> None:
        output = "\n".join(await self._reply("The secret plan is on screen."))
        self.assertIn("reply of 29 chars had no say block", output)
        self.assertNotIn("secret", output)

    async def test_a_reply_with_a_say_block_logs_no_such_line(self) -> None:
        output = "\n".join(await self._reply("[e:say]Hello.[/e:say]"))
        self.assertNotIn("no say block", output)


if __name__ == "__main__":
    unittest.main()
