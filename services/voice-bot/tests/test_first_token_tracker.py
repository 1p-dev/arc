"""The hold sound and the first token after a long wait.

On mai on 2026-11-13 a turn waited 75 s for its first text. The hold sound
started at 09:40:19.9, the bot spoke from 09:41:34.6, and the hold sound
stopped only at 09:42:21.3, when the response ended: it was stopped on the
first text only while the first-token gate was active, and the gate expires
after 30 s. These pin the rule: the hold sound stops the moment the reply's
first text arrives, however long the wait was, and a reply that took that
long still counts as an answer.
"""

import asyncio
import unittest
from unittest.mock import patch

from pipecat.frames.frames import (
    LLMContextFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    OutputAudioRawFrame,
    TextFrame,
    TTSSpeakFrame,
)
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.frame_processor import FrameDirection

import voice_bot.bot as bot_module


class RecordingTracker(bot_module.FirstTokenTrackerProcessor):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.pushed = []

    async def push_frame(self, frame, direction=FrameDirection.DOWNSTREAM):
        self.pushed.append(frame)

    def hold_chunks(self) -> int:
        return sum(1 for frame in self.pushed if isinstance(frame, OutputAudioRawFrame))


def make_tracker(buffer: bot_module._UserMessageBuffer) -> RecordingTracker:
    # A gate whose timeout has passed by the first token: any wait is longer.
    gate = bot_module._FirstTokenGate(max_gate_secs=0.0)
    context = LLMContext(messages=[{"role": "system", "content": "be brief"}])
    return RecordingTracker(gate, context, buffer, hold_pcm=b"\x00\x00" * 4800)


class HoldSoundAfterLongWaitTests(unittest.IsolatedAsyncioTestCase):
    async def test_hold_sound_stops_on_the_first_text_however_long_the_wait(self):
        tracker = make_tracker(bot_module._UserMessageBuffer())
        with patch.object(bot_module, "HOLD_SOUND_DELAY_SECS", 0.0):
            await tracker.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            # The loop is playing: it has pushed hold audio.
            for _ in range(50):
                await asyncio.sleep(0.01)
                if tracker.hold_chunks() > 0:
                    break
            self.assertGreater(tracker.hold_chunks(), 0)

            await tracker.process_frame(TextFrame(text="Here it is."), FrameDirection.DOWNSTREAM)
            await asyncio.sleep(0.05)
            played_by_first_text = tracker.hold_chunks()
            # Long enough for the loop to push more if it were still running.
            await asyncio.sleep(0.3)

        self.assertEqual(tracker.hold_chunks(), played_by_first_text)
        self.assertIsNone(tracker._hold_task)

    async def test_a_reply_after_a_long_wait_counts_as_an_answer(self):
        buffer = bot_module._UserMessageBuffer()
        # A turn that failed earlier left its words waiting to be sent again.
        buffer.on_new_message("are you there")
        buffer.on_failure()
        buffer.on_new_message("what about now")
        self.assertTrue(buffer.has_pending)
        tracker = make_tracker(buffer)
        tracker._consecutive_empty = 1

        with self.assertLogs("voice_bot.bot", level="INFO") as logs:
            await tracker.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            await tracker.process_frame(TextFrame(text="Yes."), FrameDirection.DOWNSTREAM)
            await tracker.process_frame(LLMFullResponseEndFrame(), FrameDirection.DOWNSTREAM)

        # The words were delivered with this turn: they are not sent again.
        self.assertFalse(buffer.has_pending)
        self.assertEqual(tracker._consecutive_empty, 0)
        self.assertTrue(any("first LLM token after" in line for line in logs.output))
        self.assertFalse(any("first-token gate timed out" in line for line in logs.output))


class EmptyReplyRetryTests(unittest.IsolatedAsyncioTestCase):
    async def test_an_empty_reply_is_asked_for_again_with_the_same_messages(self):
        # Pipecat 1.0 removed LLMMessagesFrame; the retry goes to the LLM as
        # its own context, upstream, as before.
        sent = [{"role": "system", "content": "be brief"}, {"role": "user", "content": "what time is it"}]
        context = LLMContext(messages=list(sent))
        tracker = bot_module.FirstTokenTrackerProcessor(
            bot_module._FirstTokenGate(), context, bot_module._UserMessageBuffer()
        )
        pushed = []

        async def record(frame, direction=FrameDirection.DOWNSTREAM):
            pushed.append((frame, direction))

        with patch.object(tracker, "push_frame", record):
            await tracker.process_frame(LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM)
            await tracker.process_frame(LLMFullResponseEndFrame(), FrameDirection.DOWNSTREAM)

        retry, direction = pushed[-1]
        self.assertIsInstance(retry, LLMContextFrame)
        self.assertEqual(direction, FrameDirection.UPSTREAM)
        self.assertEqual(retry.context.get_messages(), sent)
        # The shared context was reset for the next turn; the retry has its own.
        self.assertIsNot(retry.context, context)
        self.assertTrue(any(isinstance(frame, TTSSpeakFrame) for frame, _ in pushed))


if __name__ == "__main__":
    unittest.main()
