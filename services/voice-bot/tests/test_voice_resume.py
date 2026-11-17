"""A call that reconnects while the agent was speaking asks for the rest of the
reply itself and speaks it (Frank, 2026-11-16: "the agent should say the rest
out loud"). The runtime runs that request on its own typed entry, never as the
caller's words (runtime/src/voice/voice-resume.ts)."""

import os
import unittest
from unittest.mock import AsyncMock, Mock, patch
from urllib.parse import unquote

from pipecat.frames.frames import InputTransportMessageFrame, LLMMessagesAppendFrame, TTSSpeakFrame
from pipecat.processors.frame_processor import FrameDirection
from pipecat.services.openai.llm import OpenAILLMService

from voice_bot.bot import (
    MessageBufferProcessor,
    NonSpeechFilter,
    _FirstTokenGate,
    _InterruptedTextTracker,
    _UserMessageBuffer,
    _queue_startup_greeting,
)
from voice_bot.chat.player_one import RESUME_PLACEHOLDER, TunnelLLMService, resume_headers
from voice_bot.config import load_config
from voice_bot.models import SessionDescriptor
from voice_bot.wire import CAPABILITY_VOICE_RESUME, TUNNEL_CAPABILITIES, VOICE_RESUME_HEADER, VOICE_RESUME_HEARD_HEADER


def resume_reply(text: str) -> InputTransportMessageFrame:
    return InputTransportMessageFrame(
        message={"label": "rtvi-ai", "type": "client-message", "data": {"t": "resume-reply", "d": {"text": text}}}
    )


class ResumeRequestHeadersTests(unittest.TestCase):
    def test_a_request_whose_last_user_message_is_the_placeholder_is_a_resume(self):
        messages = [
            {"role": "system", "content": "You are Ada."},
            {"role": "user", "content": "What is on my calendar?"},
            {"role": "user", "content": RESUME_PLACEHOLDER},
        ]
        headers = resume_headers(messages, "the 3pm slot is")
        self.assertEqual(headers[VOICE_RESUME_HEADER], "1")
        self.assertEqual(unquote(headers[VOICE_RESUME_HEARD_HEADER]), "the 3pm slot is")
        # Parts in a list are read the same way.
        parts = [{"role": "user", "content": [{"type": "text", "text": RESUME_PLACEHOLDER}]}]
        self.assertEqual(resume_headers(parts, None), {VOICE_RESUME_HEADER: "1"})

    def test_an_ordinary_turn_carries_no_resume_headers(self):
        self.assertEqual(resume_headers([{"role": "user", "content": "Hello"}], "heard"), {})
        self.assertEqual(resume_headers([], "heard"), {})
        self.assertEqual(resume_headers(None, None), {})

    def test_what_was_heard_is_cut_to_its_end(self):
        headers = resume_headers([{"role": "user", "content": RESUME_PLACEHOLDER}], "a" * 700 + " end")
        self.assertTrue(unquote(headers[VOICE_RESUME_HEARD_HEADER]).endswith(" end"))
        self.assertEqual(len(unquote(headers[VOICE_RESUME_HEARD_HEADER])), 600)

    def test_the_service_adds_them_to_its_request(self):
        service = TunnelLLMService.__new__(TunnelLLMService)
        service._resume_heard = "the 3pm slot is"
        base = {"messages": [{"role": "user", "content": RESUME_PLACEHOLDER}], "extra_headers": {"x-other": "y"}}
        with patch.object(OpenAILLMService, "build_chat_completion_params", return_value=dict(base)):
            params = TunnelLLMService.build_chat_completion_params(service, None)
        self.assertEqual(params["extra_headers"]["x-other"], "y")
        self.assertEqual(params["extra_headers"][VOICE_RESUME_HEADER], "1")
        ordinary = {"messages": [{"role": "user", "content": "Hello"}]}
        with patch.object(OpenAILLMService, "build_chat_completion_params", return_value=dict(ordinary)):
            params = TunnelLLMService.build_chat_completion_params(service, None)
        self.assertNotIn("extra_headers", params)


class ResumeReplyTests(unittest.IsolatedAsyncioTestCase):
    async def test_a_marked_call_runs_one_turn_on_the_placeholder_and_keeps_the_heard_words(self):
        tracker = _InterruptedTextTracker()
        tracker.set("the 3pm slot is")
        heard: list[str] = []
        non_speech = NonSpeechFilter(interrupted_tracker=tracker, on_resume=heard.append)
        non_speech.push_frame = AsyncMock()

        await non_speech.process_frame(resume_reply("the 3pm slot is"), FrameDirection.DOWNSTREAM)

        self.assertEqual(heard, ["the 3pm slot is"])
        pushed = [call.args[0] for call in non_speech.push_frame.await_args_list]
        self.assertEqual(len(pushed), 1)
        self.assertIsInstance(pushed[0], LLMMessagesAppendFrame)
        self.assertEqual(pushed[0].messages, [{"role": "user", "content": RESUME_PLACEHOLDER}])
        self.assertTrue(pushed[0].run_llm)
        # The cut-off words went with the resume, not into the caller's next turn.
        self.assertIsNone(tracker.consume())

    async def test_an_unmarked_call_lets_the_message_pass_as_before(self):
        non_speech = NonSpeechFilter(interrupted_tracker=_InterruptedTextTracker())
        non_speech.push_frame = AsyncMock()
        frame = resume_reply("the 3pm slot is")

        await non_speech.process_frame(frame, FrameDirection.DOWNSTREAM)

        pushed = [call.args[0] for call in non_speech.push_frame.await_args_list]
        self.assertEqual(pushed, [frame])

    async def test_the_turn_is_sent_as_it_is(self):
        tracker = _InterruptedTextTracker()
        tracker.set("the 3pm slot is")
        buffer = MessageBufferProcessor(_UserMessageBuffer(), _FirstTokenGate(), tracker)
        messages = [{"role": "system", "content": "You are Ada."}, {"role": "user", "content": RESUME_PLACEHOLDER}]
        self.assertEqual(buffer._enrich_messages(list(messages)), messages)


def reconnect_notice(text: str) -> InputTransportMessageFrame:
    return InputTransportMessageFrame(
        message={"label": "rtvi-ai", "type": "client-message", "data": {"t": "reconnect-notice", "d": {"text": text}}}
    )


class ResumeWithoutConnectionCuesTests(unittest.IsolatedAsyncioTestCase):
    async def test_a_reconnect_that_says_no_connection_cues_still_says_the_notice_then_the_rest_of_the_reply(self):
        # A chained call's reconnect is given no connection cues (ARC, 2026-11-17). What the caller hears after the
        # drop is the browser's notice, then the rest of the reply: only the cues go.
        with patch.dict(os.environ, {}, clear=True):
            config = load_config()
        session = SessionDescriptor.from_payload(
            {
                "agentId": "ada",
                "sessionKey": "agent:ada:voice:call-1",
                "callId": "call-1",
                "gatewayId": "gw",
                "voiceResume": True,
                "connectionCues": [],
            },
            config,
        )
        task = Mock()
        task.queue_frame = AsyncMock()
        await _queue_startup_greeting(task, session)
        task.queue_frame.assert_not_awaited()

        tracker = _InterruptedTextTracker()
        tracker.set("the 3pm slot is")
        heard: list[str] = []
        # The pipeline gives the filter its resume hook on a call the runtime marked (bot.py).
        self.assertTrue(session.voice_resume)
        non_speech = NonSpeechFilter(interrupted_tracker=tracker, on_resume=heard.append)
        non_speech.push_frame = AsyncMock()
        down = FrameDirection.DOWNSTREAM
        await non_speech.process_frame(reconnect_notice("One moment, we have just reconnected."), down)
        await non_speech.process_frame(resume_reply("the 3pm slot is"), down)

        pushed = [call.args[0] for call in non_speech.push_frame.await_args_list]
        self.assertEqual(len(pushed), 2)
        self.assertIsInstance(pushed[0], TTSSpeakFrame)
        self.assertEqual(pushed[0].text, "One moment, we have just reconnected.")
        self.assertIsInstance(pushed[1], LLMMessagesAppendFrame)
        self.assertEqual(pushed[1].messages, [{"role": "user", "content": RESUME_PLACEHOLDER}])
        self.assertEqual(heard, ["the 3pm slot is"])


class ResumeSessionTests(unittest.TestCase):
    def test_only_a_call_the_runtime_marked_resumes_itself(self):
        with patch.dict(os.environ, {}, clear=True):
            config = load_config()
        base = {"agentId": "ada", "sessionKey": "agent:ada:voice:call-1", "callId": "call-1", "gatewayId": "gw"}
        self.assertTrue(SessionDescriptor.from_payload({**base, "voiceResume": True}, config).voice_resume)
        self.assertFalse(SessionDescriptor.from_payload(base, config).voice_resume)
        self.assertFalse(SessionDescriptor.from_payload({**base, "voiceResume": "yes"}, config).voice_resume)

    def test_the_capability_is_announced(self):
        self.assertIn(CAPABILITY_VOICE_RESUME, TUNNEL_CAPABILITIES)


if __name__ == "__main__":
    unittest.main()
