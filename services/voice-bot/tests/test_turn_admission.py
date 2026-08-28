import asyncio
import unittest

from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    InterimTranscriptionFrame,
    OutputAudioRawFrame,
    TTSAudioRawFrame,
    TranscriptionFrame,
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
)
from pipecat.processors.frame_processor import FrameDirection

from voice_bot.turn_admission import (
    AssistantAudioActivityProcessor,
    AssistantTurnActivity,
    TranscriptAdmissionProcessor,
)


def final(text: str) -> TranscriptionFrame:
    return TranscriptionFrame(text=text, user_id="caller", timestamp="now")


def interim(text: str) -> InterimTranscriptionFrame:
    return InterimTranscriptionFrame(text=text, user_id="caller", timestamp="now")


class RecordingAdmissionProcessor(TranscriptAdmissionProcessor):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.pushed = []

    async def push_frame(self, frame, direction=FrameDirection.DOWNSTREAM):
        self.pushed.append((frame, direction))


class RecordingAudioActivityProcessor(AssistantAudioActivityProcessor):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.pushed = []

    async def push_frame(self, frame, direction=FrameDirection.DOWNSTREAM):
        self.pushed.append((frame, direction))


class TranscriptAdmissionProcessorTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.activity = AssistantTurnActivity()
        self.decisions = []
        self.processor = RecordingAdmissionProcessor(
            self.activity,
            hold_seconds=0.02,
            on_decision=lambda decision: self.decisions.append(decision),
        )

    async def asyncTearDown(self):
        await self.processor.cleanup()

    async def _send(self, frame, direction=FrameDirection.DOWNSTREAM):
        await self.processor.process_frame(frame, direction)

    async def _assistant_active(self):
        await self._send(UserStoppedSpeakingFrame(), FrameDirection.UPSTREAM)
        self.processor.pushed.clear()

    async def test_idle_single_word_passes(self):
        frame = final("Yes")

        await self._send(frame)

        self.assertEqual(self.processor.pushed, [(frame, FrameDirection.DOWNSTREAM)])
        self.assertEqual(self.decisions[-1].action, "accept")
        self.assertEqual(self.decisions[-1].reason, "assistant_idle")

    async def test_transcript_without_lexical_content_is_dropped(self):
        await self._send(final("..."))

        self.assertEqual(self.processor.pushed, [])
        self.assertEqual(self.decisions[-1].reason, "no_lexical_content")

    async def test_single_word_interim_is_hidden_while_assistant_active(self):
        await self._assistant_active()

        await self._send(interim("okay"))
        await asyncio.sleep(0.06)

        self.assertEqual(self.processor.pushed, [])
        self.assertEqual(self.decisions[-1].action, "drop")
        self.assertEqual(self.decisions[-1].reason, "single_word_timeout")
        self.assertFalse(self.decisions[-1].final)

    async def test_single_word_final_is_dropped_after_quarantine(self):
        await self._assistant_active()

        await self._send(final("yes"))
        await asyncio.sleep(0.06)

        self.assertEqual(self.processor.pushed, [])
        self.assertEqual(self.decisions[-1].action, "drop")
        self.assertTrue(self.decisions[-1].final)

    async def test_urgent_single_word_interrupts_immediately(self):
        await self._assistant_active()
        frame = interim("stop")

        await self._send(frame)

        self.assertEqual(self.processor.pushed, [(frame, FrameDirection.DOWNSTREAM)])
        self.assertEqual(self.decisions[-1].reason, "urgent_command")

    async def test_multiword_interruption_passes_immediately(self):
        await self._assistant_active()
        frame = interim("wait please")

        await self._send(frame)

        self.assertEqual(self.processor.pushed, [(frame, FrameDirection.DOWNSTREAM)])
        self.assertEqual(self.decisions[-1].reason, "multiword_speech")

    async def test_no_space_language_is_not_mistaken_for_one_word(self):
        await self._assistant_active()
        frame = interim("请稍等")

        await self._send(frame)

        self.assertEqual(self.processor.pushed, [(frame, FrameDirection.DOWNSTREAM)])
        self.assertEqual(self.decisions[-1].reason, "multiword_speech")

    async def test_short_no_space_acknowledgement_is_still_quarantined(self):
        await self._assistant_active()

        await self._send(interim("好的"))
        await asyncio.sleep(0.06)

        self.assertEqual(self.processor.pushed, [])
        self.assertEqual(self.decisions[-1].action, "drop")

    async def test_follow_on_word_promotes_held_final_once(self):
        await self._assistant_active()
        first = final("actually")
        second = interim("please")

        await self._send(first)
        await self._send(second)

        self.assertEqual(
            self.processor.pushed,
            [
                (first, FrameDirection.DOWNSTREAM),
                (second, FrameDirection.DOWNSTREAM),
            ],
        )
        self.assertEqual(self.decisions[-1].action, "promote")
        await asyncio.sleep(0.06)
        self.assertEqual(len(self.processor.pushed), 2)

    async def test_repeated_interim_does_not_promote_echo(self):
        await self._assistant_active()

        await self._send(interim("okay"))
        await self._send(interim("okay"))
        await asyncio.sleep(0.06)

        self.assertEqual(self.processor.pushed, [])
        self.assertEqual(self.decisions[-1].action, "drop")

    async def test_revised_interim_hypothesis_does_not_look_like_two_words(self):
        await self._assistant_active()

        await self._send(interim("ye"))
        await self._send(final("yes"))
        await asyncio.sleep(0.06)

        self.assertEqual(self.processor.pushed, [])
        self.assertEqual(self.decisions[-1].action, "drop")

    async def test_delayed_bot_stop_does_not_expire_a_new_candidate(self):
        await self._assistant_active()
        await self._send(interim("okay"))

        await self._send(BotStoppedSpeakingFrame(), FrameDirection.UPSTREAM)

        self.assertEqual(self.decisions[-1].action, "hold")
        self.assertTrue(self.activity.assistant_active)
        await asyncio.sleep(0.06)
        self.assertEqual(self.decisions[-1].reason, "single_word_timeout")

    async def test_user_turn_and_bot_frames_drive_activity(self):
        await self._send(UserStoppedSpeakingFrame(), FrameDirection.UPSTREAM)
        self.assertTrue(self.activity.assistant_active)

        await self._send(BotStartedSpeakingFrame(), FrameDirection.UPSTREAM)
        self.assertTrue(self.activity.assistant_active)
        self.assertTrue(self.activity.bot_speaking)

        await self._send(UserStartedSpeakingFrame(), FrameDirection.UPSTREAM)
        self.assertFalse(self.activity.assistant_active)
        self.assertTrue(self.activity.user_turn_active)

        await self._send(UserStoppedSpeakingFrame(), FrameDirection.UPSTREAM)
        self.assertTrue(self.activity.assistant_active)
        self.assertFalse(self.activity.user_turn_active)

        # A delayed stop from the interrupted response must not end the new
        # response's silent thinking interval.
        await self._send(BotStoppedSpeakingFrame(), FrameDirection.UPSTREAM)
        self.assertTrue(self.activity.assistant_active)

        # A send beep or hold sound is not the assistant response, so its stop
        # must not reopen transcript admission while the response is pending.
        await self._send(BotStartedSpeakingFrame(), FrameDirection.UPSTREAM)
        await self._send(BotStoppedSpeakingFrame(), FrameDirection.UPSTREAM)
        self.assertTrue(self.activity.assistant_active)

        self.activity.spoken_response_started()
        await self._send(BotStartedSpeakingFrame(), FrameDirection.UPSTREAM)
        await self._send(BotStoppedSpeakingFrame(), FrameDirection.UPSTREAM)
        self.assertFalse(self.activity.assistant_active)
        self.assertFalse(self.activity.bot_speaking)

    async def test_only_tts_audio_marks_the_real_response_as_started(self):
        self.activity.user_stopped()
        processor = RecordingAudioActivityProcessor(self.activity)
        beep = OutputAudioRawFrame(b"beep", 24_000, 1)
        speech = TTSAudioRawFrame(b"speech", 24_000, 1)

        await processor.process_frame(beep, FrameDirection.DOWNSTREAM)
        self.assertFalse(self.activity.response_speech_started)

        await processor.process_frame(speech, FrameDirection.DOWNSTREAM)
        self.assertTrue(self.activity.response_speech_started)


if __name__ == "__main__":
    unittest.main()
