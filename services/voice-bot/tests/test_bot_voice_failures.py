import json
import unittest
from unittest.mock import AsyncMock, Mock, patch

from pipecat.frames.frames import ErrorFrame, OutputTransportMessageUrgentFrame
from pipecat.processors.frame_processor import FrameDirection

import voice_bot.bot as bot_module
from voice_bot.providers import build_realtime_service

from test_voice_failures import make_config, make_session
from test_voice_providers import app_config, openai_session


class RecordingErrorProcessor(bot_module.ErrorSpeakProcessor):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.pushed = []

    async def push_frame(self, frame, direction=FrameDirection.DOWNSTREAM):
        self.pushed.append((frame, direction))


class SpeechService(bot_module.TTSService):
    async def run_tts(self, text, context_id):
        yield None


class LanguageModel(bot_module.LLMService):
    pass


class OrderedTerminalWebSocket:
    def __init__(self, events):
        self.events = events
        self.messages = []
        self.close_calls = []

    async def send_text(self, message):
        self.events.append("send")
        self.messages.append(message)

    async def close(self, *, code, reason):
        self.events.append("close")
        self.close_calls.append((code, reason))


class ErrorSpeakProcessorTests(unittest.IsolatedAsyncioTestCase):
    async def test_local_clean_close_is_not_reported_to_the_caller(self):
        reports = []
        processor = RecordingErrorProcessor(
            lambda phase, **values: reports.append((phase, values)),
            session=make_session(),
            speak_errors=False,
        )
        hangup = Mock()
        processor.request_hangup = hangup

        for detail in (
            "then received 1000 (OK)",
            "no close frame received",
        ):
            with self.subTest(detail=detail):
                await processor.process_frame(
                    ErrorFrame(
                        error=f"Unknown error occurred: sent 1000 (OK); {detail}",
                        fatal=False,
                    ),
                    FrameDirection.UPSTREAM,
                )

        hangup.assert_not_called()
        self.assertEqual(reports, [])
        self.assertEqual(processor.pushed, [])

    async def test_authentication_error_is_terminal_and_redacted(self):
        reports = []
        processor = RecordingErrorProcessor(
            lambda phase, **values: reports.append((phase, values)),
            session=make_session(),
            speak_errors=False,
        )
        hangup = Mock()
        processor.request_hangup = hangup
        secret = "provider-secret-response"  # secret-scan-ok: test fixture

        await processor.process_frame(
            ErrorFrame(
                error=f"OpenAI returned 401 invalid_api_key {secret}",
                fatal=False,
            ),
            FrameDirection.UPSTREAM,
        )

        hangup.assert_called_once_with()
        self.assertEqual(reports[-1][0], "pipeline_error")
        self.assertTrue(reports[-1][1]["data"]["terminal"])
        messages = [
            frame.message
            for frame, _direction in processor.pushed
            if isinstance(frame, OutputTransportMessageUrgentFrame)
        ]
        self.assertEqual(len(messages), 1)
        self.assertNotIn(secret, messages[0])
        self.assertEqual(
            json.loads(messages[0])["data"]["code"],
            "voice_provider_authentication_failed",
        )

    async def test_an_error_event_on_a_fast_voice_connection_ends_the_call(self):
        # Pipecat stops reading the connection after an error event it does
        # not list, but reports it as one the call carries on from: on mai a
        # refused session update left the call open on an unread socket for
        # 50 s (2026-11-15).
        service = build_realtime_service(openai_session(), app_config())
        service.push_error = AsyncMock()
        evt = Mock()
        await service._handle_evt_error(evt)
        self.assertTrue(service.connection_ended)
        service.push_error.assert_awaited_once()

        for ended in (True, False):
            with self.subTest(ended=ended):
                service.connection_ended = ended
                reports = []
                processor = RecordingErrorProcessor(
                    lambda phase, **values: reports.append((phase, values)),
                    session=make_session(),
                    speak_errors=False,
                )
                hangup = Mock()
                processor.request_hangup = hangup
                error = ErrorFrame(error="Error: type='error' error=RealtimeError(type='invalid_request_error')")
                error.processor = service
                await processor.process_frame(error, FrameDirection.UPSTREAM)
                self.assertEqual(hangup.called, ended)
                self.assertEqual(reports[-1][1]["data"]["terminal"], ended)

    async def test_errors_after_a_terminal_one_are_neither_reported_nor_acted_on(self):
        # Every audio send queued behind a closed socket raises its own error:
        # on mai some 80 followed the first.
        reports = []
        processor = RecordingErrorProcessor(
            lambda phase, **values: reports.append((phase, values)),
            session=make_session(),
            speak_errors=False,
        )
        hangup = Mock()
        processor.request_hangup = hangup
        await processor.process_frame(ErrorFrame(error="OpenAI returned 401 invalid_api_key"), FrameDirection.UPSTREAM)
        for _ in range(5):
            await processor.process_frame(
                ErrorFrame(error="Error sending client event: sent 1011 (internal error) keepalive ping timeout"),
                FrameDirection.UPSTREAM,
            )
        hangup.assert_called_once_with()
        self.assertEqual(len(reports), 1)
        self.assertEqual(
            len([frame for frame, _ in processor.pushed if isinstance(frame, OutputTransportMessageUrgentFrame)]), 1
        )
        self.assertEqual([frame for frame, _ in processor.pushed if isinstance(frame, ErrorFrame)], [])

    async def test_a_speech_service_pipecat_wrote_off_ends_the_call(self):
        # Pipecat 1.8 marks the service unusable where 0.0.105 sent a fatal
        # error, as when a socket gives up reconnecting; an LLM it writes off
        # still runs, so an LLM's error is judged on its own as before.
        tts = SpeechService()
        await tts.set_usable(False)
        llm = LanguageModel()
        await llm.set_usable(False)
        for processor, terminal in ((tts, True), (llm, False)):
            with self.subTest(processor=type(processor).__name__):
                reports = []
                processor_under_test = RecordingErrorProcessor(
                    lambda phase, **values: reports.append((phase, values)),
                    session=make_session(),
                    speak_errors=False,
                )
                hangup = Mock()
                processor_under_test.request_hangup = hangup
                error = ErrorFrame(error="websocket failed to reconnect after 3 attempts")
                error.processor = processor
                await processor_under_test.process_frame(error, FrameDirection.UPSTREAM)
                self.assertEqual(hangup.called, terminal)
                self.assertEqual(reports[-1][1]["data"]["terminal"], terminal)

    async def test_a_realtime_call_outlives_the_voice_of_its_opening_lines(self):
        # The service speaks only the cues there. On a chained call it speaks every reply, so the call still ends.
        for realtime in (True, False):
            with self.subTest(realtime=realtime):
                reports = []
                processor = RecordingErrorProcessor(
                    lambda phase, **values: reports.append((phase, values)),
                    session=make_session(realtime_mode=realtime),
                    speak_errors=False,
                )
                hangup = Mock()
                processor.request_hangup = hangup
                error = ErrorFrame(error="failed to reconnect after 3 attempts", processor=SpeechService())
                await error.processor.set_usable(False)
                await processor.process_frame(error, FrameDirection.UPSTREAM)
                self.assertEqual(hangup.call_count, 0 if realtime else 1)
                self.assertEqual(bool(reports), not realtime)

    async def test_a_tts_reply_context_that_ended_silent_is_not_a_call_failure(self):
        reports = []
        processor = RecordingErrorProcessor(
            lambda phase, **values: reports.append((phase, values)),
            session=make_session(),
            speak_errors=False,
        )
        hangup = Mock()
        processor.request_hangup = hangup
        for _ in range(processor._MAX_ERRORS):
            error = ErrorFrame(error="TTS context ctx-1 completed with no audio")
            error.processor = SpeechService()
            await processor.process_frame(error, FrameDirection.UPSTREAM)

        hangup.assert_not_called()
        self.assertEqual(reports, [])
        self.assertEqual(processor.pushed, [])

    async def test_elevenlabs_audio_pacing_error_remains_recoverable(self):
        reports = []
        processor = RecordingErrorProcessor(
            lambda phase, **values: reports.append((phase, values)),
            session=make_session(
                stt_provider="elevenlabs",
                stt_model="scribe_v2_realtime",
            ),
            speak_errors=False,
        )
        hangup = Mock()
        processor.request_hangup = hangup

        await processor.process_frame(
            ErrorFrame(
                error=(
                    "ElevenLabs session terminated: audio data is being sent too frequently; "
                    "reduce the rate"
                ),
                fatal=False,
            ),
            FrameDirection.UPSTREAM,
        )

        hangup.assert_not_called()
        self.assertFalse(reports[-1][1]["data"]["terminal"])

    async def test_terminal_error_sends_safe_frame_then_closes_before_cancel(self):
        events = []
        reports = []
        websocket = OrderedTerminalWebSocket(events)
        task = Mock()

        async def cancel_task():
            events.append("cancel")

        task.cancel = AsyncMock(side_effect=cancel_task)

        async def send_error(failure):
            await websocket.send_text(bot_module.build_rtvi_error_message(failure))

        async def close_terminal():
            await bot_module._close_terminal_pipeline(websocket, task)

        processor = RecordingErrorProcessor(
            lambda phase, **values: reports.append((phase, values)),
            session=make_session(),
            speak_errors=False,
            send_error=send_error,
        )
        processor.handle_terminal = close_terminal
        secret = "provider-secret-response"  # secret-scan-ok: test fixture

        await processor.process_frame(
            ErrorFrame(
                error=f"OpenAI returned 401 invalid_api_key {secret}",
                fatal=False,
            ),
            FrameDirection.UPSTREAM,
        )

        self.assertEqual(events, ["send", "close", "cancel"])
        self.assertEqual(
            websocket.close_calls,
            [(bot_module.VOICE_TERMINAL_CLOSE_CODE, "terminal voice provider error")],
        )
        self.assertEqual(len(websocket.messages), 1)
        payload = json.loads(websocket.messages[0])
        self.assertEqual(payload["type"], "error")
        self.assertTrue(payload["data"]["terminal"])
        self.assertNotIn(secret, websocket.messages[0])
        task.cancel.assert_awaited_once_with()
        self.assertEqual(reports[-1][0], "pipeline_error")


class SharedSessionCleanupTests(unittest.IsolatedAsyncioTestCase):
    async def test_pipeline_exception_still_ends_gateway_session(self):
        session = make_session()
        close_events = []
        reporter = lambda phase, **values: close_events.append((phase, values))

        with (
            patch.object(
                bot_module,
                "_run_voice_session_pipeline",
                new=AsyncMock(side_effect=RuntimeError("provider startup failed")),
            ),
            patch.object(
                bot_module,
                "_end_gateway_session_safely",
                new=AsyncMock(),
            ) as end_gateway,
        ):
            with self.assertRaisesRegex(RuntimeError, "provider startup failed"):
                await bot_module.run_voice_session(
                    websocket=object(),
                    session=session,
                    config=make_config(),
                    reporter=reporter,
                )

        end_gateway.assert_awaited_once_with(session)
        self.assertEqual(close_events[-1][0], "session_closed")
        self.assertTrue(close_events[-1][1]["data"]["gatewaySessionEnded"])

    async def test_local_reconnect_cleanup_can_preserve_gateway_session(self):
        session = make_session()

        with (
            patch.object(
                bot_module,
                "_run_voice_session_pipeline",
                new=AsyncMock(),
            ),
            patch.object(
                bot_module,
                "_end_gateway_session_safely",
                new=AsyncMock(),
            ) as end_gateway,
        ):
            await bot_module.run_voice_session(
                websocket=object(),
                session=session,
                config=make_config(),
                should_end_gateway_session=lambda: False,
            )

        end_gateway.assert_not_awaited()

    async def test_late_reconnect_policy_wins_before_gateway_cleanup(self):
        session = make_session()
        policy = {"end": True}

        async def mark_reconnect_only(_delay):
            policy["end"] = False

        with (
            patch.object(
                bot_module,
                "_run_voice_session_pipeline",
                new=AsyncMock(),
            ),
            patch.object(
                bot_module,
                "_end_gateway_session_safely",
                new=AsyncMock(),
            ) as end_gateway,
            patch.object(
                bot_module.asyncio,
                "sleep",
                new=AsyncMock(side_effect=mark_reconnect_only),
            ) as grace,
        ):
            await bot_module.run_voice_session(
                websocket=object(),
                session=session,
                config=make_config(),
                should_end_gateway_session=lambda: policy["end"],
            )

        grace.assert_awaited_once_with(12.0)
        end_gateway.assert_not_awaited()


class StartupGreetingTests(unittest.IsolatedAsyncioTestCase):
    async def test_new_call_queues_connecting_then_ready_tts_only_cues(self):
        task = Mock()
        task.queue_frame = AsyncMock()

        await bot_module._queue_startup_greeting(task, make_session())

        self.assertEqual(task.queue_frame.await_count, 2)
        frames = [call.args[0] for call in task.queue_frame.await_args_list]
        self.assertTrue(all(isinstance(frame, bot_module.TTSSpeakFrame) for frame in frames))
        self.assertEqual(
            [frame.text for frame in frames],
            ["Just a moment, connecting.", "Listening, go ahead!"],
        )
        self.assertTrue(all(frame.append_to_context is False for frame in frames))

    async def test_a_fast_voice_call_opens_in_frank_s_words_then_listens(self):
        task = Mock()
        task.queue_frame = AsyncMock()

        await bot_module._queue_startup_greeting(
            task,
            make_session(realtime_mode=True, realtime_opening="Hi, I'm Fast Chat. I can check things with Mai."),
        )

        frames = [call.args[0] for call in task.queue_frame.await_args_list]
        self.assertEqual(
            [frame.text for frame in frames],
            ["Hi, I'm Fast Chat. I can check things with Mai.", "I'm listening."],
        )
        self.assertTrue(all(frame.append_to_context is False for frame in frames))

        # A gateway that predates the opening sends none: the agent goes unnamed.
        task.queue_frame.reset_mock()
        await bot_module._queue_startup_greeting(task, make_session(realtime_mode=True))
        self.assertEqual(
            [call.args[0].text for call in task.queue_frame.await_args_list],
            ["Hi, I'm Fast Chat. I can check things with your agent.", "I'm listening."],
        )

    async def test_a_fast_voice_call_says_the_runtime_s_cues_in_the_call_s_language(self):
        task = Mock()
        task.queue_frame = AsyncMock()

        await bot_module._queue_startup_greeting(
            task,
            make_session(
                realtime_mode=True,
                stt_language="fr",
                # What a runtime from before the cues reads is still sent: the cues win over it.
                realtime_opening="Hi, I'm Fast Chat. I can check things with Mai.",
                connection_cues=[
                    "Bonjour, je suis Fast Chat. Je peux vérifier des choses avec Mai.",
                    "Je vous écoute.",
                ],
            ),
        )

        frames = [call.args[0] for call in task.queue_frame.await_args_list]
        self.assertEqual(
            [frame.text for frame in frames],
            ["Bonjour, je suis Fast Chat. Je peux vérifier des choses avec Mai.", "Je vous écoute."],
        )
        self.assertTrue(all(frame.append_to_context is False for frame in frames))

    async def test_a_reconnect_of_a_fast_voice_call_says_neither_line(self):
        # The runtime gives a reconnect of the live call no cues (ARC, 2026-11-17): the caller heard them already.
        task = Mock()
        task.queue_frame = AsyncMock()

        await bot_module._queue_startup_greeting(
            task,
            make_session(
                realtime_mode=True,
                realtime_opening="Hi, I'm Fast Chat. I can check things with Mai.",
                connection_cues=[],
            ),
        )

        task.queue_frame.assert_not_awaited()

    async def test_a_chained_call_says_the_runtime_s_cues_in_the_call_s_language(self):
        task = Mock()
        task.queue_frame = AsyncMock()

        await bot_module._queue_startup_greeting(
            task,
            make_session(
                stt_language="fr",
                connection_cues=["Un instant, connexion en cours.", "Je vous écoute, allez-y !"],
            ),
        )

        frames = [call.args[0] for call in task.queue_frame.await_args_list]
        self.assertEqual(
            [frame.text for frame in frames],
            ["Un instant, connexion en cours.", "Je vous écoute, allez-y !"],
        )
        self.assertTrue(all(isinstance(frame, bot_module.TTSSpeakFrame) for frame in frames))
        self.assertTrue(all(frame.append_to_context is False for frame in frames))

    async def test_a_reconnect_of_a_chained_call_says_none_of_its_cues(self):
        # The runtime gives a reconnect of the live call no cues (ARC, 2026-11-17), a resumed reply included: the
        # browser's reconnect notice and the continuation are spoken from the call's own messages, not from here.
        task = Mock()
        task.queue_frame = AsyncMock()

        await bot_module._queue_startup_greeting(task, make_session(connection_cues=[], voice_resume=True))

        task.queue_frame.assert_not_awaited()

    async def test_a_runtime_that_predates_the_cues_leaves_a_chained_call_its_english_ones(self):
        task = Mock()
        task.queue_frame = AsyncMock()

        await bot_module._queue_startup_greeting(task, make_session(stt_language="fr"))

        self.assertEqual(
            [call.args[0].text for call in task.queue_frame.await_args_list],
            list(bot_module.STARTUP_CUES),
        )
        self.assertEqual(bot_module.STARTUP_CUES, ("Just a moment, connecting.", "Listening, go ahead!"))

    async def test_existing_chat_uses_the_same_connection_sequence(self):
        task = Mock()
        task.queue_frame = AsyncMock()

        await bot_module._queue_startup_greeting(
            task,
            make_session(resumed=True),
        )

        frames = [call.args[0] for call in task.queue_frame.await_args_list]
        self.assertEqual(
            [frame.text for frame in frames],
            ["Just a moment, connecting.", "Listening, go ahead!"],
        )


class FakeTransport:
    def __init__(self):
        self.handlers = {}

    def input(self):
        return object()

    def output(self):
        return object()

    def event_handler(self, name):
        def register(function):
            self.handlers[name] = function
            return function

        return register


class RealtimeExceptionTests(unittest.IsolatedAsyncioTestCase):
    async def test_realtime_runner_exception_propagates_to_websocket_boundary(self):
        session = make_session(realtime_mode=True)
        task = Mock()
        task.cancel = AsyncMock()
        task.queue_frame = AsyncMock()
        upstream_error_handler = Mock()
        downstream_error_handler = Mock()
        startup_tts = object()
        realtime_service = object()
        transport = FakeTransport()
        runner = Mock()

        async def connect_then_fail(_task):
            await transport.handlers["on_client_connected"](transport, object())
            raise RuntimeError("realtime provider failed")

        runner.run = AsyncMock(side_effect=connect_then_fail)

        with (
            patch.object(bot_module, "build_realtime_service", return_value=realtime_service),
            patch.object(bot_module, "build_tts_service", return_value=startup_tts),
            patch.object(
                bot_module,
                "ErrorSpeakProcessor",
                side_effect=[upstream_error_handler, downstream_error_handler],
            ),
            patch.object(bot_module, "Pipeline", return_value=object()) as pipeline,
            patch.object(bot_module, "PipelineWorker", return_value=task),
            patch.object(bot_module, "WorkerRunner", return_value=runner),
        ):
            with self.assertRaisesRegex(RuntimeError, "realtime provider failed"):
                await bot_module._run_realtime_session(
                    websocket=object(),
                    session=session,
                    config=make_config(),
                    transport=transport,
                    report=Mock(),
                )

        processors = pipeline.call_args.args[0]
        self.assertLess(
            processors.index(upstream_error_handler),
            processors.index(startup_tts),
        )
        self.assertLess(
            processors.index(startup_tts),
            processors.index(realtime_service),
        )
        self.assertLess(
            processors.index(realtime_service),
            processors.index(downstream_error_handler),
        )
        self.assertEqual(task.queue_frame.await_count, 2)
        greetings = [call.args[0] for call in task.queue_frame.await_args_list]
        self.assertTrue(all(isinstance(frame, bot_module.TTSSpeakFrame) for frame in greetings))
        # A Fast voice call opens as Fast Chat; this session names no agent in its opening.
        self.assertEqual(
            [frame.text for frame in greetings],
            ["Hi, I'm Fast Chat. I can check things with your agent.", "I'm listening."],
        )
        # OpenAI Realtime only proposes the caller's turn boundaries (Pipecat
        # 1.8); right after it, a turn processor on external strategies
        # resolves them into the turn frames and the interruption that cut
        # the reply off when the caller speaks.
        user_turns = processors[processors.index(realtime_service) + 1]
        self.assertIsInstance(user_turns, bot_module.UserTurnProcessor)
        strategies = user_turns._user_turn_controller._user_turn_strategies
        self.assertEqual([type(s) for s in strategies.start], [bot_module.ExternalUserTurnStartStrategy])
        self.assertEqual([type(s) for s in strategies.stop], [bot_module.ExternalUserTurnStopStrategy])
        # No transcription reaches it (the service sends them upstream), so it must not wait for one.
        self.assertIs(strategies.stop[0].wait_for_transcript, False)


if __name__ == "__main__":
    unittest.main()
