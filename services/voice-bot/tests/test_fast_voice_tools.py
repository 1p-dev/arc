"""Fast voice's tools on the voice-bot's side (voice_bot/fast_voice_tools.py).

The runtime declares the tools in no provider's format and runs each call
(runtime/src/voice/fast-voice-tools.ts, `control.tool`). These pin the
voice-bot's half: which declared tools a call keeps, what goes over the tunnel,
what the model is told for each answer the runtime gives, and that no argument
or output reaches the log.
"""

import asyncio
import logging
import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from pipecat.processors.aggregators.async_tool_messages import ASYNC_TOOL_INSTRUCTIONS

from voice_bot.config import load_config
from voice_bot.control import player_one
from voice_bot.control.player_one import TOOL_TIMEOUT_SECONDS, PlayerOneControlError, run_voice_tool
from voice_bot.fast_voice_tools import (
    CALL_ENDED_OUTPUT,
    NOT_RUN_OUTPUT,
    PIPECAT_TOOL_TIMEOUT_SECONDS,
    TOOLS_DOWN_OUTPUT,
    UNCONFIRMED_OUTPUT,
    FastVoiceTools,
    tools_schema,
)
from voice_bot.models import SessionDescriptor
from voice_bot.providers import build_realtime_service, realtime_instructions
from voice_bot.wire import CAPABILITY_FAST_VOICE_TOOLS, TUNNEL_CAPABILITIES

LOOK_UP = {
    "name": "look_up",
    "description": "Search what the agent knows.",
    "parameters": {
        "type": "object",
        "properties": {"query": {"type": "string", "description": "What to look for."}},
        "required": ["query"],
    },
}
ASK_AGENT = {
    "name": "ask_agent",
    "description": "Hand a request to the full agent.",
    "parameters": {
        "type": "object",
        "properties": {"request": {"type": "string", "description": "The request in full."}},
        "required": ["request"],
    },
}


def app_config():
    with patch.dict(os.environ, {}, clear=True):
        return load_config()


def session(**overrides) -> SessionDescriptor:
    payload = {
        "agentId": "main",
        "sessionKey": "agent:main:voice:abc",
        "callId": "call-1",
        "instanceId": "attempt-1",
        "gatewayId": "gw-1",
        "realtimeMode": True,
        "sttProvider": "openai",
        "sttModel": "gpt-transcribe",
        "sttApiKey": "sk-test",  # pragma: allowlist secret
        "ttsProvider": "openai",
        "ttsModel": "gpt-4o-mini-tts",
        "ttsApiKey": "sk-test",  # pragma: allowlist secret
        "realtimeTools": [LOOK_UP, ASK_AGENT],
    }
    payload.update(overrides)
    return SessionDescriptor.from_payload(payload, app_config())


def call(name="look_up", tool_call_id="tc-1", arguments=None):
    return SimpleNamespace(
        function_name=name,
        tool_call_id=tool_call_id,
        arguments=arguments if arguments is not None else {"query": "the zebra password"},
        result_callback=AsyncMock(),
    )


class SessionToolsTests(unittest.TestCase):
    def test_a_session_keeps_only_well_formed_tools_each_name_once(self):
        malformed = [
            "look_up",
            {"name": "", "description": "x", "parameters": LOOK_UP["parameters"]},
            {"name": "has space", "description": "x", "parameters": LOOK_UP["parameters"]},
            {"name": "no_description", "description": " ", "parameters": LOOK_UP["parameters"]},
            {"name": "not_an_object", "description": "x", "parameters": {"type": "string"}},
            {"name": "bad_properties", "description": "x", "parameters": {"type": "object", "properties": []}},
            {
                "name": "requires_unknown",
                "description": "x",
                "parameters": {"type": "object", "properties": {}, "required": ["missing"]},
            },
            {**LOOK_UP, "description": "A second look_up."},
        ]
        tools = session(realtimeTools=[LOOK_UP, *malformed, ASK_AGENT]).realtime_tools
        self.assertEqual([tool.name for tool in tools], ["look_up", "ask_agent"])
        self.assertEqual(tools[0].parameters["required"], ["query"])

    def test_no_tools_is_a_call_as_before(self):
        for raw in (None, [], "look_up", {"name": "look_up"}):
            with self.subTest(raw=raw):
                self.assertEqual(session(realtimeTools=raw).realtime_tools, [])

    def test_the_tools_survive_the_voice_bot_s_own_copy_and_stay_off_the_browser(self):
        # app.py keeps a call's session as its model dump and rebuilds it when the audio socket opens.
        first = session()
        again = SessionDescriptor.from_payload(first.model_dump(exclude_none=True), app_config())
        self.assertEqual(again.realtime_tools, first.realtime_tools)
        self.assertNotIn("realtime_tools", first.public_dict())

    def test_the_tools_reach_the_realtime_session_as_function_schemas(self):
        call_session = session()
        schema = tools_schema(call_session.realtime_tools)
        self.assertEqual([tool.name for tool in schema.standard_tools], ["look_up", "ask_agent"])
        self.assertEqual(schema.standard_tools[0].required, ["query"])
        service = build_realtime_service(call_session, app_config(), tools=schema)
        self.assertIs(service._settings.session_properties.tools, schema)

    def test_the_tunnel_announces_the_capability(self):
        self.assertIn(CAPABILITY_FAST_VOICE_TOOLS, TUNNEL_CAPABILITIES)

    def test_a_call_with_tools_starts_with_pipecat_s_async_tool_guidance(self):
        # Pipecat composes it in for a tool that outlives an interruption, but
        # would send it only with a later session update, which never goes.
        self.assertTrue(realtime_instructions(session(), "English").endswith(ASYNC_TOOL_INSTRUCTIONS))
        self.assertNotIn("ASYNC TOOLS", realtime_instructions(session(realtimeTools=[]), "English"))


class ToolHandlerTests(unittest.IsolatedAsyncioTestCase):
    async def test_every_tool_is_registered_to_outlast_an_interruption_and_the_tunnel(self):
        service = build_realtime_service(session(), app_config())
        FastVoiceTools(session()).register(service)
        for name in ("look_up", "ask_agent"):
            with self.subTest(name=name):
                entry = service._functions[name]
                self.assertIs(entry.cancel_on_interruption, False)
                self.assertGreater(entry.timeout_secs, TOOL_TIMEOUT_SECONDS)
        self.assertGreater(PIPECAT_TOOL_TIMEOUT_SECONDS, 300)

    async def test_the_runtime_s_output_is_the_tool_s_result(self):
        run_tool = AsyncMock(return_value="Notes from the agent's memory: Tuesday.")
        tools = FastVoiceTools(session(), run_tool=run_tool)
        params = call()
        await tools._handle(params)
        params.result_callback.assert_awaited_once_with("Notes from the agent's memory: Tuesday.")
        self.assertEqual(run_tool.await_args.kwargs, {
            "tool_call_id": "tc-1", "name": "look_up", "arguments": {"query": "the zebra password"},
        })

    async def test_a_call_no_longer_live_runs_no_more_tools(self):
        run_tool = AsyncMock(side_effect=PlayerOneControlError("no live Fast voice call", 409))
        tools = FastVoiceTools(session(), run_tool=run_tool)
        first, second = call(tool_call_id="tc-1"), call(name="ask_agent", tool_call_id="tc-2")
        await tools._handle(first)
        await tools._handle(second)
        first.result_callback.assert_awaited_once_with(CALL_ENDED_OUTPUT)
        second.result_callback.assert_awaited_once_with(CALL_ENDED_OUTPUT)
        self.assertEqual(run_tool.await_count, 1)

    async def test_a_tool_that_never_ran_says_so(self):
        for failure in (
            PlayerOneControlError("this call was not offered look_up", 400),
            PlayerOneControlError("No tunnel connection for gateway gw-1.", not_sent=True),
        ):
            with self.subTest(failure=failure):
                params = call()
                await FastVoiceTools(session(), run_tool=AsyncMock(side_effect=failure))._handle(params)
                params.result_callback.assert_awaited_once_with(NOT_RUN_OUTPUT)

    async def test_a_tool_whose_answer_never_came_back_may_have_run(self):
        # ask_agent's turn goes on on the runtime: the caller must not just ask again.
        for failure in (
            PlayerOneControlError("Control request tool timed out"),
            PlayerOneControlError("tunnel closed"),
            PlayerOneControlError("internal error", 500),
            PlayerOneControlError("the runtime answered a tool call with no output"),
            ConnectionError("tunnel gone"),
        ):
            with self.subTest(failure=failure):
                params = call()
                await FastVoiceTools(session(), run_tool=AsyncMock(side_effect=failure))._handle(params)
                params.result_callback.assert_awaited_once_with(UNCONFIRMED_OUTPUT)

    async def test_the_tunnel_s_failures_are_told_apart_where_they_happen(self):
        # Through the real control path: before the send, refused, and after the send.
        def tunnel_with(request):
            return SimpleNamespace(get=lambda _gateway: SimpleNamespace(request=request))

        cases = (
            (SimpleNamespace(get=lambda _gateway: None), NOT_RUN_OUTPUT),
            (tunnel_with(AsyncMock(return_value={"status": 400, "body": '{"error": "invalid_call"}'})), NOT_RUN_OUTPUT),
            (tunnel_with(AsyncMock(side_effect=TimeoutError("tunnel request control.tool timed out"))), UNCONFIRMED_OUTPUT),
            (tunnel_with(AsyncMock(side_effect=ConnectionError("tunnel dropped"))), UNCONFIRMED_OUTPUT),
            (tunnel_with(AsyncMock(return_value={"status": 502, "body": "{}"})), UNCONFIRMED_OUTPUT),
        )
        for registry, expected in cases:
            with self.subTest(expected=expected), patch("voice_bot.tunnel.registry.get_registry", return_value=registry):
                params = call()
                await FastVoiceTools(session())._handle(params)
                params.result_callback.assert_awaited_once_with(expected)
        no_gateway = call()
        await FastVoiceTools(session(gatewayId=None))._handle(no_gateway)
        no_gateway.result_callback.assert_awaited_once_with(NOT_RUN_OUTPUT)

    async def test_three_failures_in_a_row_turn_the_call_s_tools_off(self):
        run_tool = AsyncMock(side_effect=PlayerOneControlError("No tunnel connection", not_sent=True))
        tools = FastVoiceTools(session(), run_tool=run_tool)
        outputs = []
        for index in range(5):
            params = call(tool_call_id=f"tc-{index}")
            await tools._handle(params)
            outputs.append(params.result_callback.await_args.args[0])
        self.assertEqual(outputs, [NOT_RUN_OUTPUT, NOT_RUN_OUTPUT, TOOLS_DOWN_OUTPUT, TOOLS_DOWN_OUTPUT, TOOLS_DOWN_OUTPUT])
        self.assertEqual(run_tool.await_count, 3)

    async def test_a_success_or_a_pause_starts_the_count_again(self):
        failure = PlayerOneControlError("Control request tool timed out")
        run_tool = AsyncMock(side_effect=[failure, failure, "Tuesday.", failure, failure])
        tools = FastVoiceTools(session(), run_tool=run_tool)
        for index in range(5):
            params = call(tool_call_id=f"tc-{index}")
            await tools._handle(params)
        self.assertEqual(params.result_callback.await_args.args[0], UNCONFIRMED_OUTPUT)

        # Failures further apart than the window are not a run of them.
        spaced = FastVoiceTools(session(), run_tool=AsyncMock(side_effect=failure))
        with patch("voice_bot.fast_voice_tools.FAILURE_LATCH_WINDOW_SECONDS", 0.01):
            for index in range(4):
                params = call(tool_call_id=f"tc-{index}")
                await spaced._handle(params)
                await asyncio.sleep(0.02)
        self.assertEqual(params.result_callback.await_args.args[0], UNCONFIRMED_OUTPUT)

    async def test_the_log_carries_the_tool_its_id_the_time_and_the_outcome_only(self):
        output = "Notes: the vault code is 4471."
        tools = FastVoiceTools(session(), run_tool=AsyncMock(return_value=output))
        with self.assertLogs("voice_bot.fast_voice_tools", level=logging.DEBUG) as logs:
            await tools._handle(call(arguments={"query": "the zebra password"}))
        line = "\n".join(logs.output)
        self.assertIn("fast voice tool look_up call=tc-1 outcome=ok ms=", line)
        for word in ("zebra", "password", "vault", "4471"):
            self.assertNotIn(word, line)


class RunVoiceToolTests(unittest.IsolatedAsyncioTestCase):
    async def test_a_tool_call_names_the_call_and_its_attempt_and_waits_for_the_runtime(self):
        request = AsyncMock(return_value={"ok": True, "output": "Tuesday."})
        with patch.object(player_one, "_tunnel_request", request):
            output = await run_voice_tool(
                session(), tool_call_id="tc-1", name="look_up", arguments={"query": "decision"}
            )
        self.assertEqual(output, "Tuesday.")
        _session, action, body = request.await_args.args
        self.assertEqual(action, "tool")
        self.assertEqual(body, {
            "sessionKey": "agent:main:voice:abc",
            "callId": "call-1",
            "instanceId": "attempt-1",
            "toolCallId": "tc-1",
            "name": "look_up",
            "arguments": {"query": "decision"},
        })
        self.assertEqual(request.await_args.kwargs, {"timeout": 300.0})

    async def test_a_session_without_its_call_or_attempt_sends_nothing(self):
        request = AsyncMock()
        with patch.object(player_one, "_tunnel_request", request):
            for missing in ({"callId": None}, {"instanceId": None}):
                with self.subTest(missing=missing), self.assertRaises(PlayerOneControlError):
                    await run_voice_tool(session(**missing), tool_call_id="tc-1", name="look_up", arguments={})
        request.assert_not_awaited()

    async def test_an_answer_with_no_output_is_a_failure(self):
        for body in ({"ok": False}, {"ok": True}, {"ok": True, "output": 3}):
            with self.subTest(body=body), patch.object(player_one, "_tunnel_request", AsyncMock(return_value=body)):
                with self.assertRaises(PlayerOneControlError):
                    await run_voice_tool(session(), tool_call_id="tc-1", name="look_up", arguments={})

    async def test_the_tunnel_waits_as_long_as_it_is_told(self):
        tunnel = SimpleNamespace(request=AsyncMock(return_value={"status": 409, "body": '{"error": "not_realtime_call"}'}))
        registry = SimpleNamespace(get=lambda _gateway: tunnel)
        with patch("voice_bot.tunnel.registry.get_registry", return_value=registry):
            with self.assertRaises(PlayerOneControlError) as raised:
                await run_voice_tool(session(), tool_call_id="tc-1", name="look_up", arguments={})
        self.assertEqual(raised.exception.status_code, 409)
        self.assertEqual(tunnel.request.await_args.kwargs["timeout"], TOOL_TIMEOUT_SECONDS)
        self.assertEqual(tunnel.request.await_args.args, ("control.tool",))


if __name__ == "__main__":
    unittest.main()
