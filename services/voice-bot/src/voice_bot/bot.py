from __future__ import annotations

import asyncio
import logging
import random
import subprocess
import time
from pathlib import Path
from typing import Any, Awaitable, Callable

from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    ErrorFrame,
    InputTransportMessageFrame,
    InterimTranscriptionFrame,
    InterruptionFrame,
    LLMContextFrame,
    LLMMessagesAppendFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    OutputAudioRawFrame,
    OutputTransportMessageUrgentFrame,
    TextFrame,
    TTSAudioRawFrame,
    TTSSpeakFrame,
    TTSStartedFrame,
    TTSStoppedFrame,
    TTSUpdateSettingsFrame,
    TranscriptionFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import (
    LLMContextAggregatorPair,
    LLMUserAggregatorParams,
)
from pipecat.processors.frameworks.rtvi import RTVIFunctionCallReportLevel, RTVIObserverParams
from pipecat.turns.user_turn_processor import UserTurnProcessor
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.turns.user_start import ExternalUserTurnStartStrategy, TranscriptionUserTurnStartStrategy
from pipecat.turns.user_stop.base_user_turn_stop_strategy import BaseUserTurnStopStrategy
from pipecat.turns.user_stop import ExternalUserTurnStopStrategy
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.serializers.protobuf import ProtobufFrameSerializer
from pipecat.services.llm_service import LLMService
from pipecat.services.tts_service import TTSService
from pipecat.transports.websocket.fastapi import (
    FastAPIWebsocketTransport,
    FastAPIWebsocketParams,
)
from pipecat.workers.runner import WorkerRunner

from voice_bot.camera import CameraFrameTracker
from voice_bot.call_updates import register_call, unregister_call
from voice_bot.reconnect_notices import reconnect_notice
from voice_bot.chat.player_one import RESUME_PLACEHOLDER, TunnelLLMService, build_llm_service
from voice_bot.config import AppConfig
from voice_bot.control.player_one import (
    PlayerOneControlError,
    end_voice_session,
    record_voice_transcript,
    start_voice_session,
    update_voice_config,
)
from voice_bot.failures import (
    VOICE_TERMINAL_CLOSE_CODE,
    VoiceFailure,
    build_rtvi_error_message,
    classify_voice_failure,
    is_expected_local_websocket_close,
    is_terminal_provider_error,
    validate_voice_session_configuration,
)
from voice_bot.models import SessionDescriptor
from voice_bot.providers import (
    FAST_CHAT_REALTIME_SERVICES,
    FastVoiceRealtimeLLMService,
    build_realtime_service,
    build_stt_service,
    build_tts_service,
)
from voice_bot.turn_admission import (
    AdmissionDecision,
    AssistantAudioActivityProcessor,
    AssistantTurnActivity,
    TranscriptAdmissionProcessor,
)
from voice_bot.realtime_transcript import (
    RealtimeCallerTranscriptTap,
    RealtimeReplyTranscriptTap,
    RealtimeTranscriptRecorder,
    follow_realtime_conversation,
)
from voice_bot.fast_voice_tools import IDLE_TIMEOUT_WITH_TOOLS_SECONDS, FastVoiceTools, ToolReplyTrigger
from voice_bot.rtvi import BrowserRTVIProcessor
from voice_bot.speech_models import openai_realtime_model
from voice_bot.wire import TUNNEL_API_KEY, gateway_headers, is_player_one_target


logger = logging.getLogger(__name__)
PhaseReporter = Callable[[str], None]

import re

# ElevenLabs Scribe emits parenthetical non-speech sounds like (grunting),
# (coughing), (sighing), (music), etc.  These should not be treated as user
# speech -- they pollute the LLM context and can trigger false interruptions.
_PARENS_RE = re.compile(r"\([^)]*\)")
# Also catch fragments split across STT frames: lone "(", trailing "word)", or leading "(word".
_PARTIAL_PARENS_RE = re.compile(r"^\([^)]*$|^[^(]*\)$")

# Words that STT engines produce for non-speech sounds.  If every word in a
# transcription belongs to this set, we treat the whole utterance as noise.
# Covers ElevenLabs Scribe patterns like "Cough, cough, cough." as well as
# filler sounds like "Um, uh, hmm".
_NOISE_WORDS = frozenset({
    "cough", "coughing", "sneeze", "sneezing", "sigh", "sighing",
    "grunt", "grunting", "groan", "groaning", "hmm", "hm", "uh", "um",
    "ah", "ahem", "oh", "er", "clearing", "throat", "clears",
    "laughing", "laugh", "chuckle", "chuckling", "giggle", "giggling",
    "sniff", "sniffing", "yawn", "yawning", "hiccup", "hiccupping",
    "wheeze", "wheezing", "gasp", "gasping",
    "music", "singing", "humming", "whistling", "clapping", "applause",
    "noise", "static", "silence", "background",
})


def _strip_non_speech(text: str) -> str:
    """Strip parenthetical sound annotations and noise words from text.

    Returns empty string if nothing meaningful remains.
    """
    # Remove all parenthetical annotations: (coughing), (music), etc.
    cleaned = _PARENS_RE.sub("", text).strip()
    if not cleaned:
        return ""
    # Remove partial parentheticals split across STT frames: "(", "Music)", "(Music"
    if _PARTIAL_PARENS_RE.match(cleaned):
        cleaned = re.sub(r"[()]", "", cleaned).strip()
        if not cleaned:
            return ""
    # If all remaining words are noise, discard entirely.
    words = re.findall(r"[a-zA-Z]+", cleaned.lower())
    if words and all(w in _NOISE_WORDS for w in words):
        return ""
    # If nothing meaningful remains (just punctuation/whitespace), discard.
    if not re.search(r"[a-zA-Z0-9]", cleaned):
        return ""
    return cleaned

def _camera_message(frame: Frame) -> bool:
    """Whether the frame is the phone's camera-frame or camera-off client message."""
    if not isinstance(frame, InputTransportMessageFrame):
        return False
    try:
        msg = frame.message if isinstance(frame.message, dict) else __import__("json").loads(frame.message)
    except Exception:
        return False
    if not isinstance(msg, dict) or msg.get("type") != "client-message":
        return False
    inner = msg.get("data")
    return isinstance(inner, dict) and inner.get("t") in ("camera-frame", "camera-off")


class CameraMessageDrop(FrameProcessor):
    """A realtime call takes no stills: the phone's camera messages stop here, never reaching the model."""

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if _camera_message(frame):
            return
        await self.push_frame(frame, direction)


class NonSpeechFilter(FrameProcessor):
    """Drops non-speech transcriptions and extracts interrupted-text messages.

    Sits between STT and the context aggregator.  Catches both finalized and
    interim transcription frames and swallows anything that looks like a
    cough, sneeze, or other noise rather than real speech.

    Also intercepts RTVI ``client-message`` frames carrying interrupted-text
    payloads from the browser (the ``on_message_received`` transport event
    does not fire for protobuf-serialized messages, so we catch them here).

    ``resume-reply`` (the browser, after a reconnect that cut the agent off
    mid-reply) runs one turn on chat/player_one.RESUME_PLACEHOLDER, which the
    runtime answers with the rest of the reply and this call speaks (Frank,
    2026-11-16: "the agent should say the rest out loud"). Only on a call the
    runtime marked (``on_resume`` given, wire.CAPABILITY_VOICE_RESUME); without
    it the message passes on as before and the runtime's own turn is written in
    the chat.
    """

    def __init__(
        self,
        interrupted_tracker: "_InterruptedTextTracker",
        on_resume: Callable[[str], None] | None = None,
        language: str | None = None,
        camera: "CameraFrameTracker | None" = None,
        **kwargs,
    ):
        super().__init__(**kwargs)
        self._interrupted_tracker = interrupted_tracker
        self._on_resume = on_resume
        # The caller's camera (camera.py); None where the call's model cannot take a picture.
        self._camera = camera
        # The call's language, which a reconnect notice is said in (reconnect_notices.py).
        self._language = language

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        if isinstance(frame, (TranscriptionFrame, InterimTranscriptionFrame)):
            cleaned = _strip_non_speech(frame.text)
            if not cleaned:
                logger.debug("dropping non-speech transcription (%d chars)", len(frame.text))
                return  # swallow
            if cleaned != frame.text:
                logger.debug("stripped noise from transcription (%d -> %d chars)", len(frame.text), len(cleaned))
                frame.text = cleaned

        # Extract interrupted-text from RTVI client-message transport frames.
        if isinstance(frame, InputTransportMessageFrame):
            try:
                msg = frame.message if isinstance(frame.message, dict) else __import__("json").loads(frame.message)
                if msg.get("type") == "client-message":
                    inner = msg.get("data", {})
                    if inner.get("t") in ("camera-frame", "camera-off"):
                        # A still is never the caller's words: it is kept for the next turn, or dropped.
                        if self._camera is not None:
                            if inner.get("t") == "camera-off":
                                self._camera.clear()
                            else:
                                still = inner.get("d")
                                if isinstance(still, dict):
                                    self._camera.set(still.get("mime"), still.get("data"))
                        return
                    if inner.get("t") == "interrupted-text":
                        text = (inner.get("d") or {}).get("text", "")
                        if text:
                            self._interrupted_tracker.set(text)
                    elif inner.get("t") == "reconnect-notice":
                        notice = inner.get("d") or {}
                        text = reconnect_notice(
                            notice.get("kind"), self._language, str(notice.get("text", "")).strip()
                        )
                        if text:
                            await self.push_frame(
                                TTSSpeakFrame(text=text),
                                FrameDirection.DOWNSTREAM,
                            )
                        return
                    elif inner.get("t") == "resume-reply" and self._on_resume is not None:
                        heard = str((inner.get("d") or {}).get("text", "")).strip()
                        # The cut-off words go with the resume, not into the caller's next turn.
                        self._interrupted_tracker.consume()
                        self._on_resume(heard)
                        logger.info("resuming a cut-off reply (%d chars heard)", len(heard))
                        await self.push_frame(
                            LLMMessagesAppendFrame(
                                messages=[{"role": "user", "content": RESUME_PLACEHOLDER}],
                                run_llm=True,
                            ),
                            FrameDirection.DOWNSTREAM,
                        )
                        return
            except Exception:
                pass

        await self.push_frame(frame, direction)


# A chained call's cues in English. The runtime sends them in the call's
# language (connection_cues, chainedCallCues in connection-cues.ts), and a
# runtime that predates that leaves the call with these, on every connection.
STARTUP_CUES = (
    "Just a moment, connecting.",
    "Listening, go ahead!",
)

# A Fast voice call's whole opening, in Frank's words (2026-11-16): "Hi, I'm
# fast chat, I can check things with mai - i'm listening". The runtime sends
# both lines in the call's language (connection_cues, fastVoiceCues in
# fast-voice-opening.ts) and tells the model the caller heard them, so the
# model does not introduce itself again. A runtime that predates the cues sends
# the first line alone, in English (realtime_opening), and one older still sends
# none, so the agent goes unnamed.
FAST_VOICE_DEFAULT_OPENING = "Hi, I'm Fast Chat. I can check things with your agent."
FAST_VOICE_LISTENING_CUE = "I'm listening."


def startup_cues(session: SessionDescriptor) -> tuple[str, ...]:
    """The connection cues a call speaks.

    Any call says the runtime's cues: a new call's two lines in the call's
    language, and nothing on a reconnect of the call, whose caller heard them
    when it first connected. A runtime that predates them leaves the call with
    this service's own English, on every connection: a Fast voice call's opening
    and "I'm listening", a chained call's STARTUP_CUES.
    """
    if session.connection_cues is not None:
        return tuple(session.connection_cues)
    if session.realtime_mode:
        return (session.realtime_opening or FAST_VOICE_DEFAULT_OPENING, FAST_VOICE_LISTENING_CUE)
    return STARTUP_CUES


async def _queue_startup_greeting(
    task: PipelineWorker,
    session: SessionDescriptor,
) -> None:
    # These are local connection-status cues spoken by the configured TTS
    # voice. They never enter the agent context or the chat transcript.
    cues = startup_cues(session)
    logger.info("queuing %d startup cues (resumed=%s)", len(cues), session.resumed)
    for text in cues:
        await task.queue_frame(
            TTSSpeakFrame(text=text, append_to_context=False),
        )


# Phrases spoken to the user when pipeline errors occur.
ERROR_PHRASES_TRANSIENT = [
    "Hold on, there's been a hiccup. Let me try again.",
    "Something went wrong on my end. Give me a moment.",
    "I'm having a bit of trouble. Trying again now.",
    "Sorry about that, let me reconnect.",
    "One moment, I ran into an issue. Retrying.",
]

ERROR_PHRASES_TIMEOUT = [
    "The backend is taking longer than expected. Hang tight.",
    "Still waiting on a response. Bear with me.",
    "There's a delay on the server side. I'll keep trying.",
    "The connection is slow right now. One moment please.",
]

ERROR_PHRASES_FATAL = [
    "I'm sorry, something has gone wrong and I can't recover. Please try reconnecting.",
    "There's been a serious error. You may need to start a new call.",
]

# Spoken when the LLM returns an empty response (no text content).
ERROR_PHRASES_EMPTY_RETRY = [
    "Sorry, there seems to be a problem. Let me try again.",
    "Hmm, I didn't get a response. Trying again now.",
    "Something went wrong there. One moment, retrying.",
    "That didn't come through. Let me give it another go.",
    "Hold on, the system didn't respond. Trying again.",
]

ERROR_PHRASE_NO_LONGER_RESPONDING = (
    "The system is no longer responding. Please try again later."
)
ERROR_PHRASE_STILL_NOT_RESPONDING = (
    "Still not responding. Please try again later."
)

# Send beep: played when the user message is sent to the LLM.
SEND_BEEP_PATH = Path(__file__).resolve().parent.parent.parent / "assets" / "send-beep.mp3"
SEND_BEEP_SAMPLE_RATE = 24000

_send_beep_cache: bytes | None = None
_send_beep_loaded: bool = False
_SEND_BEEP_DISK_CACHE = SEND_BEEP_PATH.with_suffix(".pcm")


def _decode_send_beep() -> bytes | None:
    """Decode send-beep.mp3 to raw 24kHz mono 16-bit PCM.

    Result is cached in-memory and on disk (.pcm file next to the MP3).
    """
    global _send_beep_cache, _send_beep_loaded
    if _send_beep_loaded:
        return _send_beep_cache

    # Try disk cache first.
    if _SEND_BEEP_DISK_CACHE.exists():
        try:
            _send_beep_cache = _SEND_BEEP_DISK_CACHE.read_bytes()
            _send_beep_loaded = True
            logger.info("loaded send beep from disk cache: %d bytes", len(_send_beep_cache))
            return _send_beep_cache
        except OSError:
            logger.warning("failed to read send beep disk cache, will re-decode", exc_info=True)

    if not SEND_BEEP_PATH.exists():
        _send_beep_loaded = True
        return None
    try:
        result = subprocess.run(
            ["ffmpeg", "-i", str(SEND_BEEP_PATH),
             "-f", "s16le", "-acodec", "pcm_s16le",
             "-ar", str(SEND_BEEP_SAMPLE_RATE), "-ac", "1",
             "-v", "quiet", "pipe:1"],
            capture_output=True, timeout=10,
        )
        if result.returncode != 0:
            _send_beep_loaded = True
            return None
        # Reduce send beep volume to 30%
        import array
        samples = array.array("h", result.stdout)
        for i in range(len(samples)):
            samples[i] = int(samples[i] * 0.3)
        _send_beep_cache = samples.tobytes()
        _send_beep_loaded = True
        logger.info("decoded send beep: %d bytes", len(_send_beep_cache))
        try:
            _SEND_BEEP_DISK_CACHE.write_bytes(_send_beep_cache)
        except OSError:
            logger.warning("failed to write send beep disk cache", exc_info=True)
        return _send_beep_cache
    except (FileNotFoundError, subprocess.TimeoutExpired):
        _send_beep_loaded = True
        return None


# Hold sound: looped while waiting for the LLM's first token (after a delay).
HOLD_SOUND_PATH = Path(__file__).resolve().parent.parent.parent / "assets" / "hold-loop.mp3"
HOLD_SOUND_DELAY_SECS = 5.0
HOLD_SOUND_SAMPLE_RATE = 24000  # Must match transport output sample rate.
HOLD_SOUND_CHUNK_MS = 20  # Push audio in 20ms chunks.

# Cached at module level so ffmpeg only runs once (on first import / first call).
_hold_sound_cache: bytes | None = None
_hold_sound_loaded: bool = False


_HOLD_SOUND_DISK_CACHE = HOLD_SOUND_PATH.with_suffix(".pcm")


def _decode_hold_sound() -> bytes | None:
    """Decode the hold-loop MP3 to raw 24kHz mono 16-bit PCM using ffmpeg.

    Result is cached in-memory (module-level) and on disk (.pcm file next to
    the MP3) so ffmpeg only runs once across process restarts.
    """
    global _hold_sound_cache, _hold_sound_loaded
    if _hold_sound_loaded:
        return _hold_sound_cache

    # Try disk cache first — avoids ffmpeg entirely on warm starts.
    if _HOLD_SOUND_DISK_CACHE.exists():
        try:
            t0 = time.monotonic()
            _hold_sound_cache = _HOLD_SOUND_DISK_CACHE.read_bytes()
            elapsed = (time.monotonic() - t0) * 1000
            logger.info("loaded hold sound from disk cache: %d bytes (%.1fs at %dHz) in %.0fms",
                         len(_hold_sound_cache),
                         len(_hold_sound_cache) / (HOLD_SOUND_SAMPLE_RATE * 2),
                         HOLD_SOUND_SAMPLE_RATE,
                         elapsed)
            _hold_sound_loaded = True
            return _hold_sound_cache
        except OSError:
            logger.warning("failed to read hold sound disk cache, will re-decode", exc_info=True)

    if not HOLD_SOUND_PATH.exists():
        logger.warning("hold sound not found: %s", HOLD_SOUND_PATH)
        _hold_sound_loaded = True
        return None
    try:
        t0 = time.monotonic()
        result = subprocess.run(
            [
                "ffmpeg", "-i", str(HOLD_SOUND_PATH),
                "-f", "s16le", "-acodec", "pcm_s16le",
                "-ar", str(HOLD_SOUND_SAMPLE_RATE),
                "-ac", "1",
                "-v", "quiet",
                "pipe:1",
            ],
            capture_output=True,
            timeout=10,
        )
        if result.returncode != 0:
            logger.warning("ffmpeg failed decoding hold sound: %s", result.stderr[:200])
            _hold_sound_loaded = True
            return None
        elapsed = (time.monotonic() - t0) * 1000
        logger.info("decoded hold sound: %d bytes (%.1fs at %dHz) in %.0fms",
                     len(result.stdout),
                     len(result.stdout) / (HOLD_SOUND_SAMPLE_RATE * 2),
                     HOLD_SOUND_SAMPLE_RATE,
                     elapsed)
        # Reduce hold sound volume by 30%
        import array
        samples = array.array("h", result.stdout)
        for i in range(len(samples)):
            samples[i] = int(samples[i] * 0.7)
        _hold_sound_cache = samples.tobytes()
        _hold_sound_loaded = True
        # Persist to disk for next process start.
        try:
            _HOLD_SOUND_DISK_CACHE.write_bytes(_hold_sound_cache)
        except OSError:
            logger.warning("failed to write hold sound disk cache", exc_info=True)
        return _hold_sound_cache
    except FileNotFoundError:
        logger.warning("ffmpeg not found, hold sound disabled")
        _hold_sound_loaded = True
        return None
    except subprocess.TimeoutExpired:
        logger.warning("ffmpeg timed out decoding hold sound")
        _hold_sound_loaded = True
        return None


def _build_voice_system_message(session: SessionDescriptor) -> str:
    """Build a system message describing the live voice connection."""
    stt = f"{session.stt_provider}/{session.stt_model}"
    if session.stt_language:
        stt += f" ({session.stt_language})"

    tts = f"{session.tts_provider}/{session.tts_model}"
    if session.tts_voice_id:
        tts += f" voice {session.tts_voice_id}"

    speed = session.tts_speed or 1.0

    # Minimal by design: the speech rules live in the channel-voice skill,
    # which the model loads in-stream (skills_load) so the rules arrive once
    # as an appended tool result instead of being repeated in every request.
    # Only live-call status and per-session runtime state belong here.
    return (
        f"[Voice call active | Agent: {session.agent_id}]\n"
        f"[STT: {stt} | TTS: {tts} | Speed: {speed:.1f}x]\n"
        f"[Transport: pipecat → websocket → browser]\n"
        "\n"
        "You are on a live voice call: your replies are spoken aloud to the "
        "caller. If the channel-voice skill is not already loaded in this "
        'conversation, call skills_load(skill: "channel-voice") before '
        "replying, and follow its speech rules for every spoken reply.\n"
        "\n"
        f"Current speech speed: {speed:.1f}x. The [speed:X.X] tag adjusts it, "
        "per the skill."
    )


class TranscriptionTimeoutTurnStopStrategy(BaseUserTurnStopStrategy):
    """Turn stop strategy based purely on transcription timing.

    Ignores VAD events entirely -- background noise cannot delay the turn.
    After the last TranscriptionFrame, waits for `timeout` seconds of silence
    (no new transcription) then triggers the turn stop.
    """

    def __init__(self, *, timeout: float = 1.2, **kwargs):
        super().__init__(**kwargs)
        self._timeout = timeout
        self._text = ""
        self._timeout_task: asyncio.Task | None = None

    async def handle_user_turn_stopped(self):
        # Cleared when the turn ends, however it ended, as on Pipecat 0.0.105.
        # Pipecat 1.x also tells a stop strategy when a turn starts; there is
        # nothing to arm then.
        await super().handle_user_turn_stopped()
        self._text = ""
        if self._timeout_task:
            await self.task_manager.cancel_task(self._timeout_task)
            self._timeout_task = None

    async def cleanup(self):
        await super().cleanup()
        if self._timeout_task:
            await self.task_manager.cancel_task(self._timeout_task)
            self._timeout_task = None

    async def process_frame(self, frame):
        if not isinstance(frame, TranscriptionFrame):
            return
        self._text += frame.text
        # Reset timeout on each new transcription.
        if self._timeout_task:
            await self.task_manager.cancel_task(self._timeout_task)
        self._timeout_task = self.task_manager.create_task(
            self._timeout_handler(), f"{self}::_timeout_handler",
        )

    async def _timeout_handler(self):
        try:
            await asyncio.sleep(self._timeout)
        except asyncio.CancelledError:
            return
        finally:
            self._timeout_task = None
        if self._text:
            await self.report_user_turn_stopped()


class TranscriptFlushState:
    """Shared state for periodic transcript flushing between processors."""

    def __init__(self):
        self.flushed_text: str = ""

    def mark_flushed(self, text: str) -> None:
        self.flushed_text = text

    def strip_flushed(self, full_text: str) -> str:
        """Return only the unflushed portion of full_text."""
        if self.flushed_text and full_text.startswith(self.flushed_text):
            remainder = full_text[len(self.flushed_text):].lstrip()
            return remainder if remainder else full_text
        return full_text

    def reset(self) -> None:
        self.flushed_text = ""


class TranscriptFlushProcessor(FrameProcessor):
    """Periodically flushes accumulated speech to session history.

    Sits before the user aggregator.  Passively monitors TranscriptionFrame
    events and after FLUSH_INTERVAL_SECS of continuous speech, makes a
    side-channel LLM call (max_tokens=1, stream=false) through the tunnel
    to persist the partial transcript in the session history.

    The shared TranscriptFlushState lets MessageBufferProcessor strip
    already-flushed text from the final turn.
    """

    FLUSH_INTERVAL_SECS = 30.0

    def __init__(
        self,
        state: TranscriptFlushState,
        session: "SessionDescriptor",
        config: "AppConfig",
        system_message: str,
        **kwargs,
    ):
        super().__init__(**kwargs)
        self._state = state
        self._session = session
        self._config = config
        self._system_message = system_message
        self._accumulated: str = ""
        self._last_flush_time: float = 0.0
        self._flush_task: asyncio.Task | None = None

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        if isinstance(frame, TranscriptionFrame):
            self._accumulated += (" " + frame.text) if self._accumulated else frame.text

            # Check if enough time has passed since the last flush (or start).
            now = time.monotonic()
            if not self._last_flush_time:
                self._last_flush_time = now

            elapsed = now - self._last_flush_time
            unflushed = len(self._accumulated) - len(self._state.flushed_text)
            if elapsed >= self.FLUSH_INTERVAL_SECS and unflushed > 0 and not self._flush_task:
                self._flush_task = asyncio.create_task(
                    self._do_flush(), name="transcript-flush"
                )

        # Reset on interruption (turn cancelled).
        if isinstance(frame, InterruptionFrame):
            self._reset()

        await self.push_frame(frame, direction)

    def on_turn_complete(self) -> None:
        """Called by the pipeline after a turn finishes to reset state."""
        self._reset()

    def _reset(self) -> None:
        self._accumulated = ""
        self._last_flush_time = 0.0
        self._state.reset()
        if self._flush_task:
            self._flush_task.cancel()
            self._flush_task = None

    async def _do_flush(self) -> None:
        text_to_flush = self._accumulated
        try:
            import httpx
            from openai import AsyncOpenAI
            from voice_bot.tunnel.registry import get_registry
            from voice_bot.tunnel.transport import TunnelTransport

            if not self._session.gateway_id:
                return

            transport = TunnelTransport(self._session.gateway_id, get_registry())
            client = AsyncOpenAI(
                api_key=TUNNEL_API_KEY,
                base_url=f"http://tunnel.{self._session.gateway_id}/v1",
                http_client=httpx.AsyncClient(transport=transport),
            )

            await client.chat.completions.create(
                # Same rule as the spoken turn (see chat/player_one.py): the agent
                # form leaves the model to the router, a provider-qualified id
                # would override it.
                model=(
                    self._session.voice_model
                    or self._session.llm_model
                    or f"agent:{self._session.agent_id}"
                ),
                messages=[
                    {
                        "role": "system",
                        "content": (
                            f"{self._system_message}\n\n"
                            "[VOICE PARTIAL TRANSCRIPT: The user is still speaking. "
                            "This message preserves their speech so far in the session "
                            "history. Reply with exactly: -]"
                        ),
                    },
                    {"role": "user", "content": text_to_flush},
                ],
                max_tokens=1,
                stream=False,
                extra_headers=gateway_headers(self._session),
            )

            self._state.mark_flushed(text_to_flush)
            self._last_flush_time = time.monotonic()
            logger.info(
                "transcript flush: %d chars persisted to session history",
                len(text_to_flush),
            )
        except Exception as e:
            logger.warning("transcript flush failed (non-fatal): %s", e)
        finally:
            self._flush_task = None


def _build_context_aggregator(session: SessionDescriptor):
    """The user turn: it starts on the caller's words and ends on their timing alone.

    - No local VAD. Pipecat 1.x never ends a turn while the aggregator's VAD
      hears sound, and clears a stop decision when it hears more, so
      background noise would hold the turn open again (the delay the
      transcription timeout replaced). The VAD drove nothing else here: no
      turn start, no interruption.
    - A service with its own turn detection proposes a turn's start (Pipecat
      1.8): the OpenAI STT does on its server VAD, where Pipecat 0.0.105
      interrupted the reply itself. ExternalUserTurnStartStrategy takes that
      proposal, so the caller still cuts the reply off as they start to
      speak. ElevenLabs' STT proposes nothing.
    - A turn that ends with no transcript is left unanswered, as on 0.0.105
      (Pipecat 1.x runs the LLM on one that interrupted the bot).
    """
    context = LLMContext()
    context.set_messages([{"role": "system", "content": _build_voice_system_message(session)}])
    return LLMContextAggregatorPair(
        context,
        user_params=LLMUserAggregatorParams(
            user_turn_stop_timeout=5.0,
            user_turn_strategies=UserTurnStrategies(
                start=[ExternalUserTurnStartStrategy(), TranscriptionUserTurnStartStrategy()],
                stop=[TranscriptionTimeoutTurnStopStrategy(timeout=0.68)],
            ),
            empty_user_turn=None,
        ),
    )


class SessionPhaseProcessor(FrameProcessor):
    """Reports key pipeline phases with timing to the caller."""

    def __init__(self, reporter: Callable[..., None], **kwargs):
        super().__init__(**kwargs)
        self._reporter = reporter
        self._stt_commit_time: float | None = None

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        if isinstance(frame, TranscriptionFrame):
            self._stt_commit_time = time.monotonic()
            self._reporter(
                "stt_committed",
                message=f"STT committed: {frame.text}",
                data={"text": frame.text},
                status="listening",
            )

        elif isinstance(frame, LLMFullResponseStartFrame) and self._stt_commit_time:
            delay = (time.monotonic() - self._stt_commit_time) * 1000
            logger.info("latency: STT commit → LLM start = %.0fms", delay)
            self._reporter(
                "llm_started",
                message=f"LLM started ({delay:.0f}ms after STT commit)",
                data={"latency_ms": round(delay)},
                status="thinking",
            )

        elif isinstance(frame, BotStartedSpeakingFrame) and self._stt_commit_time:
            delay = (time.monotonic() - self._stt_commit_time) * 1000
            logger.info("latency: STT commit → TTS speaking = %.0fms", delay)
            self._reporter(
                "tts_speaking",
                message=f"TTS started speaking ({delay:.0f}ms after STT commit)",
                data={"latency_ms": round(delay)},
                status="speaking",
            )
            self._stt_commit_time = None

        await self.push_frame(frame, direction)


class ContextResetProcessor(FrameProcessor):
    """Resets LLMContext to the system message after each assistant turn.

    Player One manages conversation history server-side via the session key.
    Pipecat must send only the system context + current user message each
    turn, not the accumulated history.  This processor resets the shared
    LLMContext once the assistant aggregator has finished processing the
    turn (or on interruption).
    """

    def __init__(self, context: LLMContext,
                 flush_processor: TranscriptFlushProcessor | None = None, **kwargs):
        super().__init__(**kwargs)
        self._context = context
        self._flush_processor = flush_processor
        # Snapshot the initial system messages so we can restore them.
        self._initial_messages = list(context.get_messages())

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, (LLMFullResponseEndFrame, InterruptionFrame)):
            msg_count = len(self._context.get_messages())
            base_count = len(self._initial_messages)
            if msg_count > base_count:
                self._context.set_messages(list(self._initial_messages))
                reason = "interruption" if isinstance(frame, InterruptionFrame) else "turn end"
                logger.debug("context reset (%s): cleared %d turn messages", reason, msg_count - base_count)
            if self._flush_processor:
                self._flush_processor.on_turn_complete()
        await self.push_frame(frame, direction)


class _FirstTokenGate:
    """Tracks whether we are waiting for the LLM's first text token.

    Used by FirstTokenTrackerProcessor for latency logging, eager context
    reset, and empty-response detection.

    Also carries an interruption flag: MessageBufferProcessor (before the
    LLM) sets it when it sees an InterruptionFrame.  FirstTokenTrackerProcessor
    (after the LLM) consumes it to distinguish user interruptions from
    genuine empty responses -- the LLM emits LLMFullResponseEndFrame before
    forwarding the InterruptionFrame, so without this flag the tracker
    would treat every interrupted call as an empty response error.

    The timeout (max_gate_secs) is read only through `active`, so it decides
    one thing: a response that ends with no text after a longer wait is not
    retried as an empty one. It never applies to the first token
    (take_first_token): a reply that took longer still arrived.
    """

    def __init__(self, max_gate_secs: float = 30.0):
        self._awaiting = False
        self._gate_start: float = 0
        self._max_gate_secs = max_gate_secs
        self._interruption_pending = False

    @property
    def active(self) -> bool:
        if not self._awaiting:
            return False
        if time.monotonic() - self._gate_start > self._max_gate_secs:
            logger.warning("first-token gate timed out after %.0fs", self._max_gate_secs)
            self._awaiting = False
            return False
        return True

    def open(self) -> None:
        self._awaiting = True
        self._gate_start = time.monotonic()

    def take_first_token(self) -> float | None:
        """Close the gate on the reply's first text and return the wait in ms.

        None when no reply was awaited. No timeout applies here.
        """
        if not self._awaiting:
            return None
        waited_ms = (time.monotonic() - self._gate_start) * 1000
        self.close()
        return waited_ms

    def close(self) -> None:
        self._awaiting = False
        self._interruption_pending = False

    def mark_interruption(self) -> None:
        self._interruption_pending = True

    def consume_interruption(self) -> bool:
        was = self._interruption_pending
        self._interruption_pending = False
        return was


class _InterruptedTextTracker:
    """Stores interrupted-text reported by the client.

    The browser tracks the last N bot-tts-text words in real time.  When
    the user interrupts, the client sends those words back via an RTVI
    client-message.  MessageBufferProcessor receives it and calls set().
    On the next user message, consume() returns the text for injection.
    """

    def __init__(self):
        self._interrupted_text: str | None = None

    def set(self, text: str) -> None:
        self._interrupted_text = text
        logger.info("client reported interruption (%d chars)", len(text))

    def consume(self) -> str | None:
        text = self._interrupted_text
        self._interrupted_text = None
        return text


class _UserMessageBuffer:
    """Shared buffer for user messages from turns where the LLM was down.

    When the LLM fails repeatedly, the user may keep talking.  This buffer
    collects what was said so the next successful LLM call receives the
    full context.
    """

    def __init__(self):
        self._pending: list[str] = []
        self._current: str | None = None

    def on_new_message(self, text: str) -> str | None:
        """Register a new user message.  Returns enriched text if there
        are buffered messages from previous failed turns, else None."""
        self._current = text
        if not self._pending:
            return None
        lines = "\n".join(f"- {t}" for t in self._pending)
        return (
            f"[The user said the following while the system was unavailable:\n"
            f"{lines}]\n\n{text}"
        )

    def on_success(self) -> None:
        """LLM responded -- clear everything."""
        self._pending.clear()
        self._current = None

    def on_failure(self) -> None:
        """LLM returned empty -- move current message into the pending buffer."""
        if self._current:
            self._pending.append(self._current)
        self._current = None

    @property
    def has_pending(self) -> bool:
        return bool(self._pending)


class MessageBufferProcessor(FrameProcessor):
    """Sits before the LLM.  When previous turns failed (LLM down), enriches
    the user message with buffered context so the LLM gets the full picture.

    Also marks the gate when an InterruptionFrame passes through, so the
    tracker (after the LLM) knows the subsequent LLMFullResponseEndFrame
    was from a cancellation, not a genuine empty response.
    """

    def __init__(self, buffer: _UserMessageBuffer, gate: _FirstTokenGate,
                 interrupted_tracker: _InterruptedTextTracker,
                 send_beep_pcm: bytes | None = None,
                 flush_state: TranscriptFlushState | None = None, **kwargs):
        super().__init__(**kwargs)
        self._buffer = buffer
        self._gate = gate
        self._interrupted_tracker = interrupted_tracker
        self._send_beep_pcm = send_beep_pcm
        self._flush_state = flush_state

    def _enrich_messages(self, messages: list) -> list | None:
        """Enrich the user message with interrupted-text and buffered context.

        Returns the modified messages list, or None if no user message found.
        """
        has_user = False
        interrupted = self._interrupted_tracker.consume()

        for i, msg in enumerate(messages):
            if msg.get("role") == "user":
                has_user = True
                content = msg["content"]
                # A resume's turn is the runtime's, not the caller's: nothing is added to it.
                if content == RESUME_PLACEHOLDER:
                    break

                # Strip text already flushed to session history.
                if self._flush_state and self._flush_state.flushed_text:
                    original_len = len(content)
                    content = self._flush_state.strip_flushed(content)
                    if len(content) < original_len:
                        logger.info(
                            "deduped %d flushed chars from final turn (%d remaining)",
                            original_len - len(content),
                            len(content),
                        )

                if interrupted:
                    # [[e:voice-interrupt]] external-event marker (HTML-style
                    # family, same as [[e:web-page-reply]] etc.): the UI renders
                    # it as an interrupt widget above the user's message, and
                    # the model reads the note. Behaviour (resume if asked, stay
                    # silent about the note) lives in the channel-voice skill.
                    content = (
                        f'[[e:voice-interrupt]] The user interrupted while you were saying: "{interrupted}".\n\n'
                        + content
                    )
                    logger.info("injected interrupted-text context (%d chars)", len(interrupted))

                enriched = self._buffer.on_new_message(content)
                if enriched:
                    content = enriched
                    logger.info(
                        "enriched user prompt with %d buffered messages",
                        len(self._buffer._pending),
                    )

                if content != msg["content"]:
                    messages[i] = {**msg, "content": content}
                break

        if not has_user:
            return None
        return messages

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        if isinstance(frame, InterruptionFrame):
            self._gate.mark_interruption()

        elif isinstance(frame, LLMContextFrame):
            # The user context aggregator pushes the turn as an LLMContextFrame.
            # Mutate the context's messages in place.
            messages = list(frame.context.get_messages())
            result = self._enrich_messages(messages)
            if result is None:
                logger.warning("dropping LLMContextFrame with no user message")
                return
            frame.context.set_messages(result)
            # Play send beep so the user knows their message is being processed (a resume has none).
            resuming = any(m.get("role") == "user" and m.get("content") == RESUME_PLACEHOLDER for m in result)
            if self._send_beep_pcm and not resuming:
                await self.push_frame(
                    OutputAudioRawFrame(
                        audio=self._send_beep_pcm,
                        sample_rate=SEND_BEEP_SAMPLE_RATE,
                        num_channels=1,
                    ),
                    FrameDirection.DOWNSTREAM,
                )

        await self.push_frame(frame, direction)


class FirstTokenTrackerProcessor(FrameProcessor):
    """Placed after the LLM.  Opens the gate on LLMFullResponseStartFrame,
    closes it on the first TextFrame (or on response end / error).

    When the LLM returns an empty response (no TextFrame before end),
    speaks an error message and retries once by re-sending the same
    messages upstream to the LLM.

    Plays a looping hold sound after HOLD_SOUND_DELAY_SECS of waiting
    for the first token, to reassure the user that the call is alive, and
    stops it on the reply's first text however long the wait was.
    """

    def __init__(self, gate: _FirstTokenGate, context: LLMContext,
                 message_buffer: _UserMessageBuffer,
                 hold_pcm: bytes | None = None, **kwargs):
        super().__init__(**kwargs)
        self._gate = gate
        self._context = context
        self._initial_messages = list(context.get_messages())
        self._message_buffer = message_buffer
        self._consecutive_empty: int = 0
        self._retry_messages: list | None = None
        # Hold sound: raw PCM at HOLD_SOUND_SAMPLE_RATE, mono 16-bit.
        self._hold_pcm = hold_pcm
        self._hold_task: asyncio.Task | None = None
        # Set by run_voice_session to HangupCommandProcessor.arm: when the
        # give-up phrase is spoken ("the system is no longer responding"),
        # the call ends after the phrase plays instead of staying open dead.
        self.request_hangup: Callable[[], None] | None = None

    def _stop_hold_sound(self) -> None:
        if self._hold_task and not self._hold_task.done():
            self._hold_task.cancel()
            self._hold_task = None

    async def _play_hold_loop(self) -> None:
        """Wait HOLD_SOUND_DELAY_SECS, then loop the hold sound until cancelled.

        Pacing is drift-corrected against a wall-clock schedule with a small
        lead. The old per-chunk `sleep(chunk_secs)` always slept >= the chunk
        duration (plus event-loop jitter), so audio was produced slightly
        SLOWER than real time -- the browser's jitter buffer drained over a
        few seconds and every render quantum after that underran, which is
        the crackly static the operator heard whenever the hold tone played.
        (TTS audio never crackled because it arrives in large bursts that
        keep the buffer full.) Keeping ~200ms of lead absorbs sleep jitter on
        both sides; the cost is up to 200ms of hold-tone tail after the first
        token cancels the loop, which the next TTS audio simply queues behind.
        """
        try:
            await asyncio.sleep(HOLD_SOUND_DELAY_SECS)
            logger.info("starting hold sound loop")
            chunk_bytes = HOLD_SOUND_SAMPLE_RATE * 2 * HOLD_SOUND_CHUNK_MS // 1000
            chunk_secs = HOLD_SOUND_CHUNK_MS / 1000
            lead_secs = 0.2
            pcm = self._hold_pcm
            start = time.monotonic()
            sent_secs = 0.0
            while True:
                offset = 0
                while offset < len(pcm):
                    end = min(offset + chunk_bytes, len(pcm))
                    await self.push_frame(
                        OutputAudioRawFrame(
                            audio=pcm[offset:end],
                            sample_rate=HOLD_SOUND_SAMPLE_RATE,
                            num_channels=1,
                        ),
                        FrameDirection.DOWNSTREAM,
                    )
                    offset = end
                    sent_secs += chunk_secs
                    ahead = sent_secs - (time.monotonic() - start)
                    if ahead > lead_secs:
                        await asyncio.sleep(ahead - lead_secs)
        except asyncio.CancelledError:
            logger.info("hold sound stopped")

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        if isinstance(frame, LLMFullResponseStartFrame):
            self._gate.open()
            # Snapshot messages for potential retry.
            self._retry_messages = list(self._context.get_messages())
            # Eagerly reset the shared context now that the LLM has captured
            # its messages for the API call.  This prevents stale turn data
            # from accumulating when the user speaks during the response.
            self._context.set_messages(list(self._initial_messages))
            # Start hold sound timer (cancelled when first token arrives).
            if self._hold_pcm:
                self._stop_hold_sound()
                self._hold_task = asyncio.create_task(self._play_hold_loop())

        elif isinstance(frame, TextFrame):
            # The hold sound stops the moment the reply's first text arrives,
            # however long the wait was. It was stopped only while the gate
            # was active, so after a wait past the gate's 30 s timeout it
            # looped under the reply until the response ended (mai,
            # 2026-11-13). The same check skipped the bookkeeping below, so a
            # slow reply also left the buffered words of failed turns to be
            # sent again.
            self._stop_hold_sound()
            waited_ms = self._gate.take_first_token()
            if waited_ms is not None:
                logger.info("first LLM token after %.0fms", waited_ms)
                self._consecutive_empty = 0
                self._message_buffer.on_success()

        elif isinstance(frame, LLMFullResponseEndFrame) and self._gate.active:
            self._stop_hold_sound()
            # Check if this was a user interruption (not a genuine empty response).
            if self._gate.consume_interruption():
                logger.info("LLM cancelled by user interruption, not treating as error")
                self._gate.close()
                self._retry_messages = None
                await self.push_frame(frame, direction)
                return
            # Genuine empty response -- LLM streamed back nothing.
            self._consecutive_empty += 1
            self._gate.close()

            has_user_msg = self._retry_messages and any(
                m.get("role") == "user" for m in self._retry_messages
            )
            if self._consecutive_empty <= 1 and has_user_msg:
                phrase = random.choice(ERROR_PHRASES_EMPTY_RETRY)
                logger.warning("empty LLM response, speaking error and retrying: %s", phrase)
                await self.push_frame(
                    TTSSpeakFrame(text=phrase),
                    FrameDirection.DOWNSTREAM,
                )
                # Let the pipeline complete this turn cleanly.
                await self.push_frame(frame, direction)
                # Re-send the same messages upstream to the LLM for a retry.
                retry_msgs = self._retry_messages
                self._retry_messages = None
                await self.push_frame(
                    LLMContextFrame(context=LLMContext(messages=retry_msgs)),
                    FrameDirection.UPSTREAM,
                )
                return

            logger.error("consecutive empty LLM responses (%d), giving up", self._consecutive_empty)
            self._message_buffer.on_failure()
            self._retry_messages = None
            phrase = (
                ERROR_PHRASE_STILL_NOT_RESPONDING
                if self._consecutive_empty > 2
                else ERROR_PHRASE_NO_LONGER_RESPONDING
            )
            await self.push_frame(
                TTSSpeakFrame(text=phrase),
                FrameDirection.DOWNSTREAM,
            )
            # Surface a structured error to the client so the UI can show a
            # toast directing the user to voice settings. The empty-LLM path
            # almost always means the runtime couldn't resolve the configured
            # model -- common cause is a stale model id in saved settings.
            import json as _json
            rtvi_payload = _json.dumps({
                "label": "rtvi-ai",
                "type": "error",
                "data": {
                    "code": "voice_llm_no_response",
                    "message": phrase,
                    "terminal": True,
                    "guidance": (
                        "Open this agent's Voice settings, check or reset the voice model, "
                        "then start the call again."
                    ),
                    "error": (
                        "LLM returned no content after retries -- "
                        "the configured voice model may be unknown to "
                        "the gateway. Check or reset the model on the "
                        "voice settings page."
                    ),
                },
            })
            logger.error("pushing voice_llm_no_response RTVI frame to client")
            await self.push_frame(
                OutputTransportMessageUrgentFrame(message=rtvi_payload),
                FrameDirection.DOWNSTREAM,
            )
            # The system is not answering -- end the call once the phrase has
            # been spoken rather than leaving a dead connection open.
            if self.request_hangup:
                self.request_hangup()

        elif isinstance(frame, InterruptionFrame):
            if self._gate.active:
                logger.info("LLM interrupted by user, gate closed")
            self._stop_hold_sound()
            self._gate.close()
            self._consecutive_empty = 0
            self._retry_messages = None
            self._message_buffer.on_success()

        elif isinstance(frame, (LLMFullResponseEndFrame, ErrorFrame)):
            self._stop_hold_sound()
            self._gate.close()
            self._consecutive_empty = 0
            self._retry_messages = None

        await self.push_frame(frame, direction)


def _written_off(error: ErrorFrame) -> bool:
    """Whether Pipecat wrote off the service, or the transport, that reported the error.

    Pipecat 1.8 replaced the fatal flag with this: a speech service it writes
    off (a socket that gave up reconnecting, rejected credentials) no longer
    hears or speaks, and an output transport whose peer stopped reading no
    longer delivers audio. Pipecat 0.0.105 sent such errors as fatal, and the
    call ended; it still does. An LLM it writes off still runs each turn, so an
    LLM's errors are judged as before.
    """
    processor = error.processor
    return processor is not None and not processor.is_usable and not isinstance(processor, LLMService)


def _realtime_connection_ended(error: ErrorFrame) -> bool:
    """Whether the error ended its Fast voice connection (FastVoiceRealtimeLLMService.connection_ended).

    Pipecat reads nothing more on that connection, so the call cannot go on,
    though Pipecat reports the error as one it can.
    """
    processor = error.processor
    return isinstance(processor, FAST_CHAT_REALTIME_SERVICES) and processor.connection_ended


def _is_silent_speech_report(error: ErrorFrame) -> bool:
    """Pipecat 1.x's report of a reply context its TTS finished with no audio.

    Pipecat 0.0.105 reported nothing (the TTS logs it either way), so it is not
    counted, spoken or sent to the browser. The TTS services are built never
    to be written off for it (max_consecutive_zero_audio_contexts=0).
    """
    return isinstance(error.processor, TTSService) and "completed with no audio" in (error.error or "")


class ErrorSpeakProcessor(FrameProcessor):
    """Catches ErrorFrames, speaks a status message, and ends the session on
    fatal or repeated errors.

    Also logs key pipeline frames passing between LLM and TTS for diagnostics.
    """

    # After this many errors in the window, treat as terminal.
    _MAX_ERRORS = 3
    _ERROR_WINDOW_SECS = 60.0

    def __init__(
        self,
        reporter: Callable[..., None],
        *,
        session: SessionDescriptor | None = None,
        speak_errors: bool = True,
        send_error: Callable[[VoiceFailure], Awaitable[None]] | None = None,
        **kwargs,
    ):
        super().__init__(**kwargs)
        self._reporter = reporter
        self._session = session
        self._speak_errors = speak_errors
        self._send_error = send_error
        self._last_error_time: float = 0
        self._cooldown_secs: float = 5.0
        self._error_timestamps: list[float] = []
        # Set at the first terminal error: the call is ending, and the errors
        # after it (every queued send on a closed socket raises one) are
        # neither reported nor acted on again.
        self._ending = False
        self._pipeline_task: PipelineWorker | None = None
        # Set by run_voice_session to HangupCommandProcessor.arm: terminal
        # errors end the call cleanly (phrase plays, client notified) instead
        # of a bare pipeline cancel the browser mistakes for a connection
        # loss and tries to reconnect through.
        self.request_hangup: Callable[[], None] | None = None
        self.handle_terminal: Callable[[], Awaitable[None]] | None = None

    def set_pipeline_task(self, task: PipelineWorker) -> None:
        self._pipeline_task = task

    def _pick_phrase(self, error: ErrorFrame) -> str:
        error_text = (error.error or "").lower()

        if error.fatal:
            return random.choice(ERROR_PHRASES_FATAL)

        if "timeout" in error_text or "timed out" in error_text:
            return random.choice(ERROR_PHRASES_TIMEOUT)

        return random.choice(ERROR_PHRASES_TRANSIENT)

    # Errors matching these patterns are unrecoverable -- kill the session immediately.
    # NOTE: ElevenLabs STT "session terminated: audio data is being sent too
    # frequently" is NOT terminal -- Pipecat auto-reconnects the STT WebSocket.
    # ElevenLabs TTS "Maximum simultaneous contexts" (1008 policy violation)
    # is also recoverable: the WebSocket auto-reconnects within ~1s and the
    # GuardedElevenLabsTTSService caps live contexts at 3 to avoid hitting it
    # in the first place. Treating it as terminal kills the call before the
    # reconnect lands, which is worse than the brief glitch.
    _FATAL_PATTERNS = (
        "rate limit",
        "connection closed",
    )
    # STT errors that look scary but self-heal via Pipecat reconnection.
    _STT_RECOVERABLE_PATTERNS = (
        "audio data is being sent",
        "reduce the rate",
    )

    def _is_terminal(self, error: ErrorFrame) -> bool:
        """Decide whether this error should end the session."""
        if error.fatal or _written_off(error) or _realtime_connection_ended(error):
            return True
        error_text = (error.error or "").lower()
        # STT throttling errors auto-recover -- never terminal.
        if any(p in error_text for p in self._STT_RECOVERABLE_PATTERNS):
            logger.info("STT throttle error (auto-recoverable), not terminal")
            return False
        if is_terminal_provider_error(error.error or ""):
            return True
        if any(p in error_text for p in self._FATAL_PATTERNS):
            return True
        # Too many errors in a short window → terminal.
        now = time.monotonic()
        self._error_timestamps = [
            t for t in self._error_timestamps
            if now - t < self._ERROR_WINDOW_SECS
        ]
        self._error_timestamps.append(now)
        return len(self._error_timestamps) >= self._MAX_ERRORS

    async def _send_error_to_client(self, failure: VoiceFailure) -> None:
        """Push a safe RTVI error message so the client UI can act on it."""
        if self._send_error:
            await self._send_error(failure)
            return
        error_msg = OutputTransportMessageUrgentFrame(
            message=build_rtvi_error_message(failure)
        )
        await self.push_frame(error_msg, FrameDirection.DOWNSTREAM)

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        # Log key frames passing between LLM and TTS.
        if isinstance(frame, LLMFullResponseStartFrame):
            logger.info("LLM→TTS: response started")
        elif isinstance(frame, LLMFullResponseEndFrame):
            logger.info("LLM→TTS: response ended")

        if isinstance(frame, ErrorFrame):
            if (
                not frame.fatal
                and is_expected_local_websocket_close(frame.error or "")
            ):
                logger.info(
                    "suppressing expected local provider WebSocket close: %s",
                    frame.error,
                )
                return
            if not frame.fatal and _is_silent_speech_report(frame):
                logger.info("a TTS reply context ended with no audio; not a call failure")
                return
            if self._session and self._session.realtime_mode and isinstance(frame.processor, TTSService):
                # It speaks only the opening lines: the call runs on its realtime model without it.
                logger.warning("a realtime call's opening voice failed; the call goes on")
                return
            if self._ending:
                logger.debug("call already ending on a terminal error; not reporting this one")
                return

            terminal = self._is_terminal(frame)
            failure = classify_voice_failure(
                frame.error or "voice pipeline error",
                self._session,
                terminal=terminal,
            )
            logger.warning(
                "pipeline ErrorFrame classified as %s (provider=%s fatal=%s terminal=%s)",
                failure.code,
                failure.provider or "unknown",
                frame.fatal,
                terminal,
            )

            now = time.monotonic()
            # A terminal error must never be hidden by the transient-error
            # cooldown. The client needs the terminal flag to suppress its
            # reconnect loop and the app needs the event to choose close 4003.
            if terminal or now - self._last_error_time >= self._cooldown_secs:
                self._last_error_time = now
                phrase = (
                    random.choice(ERROR_PHRASES_FATAL)
                    if terminal
                    else self._pick_phrase(frame)
                )
                logger.warning(
                    "speaking error to user (terminal=%s): %s", terminal, phrase,
                )
                self._reporter(
                    "pipeline_error",
                    message=failure.message,
                    data=failure.client_data(),
                    status="error",
                )
                if self._speak_errors and not terminal:
                    await self.push_frame(
                        TTSSpeakFrame(text=phrase), FrameDirection.DOWNSTREAM,
                    )
                await self._send_error_to_client(failure)

            if terminal:
                self._ending = True
                if self.handle_terminal:
                    await self.handle_terminal()
                elif self.request_hangup:
                    # Clean shutdown: the error phrase plays out, the client
                    # is told the close is intentional, then the pipeline is
                    # cancelled (12s fallback if nothing is speaking).
                    logger.error(
                        "terminal voice error; hanging up (code=%s provider=%s)",
                        failure.code,
                        failure.provider or "unknown",
                    )
                    self.request_hangup()
                elif self._pipeline_task:
                    logger.error(
                        "terminal voice error; cancelling pipeline (code=%s)",
                        failure.code,
                    )
                    await self._pipeline_task.cancel()
                return  # don't push the frame further

        await self.push_frame(frame, direction)


import re as _re

_SPEED_TAG_RE = _re.compile(r"\[speed:\s*([\d.]+)\]", _re.IGNORECASE)


class SpeedCommandProcessor(FrameProcessor):
    """Intercepts [speed:X.X] tags from LLM text output.

    Strips the tag, pushes a TTSUpdateSettingsFrame to change TTS speed,
    and optionally calls a persistence callback to save the setting globally.
    """

    def __init__(
        self,
        initial_speed: float = 1.0,
        on_speed_changed: Callable[[float], None] | None = None,
        **kwargs,
    ):
        super().__init__(**kwargs)
        self._speed = initial_speed
        self._on_speed_changed = on_speed_changed

    @property
    def current_speed(self) -> float:
        return self._speed

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        if isinstance(frame, TextFrame):
            text = frame.text
            m = _SPEED_TAG_RE.search(text)
            if m:
                new_speed = max(0.7, min(1.2, float(m.group(1))))
                cleaned = _SPEED_TAG_RE.sub("", text).strip()
                if new_speed != self._speed:
                    self._speed = new_speed
                    logger.info("TTS speed changed to %.2f", new_speed)
                    from pipecat.services.elevenlabs.tts import ElevenLabsTTSSettings
                    await self.push_frame(
                        TTSUpdateSettingsFrame(delta=ElevenLabsTTSSettings(speed=new_speed)),
                        FrameDirection.DOWNSTREAM,
                    )
                    if self._on_speed_changed:
                        self._on_speed_changed(new_speed)
                if cleaned:
                    await self.push_frame(TextFrame(text=cleaned), direction)
                return

        await self.push_frame(frame, direction)


# The double form is the one the prompts and skills teach. A model sometimes
# writes the single form (Haiku 5.5 did, on a call: the whole reply was dropped
# as unspoken), so both spellings open and close a block, in any pairing. The
# same rule is in ui/.../thread/parsing.ts and runtime/src/voice/telephony/
# spoken-stream.ts; services/voice-bot/tests/say_tag_cases.json pins all three.
#
# A say tag inside inline code or a fenced block is text about the tag, not a
# tag: outside a say block, a run of N backticks opens a code span that the next
# run of exactly N backticks closes (an inline span, N < 3, also ends at the line
# end), and a run of three or more tildes opens a fence that the next run of
# exactly as many tildes closes (a shorter run of tildes is plain text). Inside
# a say block backticks and tildes are plain speech.
#
# A tag cut off at the very end of a reply ("Hi [[/e:say]", "[e:sa") is dropped:
# the filter holds a partial tag until the next frame, and the reply's end
# discards what it still holds, so it is neither spoken nor shown.
_SAY_OPENS = ("[[e:say]]", "[e:say]")
_SAY_CLOSES = ("[[/e:say]]", "[/e:say]")

# The sentence is TTS's natural unit and sounds smoothest, so the say-filter
# emits per sentence by default. This is only a SAFETY VALVE: a single sentence
# longer than this many words gets split at a word boundary so a pathological
# run-on still streams instead of stalling. Set high enough that normal speech
# (sentences well under this) is never chopped mid-sentence -- which would make
# ElevenLabs reset prosody at the cut and sound choppy.
SAY_MAX_CHUNK_WORDS = 24

from pipecat.frames.frames import AggregatedTextFrame as _AggregatedTextFrame
from pipecat.utils.string import match_endofsentence as _match_endofsentence
from pipecat.utils.text.base_text_aggregator import TextType as _TextType


def _held_partial_len(buf: str, markers: tuple[str, ...]) -> int:
    """Length of the longest suffix of buf that is a non-empty proper prefix
    of any marker -- the part to hold back because it might complete into the
    marker on the next streamed frame (e.g. buf ending '[[e:s' for '[[e:say]]')."""
    best = 0
    for marker in markers:
        maxk = min(len(buf), len(marker) - 1)
        for k in range(maxk, best, -1):
            if buf[-k:] == marker[:k]:
                best = k
                break
    return best


def _fence_run(buf: str, start: int) -> tuple[int, int] | None:
    """The first code-fence run at or after `start` as (index, end), or None.

    A run of backticks of any length opens a code span; a run of tildes opens
    one only from three (`~~` is not a fence). A run touching the buffer's end
    is returned whatever its length, because the next frame may grow it."""
    i = start
    while i < len(buf):
        char = buf[i]
        if char in "`~":
            end = i
            while end < len(buf) and buf[end] == char:
                end += 1
            if char == "`" or end - i >= 3 or end == len(buf):
                return i, end
            i = end
            continue
        i += 1
    return None


def _find_marker(buf: str, markers: tuple[str, ...]) -> tuple[int, int] | None:
    """The leftmost marker in buf as (index, length), or None.

    `markers` lists the double spelling first, the single last. A single marker
    that ends the buffer right behind a '[' may be the tail of a double one
    still streaming in ('[[e:say]' then ']'), so it is not a match yet: the
    caller holds it back as a partial."""
    best: tuple[int, int] | None = None
    for marker in markers:
        i = buf.find(marker)
        if i >= 0 and (best is None or i < best[0]):
            best = (i, len(marker))
    if best and best[1] == len(markers[-1]) and best[0] > 0 and buf[best[0] - 1] == "[" and best[0] + best[1] == len(buf):
        return None
    return best


class SayFilterProcessor(FrameProcessor):
    """Speak only the text inside [[e:say]] ... [[/e:say]] blocks (the single
    [e:say] ... [/e:say] spelling opens and closes one too).

    The model's full reply (markers and all) still reaches the transcript and
    the web UI -- this only filters the copy bound for TTS. TTS starts the
    instant an open marker appears (inner text streams straight through). An
    unclosed block is treated as closing at end of response. A reply with no
    say block speaks nothing (fallback: no speaking).

    Sits right before TTS, AFTER the first-token tracker, so the tracker still
    sees the full LLM output and never mistakes a no-say reply for an empty
    response. Markers can split across streamed TextFrames, so a partial
    marker tail is held back until the next frame disambiguates it.

    Spoken text is emitted as AggregatedTextFrames split on sentence
    boundaries, NOT as plain TextFrames. Plain TextFrames go through the TTS
    service's own sentence aggregator, which holds each finished sentence
    pending a lookahead character (to disambiguate "$29." from "$29. Next").
    Because we drop everything after [[/e:say]], that lookahead never arrives,
    so a block's final sentence would sit unspoken until the next block's text
    (seconds later, across a tool call) or the end-of-response flush -- the
    "voice reads it all only at the end" bug. Emitting AggregatedTextFrames
    bypasses that aggregator (synthesised immediately), and we flush a block's
    tail the moment it closes.
    """

    def __init__(
        self,
        assistant_activity: AssistantTurnActivity | None = None,
        **kwargs,
    ):
        super().__init__(**kwargs)
        self._assistant_activity = assistant_activity
        self._inside = False
        self._buf = ""        # marker-detection buffer
        self._spoken = ""     # confirmed spoken text pending sentence emission
        self._raw = ""        # full text received this response; only its length is ever logged
        self._dropped = False  # diagnostic: a non-speech chunk was dropped
        self._emitted_spoken = False
        self._saw_say = False  # this reply opened a say block
        self._code = ""        # the backtick or tilde run that opened the code span we are in, else ""

    def _reset(self) -> None:
        self._inside = False
        self._buf = ""
        self._spoken = ""
        self._raw = ""
        self._dropped = False
        self._emitted_spoken = False
        self._saw_say = False
        self._code = ""

    async def _emit_spoken(self, direction: FrameDirection, flush_tail: bool) -> None:
        """Stream the spoken buffer to TTS as AggregatedTextFrames, fast.

        Prefer a sentence boundary (most natural), but never wait long: inside a
        long sentence, emit a word-bounded chunk once ~SAY_MAX_CHUNK_WORDS words
        have buffered, so a long block starts speaking almost immediately rather
        than holding for the full stop. Mid-stream a sentence is only taken once
        non-whitespace text follows its boundary (the lookahead the sentence
        splitter needs so it does not split on an abbreviation or decimal;
        Pipecat's is sentencex since 1.12, NLTK before); `flush_tail` (a block just
        closed, or the response ended) emits the remainder without that wait.
        """
        async def _push(text: str) -> None:
            t = text.strip()
            if not t:
                return
            # Defensive: only ever voice real speech. A chunk with no letter or
            # digit -- a stray bracket / marker fragment that slipped through the
            # delta stream (seen live: a lone "[" spoken after replies) -- is
            # never spoken content, so never hand it to TTS. Only the lengths are
            # logged, never the text: a log carries no message content.
            if not any(ch.isalnum() for ch in t):
                self._dropped = True
                logger.info("say-filter: dropping non-speech chunk (%d chars)", len(t))
                return
            self._emitted_spoken = True
            await self.push_frame(
                _AggregatedTextFrame(t, _TextType.SENTENCE), direction
            )

        while self._spoken:
            # 1. A complete sentence: cleanest break.
            idx = _match_endofsentence(self._spoken)
            if idx > 0 and (flush_tail or self._spoken[idx:].strip()):
                await _push(self._spoken[:idx])
                self._spoken = self._spoken[idx:].lstrip()
                continue
            # 2. No sentence yet -- inside a long run, emit ~N words at a word
            #    boundary so we keep streaming. Keep a trailing word buffered
            #    (it may be partial, and gives the next sentence check context).
            spaces = list(_re.finditer(r"\s+", self._spoken))
            if len(spaces) > SAY_MAX_CHUNK_WORDS:
                cut = spaces[SAY_MAX_CHUNK_WORDS - 1].end()
                await _push(self._spoken[:cut])
                self._spoken = self._spoken[cut:]
                continue
            break
        if flush_tail:
            tail = self._spoken
            self._spoken = ""
            await _push(tail)

    def _skip_code(self) -> bool:
        """Drop code text up to the end of the span. True when the buffer has
        more to read, False when it needs the next frame (a backtick run that
        touches its end may still grow, so it is held)."""
        buf = self._buf
        char = self._code[0]
        inline = char == "`" and len(self._code) < 3
        i = 0
        while i < len(buf):
            if buf[i] == "\n" and inline:
                self._code = ""
                self._buf = buf[i + 1:]
                return True
            if buf[i] == char:
                end = i
                while end < len(buf) and buf[end] == char:
                    end += 1
                if end == len(buf):
                    self._buf = buf[i:]
                    return False
                if end - i == len(self._code):
                    self._code = ""
                    self._buf = buf[end:]
                    return True
                i = end
                continue
            i += 1
        self._buf = ""
        return False

    def _consume(self, text: str) -> str:
        """Feed streamed text; return the spoken (inner) text to forward now."""
        self._buf += text
        out: list[str] = []
        while self._buf:
            if not self._inside:
                if self._code:
                    if self._skip_code():
                        continue
                    break
                found = _find_marker(self._buf, _SAY_OPENS)
                fence = _fence_run(self._buf, 0)
                if found and (fence is None or found[0] < fence[0]):
                    idx, size = found
                    self._buf = self._buf[idx + size:]
                    self._inside = True
                    self._saw_say = True
                    continue
                if fence:
                    tick, end = fence
                    if end == len(self._buf):
                        # The run may still grow: hold it.
                        self._buf = self._buf[tick:]
                        break
                    self._code = self._buf[tick:end]
                    self._buf = self._buf[end:]
                    continue
                # No full open marker: outside text is never spoken. Keep only a
                # possible partial-open tail for the next frame.
                keep = _held_partial_len(self._buf, _SAY_OPENS)
                self._buf = self._buf[len(self._buf) - keep:] if keep else ""
                break
            found = _find_marker(self._buf, _SAY_CLOSES)
            if found:
                idx, size = found
                if idx:
                    out.append(self._buf[:idx])
                self._buf = self._buf[idx + size:]
                self._inside = False
                continue
            # Inside, no full close marker yet: emit the confirmed inner text,
            # holding back a possible partial-close tail.
            keep = _held_partial_len(self._buf, _SAY_CLOSES)
            emit = self._buf[: len(self._buf) - keep] if keep else self._buf
            if emit:
                out.append(emit)
            self._buf = self._buf[len(self._buf) - keep:] if keep else ""
            break
        return "".join(out)

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        if isinstance(frame, LLMFullResponseStartFrame):
            self._reset()
            await self.push_frame(frame, direction)
            return

        if isinstance(frame, InterruptionFrame):
            # The caller cut in. Drop whatever this reply had buffered -- pending
            # spoken text must NOT resurface on the end-of-response flush (it
            # would speak over / after the interruption), and a held partial
            # close-marker must never be spoken. Reset, then forward the frame.
            self._reset()
            await self.push_frame(frame, direction)
            return

        if isinstance(frame, TextFrame) and direction == FrameDirection.DOWNSTREAM:
            was_inside = self._inside
            self._raw += frame.text  # kept for its length; never logged
            self._spoken += self._consume(frame.text)
            # Flush the tail the moment a say block closes (inside -> outside),
            # so its final sentence speaks immediately instead of waiting for a
            # lookahead char that never comes (the markers/outside text are
            # dropped). Mid-block, stream completed sentences / word chunks.
            await self._emit_spoken(direction, flush_tail=(was_inside and not self._inside))
            return  # original frame suppressed; only spoken text is forwarded

        if isinstance(frame, LLMFullResponseEndFrame):
            # An unclosed block closes at end of response. The inner text is
            # already in _spoken (consume emits it as it streams); when _inside
            # is True, _buf holds ONLY a held partial CLOSE-marker fragment
            # ("[", "[[", "[[/e:s"...) that never completed -- that is marker
            # syntax, not speech, so it is dropped, never folded into _spoken.
            # (Folding it in spoke a stray "[" after every interrupted reply.)
            await self._emit_spoken(direction, flush_tail=True)
            if self._dropped:
                # The guard fired this response. Content-free on purpose: the
                # lengths and whether a say block opened, never the reply's text.
                logger.info(
                    "say-filter: dropped a non-speech chunk; reply was %d chars, say block %s, spoke %s",
                    len(self._raw),
                    "opened" if self._saw_say else "not opened",
                    "yes" if self._emitted_spoken else "nothing",
                )
            if self._raw and not self._saw_say:
                # Content-free on purpose: the length only, never the reply's text.
                logger.warning("say-filter: reply of %d chars had no say block; nothing spoken", len(self._raw))
            if not self._emitted_spoken and self._assistant_activity:
                self._assistant_activity.response_without_speech()
            self._reset()
            await self.push_frame(frame, direction)
            return

        await self.push_frame(frame, direction)


_HANGUP_TAG_RE = _re.compile(r"\[hangup\]", _re.IGNORECASE)


class HangupCommandProcessor(FrameProcessor):
    """Intercepts [hangup] tags from LLM text output (the /hangup command).

    Strips the tag from the spoken text and arms a hang-up: once the bot has
    finished speaking the reply (BotStoppedSpeakingFrame), the on_hangup
    callback notifies the browser (so the client ends the call instead of
    treating it as a connection loss and reconnecting) and cancels the
    pipeline. A fallback timer fires the hang-up even if the stop frame never
    arrives (e.g. the reply was only the tag, so nothing was spoken).
    """

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.on_hangup: Callable[[], Any] | None = None
        self._armed = False
        self._fallback: asyncio.Task | None = None
        self._quiet: asyncio.Task | None = None
        self._bot_speaking = False
        # Rolling text window so a [hangup] tag streamed in pieces ("[hang" +
        # "up]") is still detected. A per-frame regex missed the split tag, so
        # the tag reached the transcript chip but never armed -> the call never
        # ended. The tag is 8 chars; a 64-char window spans any split.
        self._scan = ""

    def arm(self, *, fire_when_quiet: bool = False) -> None:
        """Arm a hang-up that fires once the bot finishes speaking.

        Used by the [hangup] tag branch below and by terminal failure paths
        (e.g. "the system is no longer responding") so the call ends cleanly
        after the phrase plays instead of leaving a dead connection open.
        ``fire_when_quiet`` is Fast Chat's end_call: its goodbye is already
        playing, or done, when the tool runs, so a bot that is not speaking
        ends the call after a short grace rather than waiting for a stop.
        """
        if self._armed:
            return
        self._armed = True
        logger.info("hangup armed; will end call after current speech")
        self._fallback = asyncio.create_task(self._fallback_fire())
        if fire_when_quiet and not self._bot_speaking:
            self._quiet = asyncio.create_task(self._quiet_fire())

    async def _fire(self) -> None:
        if not self._armed:
            return
        self._armed = False
        if self._fallback and not self._fallback.done():
            self._fallback.cancel()
        self._fallback = None
        if self._quiet and not self._quiet.done() and self._quiet is not asyncio.current_task():
            self._quiet.cancel()
        self._quiet = None
        logger.info("hangup: ending call")
        if self.on_hangup:
            await self.on_hangup()

    async def _fallback_fire(self) -> None:
        try:
            await asyncio.sleep(12)
            await self._fire()
        except asyncio.CancelledError:
            pass

    async def _quiet_fire(self) -> None:
        try:
            await asyncio.sleep(1.0)
            if not self._bot_speaking:
                await self._fire()
        except asyncio.CancelledError:
            pass

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        # Fresh response -> fresh scan window (don't carry a stray "[" tail).
        if isinstance(frame, LLMFullResponseStartFrame):
            self._scan = ""
            await self.push_frame(frame, direction)
            return

        if isinstance(frame, TextFrame) and direction == FrameDirection.DOWNSTREAM:
            # Detect the tag across frame boundaries: scan a short rolling
            # window, not just this one frame, so a split "[hang"+"up]" still
            # arms. Cross-frame hold-back is deliberately NOT done here -- it
            # would clash with the say-block "[[" markers this processor also
            # forwards; a tag that lands outside a say block is dropped by the
            # downstream say-filter, so stripping whole tags per frame is enough.
            self._scan = (self._scan + frame.text)[-64:]
            if not self._armed and _HANGUP_TAG_RE.search(self._scan):
                self.arm()
                self._scan = ""
            cleaned = _HANGUP_TAG_RE.sub("", frame.text)
            if cleaned:
                await self.push_frame(
                    frame if cleaned == frame.text else TextFrame(text=cleaned),
                    direction,
                )
            return

        if isinstance(frame, BotStartedSpeakingFrame):
            self._bot_speaking = True
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self._bot_speaking = False

        if isinstance(frame, BotStoppedSpeakingFrame) and self._armed:
            await self.push_frame(frame, direction)
            # Small grace so the tail of the audio reaches the browser buffer.
            await asyncio.sleep(0.5)
            await self._fire()
            return

        await self.push_frame(frame, direction)


async def _close_terminal_pipeline(websocket, task: PipelineWorker) -> None:
    """Close with the terminal code before Pipecat's default cancellation close."""

    try:
        await websocket.close(
            code=VOICE_TERMINAL_CLOSE_CODE,
            reason="terminal voice provider error",
        )
    except Exception:
        logger.debug("terminal voice socket was already closed", exc_info=True)
    await task.cancel()


async def _run_voice_session_pipeline(
    *,
    websocket,
    session: SessionDescriptor,
    config: AppConfig,
    reporter: Callable[..., None] | None = None,
) -> None:
    def report(
        phase: str,
        *,
        message: str | None = None,
        data: dict[str, Any] | None = None,
        status: str | None = None,
    ) -> None:
        if reporter:
            reporter(phase, message=message, data=data, status=status)

    logger.info(
        "starting voice session agent=%s session_key=%s stt=%s/%s tts=%s/%s",
        session.agent_id,
        session.session_key,
        session.stt_provider,
        session.stt_model,
        session.tts_provider,
        session.tts_model,
    )

    transport = FastAPIWebsocketTransport(
        websocket=websocket,
        params=FastAPIWebsocketParams(
            audio_in_enabled=True,
            audio_out_enabled=True,
            add_wav_header=False,
            serializer=ProtobufFrameSerializer(
                params=ProtobufFrameSerializer.InputParams(ignore_rtvi_messages=False),
            ),
            session_timeout=3600,
        ),
    )

    send_beep_pcm = _decode_send_beep()
    phase_processor = SessionPhaseProcessor(report)
    async def _send_provider_failure(failure: VoiceFailure) -> None:
        try:
            await websocket.send_text(build_rtvi_error_message(failure))
        except Exception:
            logger.debug("could not send structured voice failure", exc_info=True)

    upstream_error_handler = ErrorSpeakProcessor(
        report,
        session=session,
        speak_errors=False,
        send_error=_send_provider_failure,
    )
    downstream_error_handler = ErrorSpeakProcessor(
        report,
        session=session,
        speak_errors=False,
        send_error=_send_provider_failure,
    )

    report(
        "session_started",
        message=f"Voice pipeline started for agent {session.agent_id}",
        data={"agentId": session.agent_id},
        status="starting",
    )

    # Realtime mode: single OpenAI Realtime WS, audio in → audio out, no
    # separate STT/LLM/TTS. ~250ms round-trip (vs ~2-7s for the chain).
    if session.realtime_mode:
        await _run_realtime_session(
            websocket=websocket,
            session=session,
            config=config,
            transport=transport,
            report=report,
        )
        return

    stt = build_stt_service(session, config)
    llm = build_llm_service(session, config)
    tts = build_tts_service(session, config)

    interrupted_tracker = _InterruptedTextTracker()
    # A call the runtime marked resumes a reply a drop cut off itself (wire.CAPABILITY_VOICE_RESUME).
    resume_heard = llm.set_resume_heard if session.voice_resume and isinstance(llm, TunnelLLMService) else None
    noise_filter = NonSpeechFilter(
        interrupted_tracker,
        on_resume=resume_heard,
        language=session.stt_language,
        camera=llm.camera if isinstance(llm, TunnelLLMService) else None,
    )
    assistant_activity = AssistantTurnActivity()

    def _report_admission(decision: AdmissionDecision) -> None:
        if decision.action not in {"drop", "promote"}:
            return
        report(
            "stt_admission",
            message=(
                "Ignored a weak transcript interruption"
                if decision.action == "drop"
                else "Accepted a continued interruption"
            ),
            data={
                "action": decision.action,
                "reason": decision.reason,
                "final": decision.final,
                "assistantGeneration": decision.assistant_generation,
            },
        )

    transcript_admission = TranscriptAdmissionProcessor(
        assistant_activity,
        hold_seconds=0.9,
        on_decision=_report_admission,
    )
    context_aggregator = _build_context_aggregator(session)

    # Periodic transcript flush: persists partial speech to session history
    # every 30s so long utterances are not lost on disconnect.
    flush_state = TranscriptFlushState()
    system_message = _build_voice_system_message(session)
    transcript_flush = TranscriptFlushProcessor(
        flush_state, session, config, system_message,
    )

    # Player One owns conversation history via the session key.  Reset the
    # local LLMContext after each turn so only the current user message is
    # sent to /v1/chat/completions on the next request.
    context_reset = ContextResetProcessor(
        context_aggregator.user().context,
        flush_processor=transcript_flush,
    )

    # Track first-token latency, detect empty responses, and eagerly reset
    # the shared LLMContext so stale turns don't accumulate.
    first_token_gate = _FirstTokenGate()
    user_message_buffer = _UserMessageBuffer()
    message_buffer_processor = MessageBufferProcessor(
        user_message_buffer, first_token_gate, interrupted_tracker,
        send_beep_pcm=send_beep_pcm,
        flush_state=flush_state,
    )
    hold_pcm = _decode_hold_sound()
    first_token_tracker = FirstTokenTrackerProcessor(
        first_token_gate, context_aggregator.user().context, user_message_buffer,
        hold_pcm=hold_pcm,
    )

    # Speed control: LLM can emit [speed:X.X] tags to change TTS speed mid-call.
    def _persist_speed(new_speed: float) -> None:
        if is_player_one_target(config.chat.target) and session.gateway_id:
            logger.info("persisting speed %.2f for agent %s", new_speed, session.agent_id)
            asyncio.ensure_future(
                update_voice_config(session, {"ttsSpeed": new_speed})
            )
    speed_processor = SpeedCommandProcessor(
        initial_speed=session.tts_speed or 1.0,
        on_speed_changed=_persist_speed,
    )

    # Hang-up control: the LLM ends the call by emitting a [hangup] tag (the
    # /hangup command). Sits next to the speed processor so the tag is
    # stripped before TTS; the on_hangup wiring happens after task creation.
    hangup_processor = HangupCommandProcessor()

    # Say-filter: only text inside [[e:say]] ... [[/e:say]] is spoken. Placed
    # right before TTS (after the first-token tracker) so the tracker still
    # sees the full reply and never treats a no-say reply as an empty response.
    say_filter = SayFilterProcessor(assistant_activity)
    assistant_audio_activity = AssistantAudioActivityProcessor(assistant_activity)

    pipeline = Pipeline(
        [
            transport.input(),
            # Pipecat services emit ErrorFrame upstream. Keep the handler ahead
            # of every provider so STT, LLM and TTS failures all reach the same
            # structured terminal path.
            upstream_error_handler,
            stt,
            noise_filter,
            transcript_admission,
            phase_processor,
            transcript_flush,
            context_aggregator.user(),
            message_buffer_processor,
            llm,
            speed_processor,
            hangup_processor,
            first_token_tracker,
            say_filter,
            tts,
            # Some provider implementations yield ErrorFrame downstream while
            # others push it upstream. Bracket the services so both directions
            # reach the same terminal handler before a transport closes.
            downstream_error_handler,
            assistant_audio_activity,
            transport.output(),
            context_aggregator.assistant(),
            context_reset,
        ]
    )

    task = PipelineWorker(
        pipeline,
        enable_tracing=False,
        idle_timeout_secs=300,
        # The browser client's RTVI (voice_bot/rtvi.py): the caller's words go
        # out as the admission processor passes them on, and bot text is never
        # queued for the bot's next start of speech.
        rtvi_processor=BrowserRTVIProcessor(
            transcript_source=transcript_admission,
            send_text_at_once=True,
        ),
        rtvi_observer_params=RTVIObserverParams(
            # Raw STT frames are observed at their source before the filters
            # after it run. The first-token tracker's retry re-sends the turn's
            # context, which is not a new caller turn.
            ignored_sources=[stt, noise_filter, first_token_tracker],
            # user-input is new in Pipecat 1.x; the browser reads
            # user-transcription.
            user_input_enabled=False,
        ),
    )

    # Give the error handler a reference to the task so it can cancel on
    # fatal/repeated errors instead of letting the pipeline loop forever.
    upstream_error_handler.set_pipeline_task(task)
    downstream_error_handler.set_pipeline_task(task)

    # Wire the hang-up: notify the browser first (a JSON text frame the client
    # handles as an intentional end, not a connection loss), then cancel the
    # pipeline the same way a client disconnect does.
    async def _do_hangup() -> None:
        report("hangup", message="Assistant ended the call", status="disconnected")
        try:
            await websocket.send_text('{"label": "rtvi-ai", "type": "hangup"}')
            await asyncio.sleep(0.2)
        except Exception:
            pass
        await task.cancel()

    hangup_processor.on_hangup = _do_hangup
    # Terminal failures end the call through the same clean hang-up: the
    # give-up phrase ("the system is no longer responding") and terminal
    # pipeline errors both arm it instead of leaving the call open dead.
    def _arm_llm_failure_hangup() -> None:
        failure = VoiceFailure(
            code="voice_llm_no_response",
            message="The voice model did not return a response, so the call has ended.",
            guidance=(
                "Open this agent's Voice settings, check or reset the voice model, "
                "then start the call again."
            ),
        )
        report(
            "pipeline_error",
            message=failure.message,
            data=failure.client_data(),
            status="error",
        )
        hangup_processor.arm()

    first_token_tracker.request_hangup = _arm_llm_failure_hangup
    async def _close_provider_failure() -> None:
        await _close_terminal_pipeline(websocket, task)

    upstream_error_handler.handle_terminal = _close_provider_failure
    downstream_error_handler.handle_terminal = _close_provider_failure

    # Event handlers registered after task creation so the local TTS greeting
    # can be queued without asking the agent for a response.
    @transport.event_handler("on_client_connected")
    async def _on_client_connected(_transport, client):
        report(
            "peer_connected",
            message="Browser client connected",
            status="connected",
        )
        await _queue_startup_greeting(task, session)

        # Assert this call into the runtime's live-call registry now that the
        # pipeline is actually connected. The runtime force-loads the voice
        # skill while a call is registered, and that registry is in-memory --
        # a runtime restart wipes it, and a quick restart on the same session
        # key can race the previous call's end. control.start is idempotent
        # (re-registers, skips the duplicate call-started entry on reconnect),
        # so re-asserting on every connect keeps voice mode reliably on.
        try:
            await start_voice_session(session, config)
        except PlayerOneControlError as exc:
            logger.warning("voice live-assert failed (non-fatal): %s", exc)

    @transport.event_handler("on_client_disconnected")
    async def _on_client_disconnected(_transport, client):
        report(
            "peer_disconnected",
            message="Client disconnected",
            status="disconnected",
        )
        logger.info("client disconnected, ending pipeline")
        await task.cancel()

    @transport.event_handler("on_connection_error")
    async def _on_connection_error(_transport, error):
        logger.error("transport connection error: %s", error)

    runner = WorkerRunner(
        name=f"voice-session:{session.agent_id}",
        handle_sigint=False,
        handle_sigterm=False,
    )

    try:
        await runner.run(task)
        report(
            "session_finished",
            message="Voice pipeline finished cleanly",
            status="finished",
        )
    except (asyncio.CancelledError, KeyboardInterrupt):
        logger.info("voice session cancelled agent=%s, stopping pipeline", session.agent_id)
        try:
            await asyncio.wait_for(task.cancel(), timeout=2.0)
        except (asyncio.TimeoutError, asyncio.CancelledError, Exception):
            pass


def _realtime_user_turn_strategies() -> UserTurnStrategies:
    """A Fast voice caller's turn, on OpenAI Realtime's server VAD.

    The server hears the caller start and stop and, since Pipecat 1.8, only
    proposes those turn boundaries. These resolve them as Pipecat 0.0.105's
    service did itself: UserStartedSpeakingFrame both ways (the caller tap
    dates the caller's line from it, the browser stops playing the reply), an
    interruption that clears the reply's audio still queued for the browser,
    and UserStoppedSpeakingFrame as soon as the server hears the caller stop.

    The stop must not wait for a transcript, as Pipecat's own stop strategy
    does by default: the realtime service sends its transcriptions upstream
    only, so none reaches the turn processor after it, and every turn would
    end on the processor's 5 s timeout instead. Pipecat's aggregator turns the
    wait off itself in realtime mode; this call runs no aggregator.
    """
    return UserTurnStrategies(
        start=[ExternalUserTurnStartStrategy()],
        stop=[ExternalUserTurnStopStrategy(wait_for_transcript=False)],
    )


async def _run_realtime_session(
    *,
    websocket,
    session: SessionDescriptor,
    config: AppConfig,
    transport: FastAPIWebsocketTransport,
    report,
) -> None:
    """Minimal pipeline: transport.input() -> OpenAI Realtime -> transport.output().

    The Realtime model owns STT, LLM reasoning, and TTS itself, so we strip
    all the intermediate processors. The only added stage is RTVI for the
    browser overlay (transcript / interruption events).
    """
    realtime_provider = (session.stt_provider or "openai").strip().lower()
    logger.info(
        "starting REALTIME voice session agent=%s session_key=%s provider=%s model=%s voice=%s tools=%s",
        session.agent_id,
        session.session_key,
        realtime_provider,
        session.realtime_model if realtime_provider == "xai" else openai_realtime_model(session.realtime_model),
        session.realtime_voice or session.tts_voice_id or ("eve" if realtime_provider == "xai" else "alloy"),
        ",".join(tool.name for tool in session.realtime_tools) or "none",
    )

    # The tools the runtime gave the call, run on it over the tunnel
    # (fast_voice_tools.py). A call given none is built as before.
    voice_tools = FastVoiceTools(session) if session.realtime_tools else None
    realtime_llm = build_realtime_service(session, config, tools=voice_tools.schema if voice_tools else None)
    if voice_tools:
        voice_tools.register(realtime_llm)
    # The agent's mid-call updates reach this call's voice model (call_updates.py),
    # registered once the pipeline runs and released when it ends.
    tell_update = getattr(realtime_llm, "tell_update", None)
    # Realtime normally speaks its own model output, but the connection cue
    # must not spend a model turn. Keep one TTS stage before the Realtime
    # service solely for TTSSpeakFrame startup cues. Realtime output originates
    # after this stage, so ordinary model replies cannot be synthesised twice.
    startup_tts = build_tts_service(session, config)
    async def _send_provider_failure(failure: VoiceFailure) -> None:
        try:
            await websocket.send_text(build_rtvi_error_message(failure))
        except Exception:
            logger.debug("could not send structured realtime failure", exc_info=True)

    upstream_error_handler = ErrorSpeakProcessor(
        report,
        session=session,
        speak_errors=False,
        send_error=_send_provider_failure,
    )
    downstream_error_handler = ErrorSpeakProcessor(
        report,
        session=session,
        speak_errors=False,
        send_error=_send_provider_failure,
    )

    # The chat keeps the call's words: nothing else writes them, since the
    # agent never runs on a fast-voice call (#821).
    async def _send_transcript_line(role: str, text: str, seq: int, at: int) -> None:
        await record_voice_transcript(session, role=role, text=text, seq=seq, at=at)

    transcript = RealtimeTranscriptRecorder(_send_transcript_line)
    records_transcript = is_player_one_target(config.chat.target) and bool(session.gateway_id)
    if voice_tools is not None and records_transcript:
        # The agent reads the caller's lines just before a request: send any still held first.
        voice_tools.before_request = transcript.flush_callers
    transcript_taps = (
        [RealtimeCallerTranscriptTap(transcript)],
        [RealtimeReplyTranscriptTap(transcript)],
    ) if records_transcript else ([], [])
    if records_transcript:
        # The lines go in the conversation's order, not the order their text
        # finished in: a question's transcription can land after its answer.
        follow_realtime_conversation(realtime_llm, transcript)

    # The caller's turn, on the server's VAD (_realtime_user_turn_strategies).
    user_turns = UserTurnProcessor(user_turn_strategies=_realtime_user_turn_strategies())

    # Fast Chat's end_call: the call ends once its goodbye has played, as the
    # chained path's [hangup] does and as the red button does (the browser is
    # told it is an intentional end, the pipeline ends, the transcript closes
    # and the gateway's session is ended after).
    hangup = HangupCommandProcessor() if voice_tools else None
    if hangup is not None:

        async def _end_call() -> None:
            report("hangup", message="Fast Chat ended the call", status="disconnected")
            try:
                await websocket.send_text('{"label": "rtvi-ai", "type": "hangup"}')
                await asyncio.sleep(0.2)
            except Exception:
                pass
            await task.cancel()

        hangup.on_hangup = _end_call
        voice_tools.on_end_call = lambda: hangup.arm(fire_when_quiet=True)

    pipeline = Pipeline(
        [
            transport.input(),
            CameraMessageDrop(),
            # OpenAI Realtime emits ErrorFrame upstream too, so the handler must
            # sit before the service rather than after it.
            upstream_error_handler,
            startup_tts,
            *transcript_taps[0],
            realtime_llm,
            user_turns,
            *transcript_taps[1],
            # After a tool's result, asks the model to speak once nobody is.
            *([ToolReplyTrigger(voice_tools.schema, replies=realtime_llm)] if voice_tools else []),
            *([hangup] if hangup is not None else []),
            downstream_error_handler,
            transport.output(),
        ]
    )

    task = PipelineWorker(
        pipeline,
        enable_tracing=False,
        # A tool may keep a call silent for the whole of its wait.
        idle_timeout_secs=IDLE_TIMEOUT_WITH_TOOLS_SECONDS if voice_tools else 300,
        rtvi_processor=BrowserRTVIProcessor(),
        rtvi_observer_params=RTVIObserverParams(
            user_input_enabled=False,
            # Tool calls are the runtime's; the browser is told nothing new.
            function_call_report_level={"*": RTVIFunctionCallReportLevel.DISABLED},
        ),
    )
    upstream_error_handler.set_pipeline_task(task)
    downstream_error_handler.set_pipeline_task(task)

    # Realtime has no separate TTS stage for a spoken failure phrase. Send the
    # structured terminal frame, then cancel after it has travelled through
    # the output transport.
    async def _close_provider_failure() -> None:
        await _close_terminal_pipeline(websocket, task)

    upstream_error_handler.handle_terminal = _close_provider_failure
    downstream_error_handler.handle_terminal = _close_provider_failure

    @transport.event_handler("on_client_connected")
    async def _on_client_connected(_transport, client):
        report("peer_connected", message="Browser client connected", status="connected")
        await _queue_startup_greeting(task, session)

    @transport.event_handler("on_client_disconnected")
    async def _on_client_disconnected(_transport, client):
        report("peer_disconnected", message="Client disconnected", status="disconnected")
        logger.info("realtime client disconnected, ending pipeline")
        await task.cancel()

    @transport.event_handler("on_connection_error")
    async def _on_connection_error(_transport, error):
        logger.error("realtime transport connection error: %s", error)

    runner = WorkerRunner(handle_sigint=False)
    try:
        if callable(tell_update):
            register_call(session.instance_id, tell_update)
        await runner.run(task)
        logger.info(
            "realtime pipeline returned normally for session %s",
            session.session_key,
        )
    except asyncio.CancelledError:
        logger.info("realtime pipeline cancelled for session %s", session.session_key)
    except Exception as exc:
        logger.error(
            "unexpected error in realtime pipeline for session %s (type=%s)",
            session.session_key,
            type(exc).__name__,
        )
        raise
    finally:
        if callable(tell_update):
            unregister_call(session.instance_id, tell_update)
        await transcript.close()


def _consume_gateway_end_task(task: asyncio.Task) -> None:
    try:
        task.result()
    except asyncio.CancelledError:
        pass
    except Exception:
        logger.exception("background Player One voice-session cleanup failed")


async def _end_gateway_session_safely(session: SessionDescriptor) -> None:
    for attempt in range(2):
        control_task = asyncio.create_task(end_voice_session(session))
        try:
            await asyncio.wait_for(asyncio.shield(control_task), timeout=2.0)
            return
        except asyncio.TimeoutError:
            control_task.cancel()
            control_task.add_done_callback(_consume_gateway_end_task)
            if attempt == 0:
                await asyncio.sleep(0.15)
                continue
            logger.warning(
                "timed out ending Player One voice session agent=%s session_key=%s",
                session.agent_id,
                session.session_key,
            )
        except PlayerOneControlError as exc:
            if exc.status_code == 404:
                logger.debug(
                    "Player One voice session already absent agent=%s session_key=%s",
                    session.agent_id,
                    session.session_key,
                )
                return
            if attempt == 0:
                await asyncio.sleep(0.15)
                continue
            logger.error(
                "failed to end Player One voice session agent=%s session_key=%s status=%s",
                session.agent_id,
                session.session_key,
                exc.status_code,
            )
        except asyncio.CancelledError:
            # /end or a replacement socket can cancel the handler while its
            # control request is in flight. Shield that request and consume
            # its outcome in the background rather than dropping the marker.
            control_task.add_done_callback(_consume_gateway_end_task)
            logger.info("gateway voice-session cleanup continuing in background")
            return
        except Exception as exc:
            if attempt == 0:
                await asyncio.sleep(0.15)
                continue
            logger.error(
                "unexpected failure ending Player One voice session agent=%s "
                "session_key=%s type=%s",
                session.agent_id,
                session.session_key,
                type(exc).__name__,
            )


async def run_voice_session(
    *,
    websocket,
    session: SessionDescriptor,
    config: AppConfig,
    reporter: Callable[..., None] | None = None,
    should_end_gateway_session: Callable[[], bool] | None = None,
) -> None:
    """Run either voice pipeline and apply one shared terminal cleanup path."""

    try:
        # /start runs the same check so most failures return as HTTP 422 before
        # a socket is opened. Keep this defence here for direct/internal calls
        # and for configuration that changes between preparation and connect.
        validate_voice_session_configuration(session, config)
        await _run_voice_session_pipeline(
            websocket=websocket,
            session=session,
            config=config,
            reporter=reporter,
        )
    finally:
        def _read_end_gateway_policy() -> bool:
            if should_end_gateway_session is None:
                return True
            try:
                return should_end_gateway_session()
            except Exception:
                logger.exception("failed to read gateway session cleanup policy")
                return True

        end_gateway = _read_end_gateway_policy()
        if (
            is_player_one_target(config.chat.target)
            and end_gateway
            and should_end_gateway_session is not None
        ):
            # A dropped browser socket reaches this finally block before the UI
            # can mark its old local attempt as reconnect-only via /end. Keep
            # the runtime call for the UI's full 10-second reconnect window,
            # plus a small scheduling margin, then sample the mutable policy
            # again. Explicit /end still closes the runtime immediately and
            # cancels this local wrapper.
            await asyncio.sleep(12.0)
            end_gateway = _read_end_gateway_policy()

        if is_player_one_target(config.chat.target) and end_gateway:
            await _end_gateway_session_safely(session)
        elif is_player_one_target(config.chat.target):
            logger.info(
                "preserving Player One voice session for local cleanup session_key=%s",
                session.session_key,
            )

        if reporter:
            try:
                reporter(
                    "session_closed",
                    message="Voice pipeline closed",
                    data={"gatewaySessionEnded": end_gateway},
                    status="closed",
                )
            except Exception:
                logger.exception("failed to report voice pipeline closure")
