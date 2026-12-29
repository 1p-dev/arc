"""ElevenLabs replies over the Text to Dialogue socket (Eleven v3, v4, v4 Turbo).

The runtime names the socket in the session (``tts_socket``) only to a
voice-bot that announced the capability; these tests pin the voice-bot's half:
which service a session builds, and the service's messages both ways, against
fake socket frames shaped as ElevenLabs' API reference for
``/v1/text-to-dialogue/multi-stream-input`` gives them. No ElevenLabs call.
"""

import base64
import json
import os
import unittest
from unittest.mock import AsyncMock, patch

from pipecat.frames.frames import TTSAudioRawFrame, TTSStartedFrame, TTSStoppedFrame
from pipecat.services.elevenlabs.tts import ElevenLabsTTSSettings
from websockets.protocol import State

from voice_bot.config import load_config
from voice_bot.elevenlabs_dialogue import (
    KEEPALIVE_CONTEXT_ID,
    GuardedElevenLabsDialogueTTSService,
    dialogue_socket_url,
)
from voice_bot.models import SessionDescriptor
from voice_bot.providers import GuardedElevenLabsTTSService, build_tts_service
from voice_bot.wire import (
    CAPABILITY_TEXT_TO_DIALOGUE,
    TEXT_TO_DIALOGUE_SOCKET,
    TUNNEL_CAPABILITIES,
)

MODEL = "dialogue-model"
VOICE = "voice-1"


class FakeSocket:
    """A connected socket that records what is sent and replays recorded server frames."""

    def __init__(self, frames=()):
        self.sent: list[dict] = []
        self.state = State.OPEN
        self._frames = list(frames)

    async def send(self, raw: str) -> None:
        self.sent.append(json.loads(raw))

    async def close(self) -> None:
        self.state = State.CLOSED

    def __aiter__(self):
        return self._replay()

    async def _replay(self):
        for frame in self._frames:
            yield json.dumps(frame)


def elevenlabs_session(**overrides):
    values = {
        "agent_id": "main",
        "session_key": "agent:main:voice:abc",
        "llm_provider": "openai-compatible",
        "stt_provider": "elevenlabs",
        "stt_model": "stt-test",
        "stt_language": "en",
        "tts_provider": "elevenlabs",
        "tts_model": MODEL,
        "tts_voice_id": VOICE,
        "tts_api_key": "xi-test",  # pragma: allowlist secret
    }
    values.update(overrides)
    return SessionDescriptor(**values)


def app_config():
    with patch.dict(os.environ, {}, clear=True):
        return load_config()


def service(**settings) -> GuardedElevenLabsDialogueTTSService:
    built = GuardedElevenLabsDialogueTTSService(
        api_key="xi-test",  # pragma: allowlist secret
        settings=ElevenLabsTTSSettings(model=MODEL, voice=VOICE, **settings),
    )
    built._output_format = "pcm_24000"
    return built


class SessionRoutingTests(unittest.TestCase):
    def test_the_session_names_the_socket_the_runtime_chose(self):
        payload = {"agentId": "main", "ttsProvider": "elevenlabs", "ttsModel": MODEL, "ttsSocket": " Text-To-Dialogue "}
        self.assertEqual(SessionDescriptor.from_payload(payload, app_config()).tts_socket, TEXT_TO_DIALOGUE_SOCKET)
        self.assertIsNone(SessionDescriptor.from_payload({"agentId": "main"}, app_config()).tts_socket)

    def test_a_text_to_dialogue_session_speaks_over_the_dialogue_service(self):
        built = build_tts_service(elevenlabs_session(tts_socket=TEXT_TO_DIALOGUE_SOCKET, tts_speed=1.1), app_config())
        self.assertIsInstance(built, GuardedElevenLabsDialogueTTSService)
        self.assertEqual(built._settings.model, MODEL)
        self.assertEqual(built._settings.voice, VOICE)
        # Text to Dialogue reads no speed.
        self.assertIsNone(built._voice_settings)

    def test_any_other_session_keeps_the_text_to_speech_service(self):
        for socket in (None, "text-to-speech"):
            built = build_tts_service(elevenlabs_session(tts_socket=socket), app_config())
            self.assertIs(type(built), GuardedElevenLabsTTSService, socket)

    def test_the_tunnel_announces_the_capability(self):
        self.assertIn(CAPABILITY_TEXT_TO_DIALOGUE, TUNNEL_CAPABILITIES)

    def test_the_socket_url_is_the_multi_context_dialogue_socket_with_alignment(self):
        self.assertEqual(
            dialogue_socket_url("wss://api.elevenlabs.io/", MODEL, "pcm_24000"),
            "wss://api.elevenlabs.io/v1/text-to-dialogue/multi-stream-input"
            f"?model_id={MODEL}&output_format=pcm_24000&sync_alignment=true",
        )


class OutgoingMessageTests(unittest.IsolatedAsyncioTestCase):
    async def test_connecting_opens_the_keepalive_context_with_the_call_s_voice(self):
        tts = service()
        socket = FakeSocket()
        connect = AsyncMock(return_value=socket)
        # Pipecat 1.x connects through the service's own helper, with the URL the service builds.
        with patch.object(tts, "_websocket_connect", connect):
            await tts._connect_websocket()
        url = connect.call_args.args[0]
        self.assertIn("/v1/text-to-dialogue/multi-stream-input?", url)
        self.assertIn(f"model_id={MODEL}", url)
        self.assertEqual(connect.call_args.kwargs["additional_headers"], {"xi-api-key": "xi-test"})
        self.assertEqual(socket.sent, [{"context_id": KEEPALIVE_CONTEXT_ID, "voices": [VOICE]}])

    async def test_a_reply_registers_its_context_once_then_streams_inputs(self):
        tts = service(stability=0.5)
        tts._websocket = socket = FakeSocket()
        await tts._send_text("Hello there. ", "ctx-1")
        await tts._send_text("How are you? ", "ctx-1")
        self.assertEqual(
            socket.sent,
            [
                {"context_id": "ctx-1", "voices": [VOICE], "voice_settings": {"stability": 0.5}},
                {"context_id": "ctx-1", "inputs": [{"text": "Hello there. ", "voice_id": VOICE, "new_turn": True}]},
                {"context_id": "ctx-1", "inputs": [{"text": "How are you? ", "voice_id": VOICE, "new_turn": False}]},
            ],
        )

    async def test_sentences_reach_the_socket_with_a_trailing_space(self):
        # Inputs are joined verbatim, so pipecat must add the space between sentences.
        self.assertEqual(service()._prepare_text_for_tts("Hello there."), "Hello there. ")

    async def test_a_closing_context_takes_no_more_text_flush_or_close(self):
        # Each would be a protocol error that closes the whole connection.
        tts = service()
        tts._websocket = socket = FakeSocket()
        await tts._send_text("Hi. ", "ctx-1")
        await tts._close_context("ctx-1")
        await tts._send_text("More. ", "ctx-1")
        await tts.flush_audio("ctx-1")
        await tts._close_context("ctx-1")
        await tts._close_context("never-opened")
        await tts.flush_audio("never-opened")
        self.assertEqual(socket.sent[-1], {"context_id": "ctx-1", "close_context": True})
        self.assertEqual(sum(1 for msg in socket.sent if msg.get("close_context")), 1)
        self.assertFalse(any(msg.get("flush") for msg in socket.sent))

    async def test_a_speed_tag_mid_reply_leaves_the_reply_s_context_open(self):
        # bot.py's SpeedCommandProcessor sends a speed delta on [speed:X]; the
        # dialogue socket reads no speed, and closing the context would drop
        # the rest of the reply.
        tts = service()
        tts._websocket = socket = FakeSocket()
        await tts._send_text("Hi. ", "ctx-1")
        with patch.object(tts, "get_audio_contexts", return_value=["ctx-1"]):
            await tts._update_settings(ElevenLabsTTSSettings(speed=1.1))
            await tts._send_text("And more. ", "ctx-1")
            self.assertFalse(any(msg.get("close_context") for msg in socket.sent))
            self.assertEqual(socket.sent[-1]["inputs"][0]["text"], "And more. ")
            # A setting it does send does close the context, so the next one opens with it.
            await tts._update_settings(ElevenLabsTTSSettings(stability=0.5))
        self.assertEqual(socket.sent[-1], {"context_id": "ctx-1", "close_context": True})
        self.assertEqual(tts._voice_settings, {"stability": 0.5})

    async def test_flush_names_an_open_context(self):
        tts = service()
        tts._websocket = socket = FakeSocket()
        await tts._send_text("Hi. ", "ctx-1")
        await tts.flush_audio("ctx-1")
        self.assertEqual(socket.sent[-1], {"context_id": "ctx-1", "flush": True})

    async def test_run_tts_starts_the_audio_context_and_opens_the_server_context_once(self):
        tts = service()
        tts._websocket = socket = FakeSocket()
        available: set[str] = set()

        async def create(context_id):
            available.add(context_id)

        with (
            patch.object(tts, "audio_context_available", side_effect=lambda ctx: ctx in available),
            patch.object(tts, "create_audio_context", side_effect=create),
            patch.object(tts, "start_ttfb_metrics", AsyncMock()),
            patch.object(tts, "start_tts_usage_metrics", AsyncMock()),
        ):
            first = [frame async for frame in tts.run_tts("Hello there. ", "ctx-1")]
            second = [frame async for frame in tts.run_tts("Bye. ", "ctx-1")]
        self.assertIsInstance(first[0], TTSStartedFrame)
        self.assertEqual(second, [None])
        self.assertEqual([msg.get("voices") for msg in socket.sent], [[VOICE], None, None])
        self.assertEqual(tts._live_ctxs, {"ctx-1"})

    async def test_keepalive_names_the_keepalive_context(self):
        # Pipecat 1.x runs the keepalive loop (every 10 s) and asks the service for the message.
        tts = service()
        tts._websocket = socket = FakeSocket()
        await tts._send_keepalive()
        self.assertEqual(socket.sent, [])  # no keepalive context yet: nothing it may name
        await tts._open_context(KEEPALIVE_CONTEXT_ID)
        await tts._send_keepalive()
        self.assertEqual(socket.sent[1], {"context_id": KEEPALIVE_CONTEXT_ID, "keep_alive": True})


class IncomingMessageTests(unittest.IsolatedAsyncioTestCase):
    """Server frames, snake_case as Text to Dialogue sends them, through the guarded receive loop."""

    async def test_audio_and_alignment_reach_the_call_and_is_final_frees_the_slot(self):
        audio = b"\x01\x02\x03\x04"
        frames = [
            {"context_id": KEEPALIVE_CONTEXT_ID, "audio": base64.b64encode(b"keepalive").decode()},
            {
                "context_id": "ctx-1",
                "audio": base64.b64encode(audio).decode(),
                "alignment": {
                    "chars": list("Hi there "),
                    "char_start_times_ms": [0, 50, 100, 150, 200, 250, 300, 350, 400],
                    "char_durations_ms": [50] * 9,
                },
                "normalized_alignment": None,
            },
            {"context_id": "ctx-old", "audio": base64.b64encode(b"stale").decode()},
            {"context_id": "ctx-1", "is_final_audio_for_turn": True},
            {"message": "Unknown voice", "error": "invalid_voice", "code": 1008, "param": "voices"},
            {"context_id": "ctx-1", "is_final": True},
        ]
        tts = service()
        tts._websocket = FakeSocket(frames)
        tts._dialogue_contexts["ctx-1"] = False
        tts._live_ctxs.add("ctx-1")
        # What reaches the call's audio queue, through Pipecat's own
        # append_to_audio_context: it drops audio for a context it no longer has.
        queued = AsyncMock()
        words = AsyncMock()
        with (
            patch.object(tts, "audio_context_available", side_effect=lambda ctx: ctx == "ctx-1"),
            patch.object(tts._audio_context_manager, "append", queued),
            patch.object(tts, "add_word_timestamps", words),
            patch.object(tts, "_maybe_try_reconnect", AsyncMock(return_value=False)),
        ):
            await tts._receive_task_handler(AsyncMock())

        self.assertEqual([call.args[0] for call in queued.await_args_list], ["ctx-1"] * 3)
        audio_frame, stopped, end = [call.args[1] for call in queued.await_args_list]
        self.assertIsInstance(audio_frame, TTSAudioRawFrame)
        self.assertEqual(audio_frame.audio, audio)
        word_times, word_context = words.await_args.args
        self.assertEqual([word_time[0] for word_time in word_times], ["Hi", "there"])
        self.assertEqual(word_context, "ctx-1")
        # is_final ends the reply's audio (Pipecat 1.x: TTSStoppedFrame, then
        # the context's end), the context is gone on the server, and its slot is free.
        self.assertIsInstance(stopped, TTSStoppedFrame)
        self.assertIsNone(end)
        self.assertNotIn("ctx-1", tts._dialogue_contexts)
        self.assertEqual(tts._live_ctxs, set())

    def test_frames_with_nothing_to_play_are_skipped(self):
        tts = service()
        self.assertIsNone(tts._normalise_message({"context_id": "ctx-1", "is_final_audio_for_turn": True}))
        self.assertIsNone(tts._normalise_message({"context_id": KEEPALIVE_CONTEXT_ID, "is_final": True}))
        self.assertIsNone(tts._normalise_message({"audio": "AAAA"}))
        self.assertIsNone(tts._normalise_message({"error": "invalid_voice", "message": "Unknown voice", "code": 1008}))


if __name__ == "__main__":
    unittest.main()
