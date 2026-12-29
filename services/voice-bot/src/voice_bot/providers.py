from __future__ import annotations

import base64
import json
import logging
import time
from collections import deque
from typing import Any, AsyncGenerator
from urllib.parse import urlsplit

from pipecat.adapters.llm.schemas.tools_schema import ToolsSchema
from pipecat.frames.frames import (
    ErrorFrame,
    Frame,
    FunctionCallResultFrame,
    InterimTranscriptionFrame,
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    TTSAudioRawFrame,
    TTSStoppedFrame,
)
from pipecat.processors.frame_processor import FrameDirection
from pipecat.processors.aggregators.async_tool_messages import ASYNC_TOOL_INSTRUCTIONS
from pipecat.services.elevenlabs.stt import (
    CommitStrategy,
    ElevenLabsRealtimeSTTService,
    ElevenLabsRealtimeSTTSettings,
)
from pipecat.services.elevenlabs.tts import ElevenLabsTTSService, ElevenLabsTTSSettings
from pipecat.services.elevenlabs.tts_base import (
    _select_alignment,
    _strip_utterance_leading_spaces,
    _word_timestamps_include_inter_frame_spaces,
)
from pipecat.services.openai.stt import OpenAIRealtimeSTTService
from pipecat.services.openai.tts import OpenAIRealtimeTTSService, OpenAITTSService
from pipecat.services.openai.realtime.llm import (
    OpenAIRealtimeLLMService,
    OpenAIRealtimeLLMSettings,
)
from pipecat.services.openai.realtime import events as realtime_events
from pipecat.services.settings import TTSSettings
from pipecat.services.xai.realtime import events as grok_events
from pipecat.services.xai.realtime.llm import GrokRealtimeLLMService
from pipecat.services.xai.stt import XAISTTService
from pipecat.services.xai.tts import XAITTSService
from pipecat.transcriptions.language import Language
from pipecat.utils.time import time_now_iso8601
from pipecat.utils.types import assert_given

from voice_bot.config import AppConfig
from voice_bot.failures import validate_voice_session_configuration
from voice_bot.models import RealtimeContext, SessionDescriptor
from voice_bot.realtime_language import REALTIME_LANGUAGE_LABELS, call_language, realtime_transcription_language
from voice_bot.speech_models import (
    OPENAI_REPLY_TTS,
    openai_realtime_input_transcription_model,
    openai_realtime_model,
    openai_reply_voice,
    openai_stt_model,
)
from voice_bot.turn_end import openai_semantic_eagerness
from voice_bot.wire import TEXT_TO_DIALOGUE_SOCKET

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# ElevenLabs TTS with flush-on-interrupt and debounce
# ---------------------------------------------------------------------------
# ElevenLabs allows at most 5 simultaneous contexts per WebSocket connection.
# The default Pipecat behaviour closes a context on every interruption and
# opens a new one for the next response.  Because ElevenLabs takes 2-3s to
# free a context server-side, rapid interruptions exhaust the 5-slot limit.
#
# This subclass fixes the problem in two ways:
#   1. Flush-on-interrupt: on interruption the context is flushed (audio
#      stops immediately) but the close_context call is deferred until the
#      next run_tts.  This keeps the active context count at 1-2.
#   2. Debounce: a second interruption within the cooldown window is skipped
#      entirely -- the context is already flushed, there is nothing to do.
#
# A reconnect guard is retained as a last-resort safety net.

_CONTEXT_WINDOW_SECS = 12.0   # sliding window for tracking recent closes
_CONTEXT_CLOSE_THRESHOLD = 3  # reconnect after this many closes in the window
_INTERRUPT_COOLDOWN_SECS = 0.2  # ignore repeat interrupts within this window
_MAX_LIVE_CONTEXTS = 3  # cap on contexts not yet finalised by ElevenLabs
# Pipecat's max_consecutive_zero_audio_contexts: 0 reports a reply context that
# ended with no audio but never writes the TTS off (bot.py does not count the report).
_ZERO_AUDIO_CONTEXTS_NEVER_WRITE_OFF = 0


class GuardedElevenLabsTTSService(ElevenLabsTTSService):
    """ElevenLabsTTSService that flushes instead of closing on interruption.

    Defers the actual ``close_context`` call until the next ``run_tts``, so
    the old context is freed at the same moment the new one opens.  This
    prevents the rapid close/open churn that triggers ElevenLabs'
    "Maximum simultaneous contexts exceeded" error.

    A debounce window suppresses redundant flushes from back-to-back
    interruptions (e.g. VAD false-fires during held silence).

    Falls back to a full WebSocket reconnect if ``close_context`` calls
    still accumulate beyond the threshold.
    """

    def __init__(self, *, interrupt_cooldown_secs: float = _INTERRUPT_COOLDOWN_SECS, **kwargs):
        # Pipecat 1.x writes a TTS off for the rest of the call after three
        # reply contexts in a row end with no audio; 0.0.105 did not.
        kwargs.setdefault("max_consecutive_zero_audio_contexts", _ZERO_AUDIO_CONTEXTS_NEVER_WRITE_OFF)
        # One reply at a time: Pipecat 1.17 stopped holding the next one until
        # this one has played, which would open more contexts at once.
        kwargs.setdefault("pause_frame_processing", True)
        super().__init__(**kwargs)
        self._recent_closes: deque[float] = deque()
        self._pending_close_ctx: str | None = None
        self._last_interrupt_time: float = 0
        self._interrupt_cooldown = interrupt_cooldown_secs
        self._interrupts_since_tts: int = 0  # consecutive interrupts without run_tts
        # Contexts opened on the ElevenLabs WS that have not yet sent isFinal.
        # Each one counts against the 5-slot server-side limit until ElevenLabs
        # acks the close. Used to refuse a new context when we'd cross the cap.
        self._live_ctxs: set[str] = set()

    def _clear_connection_state(self):
        """A socket's contexts go with it, however it went: Pipecat calls this on every disconnect.

        Pipecat 1.16 reconnects by itself too (a dropped socket, a settings
        change that needs a new URL), not only through _recycle_websocket, and
        the contexts live or awaiting a deferred close were the old socket's.
        Kept, they would count against a cap the new socket does not have and
        be closed on a socket that never opened them. The Text to Dialogue
        subclass also calls this when it connects.
        """
        super()._clear_connection_state()
        self._live_ctxs.clear()
        self._pending_close_ctx = None

    def _prune_closes(self):
        cutoff = time.monotonic() - _CONTEXT_WINDOW_SECS
        while self._recent_closes and self._recent_closes[0] < cutoff:
            self._recent_closes.popleft()

    async def _close_context(self, context_id: str):
        await super()._close_context(context_id)
        self._recent_closes.append(time.monotonic())

    async def _recycle_websocket(self) -> None:
        """Recycle TTS through the complete Pipecat service lifecycle.

        Calling the low-level WebSocket methods directly leaves the receive
        task running. It then interprets our deliberate close as a provider
        disconnect and starts a competing reconnect, which can emit a bogus
        ``1000 (OK)`` ErrorFrame.

        Pipecat 1.x moves a turn in progress to a new context ID when its
        connection is replaced (WebsocketTTSService._close_connection_contexts),
        so the rest of a reply recycled before its first sentence would open a
        second server context that the end of the turn never closes. The turn
        keeps its ID, as it did on Pipecat 0.0.105.
        """
        turn_context_id = self._turn_context_id
        await self._disconnect()
        self._turn_context_id = turn_context_id
        self._live_ctxs.clear()
        self._recent_closes.clear()
        self._pending_close_ctx = None
        self._interrupts_since_tts = 0
        await self._connect()

    async def _receive_messages(self):
        """Pipecat's receive loop, with what the guard needs from each server message.

        The guard frees a live context's slot on its ``isFinal`` and logs the
        first messages, errors and a context that ends with no audio; the Text
        to Dialogue service translates its own messages first
        (``_normalise_message``). Pipecat's loop reads each message inline, so
        ``_handle_server_message`` is its body.
        """
        count = 0
        contexts_with_audio: set[str] = set()
        async for message in self._get_websocket():
            msg = self._normalise_message(json.loads(message))
            if msg is None:
                continue
            count += 1
            has_audio = bool(msg.get("audio"))
            ctx = msg.get("contextId", "?")
            if has_audio:
                contexts_with_audio.add(ctx)
            if msg.get("error") or msg.get("message"):
                logger.error("11labs TTS msg #%d: %s", count, str(msg)[:300])
            elif msg.get("isFinal") and ctx not in contexts_with_audio:
                logger.warning("11labs TTS: context %s finalised with no audio", ctx)
            elif count <= 3:
                logger.info("11labs TTS msg #%d: audio=%s ctx=%s", count, has_audio, ctx)
            if msg.get("isFinal") is True and msg.get("contextId"):
                # ElevenLabs has freed the slot for this context.
                self._live_ctxs.discard(msg["contextId"])
            await self._handle_server_message(msg)

    async def _handle_server_message(self, msg: dict[str, Any]) -> None:
        """One server message, as ElevenLabsTTSService._receive_messages reads it.

        The body of that loop in pipecat-ai 1.18.0 (services/elevenlabs/tts.py,
        ``_receive_messages``); keep it in step on a Pipecat upgrade. Its
        ``isFinal`` ends the context: ElevenLabs sends it once the context is
        closed and its last audio sent, and nothing else stops it.
        """
        received_ctx_id = msg.get("contextId")

        if msg.get("isFinal") is True:
            if self.audio_context_available(received_ctx_id):
                await self.append_to_audio_context(received_ctx_id, TTSStoppedFrame(context_id=received_ctx_id))
                await self.remove_audio_context(received_ctx_id)
            return

        if msg.get("audio"):
            audio = base64.b64decode(msg["audio"])
            frame = TTSAudioRawFrame(audio, self.sample_rate, 1, context_id=received_ctx_id)
            await self.append_to_audio_context(received_ctx_id, frame)

        # An interrupted context's alignment keeps arriving after its clock
        # was dropped; handling it would start a clock nothing removes.
        if not self.audio_context_available(received_ctx_id):
            return

        raw_alignment = _select_alignment(
            msg,
            normalized_key="normalizedAlignment",
            alignment_key="alignment",
            prefer_normalized=bool(self._pronunciation_dictionary_locators),
        )
        if not raw_alignment:
            return
        alignment = _strip_utterance_leading_spaces(
            raw_alignment,
            ("chars", "charStartTimesMs", "charDurationsMs"),
            received_ctx_id not in self._alignment_started_context_ids,
        )
        self._alignment_started_context_ids.add(received_ctx_id)
        word_times = self._word_times_from_alignment(received_ctx_id, alignment)
        if word_times:
            await self.add_word_timestamps(
                word_times,
                received_ctx_id,
                includes_inter_frame_spaces=(
                    True
                    if _word_timestamps_include_inter_frame_spaces(assert_given(self._settings.language))
                    else None
                ),
            )

    def _normalise_message(self, msg: dict) -> dict | None:
        """The server message in the Text to Speech socket's shape, or None to skip it.

        The Text to Speech socket's messages are already in that shape; the
        Text to Dialogue service (elevenlabs_dialogue.py) translates its own.
        """
        return msg

    # -- Interruption: flush instead of close --------------------------------

    async def on_audio_context_interrupted(self, context_id: str):
        """Flush the context on interruption instead of closing it.

        The actual ``close_context`` is deferred to the next ``run_tts``
        call so the old context is freed at the same moment the new one
        opens -- keeping the active context count at 1-2 instead of
        spiking toward the 5-slot limit.

        If there is already a pending close when a new interruption
        arrives (meaning ``run_tts`` was never called between
        interruptions), the old pending context is closed immediately
        to prevent context accumulation.
        """
        if not context_id or not self._websocket:
            return

        # Debounce: if we just flushed, a second interrupt is redundant.
        now = time.monotonic()
        elapsed_ms = (now - self._last_interrupt_time) * 1000
        if self._last_interrupt_time and elapsed_ms < self._interrupt_cooldown * 1000:
            logger.debug(
                "interrupt debounce: %.0fms since last flush, skipping",
                elapsed_ms,
            )
            return

        self._last_interrupt_time = now

        self._interrupts_since_tts += 1

        # If a previous deferred close was never consumed by run_tts,
        # close it now to prevent context accumulation.
        if self._pending_close_ctx and self._pending_close_ctx != context_id:
            stale_ctx = self._pending_close_ctx
            self._pending_close_ctx = None
            try:
                await self._close_context(stale_ctx)
                logger.info("closed stale deferred context %s before new flush", stale_ctx)
            except Exception:
                logger.debug("stale deferred context close failed (already gone)", exc_info=True)

        # Safety net: if we have had 3+ interruptions without a single
        # run_tts in between, orphaned contexts may have accumulated on
        # the ElevenLabs side.  Force a WS reconnect to free all slots.
        if self._interrupts_since_tts >= 3:
            logger.warning(
                "context guard: %d interrupts without run_tts, reconnecting TTS WebSocket",
                self._interrupts_since_tts,
            )
            self._interrupts_since_tts = 0
            self._pending_close_ctx = None
            try:
                await self._recycle_websocket()
            except Exception:
                logger.warning("TTS WebSocket reconnect failed", exc_info=True)
            return

        try:
            await self.flush_audio(context_id)
            self._pending_close_ctx = context_id
            logger.info(
                "flushed context %s on interruption (deferred close)", context_id,
            )
        except Exception as e:
            logger.warning("flush on interrupt failed, falling back to close: %s", e)
            await self._close_context(context_id)
            self._pending_close_ctx = None
        finally:
            # As Pipecat's own interruption does: the context's word clock goes
            # with it, so alignment still arriving for it starts nothing.
            self._reset_alignment_state(context_id)

    # -- Normal completion -----------------------------------------------------
    # Pipecat 1.x closes the reply's context at the end of the turn
    # (on_turn_context_completed), and its isFinal ends the audio context.

    async def on_turn_context_completed(self):
        """End the turn, closing its context only when a reply opened it.

        Pipecat 1.16's ElevenLabs service closes the turn's context at the end
        of every turn, whether or not any text opened it on the server
        (services/elevenlabs/tts.py, on_turn_context_completed); Pipecat's own
        base flushes only an opened one, and 0.0.105 closed only a context
        that had audio. A reply the say-filter silenced whole opened nothing,
        and its close counted towards the guard's threshold, so three of them
        in 12 s recycled the socket before the next spoken reply. A context
        opens when run_tts first sends it text and stays live until its
        isFinal, which comes only after its close.
        """
        if self._turn_context_id and self._turn_context_id not in self._live_ctxs:
            # The rest of the turn's end (Pipecat's flush and reset) needs no context.
            self._turn_context_id = None
        await super().on_turn_context_completed()

    # -- run_tts: close any deferred context first ---------------------------

    async def run_tts(self, text: str, context_id: str) -> AsyncGenerator[Frame | None, None]:
        self._interrupts_since_tts = 0

        # Close the context that was flushed on the previous interruption.
        if self._pending_close_ctx:
            old_ctx = self._pending_close_ctx
            self._pending_close_ctx = None
            try:
                await self._close_context(old_ctx)
                logger.debug("closed deferred context %s", old_ctx)
            except Exception:
                logger.debug(
                    "deferred context close failed (already gone)", exc_info=True,
                )

        # Both guards make room for a context still to open. A reply's later
        # sentences go on in the context its first one opened, which already
        # holds its slot: counting it recycled the socket mid-reply, and the
        # rest of the reply's audio could land behind its end and be lost.
        if context_id not in self._live_ctxs:
            # Hard cap: if too many contexts are still live on the ElevenLabs side
            # (close_context sent but isFinal not yet received), reconnect the
            # WebSocket to clear all slots before opening a new context. This is
            # the only way to guarantee we stay under the 5-slot server limit when
            # turns arrive faster than ElevenLabs can free contexts (~2-3s each).
            if len(self._live_ctxs) >= _MAX_LIVE_CONTEXTS:
                logger.warning(
                    "context guard: %d live contexts on server, reconnecting WS before new TTS",
                    len(self._live_ctxs),
                )
                await self._recycle_websocket()

            # Safety net: reconnect if close_context calls still pile up.
            self._prune_closes()
            if len(self._recent_closes) >= _CONTEXT_CLOSE_THRESHOLD:
                logger.info(
                    "context guard: %d closes in last %.0fs, reconnecting WebSocket",
                    len(self._recent_closes),
                    _CONTEXT_WINDOW_SECS,
                )
                await self._recycle_websocket()

        # Live once its text is sent, until ElevenLabs sends isFinal. Marked
        # after the send: Pipecat connects in place when the socket is gone,
        # and a new connection clears the old one's contexts
        # (_clear_connection_state), this one's included if already marked.
        sent = True
        async for frame in super().run_tts(text, context_id):
            if isinstance(frame, ErrorFrame):
                sent = False
            yield frame
        if sent:
            self._live_ctxs.add(context_id)


class OpenAIReplyTTSService(OpenAIRealtimeTTSService):
    """OpenAI's Realtime API reading a call's text aloud, with one end of speech for each reply.

    Pipecat speaks every sentence in an audio context of its own, and each
    context's end tells the call that the bot stopped speaking. A reply's first
    sentence would then count as all of it: a [hangup] would end the call there,
    with the rest of the goodbye unsaid, and a stray word from the caller would
    be let in to cut off the rest. So a sentence's stop is held back until the
    reply's end, which Pipecat sends on after the reply's last audio. Text
    spoken outside a reply (the connection cues, a notice) stops as it ends.
    """

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self._in_reply = False
        self._held_stop: TTSStoppedFrame | None = None
        self._speed_due = self._reply_begins = False

    async def on_turn_context_created(self, context_id: str):
        self._reply_begins = True
        await super().on_turn_context_created(context_id)

    async def _update_settings(self, delta: TTSSettings) -> dict[str, Any]:
        # Past Pipecat's own, which sends a new speed at once: OpenAI's reference
        # takes one only between responses, so it waits for a reply to begin.
        changed = await super(OpenAIRealtimeTTSService, self)._update_settings(delta)
        self._speed_due = self._speed_due or "speed" in changed
        return changed

    async def _send_response_create(self, text: str, context_id: str):
        begins, self._reply_begins = self._reply_begins, False
        if self._speed_due and begins and not self._response_contexts:
            self._speed_due = False
            await self._send_session_update()
        # Counted from here, not from OpenAI's confirmation, until its response is done.
        self._response_contexts[context_id] = ""
        await super()._send_response_create(text, context_id)

    async def _handle_response_done(self, evt: dict):
        self._response_contexts.pop((evt.get("response", {}).get("metadata") or {}).get("context_id"), None)
        await super()._handle_response_done(evt)

    async def push_frame(self, frame: Frame, direction: FrameDirection = FrameDirection.DOWNSTREAM):
        if isinstance(frame, LLMFullResponseStartFrame):
            self._in_reply = True
        elif isinstance(frame, InterruptionFrame):
            self._in_reply = False
            self._held_stop = None
        elif isinstance(frame, TTSStoppedFrame) and self._in_reply:
            # What Pipecat does as it pushes a stop, for a sentence whose stop is not pushed.
            await self._finish_tts_context(frame)
            self._held_stop = frame
            return
        elif isinstance(frame, LLMFullResponseEndFrame):
            self._in_reply = False
            stop, self._held_stop = self._held_stop, None
            if stop is not None:
                await super().push_frame(stop)
        await super().push_frame(frame, direction)


def _resolve_language(code: str) -> Language:
    normalised = (code or "en").strip().upper().replace("-", "_")
    return getattr(Language, normalised, Language.EN)


def _resolve_stt_api_key(session: SessionDescriptor, config: AppConfig) -> str:
    # The key comes only with the call, from the provider's connection.
    if session.stt_api_key:
        return session.stt_api_key
    raise ValueError("Missing STT API key: the session carried no key from the provider's connection")


def _resolve_tts_api_key(session: SessionDescriptor, config: AppConfig) -> str:
    # The key comes only with the call, from the provider's connection.
    if session.tts_api_key:
        return session.tts_api_key
    raise ValueError("Missing TTS API key: the session carried no key from the provider's connection")


def build_stt_service(session: SessionDescriptor, config: AppConfig):
    provider = session.stt_provider
    language = _resolve_language(session.stt_language)

    if provider == "elevenlabs":
        stt_settings = ElevenLabsRealtimeSTTSettings(
            model=session.stt_model,
            language=language,
            # The caller's pause before their words are taken as finished,
            # the call's own (turn_end.py). It was 1.02 s until 2026-11-17.
            vad_silence_threshold_secs=session.turn_end_silence_ms / 1000,
            # Reject marginal ambient/echo frames at the STT boundary. The
            # browser volume gate cannot distinguish a nearby voice from the
            # caller, and nothing after the STT can prevent a false transcript
            # from being emitted.
            vad_threshold=0.85,
            # Min contiguous speech for a segment to commit. Lowered 300 -> 200:
            # with vad_threshold raised to 0.85 fewer frames of a quick utterance
            # clear the bar, so a fast "hang up" no longer accumulated 300ms and
            # sat as an interim transcript until later speech (operator: "if I say
            # it slowly it works"). 200ms lets a quick two-word command commit;
            # the 0.85 threshold still gates ambient noise (it never clears the
            # bar, regardless of how long it lasts).
            min_speech_duration_ms=200,
            min_silence_duration_ms=425,
        )
        logger.info(
            "ElevenLabs STT config: model=%s commit=VAD "
            "vad_silence=%.2fs vad_threshold=%.2f min_speech=%dms min_silence=%dms",
            stt_settings.model,
            stt_settings.vad_silence_threshold_secs,
            stt_settings.vad_threshold,
            stt_settings.min_speech_duration_ms,
            stt_settings.min_silence_duration_ms,
        )
        return ElevenLabsRealtimeSTTService(
            api_key=_resolve_stt_api_key(session, config),
            base_url=(session.stt_base_url or config.providers.stt_base_url or "api.elevenlabs.io"),
            commit_strategy=CommitStrategy.VAD,
            tag_audio_events=False,
            settings=stt_settings,
        )

    if provider == "openai":
        # A model the server-VAD transcription session cannot take opens the
        # socket but never emits a transcript, leaving the call silent, so it
        # falls back (speech_models owns the set and the fallback).
        stt_model = openai_stt_model(session.stt_model)
        return OpenAIRealtimeSTTService(
            api_key=_resolve_stt_api_key(session, config),
            base_url=(session.stt_base_url or config.providers.stt_base_url or "wss://api.openai.com/v1/realtime"),
            language=language,
            # Server VAD, ending the caller's words on the call's pause
            # (turn_end.py). Until 2026-11-17 the field was left out, so the
            # session's default applied: 500 ms, as OpenAI documents it.
            turn_detection={"type": "server_vad", "silence_duration_ms": session.turn_end_silence_ms},
            settings=OpenAIRealtimeSTTService.Settings(model=stt_model),
        )

    if provider == "xai":
        # xAI's streaming socket (wss://api.x.ai/v1/stt). Its finals come on
        # the server's end of speech, and the turn ends on their timing, as for
        # ElevenLabs (bot.py TranscriptionTimeoutTurnStopStrategy). The end of
        # speech is the call's pause (turn_end.py), where xAI's own is 400 ms.
        # The model is the runtime's: it sends only one that streams.
        return XAISTTService(
            api_key=_resolve_stt_api_key(session, config),  # secret-scan-ok: the call's key passed on, no literal
            **({"ws_url": session.stt_base_url} if session.stt_base_url else {}),
            settings=XAISTTService.Settings(
                model=session.stt_model,
                language=language,
                endpointing=session.turn_end_silence_ms,
            ),
        )

    raise ValueError(f"Unsupported STT provider '{provider}'")


def build_tts_service(session: SessionDescriptor, config: AppConfig):
    provider = session.tts_provider

    if provider == "elevenlabs":
        if not session.tts_voice_id:
            raise ValueError("ElevenLabs TTS requires a voice_id but none was provided")
        if session.tts_socket == TEXT_TO_DIALOGUE_SOCKET:
            return _build_dialogue_tts_service(session, config)
        return GuardedElevenLabsTTSService(
            api_key=_resolve_tts_api_key(session, config),
            url=(session.tts_base_url or config.providers.tts_base_url or "wss://api.elevenlabs.io"),
            auto_mode=True,
            settings=ElevenLabsTTSSettings(
                model=session.tts_model,
                voice=session.tts_voice_id,
                **({"speed": session.tts_speed} if session.tts_speed is not None else {}),
            ),
        )

    if provider == "openai":
        return _build_openai_tts_service(session, config)

    if provider == "xai":
        return _build_xai_tts_service(session, config)

    raise ValueError(f"Unsupported TTS provider '{provider}'")


def _build_openai_tts_service(session: SessionDescriptor, config: AppConfig):
    """OpenAI's voice on the call's own OpenAI key: its Realtime API.

    An endpoint of the operator's own (VOICE_TTS_BASE_URL) keeps the speech API.
    """
    api_key = _resolve_tts_api_key(session, config)  # secret-scan-ok: the call's key passed on, no literal
    base_url = session.tts_base_url or config.providers.tts_base_url
    if base_url and urlsplit(base_url).hostname != "api.openai.com":
        return OpenAITTSService(
            api_key=api_key,
            base_url=base_url,
            settings=OpenAITTSService.Settings(
                model=session.tts_model,
                voice=session.tts_voice_id or "alloy",
                instructions=session.tts_instructions,
            ),
            max_consecutive_zero_audio_contexts=_ZERO_AUDIO_CONTEXTS_NEVER_WRITE_OFF,
        )
    return OpenAIReplyTTSService(
        api_key=api_key,
        settings=OpenAIReplyTTSService.Settings(
            model=OPENAI_REPLY_TTS,
            voice=openai_reply_voice(session.tts_voice_id),
            instructions=session.tts_instructions,
        ),
        # How long a sentence may take to start: Pipecat drops it, unheard, after 3 s.
        stop_frame_timeout_s=10,
        max_consecutive_zero_audio_contexts=_ZERO_AUDIO_CONTEXTS_NEVER_WRITE_OFF,
    )


# The speed xAI's speech socket takes (Pipecat's XAIWebsocketTTSSettings).
_XAI_TTS_SPEED_RANGE = (0.7, 1.5)


def _build_xai_tts_service(session: SessionDescriptor, config: AppConfig):
    """xAI's streaming speech socket (wss://api.x.ai/v1/tts), raw PCM at the call's rate.

    Its voice, language and speed are the socket URL's, so a [speed:X] tag
    reconnects it, which Pipecat does itself. With no voice named, Pipecat's
    default speaks. Word timings drive the orb's words, as ElevenLabs' do.
    """
    settings: dict[str, Any] = {"language": _resolve_language(session.stt_language)}
    if session.tts_voice_id:
        settings["voice"] = session.tts_voice_id
    if session.tts_speed is not None:
        low, high = _XAI_TTS_SPEED_RANGE
        settings["speed"] = max(low, min(high, session.tts_speed))
    return XAITTSService(
        api_key=_resolve_tts_api_key(session, config),  # secret-scan-ok: the call's key passed on, no literal
        **({"base_url": session.tts_base_url} if session.tts_base_url else {}),
        settings=XAITTSService.Settings(**settings),
    )


def _build_dialogue_tts_service(session: SessionDescriptor, config: AppConfig):
    """Eleven v3, v4 and v4 Turbo: the models ElevenLabs serves only on its Text to Dialogue socket.

    The runtime names the socket (``tts_socket``) from the model catalogue, and
    only to a voice-bot that announced wire.CAPABILITY_TEXT_TO_DIALOGUE.
    """
    # Imported here: the dialogue service subclasses GuardedElevenLabsTTSService above.
    from voice_bot.elevenlabs_dialogue import GuardedElevenLabsDialogueTTSService

    if session.tts_speed is not None:
        logger.info("ElevenLabs Text to Dialogue takes no speed; not sending tts_speed")
    logger.info("ElevenLabs TTS over Text to Dialogue: model=%s", session.tts_model)
    return GuardedElevenLabsDialogueTTSService(
        api_key=_resolve_tts_api_key(session, config),  # secret-scan-ok: the call's key passed on, no literal
        url=(session.tts_base_url or config.providers.tts_base_url or "wss://api.elevenlabs.io"),
        settings=ElevenLabsTTSSettings(model=session.tts_model, voice=session.tts_voice_id),
    )


def realtime_instructions(session: SessionDescriptor, language_label: str) -> str:
    """The Realtime session's instructions: the agent's own, from the gateway, then how to speak.

    The gateway builds the agent's part (who it is, its role and standing
    instructions, the operator's notes). Without it, as from a runtime that
    predates fast voice, the call still gets a plain voice persona.
    """
    speech = (
        f"Always respond in {language_label}. The user speaks {language_label}. "
        f"Even if you mishear and the audio sounds like another language, reply in {language_label}. "
        "Keep responses short and conversational, usually one or two sentences. "
        "Speak naturally, like a quick phone call. "
        "Do not read out punctuation, markdown, or formatting."
    )
    agent = (session.realtime_instructions or "").strip()
    text = f"{agent}\n\n## How to speak\n\n{speech}" if agent else f"You are a fast, friendly voice assistant. {speech}"
    if session.realtime_tools:
        # Pipecat composes this into the instructions of a service with a tool
        # that outlives an interruption (cancel_on_interruption=False, as every
        # Fast voice tool is), but sends it only with a later session update of
        # its own, which a Fast voice call never sends (FastVoiceRealtimeLLMService):
        # so the session starts with it, and a language switch (set_language),
        # which sends its own update, rebuilds the instructions here with it.
        text = f"{text}\n\n{ASYNC_TOOL_INSTRUCTIONS}"
    return text


class _FastChatRealtimeMixin:
    """A realtime call's own behaviour on any provider's realtime service: its session set once, and its tool results answered.

    Shared by OpenAI Realtime (FastVoiceRealtimeLLMService) and xAI's
    (FastVoiceGrokRealtimeLLMService): Pipecat builds both alike, with the
    same session, conversation-item and response handling, so what follows
    holds on either. ``_events`` is the provider's own event module.

    **One full session update per connection.** The call's pipeline runs no
    context aggregator, so the service holds no context until a tool's result
    asks for a reply (fast_voice_tools.ToolReplyTrigger). Pipecat treats that
    first context as the start of the conversation and sends the whole
    session again (`_create_response`, `_send_session_update`), voice
    included, after the model has spoken; OpenAI refuses a voice change after
    the first audio, and Pipecat ends the call on any error it does not list.
    So the update sent when the session is created is the only full one, and
    a new connection sends its own. The one change a call makes to its
    session, a language switch (`set_language`), goes as an update of its
    own that carries only the instructions and the transcription language.

    **Results a response took in.** Pipecat clears its "results awaiting a
    response" flag at every `response.created`, including one the server
    created before a result reached the conversation, so a result can go
    unanswered. This keeps the answer exactly: the server echoes each tool
    output it adds (`conversation.item.added`), and a response created after
    that echo has taken it in. ToolReplyTrigger's watchdog reads it.

    **An error event ends the call.** Pipecat stops reading the connection
    after any server error it does not list (its receive loop returns) but
    reports it as one the call can carry on from. Carried on, the call
    stays open on a socket nobody reads: OpenAI's events fill the queue, the
    keepalive pong is never read, and some 20 to 50 s later the socket closes
    with every audio send queued behind it failing. `connection_ended` says
    the connection is done, and the bot ends the call at once on it.

    **The chat so far.** A call started in a chat that has turns is given
    its recent part (`realtime_context`), and each connection replays it as
    the conversation's first items once its session is set: the operator's
    messages as user text, the agent's as assistant text, the compaction
    summary as one system item. They are marked as added by hand, so Pipecat
    does not take an assistant item for the start of a reply, and their ids
    are kept (`context_item_ids`) so the call's transcript does not save them
    again. Nothing asks for a response: the voice waits for the caller.
    """

    # Lines whose completed transcript never came (a failed transcription)
    # are dropped oldest first beyond this many.
    _CALLER_LINES_KEPT = 8

    # The field of the provider's input transcription settings that names its language.
    _TRANSCRIPTION_LANGUAGE_FIELD = "language"

    def __init__(
        self,
        *,
        chat_context: RealtimeContext | None = None,
        call_session: SessionDescriptor | None = None,
        **kwargs,
    ):
        super().__init__(**kwargs)
        # What the instructions are built from, built again for a language switch (set_language).
        self._call_session = call_session
        self._session_sent = False
        self.connection_ended = False
        self._caller_lines: dict[str, str] = {}
        self._chat_context = chat_context
        self._chat_context_sent = False
        self.context_item_ids: set[str] = set()
        # Tool outputs sent and not yet in the conversation, then in it and not
        # yet taken in by a response.
        self._results_sent: set[str] = set()
        self._results_landed: set[str] = set()
        # The agent's updates (tell_update) sent and not yet in the conversation,
        # then in it and not yet taken in by a response, as for tool results.
        self._updates_sent: set[str] = set()
        self._updates_landed: set[str] = set()
        self._caller_speaking = False

    async def _handle_evt_session_created(self, evt):
        # A new connection: a new session and a new conversation.
        self._session_sent = False
        self.connection_ended = False
        self._caller_lines.clear()
        # A new connection is a new conversation: it is given the chat again.
        self._chat_context_sent = False
        self._results_sent.clear()
        self._results_landed.clear()
        self._updates_sent.clear()
        self._updates_landed.clear()
        self._caller_speaking = False
        await super()._handle_evt_session_created(evt)

    async def _handle_evt_session_updated(self, evt):
        await super()._handle_evt_session_updated(evt)
        await self._replay_chat_context()

    def _chat_context_items(self) -> list[Any]:
        context = self._chat_context
        if context is None:
            return []
        events = self._events
        items: list[Any] = []
        if context.summary:
            items.append(
                events.ConversationItem(
                    type="message",
                    role="system",
                    content=[
                        events.ItemContent(
                            type="input_text", text=f"A summary of the earlier part of this chat: {context.summary}"
                        )
                    ],
                )
            )
        for message in context.messages:
            items.append(
                events.ConversationItem(
                    type="message",
                    role="user" if message.role == "user" else "assistant",
                    content=[
                        events.ItemContent(
                            type="input_text" if message.role == "user" else "output_text", text=message.text
                        )
                    ],
                )
            )
        return items

    async def _replay_chat_context(self) -> None:
        if self._chat_context_sent or self._chat_context is None:
            return
        self._chat_context_sent = True
        items = self._chat_context_items()
        for item in items:
            self.context_item_ids.add(item.id)
            self._messages_added_manually[item.id] = True
            await self.send_client_event(self._events.ConversationItemCreateEvent(item=item))
        # Counts only: the items are the chat's text.
        logger.info(
            "fast voice: gave the call %d of its chat's messages%s",
            len(self._chat_context.messages),
            " and its summary" if self._chat_context.summary else "",
        )

    async def _handle_evt_error(self, evt):
        # Pipecat's receive loop returns after this: nothing more is read on
        # this connection.
        self.connection_ended = True
        await super()._handle_evt_error(evt)

    async def _send_session_update(self):
        if self._session_sent:
            logger.debug("fast voice: session already set on this connection; not sending it again")
            return
        self._session_sent = True
        await super()._send_session_update()

    def _partial_session(self, **fields):
        """A session update's properties with only ``fields`` set: none of the provider's defaults ride along."""
        return self._events.SessionProperties(**fields)

    async def set_language(self, code: str) -> str | None:
        """Switch the call to another language (fast_voice_tools.SET_LANGUAGE): the language it is in now, or None.

        The voice model's instructions are built again in the language
        (`realtime_instructions`), and the caller's transcription takes it,
        in a session update that carries those two alone. Never the voice:
        OpenAI refuses a voice change after the first audio, and the
        connection ends on that error. The service's own settings take both
        too, so a new connection's full session update is in the language.
        A code the call's transcription does not take changes nothing, since
        OpenAI would refuse the whole update and the connection would end.
        """
        language = call_language(code)
        if language is None or self._call_session is None:
            return None
        instructions = realtime_instructions(self._call_session, REALTIME_LANGUAGE_LABELS[language])
        stored = assert_given(self._settings.session_properties)
        stored.instructions = instructions
        # Pipecat sends this one, not the session's own, once the call holds a context.
        self._settings.system_instruction = instructions
        audio_input = stored.audio.input if stored.audio else None
        transcription = audio_input.transcription if audio_input else None
        if transcription is not None:
            setattr(transcription, self._TRANSCRIPTION_LANGUAGE_FIELD, language)
        # A connection whose session is not set yet gets the language with it.
        if self._session_sent and not self.connection_ended:
            events = self._events
            audio = (
                {"audio": events.AudioConfiguration(input=events.AudioInput(transcription=transcription.model_copy()))}
                if transcription is not None
                else {}
            )
            update = self._partial_session(instructions=instructions, **audio)
            await self.send_client_event(events.SessionUpdateEvent(session=update))
        logger.info("fast voice: the call's language is now %s", language)
        return language

    async def _handle_function_call_result(self, frame: FunctionCallResultFrame):
        is_final = frame.properties.is_final if frame.properties else True
        as_output = is_final and frame.tool_call_id in self._open_function_calls
        if as_output:
            self._results_sent.add(frame.tool_call_id)
        try:
            await super()._handle_function_call_result(frame)
        except BaseException:
            self._results_sent.discard(frame.tool_call_id)
            raise

    async def _handle_evt_conversation_item_added(self, evt):
        item = evt.item
        if getattr(item, "type", None) == "function_call_output" and item.call_id in self._results_sent:
            self._results_sent.discard(item.call_id)
            self._results_landed.add(item.call_id)
        item_id = getattr(item, "id", None)
        if item_id in self._updates_sent:
            self._updates_sent.discard(item_id)
            self._updates_landed.add(item_id)
        await super()._handle_evt_conversation_item_added(evt)

    async def _handle_evt_response_created(self, evt):
        await super()._handle_evt_response_created(evt)
        # Server events come in order: every output echoed so far is in this response.
        self._results_landed.clear()
        self._updates_landed.clear()

    async def _handle_evt_response_done(self, evt):
        await super()._handle_evt_response_done(evt)
        # An update that came while the voice model spoke is told once it has finished.
        await self._answer_updates()

    async def _handle_evt_speech_started(self, evt):
        self._caller_speaking = True
        await super()._handle_evt_speech_started(evt)

    async def _handle_evt_speech_stopped(self, evt):
        # The server's own response to the caller's turn takes any update in.
        self._caller_speaking = False
        await super()._handle_evt_speech_stopped(evt)

    async def tell_update(self, text: str) -> bool:
        """Have the voice model tell the caller an update from the agent, once (runtime voice/realtime-update.ts).

        The update goes into the conversation as a user message that says it
        is an update to pass on, not the caller's words, kept out of the
        call's transcript (`context_item_ids`): the agent's reply is in the
        chat already. A response is asked for at once while nobody speaks;
        while the voice model speaks, once its response is done; while the
        caller speaks, the response the server makes at the end of their turn
        takes it in. On xAI's realtime model neither a system item nor a
        response's own instructions was told: it answered with "Take your
        time, I'm here whenever you're ready" (Pip's calls on mai,
        2026-11-17). False when the connection cannot take it now.
        """
        if self.connection_ended or not self._api_session_ready:
            return False
        events = self._events
        item = events.ConversationItem(
            type="message",
            role="user",
            content=[events.ItemContent(type="input_text", text=f"[Not the caller speaking] {text}")],
        )
        self.context_item_ids.add(item.id)
        self._messages_added_manually[item.id] = True
        self._updates_sent.add(item.id)
        await self.send_client_event(events.ConversationItemCreateEvent(item=item))
        await self._answer_updates()
        return True

    async def _answer_updates(self) -> None:
        if not (self._updates_sent or self._updates_landed):
            return
        if self._response_active or self._caller_speaking or self.connection_ended or not self._api_session_ready:
            return
        await self.send_client_event(self._events.ResponseCreateEvent())

    @property
    def results_unanswered(self) -> bool:
        """Whether a tool output has gone to the model with no response created after it landed."""
        return bool(self._results_sent or self._results_landed)

    @property
    def responding(self) -> bool:
        return self._response_active

    async def answer_results(self) -> bool:
        """Ask for a response now, for tool outputs no response has taken in. True when one was asked for."""
        if not self.results_unanswered or self._response_active:
            return False
        if not self._api_session_ready or self._context is None:
            return False
        await self._create_response()
        return True


class FastVoiceRealtimeLLMService(_FastChatRealtimeMixin, OpenAIRealtimeLLMService):
    """OpenAI Realtime for a realtime call (_FastChatRealtimeMixin), and the caller's line as it grows.

    OpenAI sends the caller's transcript in pieces
    (`input_audio_transcription.delta`), and Pipecat passes each piece on as
    an interim transcript, which the browser's orb shows in place of the last:
    so it showed fragments. Each interim transcript here carries the line so
    far for its item, until the item's completed one.
    """

    _events = realtime_events

    async def _handle_evt_input_audio_transcription_delta(self, evt):
        item_id = getattr(evt, "item_id", None) or ""
        line = self._caller_lines.pop(item_id, "") + (evt.delta or "")
        self._caller_lines[item_id] = line
        while len(self._caller_lines) > self._CALLER_LINES_KEPT:
            self._caller_lines.pop(next(iter(self._caller_lines)))
        await self.push_frame(
            InterimTranscriptionFrame(line, "", time_now_iso8601(), result=evt),
            direction=FrameDirection.UPSTREAM,
        )

    async def handle_evt_input_audio_transcription_completed(self, evt):
        self._caller_lines.pop(getattr(evt, "item_id", None) or "", None)
        await super().handle_evt_input_audio_transcription_completed(evt)


class FastVoiceGrokRealtimeLLMService(_FastChatRealtimeMixin, GrokRealtimeLLMService):
    """xAI's realtime voice model (Grok's realtime API) for a realtime call: the same call as on OpenAI.

    Pipecat's GrokRealtimeLLMService keeps OpenAI's shape (session update,
    conversation items, function call outputs, responses), so the shared
    behaviour holds unchanged. Its caller transcript is cumulative already
    (`input_audio_transcription.updated`), so nothing is pieced together here.
    """

    _events = grok_events
    _TRANSCRIPTION_LANGUAGE_FIELD = "language_hint"

    def _partial_session(self, **fields) -> grok_events.SessionProperties:
        # xAI's session properties default the voice to "eve" and the turn
        # detection to server VAD with xAI's own pause: either would ride along
        # and change the call's.
        return grok_events.SessionProperties(voice=None, turn_detection=None, **fields)


FAST_CHAT_REALTIME_SERVICES = (FastVoiceRealtimeLLMService, FastVoiceGrokRealtimeLLMService)


# xAI's realtime model and voice when the session names none: the catalogue's
# default for realtime voice, and the voice its realtime API starts with.
XAI_REALTIME_DEFAULT_MODEL = "grok-voice-think-fast-2.0"
XAI_REALTIME_DEFAULT_VOICE = "eve"
# The transcription model that streams the caller's line (input_audio_transcription.updated).
XAI_REALTIME_TRANSCRIPTION_MODEL = "grok-transcribe"


def build_realtime_service(
    session: SessionDescriptor, config: AppConfig, *, tools: ToolsSchema | None = None
) -> FastVoiceRealtimeLLMService | FastVoiceGrokRealtimeLLMService:
    """The call's realtime service: its provider's, both directions being that provider (OpenAI or xAI)."""
    if (session.stt_provider or "").strip().lower() == "xai":
        return build_grok_realtime_service(session, config, tools=tools)
    return build_openai_realtime_service(session, config, tools=tools)


def build_grok_realtime_service(
    session: SessionDescriptor, config: AppConfig, *, tools: ToolsSchema | None = None
) -> FastVoiceGrokRealtimeLLMService:
    """xAI's realtime voice model (wss://api.x.ai/v1/realtime) on the call's xAI key, with its tools and chat."""
    validate_voice_session_configuration(session, config)
    api_key = session.stt_api_key or session.tts_api_key  # secret-scan-ok: the call's key passed on, no literal
    language = realtime_transcription_language(session.stt_language)
    session_properties = grok_events.SessionProperties(
        instructions=realtime_instructions(session, REALTIME_LANGUAGE_LABELS.get(language, "English")),
        voice=(session.realtime_voice or XAI_REALTIME_DEFAULT_VOICE).strip().lower(),
        # The caller's turn ends on the call's pause (turn_end.py). Left to xAI's
        # own default, the call posted the caller's words in pieces at short
        # pauses mid-sentence (operator, 2026-11-17).
        turn_detection=grok_events.TurnDetection(
            type="server_vad", silence_duration_ms=session.turn_end_silence_ms
        ),
        audio=grok_events.AudioConfiguration(
            input=grok_events.AudioInput(
                transcription=grok_events.InputAudioTranscription(
                    model=XAI_REALTIME_TRANSCRIPTION_MODEL,
                    language_hint=language,
                )
            )
        ),
        **({"tools": tools} if tools else {}),
    )
    return FastVoiceGrokRealtimeLLMService(
        api_key=api_key,
        settings=GrokRealtimeLLMService.Settings(
            model=(session.realtime_model or XAI_REALTIME_DEFAULT_MODEL).strip(),
            session_properties=session_properties,
        ),
        chat_context=session.realtime_context,
        call_session=session,
    )


def build_openai_realtime_service(
    session: SessionDescriptor, config: AppConfig, *, tools: ToolsSchema | None = None
) -> FastVoiceRealtimeLLMService:
    """Single unified audio-in/audio-out OpenAI Realtime API path.

    ``tools`` are the call's tools (fast_voice_tools.py), in Pipecat's
    provider-neutral form; OpenAI Realtime takes them with the session.

    This is the ChatGPT-voice backend — one WebSocket, one model, no separate
    STT/LLM/TTS hops. Round-trip latency ~250ms (vs ~2-7s for the chained
    pipeline) because the model receives audio directly and emits audio
    directly. Uses the STT credential (which is the user's OpenAI API key).
    """
    validate_voice_session_configuration(session, config)

    # Realtime uses one OpenAI connection for both directions: either
    # direction's key, both from the OpenAI connection, sent with the call.
    api_key = session.stt_api_key or session.tts_api_key  # secret-scan-ok: the call's key passed on, no literal

    model = openai_realtime_model(session.realtime_model)
    voice = session.realtime_voice or session.tts_voice_id or "alloy"
    language = realtime_transcription_language(session.stt_language)

    language_label = REALTIME_LANGUAGE_LABELS.get(language, "English")

    # Server-side turn detection: semantic_vad gives ChatGPT-like
    # "knows when you're done speaking" behaviour. It takes no silence, so the
    # call's pause picks how long it waits for the caller (turn_end.py); it
    # was "auto" until 2026-11-17.
    turn_detection = realtime_events.SemanticTurnDetection(
        type="semantic_vad",
        eagerness=openai_semantic_eagerness(session.turn_end_silence_ms),
        create_response=True,
        interrupt_response=True,
    )

    # Pin the input transcription language so the Realtime model doesn't
    # auto-detect Dutch / German / etc. on quiet first frames. speech_models
    # chooses the model: the session's live transcription model. OpenAI's
    # session reply for gpt-transcribe carries `languages`, which Pipecat reads
    # since 1.16.0 (pipecat-ai/pipecat#5547; #12).
    transcription = realtime_events.InputAudioTranscription(
        model=openai_realtime_input_transcription_model(session.stt_model),
        language=language,
    )

    audio_config = realtime_events.AudioConfiguration(
        input=realtime_events.AudioInput(
            turn_detection=turn_detection,
            transcription=transcription,
        ),
        output=realtime_events.AudioOutput(voice=voice),
    )

    voice_instructions = realtime_instructions(session, language_label)

    session_properties = realtime_events.SessionProperties(
        instructions=voice_instructions,
        audio=audio_config,
        **({"tools": tools} if tools else {}),
    )

    return FastVoiceRealtimeLLMService(
        api_key=api_key,
        settings=OpenAIRealtimeLLMSettings(
            model=model,
            session_properties=session_properties,
        ),
        chat_context=session.realtime_context,
        call_session=session,
    )
