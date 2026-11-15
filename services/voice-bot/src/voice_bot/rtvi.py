"""RTVI as the browser's voice client speaks it.

The browser client (ui/src/components/voice/wsClient.ts) reads RTVI 1.x: a
`bot-output` message for every word the bot speaks, with
`aggregated_by: "word"` (the orb's captions), `bot-tts-text`,
`user-transcription` and the speaking messages. Its `client-ready` names no
protocol version. Pipecat 1.x reads a client that names none as one on the
current protocol (2.x), and a 2.x client gets no per-word `bot-output`, only
progress on the sentence, so the orb would show no words. A client that names
no version is therefore taken to speak 1.2.0, the protocol Pipecat 0.0.105
spoke to it; a client that names one keeps it.

The chained call's observer differs from Pipecat's in two ways, both kept
from the voice-bot on Pipecat 0.0.105:

- The caller's words go to the browser as the turn admission processor passes
  them on (bot.py's TranscriptAdmissionProcessor), so text it holds back or
  drops never shows. Pipecat 1.x reports a transcription only on its first
  push, the STT's, and the STT and the noise filter are ignored sources, so
  without this the browser would get no caller words at all.
- Bot text is sent the moment it passes the output transport, never queued
  for the bot's next start of speech. Pipecat holds text that arrives while
  the bot is not speaking until the next BotStartedSpeakingFrame (and since
  1.13 drops it on the next interruption); the speaking state comes from the
  audio queue and the words from the transport's clock queue, so a reply's
  last words can arrive after its BotStoppedSpeakingFrame and would show with
  the next reply, or never.
"""

from __future__ import annotations

from dataclasses import replace

from pipecat.frames.frames import AggregatedTextFrame, InterimTranscriptionFrame, TranscriptionFrame
from pipecat.observers.base_observer import FramePushed
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.processors.frameworks.rtvi import RTVIObserver, RTVIObserverParams, RTVIProcessor

# The RTVI protocol Pipecat 0.0.105 spoke, and the browser client reads.
BROWSER_RTVI_VERSION = [1, 2, 0]
_NO_VERSION = [0, 0, 0]


class BrowserRTVIObserver(RTVIObserver):
    """RTVIObserver for the browser client; see the module docstring."""

    def __init__(
        self,
        rtvi: RTVIProcessor | None = None,
        *,
        transcript_source: FrameProcessor | None = None,
        send_text_at_once: bool = False,
        **kwargs,
    ):
        super().__init__(rtvi, **kwargs)
        self._transcript_source = transcript_source
        self._send_text_at_once = send_text_at_once

    async def on_push_frame(self, data: FramePushed):
        if self._transcript_source is not None and isinstance(
            data.frame, (TranscriptionFrame, InterimTranscriptionFrame)
        ):
            if data.source is not self._transcript_source or data.direction != FrameDirection.DOWNSTREAM:
                return
            data = replace(data, first_push=True)
        await super().on_push_frame(data)

    async def _handle_aggregated_llm_text(self, frame: AggregatedTextFrame):
        if self._send_text_at_once:
            await self._send_aggregated_llm_text(frame)
        else:
            await super()._handle_aggregated_llm_text(frame)


class BrowserRTVIProcessor(RTVIProcessor):
    """RTVIProcessor for the browser client: a client that names no version speaks 1.2.0.

    The pipeline worker builds its RTVI observer through this processor, so the
    observer options are given here.
    """

    def __init__(
        self,
        *,
        transcript_source: FrameProcessor | None = None,
        send_text_at_once: bool = False,
        **kwargs,
    ):
        super().__init__(**kwargs)
        self._transcript_source = transcript_source
        self._send_text_at_once = send_text_at_once

    @property
    def client_version(self) -> list[int]:
        named = super().client_version
        return BROWSER_RTVI_VERSION if named == _NO_VERSION else named

    def create_rtvi_observer(self, *, params: RTVIObserverParams | None = None, **kwargs):
        return BrowserRTVIObserver(
            self,
            params=params,
            transcript_source=self._transcript_source,
            send_text_at_once=self._send_text_at_once,
            **kwargs,
        )
