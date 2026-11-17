"""A realtime call switches language once the agent agrees (set_language, a call on mai, 2026-11-17).

The caller asked for the call in French and the agent agreed, but the voice
went on speaking and transcribing English. The runtime offers set_language
only to a voice-bot that announces fast-voice-language-v1, and the voice-bot
runs it itself (fast_voice_tools.py SET_LANGUAGE) on the call's realtime
service (providers._FastChatRealtimeMixin.set_language): one session update
with only the instructions and the transcription language, never the voice,
on OpenAI and on xAI alike, and the service's own settings take both, so a
new connection's full session is in the new language too.
"""

import logging
import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.services.openai.realtime import events as realtime_events
from pipecat.services.xai.realtime import events as grok_events
from pipecat.services.xai.realtime.llm import GrokRealtimeLLMService

from voice_bot.config import load_config
from voice_bot.control import player_one
from voice_bot.control.player_one import PlayerOneControlError, report_voice_language
from voice_bot.fast_voice_tools import (
    LANGUAGE_NOT_SET_OUTPUT,
    SET_LANGUAGE,
    FastVoiceTools,
    language_set_output,
)
from voice_bot.models import SessionDescriptor
from voice_bot.providers import build_realtime_service
from voice_bot.realtime_language import (
    OPENAI_REALTIME_TRANSCRIPTION_LANGUAGES,
    REALTIME_LANGUAGE_LABELS,
    call_language,
)
from voice_bot.wire import CAPABILITY_FAST_VOICE_LANGUAGE, TUNNEL_CAPABILITIES

LOOK_UP = {
    "name": "look_up",
    "description": "Search what the agent knows.",
    "parameters": {"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]},
}
SET_LANGUAGE_TOOL = {
    "name": "set_language",
    "description": "Switch the call to another language.",
    "parameters": {
        "type": "object",
        "properties": {"language": {"type": "string", "description": "A two-letter code."}},
        "required": ["language"],
    },
}


def app_config():
    with patch.dict(os.environ, {}, clear=True):
        return load_config()


def openai_session(**overrides) -> SessionDescriptor:
    values = {
        "agent_id": "pip",
        "session_key": "agent:pip:voice:call-1",
        "gateway_id": "gw-1",
        "llm_provider": "openai-compatible",
        "stt_provider": "openai",
        "stt_model": "gpt-transcribe",
        "stt_language": "en",
        "stt_api_key": "sk-test",  # pragma: allowlist secret
        "tts_provider": "openai",
        "tts_model": "gpt-4o-mini-tts",
        "tts_api_key": "sk-test",  # pragma: allowlist secret
        "realtime_mode": True,
        "realtime_model": "gpt-realtime",
        "realtime_voice": "marin",
        "realtime_instructions": "You are Fast Chat for Pip.",
        "realtime_tools": [LOOK_UP, SET_LANGUAGE_TOOL],
    }
    values.update(overrides)
    return SessionDescriptor(**values)


def xai_session(**overrides) -> SessionDescriptor:
    values = {
        "stt_provider": "xai",
        "stt_model": "grok-voice-transcribe-2.0",
        "stt_api_key": "xai-test",  # pragma: allowlist secret
        "tts_provider": "xai",
        "tts_model": "grok-tts",
        "tts_api_key": "xai-test",  # pragma: allowlist secret
        "realtime_model": "grok-voice-think-fast-2.0",
        "realtime_voice": "Rex",
    }
    values.update(overrides)
    return openai_session(**values)


def live(service):
    """A service whose connection has its session: a switch goes to it at once."""
    service.send_client_event = AsyncMock()
    service._session_sent = True
    service._api_session_ready = True
    return service


def sent(service):
    return [call.args[0] for call in service.send_client_event.await_args_list]


def dumped(event) -> dict:
    # As Pipecat sends every client event (send_client_event).
    return event.model_dump(exclude_none=True)


class LanguageTableTests(unittest.TestCase):
    def test_every_language_openai_transcription_lists_has_a_name_for_the_instructions(self):
        self.assertEqual(set(REALTIME_LANGUAGE_LABELS), set(OPENAI_REALTIME_TRANSCRIPTION_LANGUAGES))
        self.assertEqual(REALTIME_LANGUAGE_LABELS["fr"], "French")

    def test_a_call_takes_a_listed_code_or_a_regional_tag_of_one_and_nothing_else(self):
        cases = {"fr": "fr", "FR": "fr", " fr-CA ": "fr", "pt_BR": "pt", "ja": "ja"}
        for given, language in cases.items():
            with self.subTest(given=given):
                self.assertEqual(call_language(given), language)
        for given in ("", None, "French", "xx", "klingon", "zqsudw0xdruwhfol0rvmrpmq"):
            with self.subTest(given=given):
                self.assertIsNone(call_language(given))

    def test_a_call_started_in_a_listed_language_is_told_that_language(self):
        # Before, only seven languages had a name, and a Japanese call was told to speak English.
        service = build_realtime_service(openai_session(stt_language="ja"), app_config())
        self.assertIn("Always respond in Japanese.", service._settings.session_properties.instructions)

    def test_the_capability_is_announced(self):
        self.assertEqual(CAPABILITY_FAST_VOICE_LANGUAGE, "fast-voice-language-v1")
        self.assertIn(CAPABILITY_FAST_VOICE_LANGUAGE, TUNNEL_CAPABILITIES)


class OpenAILanguageSwitchTests(unittest.IsolatedAsyncioTestCase):
    def service(self, **overrides):
        return live(build_realtime_service(openai_session(**overrides), app_config()))

    async def test_a_switch_sends_one_update_with_only_the_instructions_and_the_transcription_language(self):
        service = self.service()
        self.assertEqual(await service.set_language("fr"), "fr")
        events = sent(service)
        self.assertEqual(len(events), 1)
        self.assertIsInstance(events[0], realtime_events.SessionUpdateEvent)
        session = dumped(events[0])["session"]
        self.assertEqual(set(session), {"type", "instructions", "audio"})
        self.assertEqual(session["audio"], {"input": {"transcription": {"model": "gpt-transcribe", "language": "fr"}}})
        self.assertIn("You are Fast Chat for Pip.", session["instructions"])
        self.assertIn("Always respond in French. The user speaks French.", session["instructions"])
        self.assertNotIn("English", session["instructions"])
        # Never the voice: OpenAI refuses a voice change after the first audio, and the call would end.
        self.assertNotIn("voice", str(session["audio"]))
        self.assertNotIn("tools", session)

    async def test_a_new_connection_s_full_session_is_in_the_new_language(self):
        service = self.service()
        await service.set_language("fr")
        service.send_client_event.reset_mock()
        # A new connection: its own full session update, from the service's settings.
        await service._handle_evt_session_created(SimpleNamespace())
        session = dumped(sent(service)[-1])["session"]
        self.assertEqual(session["audio"]["input"]["transcription"]["language"], "fr")
        self.assertEqual(session["audio"]["output"]["voice"], "marin")
        self.assertIn("Always respond in French.", session["instructions"])
        # Once the call holds a context, Pipecat sends the top-level instruction: it is in French too.
        service._session_sent = False
        service._context = LLMContext()
        await service._send_session_update()
        self.assertIn("Always respond in French.", dumped(sent(service)[-1])["session"]["instructions"])

    async def test_an_unknown_code_changes_nothing(self):
        service = self.service()
        before = service._settings.session_properties.instructions
        for code in ("", "French", "xx", "zqsudw0xdruwhfol0rvmrpmq"):
            with self.subTest(code=code):
                self.assertIsNone(await service.set_language(code))
        self.assertEqual(sent(service), [])
        self.assertEqual(service._settings.session_properties.instructions, before)
        self.assertEqual(service._settings.session_properties.audio.input.transcription.language, "en")

    async def test_a_connection_not_yet_set_or_already_ended_is_sent_nothing_but_keeps_the_language(self):
        for state in ("not_set", "ended"):
            with self.subTest(state=state):
                service = self.service()
                if state == "not_set":
                    service._session_sent = False
                else:
                    service.connection_ended = True
                self.assertEqual(await service.set_language("de"), "de")
                self.assertEqual(sent(service), [])
                properties = service._settings.session_properties
                self.assertEqual(properties.audio.input.transcription.language, "de")
                self.assertIn("Always respond in German.", properties.instructions)


class XaiLanguageSwitchTests(unittest.IsolatedAsyncioTestCase):
    def service(self, **overrides):
        return live(build_realtime_service(xai_session(**overrides), app_config()))

    async def test_a_switch_sends_one_update_with_only_the_instructions_and_the_transcription_hint(self):
        service = self.service()
        self.assertEqual(await service.set_language("fr-FR"), "fr")
        events = sent(service)
        self.assertEqual(len(events), 1)
        self.assertIsInstance(events[0], grok_events.SessionUpdateEvent)
        session = dumped(events[0])["session"]
        # xAI's defaults (the voice "eve", server VAD with its own pause) do not ride along.
        self.assertEqual(set(session), {"instructions", "audio"})
        self.assertEqual(
            session["audio"], {"input": {"transcription": {"model": "grok-transcribe", "language_hint": "fr"}}}
        )
        self.assertIn("Always respond in French.", session["instructions"])

    async def test_a_new_connection_s_full_session_is_in_the_new_language_with_its_own_voice(self):
        service = self.service()
        await service.set_language("fr")
        service.send_client_event.reset_mock()
        service._session_sent = False
        await service._send_session_update()
        session = dumped(sent(service)[-1])["session"]
        self.assertEqual(session["audio"]["input"]["transcription"]["language_hint"], "fr")
        self.assertEqual(session["voice"], "rex")
        self.assertIn("Always respond in French.", session["instructions"])

    async def test_an_unknown_code_changes_nothing(self):
        service = self.service()
        self.assertIsNone(await service.set_language("klingon"))
        self.assertEqual(sent(service), [])
        self.assertEqual(service._settings.session_properties.audio.input.transcription.language_hint, "en")


class SetLanguageToolTests(unittest.IsolatedAsyncioTestCase):
    def call(self, arguments):
        return SimpleNamespace(
            function_name=SET_LANGUAGE, tool_call_id="tc-1", arguments=arguments, result_callback=AsyncMock()
        )

    async def test_it_is_registered_only_when_the_call_was_offered_it(self):
        offered = build_realtime_service(openai_session(), app_config())
        tools = FastVoiceTools(openai_session())
        tools.register(offered)
        self.assertEqual(offered._functions[SET_LANGUAGE].handler, tools._set_language)
        self.assertIs(offered._functions[SET_LANGUAGE].cancel_on_interruption, False)
        not_offered = build_realtime_service(openai_session(realtime_tools=[LOOK_UP]), app_config())
        FastVoiceTools(openai_session(realtime_tools=[LOOK_UP])).register(not_offered)
        self.assertNotIn(SET_LANGUAGE, not_offered._functions)

    async def test_it_runs_on_the_call_s_service_never_over_the_tunnel_and_tells_the_model_it_switched(self):
        for build in (openai_session, xai_session):
            with self.subTest(provider=build.__name__):
                service = live(build_realtime_service(build(), app_config()))
                run_tool = AsyncMock()
                tools = FastVoiceTools(build(), run_tool=run_tool)
                tools.register(service)
                params = self.call({"language": "fr"})
                await tools._set_language(params)
                params.result_callback.assert_awaited_once_with(
                    "The call is in French now: speak and listen in French."
                )
                self.assertEqual(language_set_output("French"), "The call is in French now: speak and listen in French.")
                self.assertEqual(len(sent(service)), 1)
                run_tool.assert_not_awaited()

    async def test_an_unknown_code_is_answered_so_and_nothing_changes(self):
        service = live(build_realtime_service(openai_session(), app_config()))
        tools = FastVoiceTools(openai_session())
        tools.register(service)
        for arguments in ({"language": "klingon"}, {}, None):
            with self.subTest(arguments=arguments):
                params = self.call(arguments)
                await tools._set_language(params)
                params.result_callback.assert_awaited_once_with(LANGUAGE_NOT_SET_OUTPUT)
        self.assertEqual(sent(service), [])

    async def test_the_log_carries_the_code_only_once_the_call_takes_it(self):
        service = live(build_realtime_service(openai_session(), app_config()))
        tools = FastVoiceTools(openai_session())
        tools.register(service)
        with self.assertLogs("voice_bot.fast_voice_tools", level=logging.INFO) as logs:
            await tools._set_language(self.call({"language": "fr"}))
            await tools._set_language(self.call({"language": "zebrapassword"}))
        line = "\n".join(logs.output)
        self.assertIn("fast voice tool set_language call=tc-1 outcome=ok language=fr", line)
        self.assertIn("fast voice tool set_language call=tc-1 outcome=not_set", line)
        self.assertNotIn("zebra", line)


class LanguageReportTests(unittest.IsolatedAsyncioTestCase):
    """The runtime is told of a switch, so a reconnect of the call opens in it (runtime/src/voice/call-language.ts).

    Only the voice-bot's realtime session knew the call's new language, and a
    call the browser reconnected came back in English.
    """

    def call(self, arguments):
        return SimpleNamespace(
            function_name=SET_LANGUAGE, tool_call_id="tc-1", arguments=arguments, result_callback=AsyncMock()
        )

    def marked_session(self, **overrides):
        return openai_session(**{"call_id": "call-1", "instance_id": "attempt-1", "language_report": True, **overrides})

    def tools_on_live_service(self, session, report):
        service = live(build_realtime_service(session, app_config()))
        tools = FastVoiceTools(session, run_tool=AsyncMock(), report_language=report)
        tools.register(service)
        return tools

    async def test_a_switch_on_a_call_the_runtime_marked_is_reported_once_after_the_voice_has_its_answer(self):
        order = []
        session = self.marked_session()
        report = AsyncMock(side_effect=lambda *_args: order.append("reported"))
        tools = self.tools_on_live_service(session, report)
        params = self.call({"language": "fr-CA"})
        params.result_callback.side_effect = lambda *_args, **_kwargs: order.append("answered")
        with self.assertLogs("voice_bot.fast_voice_tools", level=logging.INFO) as logs:
            await tools._set_language(params)
        report.assert_awaited_once_with(session, "fr")
        self.assertEqual(order, ["answered", "reported"])
        self.assertIn("the runtime keeps the call's language fr for a reconnect", "\n".join(logs.output))

    async def test_nothing_is_reported_on_a_call_the_runtime_did_not_mark_or_for_a_code_the_call_does_not_take(self):
        report = AsyncMock()
        unmarked = openai_session(call_id="call-1", instance_id="attempt-1")
        await self.tools_on_live_service(unmarked, report)._set_language(self.call({"language": "fr"}))
        await self.tools_on_live_service(self.marked_session(), report)._set_language(self.call({"language": "klingon"}))
        report.assert_not_awaited()

    async def test_a_report_that_fails_leaves_the_tool_s_answer_and_the_switch_as_they_are(self):
        refusals = (
            PlayerOneControlError("unknown control action: language", 400),
            PlayerOneControlError("Control request language timed out"),
            RuntimeError("the tunnel went away"),
        )
        for refusal in refusals:
            with self.subTest(refusal=str(refusal)):
                report = AsyncMock(side_effect=refusal)
                tools = self.tools_on_live_service(self.marked_session(), report)
                params = self.call({"language": "fr"})
                with self.assertLogs("voice_bot.fast_voice_tools", level=logging.WARNING) as logs:
                    await tools._set_language(params)
                params.result_callback.assert_awaited_once_with(language_set_output("French"))
                report.assert_awaited_once()
                self.assertIn("the runtime was not told the call is in fr", "\n".join(logs.output))

    async def test_the_report_names_the_call_and_its_attempt_and_goes_as_control_language(self):
        request = AsyncMock(return_value={"ok": True, "language": "fr"})
        with patch.object(player_one, "_tunnel_request", request):
            await report_voice_language(self.marked_session(), "fr")
            for missing in ({"call_id": None}, {"instance_id": None}):
                with self.subTest(missing=missing), self.assertRaises(PlayerOneControlError) as raised:
                    await report_voice_language(self.marked_session(**missing), "fr")
                self.assertTrue(raised.exception.not_sent)
        request.assert_awaited_once()
        _session, action, body = request.await_args.args
        self.assertEqual(action, "language")
        self.assertEqual(
            body,
            {"sessionKey": "agent:pip:voice:call-1", "callId": "call-1", "instanceId": "attempt-1", "language": "fr"},
        )

    def test_only_a_call_the_runtime_marked_reports(self):
        base = {"agentId": "pip", "sessionKey": "agent:pip:voice:call-1", "callId": "call-1", "gatewayId": "gw"}
        config = app_config()
        self.assertTrue(SessionDescriptor.from_payload({**base, "languageReport": True}, config).language_report)
        self.assertFalse(SessionDescriptor.from_payload(base, config).language_report)
        self.assertFalse(SessionDescriptor.from_payload({**base, "languageReport": "yes"}, config).language_report)


if __name__ == "__main__":
    unittest.main()
