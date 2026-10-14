"""Fast voice (#821): the gateway decides a call runs on OpenAI Realtime, and
the call's words are written into its chat.

The browser used to ask for Realtime and the voice-bot dropped the request
when it rebuilt the call from the gateway's session, so the path never ran.
Now the gateway sends the mode with the session it prepared; these tests pin
that the voice-bot keeps it, uses the gateway's instructions, and hands each
finished line of the call back to the gateway.
"""

import asyncio
import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from pipecat.frames.frames import (
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    TranscriptionFrame,
    TTSTextFrame,
    UserStartedSpeakingFrame,
)
from pipecat.processors.frame_processor import FrameDirection
from pipecat.services.openai.realtime.events import ConversationItem, ItemContent

from voice_bot.config import load_config
from voice_bot.control import player_one as control
from voice_bot.control.player_one import PlayerOneControlError
from voice_bot.models import SessionDescriptor
from voice_bot.providers import realtime_instructions
from voice_bot.realtime_transcript import (
    RealtimeCallerTranscriptTap,
    RealtimeReplyTranscriptTap,
    RealtimeTranscriptRecorder,
    follow_realtime_conversation,
)


def app_config():
    with patch.dict(os.environ, {}, clear=True):
        return load_config()


GATEWAY_SESSION = {
    "agentId": "ada",
    "sessionKey": "agent:ada:voice:call-1",
    "callId": "call-1",
    "instanceId": "attempt-1",
    "sttProvider": "openai",
    "sttModel": "gpt-4o-mini-transcribe",
    "sttLanguage": "en",
    "ttsProvider": "openai",
    "ttsModel": "gpt-4o-mini-tts",
    "ttsVoiceId": "marin",
    "realtimeMode": True,
    "realtimeModel": "gpt-realtime",
    "realtimeVoice": "marin",
    "realtimeInstructions": "You are Ada. The operator prefers short answers.",
}


class GatewayDecidesTheModeTests(unittest.IsolatedAsyncioTestCase):
    async def test_a_prepared_call_keeps_the_mode_the_gateway_sent(self):
        # The browser's own body carries no realtime fields any more.
        browser = SessionDescriptor.from_payload(
            {k: v for k, v in GATEWAY_SESSION.items() if not k.startswith("realtime")} | {"gatewayId": "gw"},
            app_config(),
        )
        self.assertFalse(browser.realtime_mode)

        async def tunnel(_session, action, _payload, *, in_progress=True):
            self.assertEqual(action, "start")
            # A start goes to the tunnel under the id itself, never a call's alias.
            self.assertFalse(in_progress)
            return {"session": GATEWAY_SESSION, "runtime": {"sttApiKey": "k", "ttsApiKey": "k"}}  # pragma: allowlist secret

        with patch.object(control, "_tunnel_request", tunnel):
            session = await control.start_voice_session(browser, app_config())

        self.assertTrue(session.realtime_mode)
        self.assertEqual(session.realtime_model, "gpt-realtime")
        self.assertEqual(session.realtime_voice, "marin")
        self.assertEqual(session.realtime_instructions, "You are Ada. The operator prefers short answers.")
        # Never echoed to a browser: it carries the operator's notes.
        self.assertNotIn("realtime_instructions", session.public_dict())

    def test_an_all_openai_session_with_the_switch_off_stays_on_the_chained_path(self):
        # A Realtime model on the session says the call could run speech to
        # speech; only realtimeMode, from the agent's switch, makes it.
        available = {k: v for k, v in GATEWAY_SESSION.items() if k not in ("realtimeMode", "realtimeInstructions")}
        session = SessionDescriptor.from_payload(available, app_config())
        self.assertEqual(session.realtime_model, "gpt-realtime")
        self.assertFalse(session.realtime_mode)

    def test_the_session_is_told_the_agents_instructions_then_how_to_speak(self):
        session = SessionDescriptor.from_payload(GATEWAY_SESSION, app_config())
        text = realtime_instructions(session, "English")
        self.assertTrue(text.startswith("You are Ada. The operator prefers short answers."))
        self.assertIn("Always respond in English", text)

        plain = SessionDescriptor.from_payload(
            {k: v for k, v in GATEWAY_SESSION.items() if k != "realtimeInstructions"}, app_config()
        )
        self.assertTrue(realtime_instructions(plain, "English").startswith("You are a fast, friendly voice assistant."))


class TranscriptTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.sent: list[tuple[str, str, int]] = []
        self.times: list[int] = []

        async def send(role, text, seq, at):
            self.sent.append((role, text, seq))
            self.times.append(at)

        self.recorder = RealtimeTranscriptRecorder(send)

    async def feed(self, tap, frames):
        tap.push_frame = AsyncMock()
        # An interruption also runs the base processor's own handling, which
        # needs a running pipeline; the tap only has to see the frame.
        tap._start_interruption = AsyncMock()
        for frame, direction in frames:
            await tap.process_frame(frame, direction)
        # Every frame passes through untouched.
        passed = [call.args[0] for call in tap.push_frame.await_args_list]
        for frame, _direction in frames:
            self.assertIn(frame, passed)

    async def test_records_the_callers_words_and_each_spoken_reply_in_order(self):
        down, up = FrameDirection.DOWNSTREAM, FrameDirection.UPSTREAM
        await self.feed(
            RealtimeReplyTranscriptTap(self.recorder),
            [
                # The call's own cue: not a reply.
                (TTSTextFrame("Listening, go ahead!", aggregated_by="sentence"), down),
            ],
        )
        await self.feed(
            RealtimeCallerTranscriptTap(self.recorder),
            [
                (TranscriptionFrame("What is the capital of France?", "", "2026-09-24T00:00:00Z"), up),
                # Downstream transcription frames are not the Realtime service's.
                (TranscriptionFrame("ignored", "", "2026-09-24T00:00:00Z"), down),
            ],
        )
        await self.feed(
            RealtimeReplyTranscriptTap(self.recorder),
            [
                (LLMFullResponseStartFrame(), down),
                (TTSTextFrame("Paris is ", aggregated_by="sentence"), down),
                (TTSTextFrame("the capital.", aggregated_by="sentence"), down),
                (LLMFullResponseEndFrame(), down),
            ],
        )
        await self.recorder.close()
        self.assertEqual(
            self.sent,
            [("user", "What is the capital of France?", 0), ("assistant", "Paris is the capital.", 1)],
        )

    async def test_keeps_what_was_said_before_an_interruption(self):
        await self.feed(
            RealtimeReplyTranscriptTap(self.recorder),
            [
                (LLMFullResponseStartFrame(), FrameDirection.DOWNSTREAM),
                (TTSTextFrame("Well, it depends", aggregated_by="sentence"), FrameDirection.DOWNSTREAM),
                (InterruptionFrame(), FrameDirection.DOWNSTREAM),
                (LLMFullResponseEndFrame(), FrameDirection.DOWNSTREAM),
            ],
        )
        await self.recorder.close()
        self.assertEqual(self.sent, [("assistant", "Well, it depends", 0)])

    async def test_stops_asking_a_runtime_that_cannot_record_lines(self):
        calls = []

        async def refuse(role, text, seq, at):
            calls.append(seq)
            raise PlayerOneControlError("unknown control action: transcript", 400)

        recorder = RealtimeTranscriptRecorder(refuse)
        recorder.caller_line("hello")
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        recorder.reply_line("hi")
        await recorder.close()
        self.assertEqual(calls, [0])

    async def test_a_failed_line_does_not_stop_the_next(self):
        calls = []

        async def flaky(role, text, seq, at):
            calls.append(seq)
            if seq == 0:
                raise PlayerOneControlError("tunnel busy", 500)

        recorder = RealtimeTranscriptRecorder(flaky)
        recorder.caller_line("one")
        recorder.reply_line("two")
        await recorder.close()
        self.assertEqual(calls, [0, 1])


def caller_item(item_id):
    return ConversationItem(id=item_id, type="message", role="user", content=[ItemContent(type="input_audio")])


def reply_item(item_id):
    return ConversationItem(id=item_id, type="message", role="assistant", content=[])


def transcribed(text, item_id):
    """A caller transcription frame as the Realtime service pushes it: the event is its result."""
    return TranscriptionFrame(text, "", "2026-09-24T00:00:00Z", result=SimpleNamespace(item_id=item_id))


class FakeRealtimeService:
    """Stands in for the Realtime service's event registry."""

    def __init__(self):
        self.handlers = {}

    def event_handler(self, name):
        def register(handler):
            self.handlers[name] = handler
            return handler

        return register

    def item_created(self, item):
        self.handlers["on_conversation_item_created"](self, item.id, item)


class ConversationOrderTests(unittest.IsolatedAsyncioTestCase):
    """The lines go in the order they were spoken, not the order their text finished.

    A fast-voice call on mai saved an answer before its question, then glued
    that question to the caller's next line (2026-09-24): OpenAI transcribes
    the caller alongside the response, so the question's transcription landed
    after the answer's text.
    """

    async def asyncSetUp(self):
        self.sent: list[tuple[str, str]] = []
        self.times: list[int] = []
        self.clock_ms = 1_790_277_470_000

        async def send(role, text, seq, at):
            self.sent.append((role, text))
            self.times.append(at)

        self.recorder = RealtimeTranscriptRecorder(send, caller_hold=0.05, now_ms=lambda: self.clock_ms)
        self.service = FakeRealtimeService()
        follow_realtime_conversation(self.service, self.recorder)
        self.caller = RealtimeCallerTranscriptTap(self.recorder)
        self.reply = RealtimeReplyTranscriptTap(self.recorder)
        for tap in (self.caller, self.reply):
            tap.push_frame = AsyncMock()
            tap._start_interruption = AsyncMock()

    async def up(self, frame):
        await self.caller.process_frame(frame, FrameDirection.UPSTREAM)

    async def reply_with(self, item_id, text):
        self.service.item_created(reply_item(item_id))
        down = FrameDirection.DOWNSTREAM
        await self.reply.process_frame(LLMFullResponseStartFrame(), down)
        await self.reply.process_frame(TTSTextFrame(text, aggregated_by="sentence"), down)
        await self.reply.process_frame(LLMFullResponseEndFrame(), down)

    async def test_a_question_transcribed_after_its_answer_is_saved_before_it(self):
        await self.up(UserStartedSpeakingFrame())
        self.service.item_created(caller_item("item_q1"))
        self.clock_ms += 2_000
        # The answer's text is finished before the question's transcription.
        await self.reply_with("item_a1", "I know your name is Frank.")
        await asyncio.sleep(0)
        await self.up(transcribed("What do you know about me?", "item_q1"))
        self.clock_ms += 13_000
        await self.up(UserStartedSpeakingFrame())
        self.service.item_created(caller_item("item_q2"))
        await self.up(transcribed("Okay, um, what else can you see from here?", "item_q2"))
        await self.reply_with("item_a2", "Only what you tell me.")
        await self.recorder.close()
        self.assertEqual(
            self.sent,
            [
                ("user", "What do you know about me?"),
                ("assistant", "I know your name is Frank."),
                ("user", "Okay, um, what else can you see from here?"),
                ("assistant", "Only what you tell me."),
            ],
        )
        # Each line is dated from when it began: the caller's from when they
        # started speaking, the reply's from when the voice model started it.
        self.assertEqual(
            self.times,
            [1_790_277_470_000, 1_790_277_472_000, 1_790_277_485_000, 1_790_277_485_000],
        )

    async def test_two_utterances_before_one_reply_stay_two_lines_in_the_order_spoken(self):
        self.service.item_created(caller_item("item_1"))
        self.service.item_created(caller_item("item_2"))
        await self.up(transcribed("And one more thing.", "item_2"))
        await self.up(transcribed("Hold on.", "item_1"))
        await self.reply_with("item_a", "Go ahead.")
        await self.recorder.close()
        self.assertEqual(
            self.sent,
            [("user", "Hold on."), ("user", "And one more thing."), ("assistant", "Go ahead.")],
        )

    async def test_a_transcription_that_never_comes_does_not_hold_the_call_back(self):
        self.service.item_created(caller_item("item_lost"))
        await self.reply_with("item_a", "Sorry, could you say that again?")
        await asyncio.sleep(0.2)
        self.assertEqual(self.sent, [("assistant", "Sorry, could you say that again?")])
        await self.recorder.close()

    async def test_text_items_the_pipeline_adds_hold_no_place(self):
        typed = ConversationItem(id="item_ctx", type="message", role="user", content=[ItemContent(type="input_text", text="context")])
        self.service.item_created(typed)
        await self.reply_with("item_a", "Hello.")
        await asyncio.sleep(0)
        self.assertEqual(self.sent, [("assistant", "Hello.")])
        await self.recorder.close()

    async def test_the_gateway_is_told_when_each_line_began(self):
        session = SessionDescriptor.from_payload(GATEWAY_SESSION | {"gatewayId": "gw"}, app_config())
        with patch.object(control, "_tunnel_request", new=AsyncMock(return_value={"ok": True})) as request:
            await control.record_voice_transcript(session, role="user", text="Hello", seq=0, at=1_790_277_470_000)
        action, payload = request.await_args.args[1], request.await_args.args[2]
        self.assertEqual(action, "transcript")
        self.assertEqual(payload["at"], 1_790_277_470_000)
        self.assertEqual(payload["seq"], 0)


if __name__ == "__main__":
    unittest.main()
