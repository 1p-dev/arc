"""A realtime call on xAI's realtime voice model (2026-11-16, fast-voice-any-provider).

The runtime offers xAI's row on the Realtime list only to a voice-bot that
announces realtime-xai-v1, and a realtime call on it names xAI both ways. The
call is built on Pipecat's GrokRealtimeLLMService with the same behaviour as
on OpenAI (providers._FastChatRealtimeMixin): its session set once, an error
that ends the connection, the chat replayed, and tool results answered.
"""

import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from pipecat.services.xai.realtime import events as grok_events
from pipecat.services.xai.realtime.llm import GrokRealtimeLLMService

from voice_bot.config import load_config
from voice_bot.failures import VoiceConfigurationError, validate_voice_session_configuration
from voice_bot.models import SessionDescriptor, realtime_context_from_payload
from voice_bot.providers import (
    FAST_CHAT_REALTIME_SERVICES,
    FastVoiceGrokRealtimeLLMService,
    build_realtime_service,
)
from voice_bot.wire import CAPABILITY_REALTIME_XAI, TUNNEL_CAPABILITIES


def app_config():
    with patch.dict(os.environ, {}, clear=True):
        return load_config()


def xai_session(**overrides) -> SessionDescriptor:
    values = {
        "agent_id": "pip",
        "session_key": "agent:pip:voice:call-1",
        "llm_provider": "openai-compatible",
        "stt_provider": "xai",
        "stt_model": "grok-voice-transcribe-2.0",
        "stt_language": "en",
        "stt_api_key": "xai-test",  # pragma: allowlist secret
        "tts_provider": "xai",
        "tts_model": "grok-tts",
        "tts_api_key": "xai-test",  # pragma: allowlist secret
        "realtime_mode": True,
        "realtime_model": "grok-voice-think-fast-2.0",
        "realtime_voice": "Rex",
        "realtime_instructions": "You are Fast Chat for Pip.",
    }
    values.update(overrides)
    return SessionDescriptor(**values)


class XaiRealtimeBuildTests(unittest.TestCase):
    def test_a_realtime_call_on_xai_is_built_on_grok_with_its_voice_model_and_instructions(self):
        service = build_realtime_service(xai_session(), app_config())
        self.assertIsInstance(service, FastVoiceGrokRealtimeLLMService)
        self.assertIsInstance(service, GrokRealtimeLLMService)
        self.assertIsInstance(service, FAST_CHAT_REALTIME_SERVICES)
        self.assertEqual(service.api_key, "xai-test")
        self.assertEqual(service._settings.model, "grok-voice-think-fast-2.0")
        properties = service._settings.session_properties
        self.assertEqual(properties.voice, "rex")
        self.assertIn("You are Fast Chat for Pip.", properties.instructions)
        self.assertEqual(properties.turn_detection.type, "server_vad")
        transcription = properties.audio.input.transcription
        self.assertEqual(transcription.model, "grok-transcribe")
        self.assertEqual(transcription.language_hint, "en")

    def test_the_defaults_when_the_session_names_no_model_or_voice(self):
        service = build_realtime_service(xai_session(realtime_model=None, realtime_voice=None), app_config())
        self.assertEqual(service._settings.model, "grok-voice-think-fast-2.0")
        self.assertEqual(service._settings.session_properties.voice, "eve")

    def test_an_openai_realtime_call_is_built_as_before(self):
        session = xai_session(
            stt_provider="openai",
            stt_model="gpt-transcribe",
            tts_provider="openai",
            tts_model="gpt-4o-mini-tts",
            realtime_model="gpt-realtime",
            realtime_voice="marin",
        )
        service = build_realtime_service(session, app_config())
        self.assertNotIsInstance(service, FastVoiceGrokRealtimeLLMService)
        self.assertIsInstance(service, FAST_CHAT_REALTIME_SERVICES)


class XaiRealtimeSessionCheckTests(unittest.TestCase):
    def test_a_realtime_call_on_xai_both_ways_with_its_key_passes(self):
        validate_voice_session_configuration(xai_session(), app_config())

    def test_a_realtime_call_split_across_providers_is_refused(self):
        with self.assertRaises(VoiceConfigurationError) as raised:
            validate_voice_session_configuration(
                xai_session(tts_provider="openai", tts_model="gpt-4o-mini-tts"), app_config()
            )
        self.assertEqual(raised.exception.failure.code, "voice_realtime_provider_mismatch")

    def test_a_realtime_call_on_xai_without_a_key_is_refused(self):
        with self.assertRaises(VoiceConfigurationError) as raised:
            validate_voice_session_configuration(xai_session(stt_api_key=None, tts_api_key=None), app_config())
        self.assertEqual(raised.exception.failure.code, "voice_provider_missing_credential")
        self.assertEqual(raised.exception.failure.provider, "xai")

    def test_the_capability_is_announced(self):
        self.assertEqual(CAPABILITY_REALTIME_XAI, "realtime-xai-v1")
        self.assertIn(CAPABILITY_REALTIME_XAI, TUNNEL_CAPABILITIES)


class XaiRealtimeBehaviourTests(unittest.IsolatedAsyncioTestCase):
    def service(self, **overrides):
        service = build_realtime_service(xai_session(**overrides), app_config())
        service.send_client_event = AsyncMock()
        return service

    async def test_the_session_is_sent_once_per_connection(self):
        service = self.service()
        with patch.object(GrokRealtimeLLMService, "_send_session_update", new=AsyncMock()) as sent:
            await service._send_session_update()
            await service._send_session_update()
            self.assertEqual(sent.await_count, 1)

    async def test_an_error_event_ends_the_connection(self):
        service = self.service()
        with patch.object(GrokRealtimeLLMService, "_handle_evt_error", new=AsyncMock()):
            await service._handle_evt_error(SimpleNamespace(error=None))
        self.assertTrue(service.connection_ended)

    async def test_the_chat_is_replayed_as_grok_items_once_its_session_is_set(self):
        context = realtime_context_from_payload(
            {
                "messages": [
                    {"role": "user", "text": "Book the dentist for Tuesday."},
                    {"role": "assistant", "text": "Booked for Tuesday at 10."},
                ],
                "summary": "Earlier they planned the week.",
            }
        )
        service = self.service(realtime_context=context)
        with patch.object(GrokRealtimeLLMService, "_handle_evt_session_updated", new=AsyncMock()):
            await service._handle_evt_session_updated(SimpleNamespace())
            await service._handle_evt_session_updated(SimpleNamespace())
        sent = [call.args[0] for call in service.send_client_event.await_args_list]
        self.assertEqual(len(sent), 3)
        self.assertTrue(all(isinstance(event, grok_events.ConversationItemCreateEvent) for event in sent))
        self.assertEqual([event.item.role for event in sent], ["system", "user", "assistant"])
        self.assertEqual(service.context_item_ids, {event.item.id for event in sent})

    async def test_a_tool_result_counts_as_answered_once_a_response_takes_it_in(self):
        service = self.service()
        service._open_function_calls.add("call-1")
        frame = SimpleNamespace(tool_call_id="call-1", result={"ok": True}, properties=None)
        with patch.object(GrokRealtimeLLMService, "_handle_function_call_result", new=AsyncMock()):
            await service._handle_function_call_result(frame)
        self.assertTrue(service.results_unanswered)
        added = SimpleNamespace(item=SimpleNamespace(type="function_call_output", call_id="call-1", id="item-1"))
        with patch.object(GrokRealtimeLLMService, "_handle_evt_conversation_item_added", new=AsyncMock()):
            await service._handle_evt_conversation_item_added(added)
        self.assertTrue(service.results_unanswered)
        with patch.object(GrokRealtimeLLMService, "_handle_evt_response_created", new=AsyncMock()):
            await service._handle_evt_response_created(SimpleNamespace())
        self.assertFalse(service.results_unanswered)


class AgentUpdateTests(unittest.IsolatedAsyncioTestCase):
    """The agent's mid-call update is told once, as one response's own instructions (runtime voice/realtime-update.ts)."""

    def service(self):
        service = build_realtime_service(xai_session(), app_config())
        service.send_client_event = AsyncMock()
        service._api_session_ready = True
        return service

    def sent(self, service):
        return [call.args[0] for call in service.send_client_event.await_args_list]

    async def test_an_update_while_nobody_speaks_is_one_response_with_it_as_its_instructions(self):
        service = self.service()
        self.assertTrue(await service.tell_update("Mai says the mailbox has two new messages."))
        sent = self.sent(service)
        self.assertEqual(len(sent), 1)
        self.assertIsInstance(sent[0], grok_events.ResponseCreateEvent)
        instructions = sent[0].response.instructions
        # The session's own instructions stay, and the update is what to say now.
        self.assertIn("You are Fast Chat for Pip.", instructions)
        self.assertIn("Mai says the mailbox has two new messages.", instructions)
        # Nothing goes into the conversation for a later response to take in again.
        self.assertFalse(any(isinstance(event, grok_events.ConversationItemCreateEvent) for event in sent))

    async def test_an_update_while_the_voice_speaks_waits_for_its_response_to_end_and_is_told_once(self):
        service = self.service()
        service._response_active = True
        await service.tell_update("An update.")
        self.assertEqual(self.sent(service), [])
        service._response_active = False
        with patch.object(GrokRealtimeLLMService, "_handle_evt_response_done", new=AsyncMock()):
            await service._handle_evt_response_done(SimpleNamespace())
        self.assertEqual(len(self.sent(service)), 1)
        with patch.object(GrokRealtimeLLMService, "_handle_evt_response_created", new=AsyncMock()):
            await service._handle_evt_response_created(SimpleNamespace())
        with patch.object(GrokRealtimeLLMService, "_handle_evt_response_done", new=AsyncMock()):
            await service._handle_evt_response_done(SimpleNamespace())
        self.assertEqual(len(self.sent(service)), 1)

    async def test_an_update_while_the_caller_speaks_waits_for_the_response_to_their_turn(self):
        service = self.service()
        with patch.object(GrokRealtimeLLMService, "_handle_evt_speech_started", new=AsyncMock()):
            await service._handle_evt_speech_started(SimpleNamespace())
        await service.tell_update("An update.")
        self.assertEqual(self.sent(service), [])
        with patch.object(GrokRealtimeLLMService, "_handle_evt_speech_stopped", new=AsyncMock()):
            await service._handle_evt_speech_stopped(SimpleNamespace())
        # The server answers their turn first; the update is told when that response is done.
        self.assertEqual(self.sent(service), [])
        with patch.object(GrokRealtimeLLMService, "_handle_evt_response_done", new=AsyncMock()):
            await service._handle_evt_response_done(SimpleNamespace())
        self.assertEqual(len(self.sent(service)), 1)

    async def test_two_updates_that_wait_are_told_in_one_response(self):
        service = self.service()
        service._response_active = True
        await service.tell_update("First.")
        await service.tell_update("Second.")
        service._response_active = False
        with patch.object(GrokRealtimeLLMService, "_handle_evt_response_done", new=AsyncMock()):
            await service._handle_evt_response_done(SimpleNamespace())
        sent = self.sent(service)
        self.assertEqual(len(sent), 1)
        self.assertIn("First.", sent[0].response.instructions)
        self.assertIn("Second.", sent[0].response.instructions)

    async def test_a_connection_that_cannot_take_it_says_so(self):
        service = self.service()
        service._api_session_ready = False
        self.assertFalse(await service.tell_update("An update."))
        self.assertEqual(self.sent(service), [])

    async def test_the_capability_is_announced(self):
        from voice_bot.wire import CAPABILITY_FAST_VOICE_UPDATE

        self.assertIn(CAPABILITY_FAST_VOICE_UPDATE, TUNNEL_CAPABILITIES)


if __name__ == "__main__":
    unittest.main()
