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
from unittest.mock import AsyncMock, patch

from pipecat.frames.frames import (
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    TranscriptionFrame,
    TTSTextFrame,
)
from pipecat.processors.frame_processor import FrameDirection

from voice_bot.config import load_config
from voice_bot.control import easy as control
from voice_bot.control.easy import EasyControlError
from voice_bot.models import SessionDescriptor
from voice_bot.providers import realtime_instructions
from voice_bot.realtime_transcript import (
    RealtimeCallerTranscriptTap,
    RealtimeReplyTranscriptTap,
    RealtimeTranscriptRecorder,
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

        async def send(role, text, seq):
            self.sent.append((role, text, seq))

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

        async def refuse(role, text, seq):
            calls.append(seq)
            raise EasyControlError("unknown control action: transcript", 400)

        recorder = RealtimeTranscriptRecorder(refuse)
        recorder.record("user", "hello")
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        recorder.record("assistant", "hi")
        await recorder.close()
        self.assertEqual(calls, [0])

    async def test_a_failed_line_does_not_stop_the_next(self):
        calls = []

        async def flaky(role, text, seq):
            calls.append(seq)
            if seq == 0:
                raise EasyControlError("tunnel busy", 500)

        recorder = RealtimeTranscriptRecorder(flaky)
        recorder.record("user", "one")
        recorder.record("assistant", "two")
        await recorder.close()
        self.assertEqual(calls, [0, 1])


if __name__ == "__main__":
    unittest.main()
