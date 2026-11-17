import json
import os
import unittest
from unittest.mock import AsyncMock, patch
from urllib.parse import parse_qsl, urlsplit

from pipecat.frames.frames import TextFrame, TTSUpdateSettingsFrame
from pipecat.processors.frame_processor import FrameDirection
from pipecat.services.openai.realtime import events as realtime_events
from pipecat.services.xai.stt import XAISTTService
from pipecat.services.xai.tts import XAITTSService
from websockets.protocol import State

from voice_bot import speech_models
from voice_bot.bot import SpeedCommandProcessor
from voice_bot.config import load_config
from voice_bot.failures import VoiceConfigurationError, validate_voice_session_configuration
from voice_bot.models import SessionDescriptor
from voice_bot.providers import (
    GuardedElevenLabsTTSService,
    build_realtime_service,
    build_stt_service,
    build_tts_service,
)


def openai_session(**overrides):
    values = {
        "agent_id": "main",
        "session_key": "agent:main:voice:abc",
        "gateway_id": "gw-1",
        "llm_provider": "openai-compatible",
        "stt_provider": "openai",
        "stt_model": speech_models.OPENAI_STT,
        "stt_language": "en",
        "stt_api_key": "sk-test",  # pragma: allowlist secret
        "tts_provider": "openai",
        "tts_model": "tts-test",
        "tts_api_key": "sk-test",  # pragma: allowlist secret
    }
    values.update(overrides)
    return SessionDescriptor(**values)


def app_config():
    with patch.dict(os.environ, {}, clear=True):
        return load_config()


class OpenAISpeechModelTests(unittest.TestCase):
    """The OpenAI services take their model ids from speech_models."""

    def test_stt_keeps_a_server_vad_model_and_replaces_any_other(self):
        # A server-VAD model that is not the default, so keeping it is visible.
        other = "another-server-vad-model"
        with patch.object(speech_models, "OPENAI_STT_SERVER_VAD", speech_models.OPENAI_STT_SERVER_VAD | {other}):
            kept = build_stt_service(openai_session(stt_model=other), app_config())
        self.assertEqual(kept._settings.model, other)
        replaced = build_stt_service(openai_session(stt_model="gpt-live-transcribe"), app_config())
        self.assertEqual(replaced._settings.model, speech_models.OPENAI_STT)

    def test_realtime_defaults_to_the_speech_models_conversation_model(self):
        service = build_realtime_service(openai_session(), app_config())
        self.assertEqual(service._settings.model, speech_models.OPENAI_REALTIME)

    def test_fast_voice_transcribes_the_caller_with_gpt_transcribe(self):
        def input_transcription(service):
            return service._settings.session_properties.audio.input.transcription.model

        # The runtime sends its live transcription model, gpt-transcribe, as a
        # Fast voice call's stt_model, and the realtime session names it (#12).
        # A model a server-VAD session does not take, or the one Fast voice
        # used before, falls back to the same default.
        for requested in ("gpt-transcribe", "gpt-live-transcribe", "gpt-4o-mini-transcribe"):
            service = build_realtime_service(openai_session(stt_model=requested), app_config())
            self.assertEqual(input_transcription(service), "gpt-transcribe", requested)

    def test_fast_voice_sends_only_the_transcription_settings_it_sets(self):
        service = build_realtime_service(openai_session(stt_model="gpt-transcribe"), app_config())
        sent = realtime_events.SessionUpdateEvent(session=service._settings.session_properties).model_dump(
            exclude_none=True
        )
        self.assertEqual(
            sent["session"]["audio"]["input"]["transcription"], {"model": "gpt-transcribe", "language": "en"}
        )

    def test_fast_voice_sends_only_a_language_openai_transcription_takes(self):
        # OpenAI refuses the whole session update over a language it does not
        # list, and the call then runs without its instructions, voice and
        # tools: the first value is the one a browser's Language setting held
        # on mai (2026-11-15).
        cases = {
            "zqsudw0xdruwhfol0rvmrpmq": "en",
            "English": "en",
            "": "en",
            "en-GB": "en",
            "pt_BR": "pt",
            "DE": "de",
            "fr": "fr",
        }
        for given, sent_language in cases.items():
            with self.subTest(given=given):
                service = build_realtime_service(openai_session(stt_language=given), app_config())
                sent = realtime_events.SessionUpdateEvent(session=service._settings.session_properties).model_dump(
                    exclude_none=True
                )
                self.assertEqual(sent["session"]["audio"]["input"]["transcription"]["language"], sent_language)

    def test_a_chained_call_still_transcribes_with_gpt_transcribe(self):
        service = build_stt_service(openai_session(stt_model="gpt-transcribe"), app_config())
        self.assertEqual(service._settings.model, "gpt-transcribe")


class PipecatRealtimeSessionReplyTests(unittest.TestCase):
    """Pipecat reads OpenAI's session reply for the model Fast voice transcribes with (#12).

    OpenAI answers a session that names gpt-transcribe with `languages` under
    audio.input.transcription. Pipecat 0.0.105 failed to parse it and the
    realtime receiver stopped: every Fast voice call went silent about 2 s in
    (mai, v0.3.278). The voice-bot patched Pipecat until 1.16.0 read it
    (pipecat-ai/pipecat#5547); these pin that the pinned Pipecat still does.
    """

    @staticmethod
    def session_updated(transcription):
        return json.dumps(
            {
                "type": "session.updated",
                "event_id": "event_1",
                "session": {"type": "realtime", "audio": {"input": {"transcription": transcription}}},
            }
        )

    def test_pipecat_reads_a_session_reply_that_carries_languages(self):
        event = realtime_events.parse_server_event(
            self.session_updated({"model": "gpt-transcribe", "languages": ["en"]})
        )
        self.assertIsInstance(event, realtime_events.SessionUpdatedEvent)
        self.assertEqual(event.session.audio.input.transcription.model, "gpt-transcribe")

    def test_pipecat_reads_the_other_transcription_keys_openai_documents(self):
        event = realtime_events.parse_server_event(
            self.session_updated(
                {"model": "gpt-transcribe", "language": "en", "languages": ["en"], "keywords": [], "delay": "low"}
            )
        )
        self.assertEqual(event.session.audio.input.transcription.model, "gpt-transcribe")
        self.assertEqual(event.session.audio.input.transcription.language, "en")


class FakeSocket:
    """A connected ElevenLabs socket that records what is sent."""

    def __init__(self):
        self.sent: list[dict] = []
        self.state = State.OPEN

    async def send(self, raw: str) -> None:
        self.sent.append(json.loads(raw))


def elevenlabs_session(**overrides):
    values = {
        "agent_id": "main",
        "session_key": "agent:main:voice:abc",
        "llm_provider": "openai-compatible",
        "stt_provider": "elevenlabs",
        "stt_model": "stt-test",
        "stt_language": "en",
        "tts_provider": "elevenlabs",
        "tts_model": "tts-test",
        "tts_voice_id": "voice-1",
        "tts_api_key": "xi-test",  # pragma: allowlist secret
    }
    values.update(overrides)
    return SessionDescriptor(**values)


class ElevenLabsSpeechSpeedTests(unittest.IsolatedAsyncioTestCase):
    """Speech speed on ElevenLabs' Text to Speech socket.

    The speed goes in each reply context's opening message (voice_settings),
    not in the socket's URL: the session's tts_speed from the first reply, and
    a [speed:X] tag from the next context the reply opens.
    """

    async def test_the_session_s_speed_opens_every_reply_context(self):
        tts = build_tts_service(elevenlabs_session(tts_speed=1.1), app_config())
        self.assertIs(type(tts), GuardedElevenLabsTTSService)
        tts._websocket = socket = FakeSocket()
        await tts._send_context_init("ctx-1")
        self.assertEqual(socket.sent, [{"text": " ", "context_id": "ctx-1", "voice_settings": {"speed": 1.1}}])

    async def test_no_session_speed_sends_no_speed(self):
        tts = build_tts_service(elevenlabs_session(), app_config())
        tts._websocket = socket = FakeSocket()
        await tts._send_context_init("ctx-1")
        self.assertNotIn("voice_settings", socket.sent[0])

    async def test_a_speed_tag_reaches_the_next_reply_context(self):
        speed = SpeedCommandProcessor(initial_speed=1.0)
        pushed = []

        async def record(frame, direction=FrameDirection.DOWNSTREAM):
            pushed.append(frame)

        with patch.object(speed, "push_frame", record):
            await speed.process_frame(TextFrame(text="[speed:1.5] Faster now."), FrameDirection.DOWNSTREAM)
        update, text = pushed
        self.assertIsInstance(update, TTSUpdateSettingsFrame)
        # ElevenLabs' range ends at 1.2; the tag never reaches TTS.
        self.assertEqual(update.delta.speed, 1.2)
        self.assertEqual(text.text, "Faster now.")

        tts = build_tts_service(elevenlabs_session(tts_speed=1.0), app_config())
        tts._websocket = socket = FakeSocket()
        with patch.object(tts, "get_audio_contexts", return_value=["ctx-1"]):
            await tts._handle_update_settings(update, FrameDirection.DOWNSTREAM)
        # The context open with the old speed is closed, so the next one opens with the new.
        self.assertEqual(socket.sent, [{"context_id": "ctx-1", "close_context": True}])
        await tts._send_context_init("ctx-2")
        self.assertEqual(socket.sent[-1]["voice_settings"], {"speed": 1.2})


def xai_session(**overrides):
    values = {
        "agent_id": "main",
        "session_key": "agent:main:voice:abc",
        "llm_provider": "openai-compatible",
        "stt_provider": "xai",
        "stt_model": "stt-test",
        "stt_language": "de",
        "stt_api_key": "xai-stt-test",  # pragma: allowlist secret
        "tts_provider": "xai",
        "tts_model": "tts-test",
        "tts_api_key": "xai-tts-test",  # pragma: allowlist secret
    }
    values.update(overrides)
    return SessionDescriptor(**values)


def url_params(url: str) -> dict[str, str]:
    return dict(parse_qsl(urlsplit(url).query))


class XAICallTests(unittest.IsolatedAsyncioTestCase):
    """A call on xAI: it listens and speaks on xAI's own sockets, with the call's key."""

    def test_listens_on_xai_s_socket_with_the_call_s_model_language_and_key(self):
        stt = build_stt_service(xai_session(), app_config())
        self.assertIs(type(stt), XAISTTService)
        self.assertEqual(stt._api_key, "xai-stt-test")
        self.assertEqual(stt._ws_url, "wss://api.x.ai/v1/stt")
        self.assertEqual(stt._settings.model, "stt-test")
        # Pipecat holds it as xAI spells it.
        self.assertEqual(stt._settings.language, "de")

    def test_speaks_raw_pcm_in_the_agent_s_voice_language_and_speed(self):
        tts = build_tts_service(xai_session(tts_voice_id="rex", tts_speed=1.2), app_config())
        self.assertIs(type(tts), XAITTSService)
        self.assertEqual(tts._api_key, "xai-tts-test")
        url = tts._build_url()
        self.assertTrue(url.startswith("wss://api.x.ai/v1/tts?"), url)
        params = url_params(url)
        self.assertEqual(params["voice"], "rex")
        self.assertEqual(params["language"], "de")
        self.assertEqual(params["speed"], "1.2")
        self.assertEqual(params["codec"], "pcm")
        # Word timings drive the orb's words.
        self.assertEqual(params["with_timestamps"], "true")

    def test_with_no_voice_or_speed_named_pipecat_s_default_voice_speaks_at_normal_speed(self):
        params = url_params(build_tts_service(xai_session(), app_config())._build_url())
        self.assertEqual(params["voice"], "eve")
        self.assertNotIn("speed", params)

    def test_a_speed_outside_xai_s_range_is_kept_inside_it(self):
        fast = url_params(build_tts_service(xai_session(tts_speed=2.0), app_config())._build_url())
        slow = url_params(build_tts_service(xai_session(tts_speed=0.5), app_config())._build_url())
        self.assertEqual((fast["speed"], slow["speed"]), ("1.5", "0.7"))

    async def test_a_speed_tag_reconnects_the_socket_at_the_new_speed(self):
        speed = SpeedCommandProcessor(initial_speed=1.0)
        pushed = []

        async def record(frame, direction=FrameDirection.DOWNSTREAM):
            pushed.append(frame)

        with patch.object(speed, "push_frame", record):
            await speed.process_frame(TextFrame(text="[speed:1.1] Faster now."), FrameDirection.DOWNSTREAM)
        update = pushed[0]
        self.assertIsInstance(update, TTSUpdateSettingsFrame)

        tts = build_tts_service(xai_session(tts_speed=1.0), app_config())
        with (
            patch.object(tts, "_disconnect", AsyncMock()) as disconnect,
            patch.object(tts, "_connect", AsyncMock()) as connect,
        ):
            await tts._handle_update_settings(update, FrameDirection.DOWNSTREAM)
        disconnect.assert_awaited_once()
        connect.assert_awaited_once()
        self.assertEqual(url_params(tts._build_url())["speed"], "1.1")

    def test_a_call_on_xai_passes_the_session_checks(self):
        validate_voice_session_configuration(xai_session(tts_voice_id="rex"), app_config())

    def test_another_provider_s_model_on_xai_is_refused_as_a_mismatch(self):
        for overrides in ({"tts_model": "eleven_flash_v2_5"}, {"stt_model": "gpt-transcribe"}):
            with self.assertRaises(VoiceConfigurationError) as raised:
                validate_voice_session_configuration(xai_session(**overrides), app_config())
            self.assertEqual(raised.exception.failure.code, "voice_provider_model_mismatch", overrides)
        with self.assertRaises(VoiceConfigurationError) as raised:
            validate_voice_session_configuration(elevenlabs_session(tts_model="grok-tts"), app_config())
        self.assertEqual(raised.exception.failure.code, "voice_provider_model_mismatch")


class GuardedElevenLabsTTSServiceTests(unittest.IsolatedAsyncioTestCase):
    async def test_recycle_uses_full_service_lifecycle(self):
        events = []

        class StubService:
            _live_ctxs = {"old-context"}
            _recent_closes = [1.0]
            _pending_close_ctx = "old-context"
            _interrupts_since_tts = 2
            _turn_context_id = "reply"

            async def _disconnect(self):
                events.append("disconnect")
                # Pipecat 1.x moves a turn in progress to a new context ID here.
                self._turn_context_id = "moved"

            async def _connect(self):
                events.append("connect")

        service = StubService()

        await GuardedElevenLabsTTSService._recycle_websocket(service)

        self.assertEqual(events, ["disconnect", "connect"])
        self.assertEqual(service._live_ctxs, set())
        self.assertEqual(service._recent_closes, [])
        self.assertIsNone(service._pending_close_ctx)
        self.assertEqual(service._interrupts_since_tts, 0)
        # The reply keeps its context, so the end of its turn closes the one it spoke on.
        self.assertEqual(service._turn_context_id, "reply")

    def guarded(self):
        tts = build_tts_service(elevenlabs_session(), app_config())
        tts._websocket = FakeSocket()
        return tts

    async def test_a_reply_that_spoke_nothing_ends_its_turn_without_a_close(self):
        # The say-filter silences a reply with no say block whole, but its turn
        # still starts and ends; the server never opened its context.
        tts = self.guarded()
        for reply in ("silent-1", "silent-2", "silent-3"):
            tts._turn_context_id = reply
            await tts.on_turn_context_completed()
            self.assertIsNone(tts._turn_context_id)
        self.assertEqual(tts._websocket.sent, [])
        self.assertEqual(list(tts._recent_closes), [])

        # A reply that spoke closes its context, and the close counts.
        tts._live_ctxs.add("spoken")
        tts._turn_context_id = "spoken"
        await tts.on_turn_context_completed()
        self.assertEqual(tts._websocket.sent, [{"context_id": "spoken", "close_context": True}])
        self.assertEqual(len(tts._recent_closes), 1)

    async def test_a_reply_s_later_sentences_never_recycle_the_socket(self):
        tts = self.guarded()
        # Two older contexts are closed and still await their isFinal.
        tts._live_ctxs.update({"old-1", "old-2"})
        available: set[str] = set()

        async def create(context_id):
            available.add(context_id)

        async def speak(text, context_id):
            return [frame async for frame in tts.run_tts(text, context_id)]

        recycle = AsyncMock()
        with (
            patch.object(tts, "_recycle_websocket", recycle),
            patch.object(tts, "audio_context_available", side_effect=lambda ctx: ctx in available),
            patch.object(tts, "create_audio_context", side_effect=create),
            patch.object(tts, "start_ttfb_metrics", AsyncMock()),
            patch.object(tts, "start_tts_usage_metrics", AsyncMock()),
        ):
            await speak("Hello there. ", "reply")
            # The reply's own context makes three live; its second sentence opens nothing.
            await speak("How are you? ", "reply")
            recycle.assert_not_awaited()
            # Closes piling up mid-reply do not cut it off either.
            tts._recent_closes.extend([0.0, 0.0, 0.0])
            tts._prune_closes = lambda: None
            await speak("Bye. ", "reply")
            recycle.assert_not_awaited()
            # A context still to open is guarded as before.
            await speak("Next. ", "next-reply")
            recycle.assert_awaited()
        self.assertEqual(
            [msg.get("text") for msg in tts._websocket.sent if msg.get("context_id") == "reply"],
            [" ", "Hello there. ", "How are you? ", "Bye. "],
        )

    async def test_a_reconnect_pipecat_makes_itself_forgets_the_old_socket_s_contexts(self):
        tts = self.guarded()
        tts._live_ctxs.update({"old-1", "old-2"})
        tts._pending_close_ctx = "old-2"
        # Pipecat runs this on every disconnect, its own reconnects included.
        tts._clear_connection_state()
        self.assertEqual(tts._live_ctxs, set())
        self.assertIsNone(tts._pending_close_ctx)

        # A reply that finds the socket gone connects in place; the new
        # connection's reset must not lose the reply's own context.
        tts._live_ctxs.add("old-3")
        tts._websocket = None
        new_socket = FakeSocket()

        async def connect():
            tts._clear_connection_state()
            tts._websocket = new_socket

        available: set[str] = set()

        async def create(context_id):
            available.add(context_id)

        with (
            patch.object(tts, "_connect", side_effect=connect),
            patch.object(tts, "audio_context_available", side_effect=lambda ctx: ctx in available),
            patch.object(tts, "create_audio_context", side_effect=create),
            patch.object(tts, "start_ttfb_metrics", AsyncMock()),
            patch.object(tts, "start_tts_usage_metrics", AsyncMock()),
        ):
            _ = [frame async for frame in tts.run_tts("Hello. ", "reply")]
        self.assertEqual(tts._live_ctxs, {"reply"})
        self.assertEqual([msg.get("context_id") for msg in new_socket.sent], ["reply", "reply"])
        # So the end of its turn still closes it.
        tts._turn_context_id = "reply"
        await tts.on_turn_context_completed()
        self.assertEqual(new_socket.sent[-1], {"context_id": "reply", "close_context": True})

class FastVoiceCallerLineTests(unittest.IsolatedAsyncioTestCase):
    """The orb shows each interim transcript in place of the last, so each carries the caller's line so far."""

    async def test_each_interim_transcript_carries_the_line_so_far_for_its_item(self):
        from pipecat.frames.frames import InterimTranscriptionFrame
        from pipecat.services.openai.realtime.llm import OpenAIRealtimeLLMService
        from types import SimpleNamespace

        service = build_realtime_service(openai_session(), app_config())
        service.push_frame = AsyncMock()

        def delta(item_id, text):
            return SimpleNamespace(item_id=item_id, delta=text)

        for evt in (delta("a", "What did"), delta("a", " we talk"), delta("b", "Hi"), delta("a", " about?")):
            await service._handle_evt_input_audio_transcription_delta(evt)
        lines = [call.args[0].text for call in service.push_frame.await_args_list]
        self.assertEqual(lines, ["What did", "What did we talk", "Hi", "What did we talk about?"])
        for call in service.push_frame.await_args_list:
            self.assertIsInstance(call.args[0], InterimTranscriptionFrame)
            self.assertEqual(call.kwargs["direction"], FrameDirection.UPSTREAM)

        # The completed transcript ends the item's line; a new turn starts afresh.
        with patch.object(OpenAIRealtimeLLMService, "handle_evt_input_audio_transcription_completed", AsyncMock()) as base:
            await service.handle_evt_input_audio_transcription_completed(SimpleNamespace(item_id="a", transcript="x"))
        base.assert_awaited_once()
        service.push_frame.reset_mock()
        await service._handle_evt_input_audio_transcription_delta(delta("a", "Next"))
        self.assertEqual(service.push_frame.await_args.args[0].text, "Next")

    async def test_lines_whose_transcript_never_completed_are_not_kept_for_ever(self):
        from types import SimpleNamespace

        service = build_realtime_service(openai_session(), app_config())
        service.push_frame = AsyncMock()
        for n in range(20):
            await service._handle_evt_input_audio_transcription_delta(SimpleNamespace(item_id=f"i{n}", delta="x"))
        self.assertLessEqual(len(service._caller_lines), service._CALLER_LINES_KEPT)
        self.assertIn("i19", service._caller_lines)

    async def test_the_receive_loop_sends_the_line_so_far(self):
        # Through Pipecat's own dispatch, so a renamed handler would fail here.
        import json as _json
        from pipecat.frames.frames import InterimTranscriptionFrame

        def delta(text):
            return _json.dumps(
                {
                    "type": "conversation.item.input_audio_transcription.delta",
                    "event_id": "e",
                    "item_id": "a",
                    "content_index": 0,
                    "delta": text,
                }
            )

        class Socket:
            def __init__(self, messages):
                self._messages = list(messages)

            def __aiter__(self):
                return self

            async def __anext__(self):
                if not self._messages:
                    raise StopAsyncIteration
                return self._messages.pop(0)

        service = build_realtime_service(openai_session(), app_config())
        service.push_frame = AsyncMock()
        service._websocket = Socket([delta("What is"), delta(" my name?")])
        await service._receive_task_handler()
        interims = [
            call.args[0].text
            for call in service.push_frame.await_args_list
            if isinstance(call.args[0], InterimTranscriptionFrame)
        ]
        self.assertEqual(interims, ["What is", "What is my name?"])


class RealtimeContextPayloadTests(unittest.TestCase):
    """The chat context the gateway sends is held to the voice bot's own ceilings, newest kept."""

    def test_only_well_formed_messages_within_the_ceilings(self):
        from voice_bot import models

        payload = {
            "messages": [{"role": "system", "text": "no"}, {"role": "user", "text": "  "}, "junk", {"role": "user"}]
            + [{"role": "user" if n % 2 == 0 else "assistant", "text": f"{n}:" + "x" * 9_000} for n in range(30)],
            "summary": "s" * 10_000,
        }
        context = models.realtime_context_from_payload(payload)
        texts = [message.text for message in context.messages]
        self.assertTrue(all(len(text) <= models.CONTEXT_MESSAGE_MAX_CHARS for text in texts))
        self.assertLessEqual(sum(len(text) for text in texts), models.CONTEXT_MAX_CHARS)
        self.assertLessEqual(len(texts), models.CONTEXT_MAX_MESSAGES)
        self.assertTrue(texts[-1].startswith("29:"))
        self.assertEqual({message.role for message in context.messages}, {"user", "assistant"})
        self.assertLessEqual(len(context.summary), models.CONTEXT_SUMMARY_MAX_CHARS)
        self.assertIsNone(models.realtime_context_from_payload({"messages": []}))
        self.assertIsNone(models.realtime_context_from_payload("nope"))

    def test_the_session_reads_the_opening_and_the_context_and_keeps_the_context_off_its_public_view(self):
        session = SessionDescriptor.from_payload(
            {
                "agentId": "main",
                "sessionKey": "agent:main:chat:c1",
                "realtimeMode": True,
                "realtimeOpening": "Hi, I'm Fast Chat. I can check things with Mai.",
                "realtimeContext": {"messages": [{"role": "user", "text": "What's on today?"}]},
            },
            app_config(),
        )
        self.assertEqual(session.realtime_opening, "Hi, I'm Fast Chat. I can check things with Mai.")
        self.assertEqual(session.realtime_context.messages[0].text, "What's on today?")
        self.assertNotIn("realtime_context", session.public_dict())
        # A runtime that predates the connection cues sends none.
        self.assertIsNone(session.connection_cues)

    def test_the_session_reads_the_connection_cues_and_keeps_a_reconnect_s_none_from_start_to_socket(self):
        from voice_bot import models

        def read(cues, **fields):
            return SessionDescriptor.from_payload(
                {"agentId": "main", "sessionKey": "agent:main:chat:c1", "connectionCues": cues, **fields},
                app_config(),
            )

        chained = ["Un instant, connexion en cours.", "Je vous écoute, allez-y !"]
        self.assertEqual(read(chained).connection_cues, chained)
        french = ["Bonjour, je suis Fast Chat. Je peux vérifier des choses avec Mai.", "Je vous écoute."]
        self.assertEqual(read(french, realtimeMode=True).connection_cues, french)
        # A reconnect's empty list is the runtime's answer, not a missing one.
        reconnect = read([])
        self.assertEqual(reconnect.connection_cues, [])
        # /start keeps the session as its model_dump, and the socket reads it back from there.
        stored = {**reconnect.model_dump(exclude_none=True), "_prepared_session": True}
        self.assertEqual(SessionDescriptor.from_payload(stored, app_config()).connection_cues, [])
        # What is not a list of lines is no cues at all; a line that is not text is dropped, and each is clipped.
        self.assertIsNone(read("Hello").connection_cues)
        self.assertIsNone(read({"0": "Hello"}).connection_cues)
        self.assertEqual(
            read(["  Hi.  ", 3, None, "", "x" * 500]).connection_cues, ["Hi.", "x" * models.OPENING_MAX_CHARS]
        )
        self.assertEqual(len(read(["a", "b", "c", "d", "e", "f"]).connection_cues), models.CUES_MAX)

    def test_the_session_reads_the_cues_a_runtime_from_before_the_chained_cues_names_realtime_cues(self):
        # A runtime built from main between the realtime cues and the cues for every call (2026-11-17) sends them as
        # realtimeCues, on a Fast voice call only.
        def read(**fields):
            return SessionDescriptor.from_payload(
                {"agentId": "main", "sessionKey": "agent:main:chat:c1", **fields}, app_config()
            )

        french = ["Bonjour, je suis Fast Chat. Je peux vérifier des choses avec Mai.", "Je vous écoute."]
        self.assertEqual(read(realtimeMode=True, realtimeCues=french).connection_cues, french)
        self.assertEqual(read(realtimeMode=True, realtimeCues=[]).connection_cues, [])
        # The new name wins when a runtime sends both.
        self.assertEqual(read(realtimeMode=True, realtimeCues=["Old."], connectionCues=french).connection_cues, french)
        # A chained call was never sent that name, and does not take it.
        self.assertIsNone(read(realtimeCues=[]).connection_cues)


if __name__ == "__main__":
    unittest.main()
