"""RTVI as the browser's voice client reads it (voice_bot/rtvi.py).

The browser client (ui/src/components/voice/wsClient.ts) shows the bot's words
from `bot-output` messages with `aggregated_by: "word"` and the caller's from
`user-transcription`. These pin what reaches it from Pipecat 1.x's observer,
which by default serves a client that names no RTVI version as 2.x (no
per-word bot-output) and reports a transcription only on its first push.
"""

import unittest
from unittest.mock import AsyncMock, patch

from pipecat.frames.frames import BotStartedSpeakingFrame, BotStoppedSpeakingFrame, TranscriptionFrame, TTSTextFrame
from pipecat.observers.base_observer import FramePushed
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.processors.frameworks.rtvi import RTVIObserverParams
from pipecat.transports.base_output import BaseOutputTransport
from pipecat.transports.base_transport import TransportParams

from voice_bot.rtvi import BROWSER_RTVI_VERSION, BrowserRTVIProcessor

DOWN = FrameDirection.DOWNSTREAM


def pushed(source, frame, *, first_push=True) -> FramePushed:
    return FramePushed(
        source=source,
        destination=FrameProcessor(),
        frame=frame,
        direction=DOWN,
        timestamp=0,
        first_push=first_push,
    )


def observe(**options):
    """An observer as the pipeline worker builds it, and the RTVI messages it sends."""
    processor = BrowserRTVIProcessor(**options)
    observer = processor.create_rtvi_observer(params=RTVIObserverParams(user_input_enabled=False))
    sent = AsyncMock()
    patch.object(observer, "send_rtvi_message", sent).start()
    return observer, sent


def messages(sent) -> list[dict]:
    return [call.args[0].model_dump(exclude_none=True) for call in sent.await_args_list]


class BrowserProtocolTests(unittest.IsolatedAsyncioTestCase):
    def tearDown(self) -> None:
        patch.stopall()

    def test_a_client_that_names_no_version_is_served_the_protocol_it_reads(self):
        processor = BrowserRTVIProcessor()
        self.assertEqual(processor.client_version, BROWSER_RTVI_VERSION)
        # A client that names a version keeps it.
        processor._client_version = [2, 3, 0]
        self.assertEqual(processor.client_version, [2, 3, 0])

    async def test_each_spoken_word_goes_out_as_bot_output_by_word(self):
        observer, sent = observe()
        output = BaseOutputTransport(TransportParams())
        await observer.on_push_frame(pushed(output, BotStartedSpeakingFrame()))
        await observer.on_push_frame(pushed(output, TTSTextFrame("Paris", text_type="word"), first_push=False))
        output_messages = [m for m in messages(sent) if m["type"] == "bot-output"]
        self.assertEqual(len(output_messages), 1)
        self.assertEqual(output_messages[0]["data"]["text"], "Paris")
        self.assertEqual(output_messages[0]["data"]["aggregated_by"], "word")
        self.assertIn("bot-tts-text", [m["type"] for m in messages(sent)])


class ChainedCallObserverTests(unittest.IsolatedAsyncioTestCase):
    def tearDown(self) -> None:
        patch.stopall()

    async def test_a_word_after_the_bot_stopped_speaking_still_goes_out_at_once(self):
        # Pipecat's own observer holds it for the bot's next start of speech
        # (or drops it on the next interruption); the chained call's does not.
        output = BaseOutputTransport(TransportParams())
        for send_text_at_once, expected in ((False, []), (True, ["Paris"])):
            observer, sent = observe(send_text_at_once=send_text_at_once)
            await observer.on_push_frame(pushed(output, BotStartedSpeakingFrame()))
            await observer.on_push_frame(pushed(output, BotStoppedSpeakingFrame()))
            await observer.on_push_frame(pushed(output, TTSTextFrame("Paris", text_type="word"), first_push=False))
            spoken = [m["data"]["text"] for m in messages(sent) if m["type"] == "bot-output"]
            self.assertEqual(spoken, expected, send_text_at_once)

    async def test_the_caller_s_words_go_out_as_the_admission_processor_passes_them_on(self):
        stt, admission, later = FrameProcessor(), FrameProcessor(), FrameProcessor()
        observer, sent = observe(transcript_source=admission)
        words = TranscriptionFrame(text="Hello there", user_id="", timestamp="t")
        # Pipecat 1.x would report it on its first push only, the STT's, which bot.py ignores.
        await observer.on_push_frame(pushed(stt, words))
        self.assertEqual(messages(sent), [])
        await observer.on_push_frame(pushed(admission, words, first_push=False))
        await observer.on_push_frame(pushed(later, words, first_push=False))
        transcriptions = [m for m in messages(sent) if m["type"] == "user-transcription"]
        self.assertEqual(len(transcriptions), 1)
        self.assertEqual(transcriptions[0]["data"]["text"], "Hello there")
        self.assertIs(transcriptions[0]["data"]["final"], True)


if __name__ == "__main__":
    unittest.main()
