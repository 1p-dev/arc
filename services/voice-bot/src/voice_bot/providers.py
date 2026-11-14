from __future__ import annotations

import logging
import time
from collections import deque
from typing import AsyncGenerator

from pipecat.frames.frames import Frame
from pipecat.services.elevenlabs.stt import (
    CommitStrategy,
    ElevenLabsRealtimeSTTService,
    ElevenLabsRealtimeSTTSettings,
)
from pipecat.services.elevenlabs.tts import ElevenLabsTTSService, ElevenLabsTTSSettings
from pipecat.services.openai.stt import OpenAIRealtimeSTTService
from pipecat.services.openai.tts import OpenAITTSService
from pipecat.services.openai.realtime.llm import (
    OpenAIRealtimeLLMService,
    OpenAIRealtimeLLMSettings,
)
from pipecat.services.openai.realtime import events as realtime_events
from pipecat.transcriptions.language import Language

from voice_bot.config import AppConfig
from voice_bot.failures import validate_voice_session_configuration
from voice_bot.models import SessionDescriptor
from voice_bot.pipecat_transcription_patch import patch_input_audio_transcription
from voice_bot.speech_models import (
    openai_realtime_input_transcription_model,
    openai_realtime_model,
    openai_stt_model,
)
from voice_bot.wire import TEXT_TO_DIALOGUE_SOCKET

logger = logging.getLogger(__name__)

# Before any realtime service is built: Pipecat parses OpenAI's session reply
# into InputAudioTranscription, and without the patch it cannot read the reply
# for gpt-transcribe (#12). It raises here, at import, if the model has moved.
# app.py imports this module on startup, so that raise stops every provider,
# not only Fast voice; the Dockerfile imports it too, so the image build fails
# first.
patch_input_audio_transcription()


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
        """
        await self._disconnect()
        self._live_ctxs.clear()
        self._recent_closes.clear()
        self._pending_close_ctx = None
        self._interrupts_since_tts = 0
        await self._connect()

    async def _receive_task_handler(self, on_error):
        """Wrap parent receive task to log raw messages from ElevenLabs."""
        import json as _json

        async def _logging_recv():
            _count = 0
            _ctx_has_audio: set[str] = set()
            async for message in self._get_websocket():
                msg = self._normalise_message(_json.loads(message))
                if msg is None:
                    continue
                _count += 1
                has_audio = bool(msg.get("audio"))
                ctx = msg.get("contextId", "?")
                if has_audio:
                    _ctx_has_audio.add(ctx)
                if msg.get("error") or msg.get("message"):
                    logger.error("11labs TTS msg #%d: %s", _count, str(msg)[:300])
                elif msg.get("isFinal") and ctx not in _ctx_has_audio:
                    logger.warning("11labs TTS: context %s finalised with no audio", ctx)
                elif _count <= 3:
                    logger.info("11labs TTS msg #%d: audio=%s ctx=%s", _count, has_audio, ctx)

                # Re-parse and delegate to parent's handler logic
                # (can't call super's _receive_messages since it consumes the same iterator)
                # Instead, just replicate the parent's message processing inline:
                received_ctx_id = msg.get("contextId")
                if msg.get("isFinal") is True:
                    # ElevenLabs has freed the slot for this context.
                    if received_ctx_id:
                        self._live_ctxs.discard(received_ctx_id)
                    continue
                if not self.audio_context_available(received_ctx_id):
                    if self.get_active_audio_context_id() == received_ctx_id:
                        await self.create_audio_context(received_ctx_id)
                    else:
                        continue
                if msg.get("audio"):
                    import base64
                    from pipecat.frames.frames import TTSAudioRawFrame
                    audio = base64.b64decode(msg["audio"])
                    frame = TTSAudioRawFrame(audio, self.sample_rate, 1, context_id=received_ctx_id)
                    await self.append_to_audio_context(received_ctx_id, frame)
                if msg.get("alignment"):
                    from pipecat.services.elevenlabs.tts import calculate_word_times
                    alignment = msg["alignment"]
                    word_times, self._partial_word, self._partial_word_start_time = (
                        calculate_word_times(alignment, self._cumulative_time, self._partial_word, self._partial_word_start_time)
                    )
                    if word_times:
                        await self.add_word_timestamps(word_times, received_ctx_id)
                        char_start = alignment.get("charStartTimesMs", [])
                        char_dur = alignment.get("charDurationsMs", [])
                        if char_start and char_dur:
                            self._cumulative_time += (char_start[-1] + char_dur[-1]) / 1000.0
                        elif word_times:
                            self._cumulative_time = word_times[-1][1]

        # Replace the parent's _receive_messages with our logging version
        self._receive_messages = _logging_recv
        await super()._receive_task_handler(on_error)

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

    # -- Normal completion: close immediately (unchanged) --------------------
    # on_audio_context_completed is inherited and still calls _close_context.

    # -- run_tts: close any deferred context first ---------------------------

    async def run_tts(self, text: str, context_id: str) -> AsyncGenerator[Frame, None]:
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

        # Track this context as live until ElevenLabs sends isFinal.
        self._live_ctxs.add(context_id)

        async for frame in self._stream_tts(text, context_id):
            yield frame

    def _stream_tts(self, text: str, context_id: str) -> AsyncGenerator[Frame, None]:
        """Send one piece of a reply on its context; the Text to Dialogue service sends its own."""
        return super().run_tts(text, context_id)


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
            # 1.2s minus 15% -- operator asked for a snappier end-of-speech
            # cut-off (2026-06-10). The turn-stop timeout in bot.py was
            # reduced by the same factor (0.8 -> 0.68).
            vad_silence_threshold_secs=1.02,
            # Reject marginal ambient/echo frames at the STT boundary. The
            # browser volume gate cannot distinguish a nearby voice from the
            # caller, and the context aggregator's Silero VAD runs after STT, so
            # neither can prevent a false transcript from being emitted.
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
            "vad_silence=%.1fs vad_threshold=%.2f min_speech=%dms min_silence=%dms",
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
            model=stt_model,
            language=language,
            turn_detection=None,  # None = server VAD with defaults (per pipecat docs).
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
        return OpenAITTSService(
            api_key=_resolve_tts_api_key(session, config),
            base_url=session.tts_base_url or config.providers.tts_base_url,
            voice=session.tts_voice_id or "alloy",
            model=session.tts_model,
            instructions=session.tts_instructions,
        )

    raise ValueError(f"Unsupported TTS provider '{provider}'")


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
    if not agent:
        return f"You are a fast, friendly voice assistant. {speech}"
    return f"{agent}\n\n## How to speak\n\n{speech}"


def build_realtime_service(session: SessionDescriptor, config: AppConfig) -> OpenAIRealtimeLLMService:
    """Single unified audio-in/audio-out OpenAI Realtime API path.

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
    language = (session.stt_language or "en").strip().lower() or "en"

    language_label_map = {
        "en": "English",
        "fr": "French",
        "de": "German",
        "es": "Spanish",
        "it": "Italian",
        "pt": "Portuguese",
        "nl": "Dutch",
    }
    language_label = language_label_map.get(language, "English")

    # Server-side turn detection: semantic_vad gives ChatGPT-like
    # "knows when you're done speaking" behavior.
    turn_detection = realtime_events.SemanticTurnDetection(
        type="semantic_vad",
        eagerness="auto",
        create_response=True,
        interrupt_response=True,
    )

    # Pin the input transcription language so the Realtime model doesn't
    # auto-detect Dutch / German / etc. on quiet first frames. speech_models
    # chooses the model: the session's live transcription model, which the
    # pinned Pipecat reads the reply for only through
    # pipecat_transcription_patch.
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
    )

    return OpenAIRealtimeLLMService(
        api_key=api_key,
        settings=OpenAIRealtimeLLMSettings(
            model=model,
            session_properties=session_properties,
        ),
    )
