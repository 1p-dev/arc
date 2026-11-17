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

        async def tunnel(_session, action, _payload):
            self.assertEqual(action, "start")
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
                (TTSTextFrame("Listening, go ahead!", text_type="sentence"), down),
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
                (TTSTextFrame("Paris is ", text_type="sentence"), down),
                (TTSTextFrame("the capital.", text_type="sentence"), down),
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
                (TTSTextFrame("Well, it depends", text_type="sentence"), FrameDirection.DOWNSTREAM),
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
        await self.reply.process_frame(TTSTextFrame(text, text_type="sentence"), down)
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


class RepeatedTranscriptionTests(unittest.IsolatedAsyncioTestCase):
    """An item's transcription that finishes twice is one line (Wanda's call on mai, 2026-11-16).

    xAI's realtime API sent a second `completed` for an item already
    transcribed, and the repeat went on the end as a new line, after the reply.
    """

    asyncSetUp = ConversationOrderTests.asyncSetUp
    up = ConversationOrderTests.up
    reply_with = ConversationOrderTests.reply_with

    async def test_a_repeat_after_the_line_was_sent_is_dropped(self):
        await self.up(UserStartedSpeakingFrame())
        self.service.item_created(caller_item("item_q1"))
        await self.up(transcribed("Okay so, um, I'm just checking how this works.", "item_q1"))
        await self.reply_with("item_a1", "Go ahead.")
        await asyncio.sleep(0.01)
        await self.up(transcribed("Okay so, um, I'm just checking how this works.", "item_q1"))
        await self.recorder.close()
        self.assertEqual(
            self.sent,
            [
                ("user", "Okay so, um, I'm just checking how this works."),
                ("assistant", "Go ahead."),
            ],
        )

    async def test_an_item_transcribed_again_with_more_keeps_the_whole_line(self):
        # Pip's call on mai (2026-11-17): xAI finished the item at "Can you speak with", then with the whole question.
        await self.up(UserStartedSpeakingFrame())
        self.service.item_created(caller_item("item_q1"))
        await self.up(transcribed("Can you speak with", "item_q1"))
        await self.up(transcribed("Can you ask Pip which accounts are connected here?", "item_q1"))
        await self.reply_with("item_a1", "Let me ask Pip.")
        await self.recorder.close()
        self.assertEqual(
            self.sent,
            [("user", "Can you ask Pip which accounts are connected here?"), ("assistant", "Let me ask Pip.")],
        )

    async def test_a_request_to_the_agent_sends_the_callers_line_without_waiting_for_it_to_settle(self):
        # Pip's call on mai (2026-11-17): held to settle, the line was not in the chat when ask_agent ran.
        await self.up(UserStartedSpeakingFrame())
        self.service.item_created(caller_item("item_q1"))
        await self.up(transcribed("Please ask Pip to answer in French.", "item_q1"))
        await self.recorder.flush_callers(timeout=1.0)
        self.assertEqual(self.sent, [("user", "Please ask Pip to answer in French.")])
        await self.recorder.close()

    async def test_a_repeat_while_the_line_waits_replaces_its_text(self):
        await self.up(UserStartedSpeakingFrame())
        self.service.item_created(reply_item("item_a0"))
        self.service.item_created(caller_item("item_q1"))
        # The reply ahead of it is still open, so the caller's line waits.
        await self.up(transcribed("Write a test email", "item_q1"))
        await self.up(transcribed("Write a test email and then send it.", "item_q1"))
        down = FrameDirection.DOWNSTREAM
        await self.reply.process_frame(LLMFullResponseStartFrame(), down)
        await self.reply.process_frame(TTSTextFrame("Sure.", text_type="sentence"), down)
        await self.reply.process_frame(LLMFullResponseEndFrame(), down)
        await self.recorder.close()
        self.assertEqual(self.sent, [("assistant", "Sure."), ("user", "Write a test email and then send it.")])


class ChatContextReplayTests(unittest.IsolatedAsyncioTestCase):
    """A call started in a chat with turns is given its recent part as the conversation's first items (2026-11-16)."""

    def service(self, context):
        from voice_bot.providers import build_realtime_service

        with patch.dict(os.environ, {}, clear=True):
            config = load_config()
        session = SessionDescriptor(
            agent_id="main",
            session_key="agent:main:chat:c1",
            llm_provider="openai-compatible",
            stt_provider="openai",
            stt_model="gpt-transcribe",
            stt_language="en",
            stt_api_key="sk-test",  # pragma: allowlist secret
            tts_provider="openai",
            tts_model="gpt-4o-mini-tts",
            tts_api_key="sk-test",  # pragma: allowlist secret
            realtime_mode=True,
            realtime_context=context,
        )
        service = build_realtime_service(session, config)
        service.send_client_event = AsyncMock()
        return service

    def sent_items(self, service):
        return [call.args[0].item for call in service.send_client_event.await_args_list if call.args[0].type == "conversation.item.create"]

    async def test_the_chat_is_replayed_once_per_connection_after_its_session_is_set(self):
        from voice_bot.models import realtime_context_from_payload

        context = realtime_context_from_payload(
            {
                "messages": [
                    {"role": "user", "text": "Book the dentist for Tuesday."},
                    {"role": "assistant", "text": "Booked for Tuesday at 10."},
                ],
                "summary": "Earlier, a trip to Malta.",
            }
        )
        service = self.service(context)

        await service._handle_evt_session_updated(SimpleNamespace())
        items = self.sent_items(service)
        self.assertEqual([(item.role, item.content[0].type) for item in items], [
            ("system", "input_text"),
            ("user", "input_text"),
            ("assistant", "output_text"),
        ])
        self.assertIn("Earlier, a trip to Malta.", items[0].content[0].text)
        self.assertEqual(items[2].content[0].text, "Booked for Tuesday at 10.")
        # Added by hand: Pipecat does not take the assistant item for a reply's start, and the transcript skips them.
        for item in items:
            self.assertIn(item.id, service.context_item_ids)
            self.assertTrue(service._messages_added_manually.get(item.id))
        # Nothing asks for a response.
        self.assertFalse(any(call.args[0].type == "response.create" for call in service.send_client_event.await_args_list))

        # Not again on the same connection; again on a new one.
        await service._handle_evt_session_updated(SimpleNamespace())
        self.assertEqual(len(self.sent_items(service)), 3)
        await service._handle_evt_session_created(SimpleNamespace())
        await service._handle_evt_session_updated(SimpleNamespace())
        self.assertEqual(len(self.sent_items(service)), 6)

    async def test_a_new_chat_is_given_nothing(self):
        service = self.service(None)
        await service._handle_evt_session_updated(SimpleNamespace())
        self.assertEqual(self.sent_items(service), [])

    async def test_the_transcript_does_not_save_the_replayed_items_again(self):
        sent = []

        async def send(role, text, seq, at):
            sent.append((role, text))

        recorder = RealtimeTranscriptRecorder(send, caller_hold=0.05, now_ms=lambda: 0)
        service = FakeRealtimeService()
        service.context_item_ids = {"replayed"}
        follow_realtime_conversation(service, recorder)
        replayed = ConversationItem(
            id="replayed", type="message", role="assistant", content=[ItemContent(type="output_text", text="Old answer.")]
        )
        live = ConversationItem(id="live", type="message", role="assistant", content=[])
        service.item_created(replayed)
        service.item_created(live)
        self.assertEqual([line.item_id for line in recorder._lines], ["live"])


if __name__ == "__main__":
    unittest.main()
