"""Both call pipelines build on the pinned Pipecat, as a call builds them.

The rest of the suite drives the voice-bot's processors one at a time, so a
Pipecat upgrade that moves a constructor argument of a service, the transport,
the worker or the RTVI processor would otherwise show only on a live call.
Nothing connects: the runner is stubbed before it starts the worker.
"""

import asyncio
import json
import unittest
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

from pipecat.frames.frames import BotStartedSpeakingFrame, BotStoppedSpeakingFrame

import voice_bot.bot as bot_module
from voice_bot.fast_voice_tools import PIPECAT_TOOL_TIMEOUT_SECONDS, ToolReplyTrigger
from voice_bot.rtvi import BrowserRTVIProcessor

from test_voice_failures import make_config, make_session


class FakeWebSocket:
    """The FastAPI socket a call's transport is given; it keeps what the call sends the browser directly."""

    client_state = application_state = None

    def __init__(self):
        self.texts = []

    async def send_text(self, message):
        self.texts.append(message)

    async def close(self, **_kwargs):
        pass


class StubRunner:
    def __init__(self, *args, **kwargs):
        self.workers = []

    async def run(self, worker):
        self.workers.append(worker)
        StubRunner.last = worker


def elevenlabs_session(**overrides):
    values = {
        "gateway_id": "gw-1",
        "stt_provider": "elevenlabs",
        "stt_model": "scribe_v2_realtime",
        "stt_api_key": "xi-test",  # pragma: allowlist secret
        "tts_provider": "elevenlabs",
        "tts_model": "eleven_flash_v2_5",
        "tts_voice_id": "voice-1",
        "tts_api_key": "xi-test",  # pragma: allowlist secret
        "tts_speed": 1.1,
    }
    values.update(overrides)
    return make_session(**values)


class PipelineBuildTests(unittest.IsolatedAsyncioTestCase):
    async def run_pipeline(self, session):
        StubRunner.last = None
        with patch.object(bot_module, "WorkerRunner", StubRunner):
            await bot_module._run_voice_session_pipeline(
                websocket=FakeWebSocket(), session=session, config=make_config()
            )
        self.assertIsInstance(StubRunner.last, bot_module.PipelineWorker)
        return StubRunner.last

    async def test_a_chained_call_builds_with_the_browser_s_rtvi(self):
        for stt, tts in (("elevenlabs", "elevenlabs"), ("openai", "openai")):
            with self.subTest(stt=stt, tts=tts):
                overrides = {}
                if stt == "openai":
                    overrides.update(stt_provider="openai", stt_model="gpt-transcribe", stt_api_key="sk-test")  # pragma: allowlist secret
                if tts == "openai":
                    overrides.update(tts_provider="openai", tts_model="gpt-4o-mini-tts", tts_voice_id="alloy", tts_api_key="sk-test")  # pragma: allowlist secret
                worker = await self.run_pipeline(elevenlabs_session(**overrides))
                self.assertIsInstance(worker.rtvi, BrowserRTVIProcessor)

    async def test_a_fast_voice_call_builds_with_the_browser_s_rtvi(self):
        session = make_session(
            gateway_id="gw-1",
            realtime_mode=True,
            stt_model="gpt-transcribe",
            tts_model="gpt-4o-mini-tts",
        )
        worker = await self.run_pipeline(session)
        self.assertIsInstance(worker.rtvi, BrowserRTVIProcessor)
        # A call with no tools idles out as before.
        self.assertEqual(worker._idle_timeout_secs, 300)


if __name__ == "__main__":
    unittest.main()


# -- Fast voice with tools, on the real pipeline ------------------------------
#
# _run_realtime_session builds and runs the call's pipeline for real (worker,
# runner, RTVI, OpenAI Realtime, the turn processor, the transcript taps and the
# tool reply trigger); only the two transport ends are left out, and OpenAI is
# a scripted socket carrying server events as its API sends them.

LOOK_UP = {
    "name": "look_up",
    "description": "Search what the agent knows.",
    "parameters": {"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]},
}
ASK_AGENT = {
    "name": "ask_agent",
    "description": "Hand a request to the full agent.",
    "parameters": {"type": "object", "properties": {"request": {"type": "string"}}, "required": ["request"]},
}
END_CALL = {
    "name": "end_call",
    "description": "End the call yourself.",
    "parameters": {"type": "object", "properties": {}, "required": []},
}
SET_LANGUAGE = {
    "name": "set_language",
    "description": "Switch the call to another language.",
    "parameters": {"type": "object", "properties": {"language": {"type": "string"}}, "required": ["language"]},
}


async def until(condition, timeout=5.0):
    deadline = asyncio.get_running_loop().time() + timeout
    while not condition():
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError("timed out waiting")
        await asyncio.sleep(0.01)


class FakeTransport:
    """The call's transport, of which only the event handlers are used: its ends are left out."""

    def input(self):
        return object()

    def output(self):
        return object()

    def event_handler(self, _name):
        return lambda function: function


class ScriptedRealtimeSocket:
    """OpenAI Realtime's socket: records the client events and plays the server's."""

    def __init__(self):
        self.sent: list[dict] = []
        self._events: asyncio.Queue = asyncio.Queue()
        # Tool outputs the server adds to the conversation only when the test says.
        self.held_outputs: dict[str, dict] = {}
        self.hold: set[str] = set()

    async def send(self, raw):
        event = json.loads(raw)
        self.sent.append(event)
        item = event.get("item") or {}
        if event["type"] == "conversation.item.create" and item.get("type") == "function_call_output":
            # The server echoes each item it adds, as OpenAI's does.
            if item["call_id"] in self.hold:
                self.held_outputs[item["call_id"]] = item
            else:
                self._echo(item)

    def _echo(self, item):
        self.server(type="conversation.item.added", item={"id": f"out-{item['call_id']}", **item})

    def land(self, call_id):
        """The server adds a held tool output to the conversation now."""
        self.hold.discard(call_id)
        self._echo(self.held_outputs.pop(call_id))

    async def close(self):
        self._events.put_nowait(None)

    def __aiter__(self):
        return self

    async def __anext__(self):
        event = await self._events.get()
        if event is None:
            raise StopAsyncIteration
        return event

    def server(self, **event):
        event.setdefault("event_id", uuid4().hex)
        self._events.put_nowait(json.dumps(event))

    def sent_of(self, kind):
        return [event for event in self.sent if event["type"] == kind]

    def outputs(self):
        return [
            event["item"]
            for event in self.sent_of("conversation.item.create")
            if event["item"]["type"] == "function_call_output"
        ]

    # A caller's turn, as the server hears and transcribes it.
    def caller(self, item_id, text):
        self.server(type="input_audio_buffer.speech_started", audio_start_ms=0, item_id=item_id)
        self.server(
            type="conversation.item.added",
            item={"id": item_id, "type": "message", "role": "user", "content": [{"type": "input_audio"}]},
        )
        self.server(type="input_audio_buffer.speech_stopped", audio_end_ms=900, item_id=item_id)
        self.server(
            type="conversation.item.input_audio_transcription.completed",
            item_id=item_id,
            content_index=0,
            transcript=text,
        )

    # A response that only calls tools, as the server sends it.
    def tool_calls(self, response_id, *calls):
        self.server(type="response.created", response={"id": response_id})
        for index, (call_id, name, arguments) in enumerate(calls):
            item_id = f"fc-{call_id}"
            self.server(
                type="conversation.item.added",
                item={"id": item_id, "type": "function_call", "call_id": call_id, "name": name, "arguments": ""},
            )
            self.server(
                type="response.function_call_arguments.done",
                response_id=response_id,
                item_id=item_id,
                output_index=index,
                call_id=call_id,
                arguments=json.dumps(arguments),
            )
        self.server(type="response.done", response={"id": response_id, "status": "completed"})

    # A spoken response, in two parts so a test can hold it open.
    def reply_starts(self, response_id, item_id, text):
        self.server(type="response.created", response={"id": response_id})
        self.server(
            type="conversation.item.added",
            item={"id": item_id, "type": "message", "role": "assistant", "content": []},
        )
        self.server(
            type="response.output_audio_transcript.delta",
            response_id=response_id,
            item_id=item_id,
            output_index=0,
            content_index=0,
            delta=text,
        )

    def reply_ends(self, response_id):
        self.server(type="response.done", response={"id": response_id, "status": "completed"})


class HeldTools:
    """The runtime's side of control.tool: each call waits until the test answers it."""

    def __init__(self):
        self.calls: dict[str, asyncio.Future] = {}
        self.names: dict[str, str] = {}

    async def run(self, _session, *, tool_call_id, name, arguments):
        future = asyncio.get_running_loop().create_future()
        self.calls[tool_call_id] = future
        self.names[tool_call_id] = name
        return await future

    def answer(self, tool_call_id, output):
        self.calls[tool_call_id].set_result(output)


class FastVoiceToolFlowTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.socket = ScriptedRealtimeSocket()
        self.tools = HeldTools()
        self.lines: list[tuple[str, str]] = []
        self.workers: list = []

        async def record(_session, *, role, text, seq, at):
            self.lines.append((role, text))

        real_pipeline, real_worker = bot_module.Pipeline, bot_module.PipelineWorker

        def pipeline_without_transport(processors):
            # transport.input() and transport.output() are the fake transport's placeholders.
            self.processors = processors[1:-1]
            return real_pipeline(self.processors)

        def worker(*args, **kwargs):
            built = real_worker(*args, **kwargs)
            self.workers.append(built)
            return built

        connected = asyncio.Event()

        async def connect(**_kwargs):
            connected.set()
            return self.socket

        for target in (
            patch.object(bot_module, "Pipeline", pipeline_without_transport),
            patch.object(bot_module, "PipelineWorker", worker),
            patch.object(bot_module, "record_voice_transcript", record),
            patch("voice_bot.fast_voice_tools.run_voice_tool", self.tools.run),
            patch("pipecat.services.openai.realtime.llm.websocket_connect", connect),
            # The cues' own connection: these tests speak none.
            patch("voice_bot.providers.OpenAIReplyTTSService._connect_websocket", AsyncMock()),
        ):
            target.start()
            self.addCleanup(target.stop)

        session = make_session(
            gateway_id="gw-1",
            call_id="call-1",
            instance_id="attempt-1",
            realtime_mode=True,
            stt_model="gpt-transcribe",
            tts_model="gpt-4o-mini-tts",
            realtime_tools=[LOOK_UP, ASK_AGENT, END_CALL, SET_LANGUAGE],
        )
        self.websocket = FakeWebSocket()
        self.call = asyncio.create_task(
            bot_module._run_realtime_session(
                websocket=self.websocket,
                session=session,
                config=make_config(),
                transport=FakeTransport(),
                report=Mock(),
            )
        )
        await asyncio.wait_for(connected.wait(), 5)
        self.socket.server(type="session.created", session={"type": "realtime"})
        await until(lambda: self.socket.sent_of("session.update"))
        self.socket.server(type="session.updated", session={"type": "realtime"})

    async def asyncTearDown(self):
        await self.workers[0].cancel()
        await asyncio.wait_for(self.call, 10)

    async def bot(self, frame):
        await self.workers[0].queue_frame(frame)

    def trigger(self):
        return next(p for p in self.processors if isinstance(p, ToolReplyTrigger))

    async def test_the_tools_reach_the_model_in_its_provider_s_format(self):
        sent = self.socket.sent_of("session.update")[0]["session"]["tools"]
        self.assertEqual([tool["name"] for tool in sent], ["look_up", "ask_agent", "end_call", "set_language"])
        self.assertEqual(sent[0]["parameters"]["required"], ["query"])

    async def test_a_tool_only_response_then_its_answer_keep_the_transcript_in_order(self):
        socket = self.socket
        socket.caller("u1", "What did we decide about the launch?")
        socket.tool_calls("r1", ("call_1", "ask_agent", {"request": "What did we decide about the launch?"}))
        await until(lambda: "call_1" in self.tools.calls)
        # The caller goes on while the agent works; the voice answers them.
        socket.caller("u2", "Take your time.")
        socket.reply_starts("r2", "a2", "Still checking with the agent.")
        socket.reply_ends("r2")
        await until(lambda: len(self.lines) == 3)

        self.tools.answer("call_1", "The launch moved to Tuesday.")
        await until(lambda: socket.sent_of("response.create"))
        # The session went once, when it was created: never again after the model has spoken.
        self.assertEqual(len(socket.sent_of("session.update")), 1)
        # The answer went back as the call's output, and nothing replayed the conversation.
        self.assertEqual(socket.outputs()[0]["call_id"], "call_1")
        self.assertIn("Tuesday", socket.outputs()[0]["output"])
        self.assertEqual(
            [e for e in socket.sent_of("conversation.item.create") if e["item"]["type"] == "message"], []
        )
        socket.reply_starts("r3", "a3", "The launch moved to Tuesday.")
        socket.reply_ends("r3")
        await until(lambda: len(self.lines) == 4)
        self.assertEqual(
            self.lines,
            [
                ("user", "What did we decide about the launch?"),
                ("user", "Take your time."),
                ("assistant", "Still checking with the agent."),
                ("assistant", "The launch moved to Tuesday."),
            ],
        )
        self.assertEqual(len(socket.sent_of("session.update")), 1)

    async def test_the_session_starts_final(self):
        session = self.socket.sent_of("session.update")[0]["session"]
        # Pipecat's guidance for tools that outlive a turn is in from the start.
        self.assertIn("ASYNC TOOLS:", session["instructions"])
        self.assertEqual(session["audio"]["output"]["voice"], "alloy")
        # And a silent tool wait cannot idle the call out.
        self.assertGreater(self.workers[0]._idle_timeout_secs, PIPECAT_TOOL_TIMEOUT_SECONDS)

    async def test_a_result_a_response_missed_is_asked_for_once_more(self):
        socket = self.socket
        with patch("voice_bot.fast_voice_tools.REPLY_WATCHDOG_SECONDS", 0.2):
            socket.caller("u1", "Check both.")
            socket.tool_calls(
                "r1",
                ("call_1", "look_up", {"query": "launch"}),
                ("call_2", "ask_agent", {"request": "Book the room."}),
            )
            await until(lambda: {"call_1", "call_2"} <= set(self.tools.calls))
            self.tools.answer("call_1", "Tuesday.")
            await until(lambda: len(socket.sent_of("response.create")) == 1)
            # call_2's answer goes out within the round trip, and the server makes
            # the response asked for call_1 before call_2's answer is in the conversation.
            socket.hold.add("call_2")
            self.tools.answer("call_2", "The room is booked.")
            await until(lambda: len(socket.outputs()) == 2)
            await self.bot(BotStartedSpeakingFrame())
            socket.reply_starts("r2", "a2", "Tuesday.")
            socket.land("call_2")
            socket.reply_ends("r2")
            # Pipecat's flag went with r2's creation; nothing is asked while the voice speaks.
            await asyncio.sleep(0.5)
            self.assertEqual(len(socket.sent_of("response.create")), 1)
            await self.bot(BotStoppedSpeakingFrame())
            await until(lambda: len(socket.sent_of("response.create")) == 2)
            # Once only.
            await asyncio.sleep(0.5)
            self.assertEqual(len(socket.sent_of("response.create")), 2)

    async def test_a_result_a_response_took_in_is_not_asked_for_again(self):
        socket = self.socket
        with patch("voice_bot.fast_voice_tools.REPLY_WATCHDOG_SECONDS", 0.2):
            socket.caller("u1", "Look that up.")
            socket.tool_calls("r1", ("call_1", "look_up", {"query": "launch"}))
            await until(lambda: "call_1" in self.tools.calls)
            self.tools.answer("call_1", "Tuesday.")
            await until(lambda: socket.sent_of("response.create"))
            socket.reply_starts("r2", "a2", "Tuesday.")
            socket.reply_ends("r2")
            await asyncio.sleep(0.6)
            self.assertEqual(len(socket.sent_of("response.create")), 1)

    async def test_an_answer_that_comes_while_the_voice_speaks_waits_for_it(self):
        socket = self.socket
        socket.caller("u1", "Look that up.")
        socket.tool_calls("r1", ("call_1", "look_up", {"query": "launch"}))
        await until(lambda: "call_1" in self.tools.calls)
        await self.bot(BotStartedSpeakingFrame())
        # queue_frame returns before the frame is processed: the answer must
        # come once the reply gate knows the voice is speaking, as on a call.
        await until(lambda: self.trigger()._bot_speaking)
        self.tools.answer("call_1", "Tuesday.")
        await until(lambda: socket.outputs())
        await asyncio.sleep(0.3)
        self.assertEqual(socket.sent_of("response.create"), [])
        await self.bot(BotStoppedSpeakingFrame())
        await until(lambda: socket.sent_of("response.create"))

    async def test_end_call_ends_the_call_once_the_goodbye_has_played_and_asks_for_no_reply(self):
        socket = self.socket
        socket.caller("u1", "Thanks, bye.")
        await self.bot(BotStartedSpeakingFrame())
        await until(lambda: self.trigger()._bot_speaking)
        socket.tool_calls("r1", ("call_e", "end_call", {}))
        await until(lambda: socket.outputs())
        # Run here, never over the tunnel, and no reply is asked for after it.
        self.assertNotIn("call_e", self.tools.calls)
        await asyncio.sleep(0.3)
        self.assertEqual(socket.sent_of("response.create"), [])
        self.assertFalse(self.call.done())
        # The goodbye ends: the call ends as the red button ends it.
        await self.bot(BotStoppedSpeakingFrame())
        await asyncio.wait_for(asyncio.shield(self.call), 5)
        self.assertIn('{"label": "rtvi-ai", "type": "hangup"}', self.websocket.texts)

    async def test_end_call_with_a_request_still_waiting_ends_the_call_and_leaves_the_answer_to_the_chat(self):
        socket = self.socket
        socket.caller("u1", "Book the room.")
        socket.tool_calls("r1", ("call_a", "ask_agent", {"request": "Book the room."}))
        await until(lambda: "call_a" in self.tools.calls)
        socket.caller("u2", "Actually, bye for now.")
        socket.tool_calls("r2", ("call_e", "end_call", {}))
        # Nobody is speaking: the call ends after a short grace.
        await asyncio.wait_for(asyncio.shield(self.call), 5)
        self.assertIn('{"label": "rtvi-ai", "type": "hangup"}', self.websocket.texts)
        # The voice-bot's wait for that answer ended with the call; the agent's
        # turn goes on on the runtime, and its answer lands in the chat.
        self.assertTrue(self.tools.calls["call_a"].done())

    async def test_set_language_once_the_agent_agrees_switches_the_call_but_never_its_voice(self):
        # A call on mai, 2026-11-17: the agent agreed to French, and the voice went on in English.
        socket = self.socket
        socket.caller("u1", "Can we have this call in French?")
        socket.tool_calls("r1", ("call_a", "ask_agent", {"request": "Have this call in French."}))
        await until(lambda: "call_a" in self.tools.calls)
        self.tools.answer("call_a", "Pip agrees: the call can be in French.")
        await until(lambda: socket.sent_of("response.create"))
        socket.tool_calls("r2", ("call_l", "set_language", {"language": "fr"}))
        await until(lambda: len(socket.outputs()) == 2)
        # Run here, never over the tunnel.
        self.assertNotIn("call_l", self.tools.calls)
        updates = socket.sent_of("session.update")
        self.assertEqual(len(updates), 2)
        switch = updates[1]["session"]
        # Only the instructions and the transcription language: OpenAI refuses a voice change after the first audio.
        self.assertEqual(set(switch), {"type", "instructions", "audio"})
        self.assertEqual(switch["audio"], {"input": {"transcription": {"model": "gpt-transcribe", "language": "fr"}}})
        self.assertIn("Always respond in French.", switch["instructions"])
        self.assertIn("ASYNC TOOLS:", switch["instructions"])
        # The session is in French before the model reads the result it answers.
        output = socket.outputs()[1]
        self.assertEqual(output["call_id"], "call_l")
        self.assertIn("The call is in French now: speak and listen in French.", output["output"])
        create = next(e for e in socket.sent_of("conversation.item.create") if e["item"].get("call_id") == "call_l")
        self.assertLess(socket.sent.index(updates[1]), socket.sent.index(create))
        # And the voice is asked to speak, in French now.
        await until(lambda: len(socket.sent_of("response.create")) == 2)

    async def test_two_tools_in_flight_both_come_back_and_are_both_answered(self):
        socket = self.socket
        socket.caller("u1", "Check both.")
        socket.tool_calls(
            "r1",
            ("call_1", "look_up", {"query": "launch"}),
            ("call_2", "ask_agent", {"request": "Book the room."}),
        )
        # Both run at once.
        await until(lambda: {"call_1", "call_2"} <= set(self.tools.calls))
        self.tools.answer("call_2", "The room is booked.")
        await until(lambda: len(socket.sent_of("response.create")) == 1)
        socket.reply_starts("r2", "a2", "The room is booked.")
        # The other answer comes while that reply is running: it is held, then answered.
        self.tools.answer("call_1", "Tuesday.")
        await until(lambda: len(socket.outputs()) == 2)
        await asyncio.sleep(0.2)
        self.assertEqual(len(socket.sent_of("response.create")), 1)
        socket.reply_ends("r2")
        await until(lambda: len(socket.sent_of("response.create")) == 2)
        self.assertEqual({item["call_id"] for item in socket.outputs()}, {"call_1", "call_2"})
