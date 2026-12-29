"""OpenAI's voice on a call: its Realtime API, on the call's own key, read against a scripted socket."""

import asyncio
import base64
import json
import os
import unittest
from unittest.mock import patch

from pipecat.frames.frames import (
    AggregatedTextFrame,
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    TTSAudioRawFrame,
    TTSSpeakFrame,
    TTSStoppedFrame,
    TTSUpdateSettingsFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineWorker
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.services.elevenlabs.tts import ElevenLabsTTSSettings
from pipecat.services.openai.tts import OpenAITTSService
from pipecat.utils.text.base_text_aggregator import TextType
from pipecat.workers.runner import WorkerRunner
from websockets.protocol import State

from voice_bot import speech_models
from voice_bot.config import load_config
from voice_bot.models import SessionDescriptor
from voice_bot.providers import OpenAIReplyTTSService, build_tts_service

OWN_KEY = "sk-the-call-s-own"  # pragma: allowlist secret


def openai_session(**overrides):
    values = {
        "agent_id": "main",
        "session_key": "agent:main:voice:abc",
        "llm_provider": "openai-compatible",
        "stt_provider": "elevenlabs",
        "stt_model": speech_models.ELEVENLABS_STT,
        "stt_language": "en",
        "stt_api_key": "xi-listening",  # pragma: allowlist secret
        "tts_provider": "openai",
        "tts_model": "gpt-4o-mini-tts",
        "tts_api_key": OWN_KEY,
    }
    values.update(overrides)
    return SessionDescriptor(**values)


def app_config(**env):
    with patch.dict(os.environ, env, clear=True):
        return load_config()


class SpeechSocket:
    """OpenAI's Realtime socket: speaks each response asked for when the test says."""

    def __init__(self):
        self.state = State.OPEN
        self.sent: list[dict] = []
        self._events: asyncio.Queue = asyncio.Queue()

    async def send(self, raw):
        self.sent.append(json.loads(raw))

    async def ping(self):
        return None

    async def close(self, *_args):
        self.state = State.CLOSED
        self._events.put_nowait(None)

    def __aiter__(self):
        return self

    async def __anext__(self):
        event = await self._events.get()
        if event is None:
            raise StopAsyncIteration
        return event

    def requests(self):
        return [event["response"] for event in self.sent if event["type"] == "response.create"]

    def speeds(self):
        """The speed each request is spoken at: the last one sent before it."""
        speeds, speed = [], None
        for event in self.sent:
            if event["type"] == "session.update":
                speed = event["session"]["audio"]["output"]["speed"]
            elif event["type"] == "response.create":
                speeds.append(speed)
        return speeds

    def speak(self, index):
        metadata = self.requests()[index]["metadata"]
        response_id = f"r{index}"
        audio = base64.b64encode(b"\x01\x00" * 240).decode()
        for event in (
            {"type": "response.created", "response": {"id": response_id, "metadata": metadata}},
            {"type": "response.output_audio.delta", "response_id": response_id, "delta": audio},
            {"type": "response.done", "response": {"id": response_id, "status": "completed", "metadata": metadata}},
        ):
            self._events.put_nowait(json.dumps(event))


class Heard(FrameProcessor):
    """What leaves the speech service, in order."""

    def __init__(self):
        super().__init__()
        self.frames: list = []

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM:
            self.frames.append(frame)
        await self.push_frame(frame, direction)

    def order(self):
        kinds = {TTSAudioRawFrame: "audio", TTSStoppedFrame: "stop", LLMFullResponseEndFrame: "end"}
        return [kinds[type(frame)] for frame in self.frames if type(frame) in kinds]


async def until(condition, timeout=5.0):
    deadline = asyncio.get_running_loop().time() + timeout
    while not condition():
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError("timed out waiting")
        await asyncio.sleep(0.01)


class WhoPaysTests(unittest.TestCase):
    def test_the_call_s_own_openai_key_speaks_at_openai_s_address(self):
        service = build_tts_service(openai_session(), app_config(OPENAI_API_KEY="sk-of-the-process"))  # secret-scan-ok: test fixture
        self.assertIsInstance(service, OpenAIReplyTTSService)
        self.assertEqual(service._api_key, OWN_KEY)
        self.assertEqual(service._base_url, "wss://api.openai.com/v1/realtime")

    def test_a_call_without_the_key_is_refused_whatever_else_is_at_hand(self):
        # Neither the listening key nor one in the environment stands in.
        with self.assertRaises(ValueError):
            build_tts_service(openai_session(tts_api_key=None), app_config(OPENAI_API_KEY="sk-of-the-process"))  # secret-scan-ok: test fixture

    def test_an_endpoint_of_the_operator_s_own_keeps_the_speech_api(self):
        config = app_config(VOICE_TTS_BASE_URL="http://127.0.0.1:8880/v1")
        service = build_tts_service(openai_session(tts_model="kokoro", tts_voice_id="nova"), config)
        self.assertIsInstance(service, OpenAITTSService)
        self.assertEqual((service._settings.model, service._settings.voice), ("kokoro", "nova"))

    def test_openai_s_own_address_spelled_out_is_not_another_endpoint(self):
        config = app_config(VOICE_TTS_BASE_URL="https://api.openai.com/v1")
        self.assertIsInstance(build_tts_service(openai_session(), config), OpenAIReplyTTSService)


class ModelAndVoiceTests(unittest.TestCase):
    def test_every_stored_speech_model_speaks_on_the_replacement(self):
        for model in ("gpt-4o-mini-tts", "tts-1", "tts-1-hd", ""):
            service = build_tts_service(openai_session(tts_model=model), app_config())
            self.assertEqual(service._settings.model, "gpt-realtime-2.1-mini", model)

    def test_the_voices_openai_ended_are_replaced_and_the_others_kept(self):
        expected = {"fable": "ballad", "nova": "marin", "onyx": "cedar", "coral": "coral", "sage": "sage", None: "alloy"}
        for stored, spoken in expected.items():
            service = build_tts_service(openai_session(tts_voice_id=stored), app_config())
            self.assertEqual(service._settings.voice, spoken, stored)


class ReplyTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.socket = SpeechSocket()
        self.connections: list[tuple[str, dict]] = []

        async def connect(uri, **kwargs):
            self.connections.append((uri, kwargs))
            return self.socket

        self.tts = build_tts_service(openai_session(tts_voice_id="nova"), app_config())
        patcher = patch.object(self.tts, "_websocket_connect", connect)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.heard = Heard()
        self.worker = PipelineWorker(Pipeline([self.tts, self.heard]), enable_rtvi=False)
        started = asyncio.Event()

        @self.worker.event_handler("on_pipeline_started")
        async def _started(_worker, _frame):
            started.set()

        self.run_task = asyncio.create_task(WorkerRunner(handle_sigint=False).run(self.worker))
        await asyncio.wait_for(started.wait(), 5)

    async def asyncTearDown(self):
        await self.worker.cancel()
        await asyncio.wait_for(self.run_task, 10)

    async def reply(self, *sentences):
        await self.worker.queue_frame(LLMFullResponseStartFrame())
        for sentence in sentences:
            await self.worker.queue_frame(AggregatedTextFrame(sentence, TextType.SENTENCE))
        await self.worker.queue_frame(LLMFullResponseEndFrame())
        await until(lambda: len(self.socket.requests()) == len(sentences))

    async def test_one_connection_carries_the_call_s_key_and_the_text_apart_from_any_conversation(self):
        await self.reply("Your total is 1,204 euros.")
        ((uri, kwargs),) = self.connections
        self.assertEqual(uri, "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini")
        self.assertEqual(kwargs["additional_headers"], {"Authorization": f"Bearer {OWN_KEY}"})
        (request,) = self.socket.requests()
        self.assertEqual(request["conversation"], "none")
        self.assertEqual(request["audio"]["output"]["voice"], "marin")
        self.assertEqual(request["input"][0]["content"][0]["text"], "Your total is 1,204 euros.")

    async def test_a_reply_stops_once_after_its_last_sentence(self):
        await self.reply("Goodbye.", "Talk to you tomorrow.")
        self.socket.speak(0)
        await until(lambda: self.heard.order() == ["audio"])
        await asyncio.sleep(0.2)
        self.assertEqual(self.heard.order(), ["audio"], "the first sentence's end is not the reply's")
        self.socket.speak(1)
        await until(lambda: "end" in self.heard.order())
        self.assertEqual(self.heard.order(), ["audio", "audio", "stop", "end"])

    async def test_a_sentence_slow_to_start_is_still_heard(self):
        # Pipecat gives up on a sentence with no audio after 3 s, and drops what comes later.
        await self.reply("Let me see.")
        await asyncio.sleep(3.5)
        self.socket.speak(0)
        await until(lambda: "end" in self.heard.order())
        self.assertEqual(self.heard.order(), ["audio", "stop", "end"])

    async def speed_tag(self, speed):
        # As bot.py's SpeedCommandProcessor sends it.
        await self.worker.queue_frame(TTSUpdateSettingsFrame(delta=ElevenLabsTTSSettings(speed=speed)))

    async def sentence(self, text, count):
        await self.worker.queue_frame(AggregatedTextFrame(text, TextType.SENTENCE))
        await until(lambda: len(self.socket.requests()) == count)

    async def test_a_speed_changed_mid_reply_is_sent_as_the_next_reply_begins(self):
        await self.worker.queue_frame(LLMFullResponseStartFrame())
        await self.sentence("One.", 1)
        await self.speed_tag(1.2)
        await self.sentence("Two.", 2)
        await self.speed_tag(0.9)
        for index in (0, 1):
            self.socket.speak(index)
        await until(lambda: self.heard.order() == ["audio", "audio"])
        # Nothing is being generated now, and it is still the same reply.
        await self.sentence("Three.", 3)
        self.socket.speak(2)
        await self.worker.queue_frame(LLMFullResponseEndFrame())
        await until(lambda: "end" in self.heard.order())
        self.assertEqual(self.socket.speeds(), [1.0, 1.0, 1.0])
        await self.worker.queue_frame(LLMFullResponseStartFrame())
        await self.sentence("Four.", 4)
        await self.sentence("Five.", 5)
        self.assertEqual(self.socket.speeds(), [1.0, 1.0, 1.0, 0.9, 0.9])
        self.assertEqual(len([e for e in self.socket.sent if e["type"] == "session.update"]), 2)

    async def test_a_speed_that_opens_a_reply_is_heard_in_it(self):
        await self.worker.queue_frame(LLMFullResponseStartFrame())
        await self.speed_tag(1.2)
        await self.sentence("One.", 1)
        self.assertEqual(self.socket.speeds(), [1.2])

    async def test_a_reply_cut_off_leaves_its_speed_for_the_next(self):
        await self.worker.queue_frame(LLMFullResponseStartFrame())
        await self.sentence("One.", 1)
        await self.speed_tag(1.2)
        self.socket.speak(0)
        await until(lambda: self.heard.order() == ["audio"])
        await self.worker.queue_frame(InterruptionFrame())
        await until(lambda: any(isinstance(frame, InterruptionFrame) for frame in self.heard.frames))
        await self.worker.queue_frame(LLMFullResponseStartFrame())
        await self.sentence("Two.", 2)
        self.assertEqual(self.socket.speeds(), [1.0, 1.2])

    async def test_a_speed_waits_for_a_cut_off_response_openai_has_not_confirmed(self):
        await self.worker.queue_frame(LLMFullResponseStartFrame())
        await self.sentence("One.", 1)
        await self.speed_tag(1.2)
        await self.worker.queue_frame(InterruptionFrame())
        await until(lambda: any(isinstance(frame, InterruptionFrame) for frame in self.heard.frames))
        await self.worker.queue_frame(LLMFullResponseStartFrame())
        await self.sentence("Two.", 2)
        await self.worker.queue_frame(LLMFullResponseEndFrame())
        for index in (0, 1):
            self.socket.speak(index)
        await until(lambda: "end" in self.heard.order())
        await self.worker.queue_frame(LLMFullResponseStartFrame())
        await self.sentence("Three.", 3)
        self.assertEqual(self.socket.speeds(), [1.0, 1.0, 1.2])

    async def test_a_connection_cue_outside_a_reply_stops_as_it_ends(self):
        await self.worker.queue_frame(TTSSpeakFrame("I'm listening.", append_to_context=False))
        await until(lambda: self.socket.requests())
        self.socket.speak(0)
        await until(lambda: self.heard.order() == ["audio", "stop"])

    async def test_an_interrupted_reply_leaves_no_stop_for_the_next(self):
        await self.reply("One.", "Two.")
        self.socket.speak(0)
        await until(lambda: self.heard.order() == ["audio"])
        await self.worker.queue_frame(InterruptionFrame())
        await until(lambda: any(isinstance(frame, InterruptionFrame) for frame in self.heard.frames))
        self.heard.frames.clear()
        await self.worker.queue_frame(TTSSpeakFrame("Next.", append_to_context=False))
        await until(lambda: len(self.socket.requests()) == 3)
        self.assertEqual(self.heard.order(), [])
        self.socket.speak(2)
        await until(lambda: self.heard.order() == ["audio", "stop"])


if __name__ == "__main__":
    unittest.main()
