"""The caller's turn: on a chained call it starts on their words and ends on their timing alone.

TranscriptionTimeoutTurnStopStrategy ends the turn 0.68 s after the caller's
last final transcript, whatever a VAD hears, so background noise cannot hold
a turn open (it used to, by six seconds and more). Pipecat 1.x never ends a
turn while the user aggregator's VAD hears sound, so the aggregator runs none.

On a Fast voice call, OpenAI Realtime's server VAD decides the turn and the
turn ends as soon as the server hears the caller stop.
"""

import asyncio
import unittest
from types import SimpleNamespace

from pipecat.frames.frames import ProposedUserStartedSpeakingFrame, ProposedUserStoppedSpeakingFrame, TranscriptionFrame
from pipecat.turns.user_start import ExternalUserTurnStartStrategy, TranscriptionUserTurnStartStrategy
from pipecat.utils.asyncio.task_manager import TaskManager

import voice_bot.bot as bot_module
from voice_bot.models import SessionDescriptor


def session() -> SessionDescriptor:
    return SessionDescriptor(
        agent_id="main",
        session_key="agent:main:voice:abc",
        llm_provider="openai-compatible",
        stt_provider="elevenlabs",
        stt_model="stt-test",
        stt_language="en",
        tts_provider="elevenlabs",
        tts_model="tts-test",
        tts_voice_id="voice-1",
    )


class UserTurnConfigurationTests(unittest.TestCase):
    def test_no_vad_can_hold_the_turn_open_and_an_empty_turn_goes_unanswered(self):
        params = bot_module._build_context_aggregator(session()).user()._params
        self.assertIsNone(params.vad_analyzer)
        # Pipecat 1.x would run the LLM on a turn with no transcript that interrupted the bot.
        self.assertIsNone(params.empty_user_turn)
        stop = params.user_turn_strategies.stop
        self.assertEqual([type(s) for s in stop], [bot_module.TranscriptionTimeoutTurnStopStrategy])
        self.assertEqual(stop[0]._timeout, 0.68)

    def test_a_service_s_proposed_turn_start_still_starts_the_turn(self):
        # The OpenAI STT proposes the start on its server VAD (Pipecat 1.8),
        # where Pipecat 0.0.105 interrupted the reply itself.
        start = bot_module._build_context_aggregator(session()).user()._params.user_turn_strategies.start
        self.assertEqual(
            [type(s) for s in start], [ExternalUserTurnStartStrategy, TranscriptionUserTurnStartStrategy]
        )


class FastVoiceTurnTests(unittest.IsolatedAsyncioTestCase):
    async def test_the_turn_ends_as_the_server_hears_the_caller_stop(self):
        # No transcription follows: the realtime service sends its transcriptions
        # upstream, away from the turn processor after it. Waiting for one held
        # every turn open until the processor's 5 s timeout.
        strategy = bot_module._realtime_user_turn_strategies().stop[0]
        await strategy.setup(SimpleNamespace(task_manager=TaskManager(loop=asyncio.get_running_loop())))
        self.addAsyncCleanup(strategy.cleanup)
        stopped = []

        async def on_stopped(_strategy, _params):
            stopped.append(True)

        strategy.add_event_handler("on_user_turn_stopped", on_stopped)
        await strategy.handle_user_turn_started()
        await strategy.process_frame(ProposedUserStartedSpeakingFrame())
        self.assertEqual(stopped, [])
        await strategy.process_frame(ProposedUserStoppedSpeakingFrame())
        await asyncio.sleep(0)
        self.assertEqual(stopped, [True])


class TranscriptionTimeoutTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.strategy = bot_module.TranscriptionTimeoutTurnStopStrategy(timeout=0.01)
        await self.strategy.setup(SimpleNamespace(task_manager=TaskManager(loop=asyncio.get_running_loop())))
        self.stopped = 0

        async def on_stopped(_strategy, _params):
            self.stopped += 1

        self.strategy.add_event_handler("on_user_turn_stopped", on_stopped)

    async def asyncTearDown(self) -> None:
        await self.strategy.cleanup()

    async def words(self, text: str) -> None:
        await self.strategy.process_frame(TranscriptionFrame(text=text, user_id="", timestamp="t"))

    async def test_the_turn_ends_after_the_caller_s_last_words(self):
        await self.words("Hello")
        await asyncio.sleep(0.005)
        await self.words("there")
        await asyncio.sleep(0.05)
        self.assertEqual(self.stopped, 1)

    async def test_the_words_are_cleared_when_the_turn_ends_not_when_it_starts(self):
        # As Pipecat 0.0.105 did. Pipecat 1.x also tells a stop strategy when a turn starts.
        self.strategy._timeout = 60.0
        await self.words("Hello")
        await self.strategy.handle_user_turn_started()
        self.assertEqual(self.strategy._text, "Hello")
        self.assertIsNotNone(self.strategy._timeout_task)
        await self.strategy.handle_user_turn_stopped()
        self.assertEqual(self.strategy._text, "")
        self.assertIsNone(self.strategy._timeout_task)


if __name__ == "__main__":
    unittest.main()
