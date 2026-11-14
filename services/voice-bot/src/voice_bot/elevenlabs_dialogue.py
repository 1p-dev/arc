"""ElevenLabs replies over the Text to Dialogue socket, for Eleven v3, v4 and v4 Turbo.

ElevenLabs serves those models only on its Text to Dialogue websocket, never
on the Text to Speech one GuardedElevenLabsTTSService opens. The multi-context
dialogue socket (``/v1/text-to-dialogue/multi-stream-input``) works the same
way: one context per reply, ``flush``, ``close_context``, ``keep_alive``, at
most five contexts at once. So this service is that one with the socket's own
messages, and keeps its context guard (flush on interruption, deferred close,
the live-context cap).

What differs, from ElevenLabs' API reference for the socket:

- a context opens with a ``voices`` registration, once: naming a context the
  connection already has, or sending to one that is closing, is a protocol
  error that closes the whole connection, so each context's state is tracked
  here;
- text goes as ``inputs``, each naming its voice; inputs are joined verbatim,
  so each sentence is sent with a trailing space;
- the server buffers about 40 characters and 8 words before it speaks, and the
  reply's end flushes the rest (pipecat flushes at the end of each turn);
- messages are snake_case (``context_id``, ``is_final``, ``char_start_times_ms``)
  and are translated to the Text to Speech socket's shape for the shared
  receive loop;
- the connection closes after 20 seconds without a message, and a keepalive
  must name a registered context, so one context is opened for that alone;
- voice settings: ``stability`` only (speed and the others are not read, so a
  speed tag mid-reply changes nothing here).

Eleven v4 Turbo takes one voice per connection; a call speaks one voice, and a
voice change reconnects (``voice`` is a URL field of the settings).
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncGenerator
from typing import Any
from urllib.parse import urlencode

from pipecat.frames.frames import ErrorFrame, Frame, TTSStartedFrame, TTSStoppedFrame
from pipecat.services.elevenlabs.tts import ElevenLabsTTSService, ElevenLabsTTSSettings
from pipecat.services.settings import TTSSettings
from websockets.asyncio.client import connect as websocket_connect
from websockets.protocol import State

from voice_bot.providers import GuardedElevenLabsTTSService

logger = logging.getLogger(__name__)

# The context that only keeps the connection open between replies.
KEEPALIVE_CONTEXT_ID = "player-one-keepalive"
_KEEPALIVE_SECS = 10.0


def dialogue_socket_url(base_url: str, model: str, output_format: str) -> str:
    """The multi-context Text to Dialogue socket for ``model``, with word alignment."""
    query = urlencode({"model_id": model, "output_format": output_format, "sync_alignment": "true"})
    return f"{base_url.rstrip('/')}/v1/text-to-dialogue/multi-stream-input?{query}"


def _alignment(raw: dict[str, Any]) -> dict[str, Any]:
    """Text to Dialogue's snake_case alignment, keyed as the Text to Speech socket's."""
    return {
        "chars": raw.get("chars") or [],
        "charStartTimesMs": raw.get("char_start_times_ms") or [],
        "charDurationsMs": raw.get("char_durations_ms") or [],
    }


class GuardedElevenLabsDialogueTTSService(GuardedElevenLabsTTSService):
    """GuardedElevenLabsTTSService on ElevenLabs' Text to Dialogue socket."""

    def __init__(self, **kwargs):
        # Consecutive inputs are joined verbatim: without the trailing space one
        # sentence's last word runs into the next one's first.
        super().__init__(append_trailing_space=True, **kwargs)
        # Each context this connection opened: True while open, False once its
        # close was sent and until ElevenLabs' is_final for it.
        self._dialogue_contexts: dict[str, bool] = {}

    def _set_voice_settings(self):
        stability = getattr(self._settings, "stability", None)
        return {"stability": stability} if isinstance(stability, (int, float)) else None

    async def _update_settings(self, delta: TTSSettings) -> dict[str, Any]:
        """Apply a settings delta, closing the reply's context only when what it sends changed.

        pipecat's ElevenLabsTTSService closes every audio context on any voice
        setting, speed included, so the next context opens with it. Text to
        Dialogue reads no speed, and a closed context takes no more text, so a
        speed tag mid-reply (bot.py's SpeedCommandProcessor) would cut the rest
        of the reply for nothing.
        """
        before = self._voice_settings
        changed = await super(ElevenLabsTTSService, self)._update_settings(delta)
        if not changed:
            return changed
        self._voice_settings = self._set_voice_settings()
        if changed.keys() & ElevenLabsTTSSettings.URL_FIELDS:
            await self._disconnect()
            await self._connect()
        elif self._voice_settings != before:
            for context_id in self.get_audio_contexts():
                await self._close_context(context_id)
        else:
            logger.info("ElevenLabs Text to Dialogue does not read %s; not sent", ", ".join(sorted(changed)))
        return changed

    # -- Connection ------------------------------------------------------------

    async def _connect_websocket(self):
        try:
            if self._websocket and self._websocket.state is State.OPEN:
                return
            self._dialogue_contexts.clear()
            url = dialogue_socket_url(self._url, str(self._settings.model), self._output_format)
            logger.info("ElevenLabs Text to Dialogue: connecting, model=%s", self._settings.model)
            self._websocket = await websocket_connect(
                url, max_size=16 * 1024 * 1024, additional_headers={"xi-api-key": self._api_key}
            )
            await self._open_context(KEEPALIVE_CONTEXT_ID)
            await self._call_event_handler("on_connected")
        except Exception as e:  # noqa: BLE001 - as pipecat's parent: any failure is reported, not raised
            self._websocket = None
            await self.push_error(error_msg=f"Unknown error occurred: {e}", exception=e)
            await self._call_event_handler("on_connection_error", f"{e}")

    async def _keepalive_task_handler(self):
        """Keep the connection open between replies, through reconnects."""
        while True:
            await asyncio.sleep(_KEEPALIVE_SECS)
            try:
                if (
                    self._websocket
                    and self._websocket.state is State.OPEN
                    and self._dialogue_contexts.get(KEEPALIVE_CONTEXT_ID) is True
                ):
                    await self._websocket.send(json.dumps({"context_id": KEEPALIVE_CONTEXT_ID, "keep_alive": True}))
            except Exception:
                # The receive task reconnects; the next round keeps the new connection open.
                logger.debug("Text to Dialogue keepalive failed", exc_info=True)

    # -- Contexts --------------------------------------------------------------

    async def _open_context(self, context_id: str) -> None:
        msg: dict[str, Any] = {"context_id": context_id, "voices": [self._settings.voice]}
        if self._voice_settings and context_id != KEEPALIVE_CONTEXT_ID:
            msg["voice_settings"] = self._voice_settings
        await self._get_websocket().send(json.dumps(msg))
        self._dialogue_contexts[context_id] = True

    async def _send_text(self, text: str, context_id: str):
        if not self._websocket or not context_id:
            return
        state = self._dialogue_contexts.get(context_id)
        if state is False:
            logger.warning("Text to Dialogue context %s is closing; %d chars for it are not spoken", context_id, len(text))
            return
        new_turn = state is None
        if new_turn:
            await self._open_context(context_id)
        await self._websocket.send(
            json.dumps(
                {
                    "context_id": context_id,
                    "inputs": [{"text": text, "voice_id": self._settings.voice, "new_turn": new_turn}],
                }
            )
        )

    async def flush_audio(self, context_id: str | None = None):
        flush_id = context_id or self.get_active_audio_context_id()
        if not flush_id or not self._websocket or self._dialogue_contexts.get(flush_id) is not True:
            return
        await self._websocket.send(json.dumps({"context_id": flush_id, "flush": True}))

    async def _close_context(self, context_id: str):
        # Closing a context the server does not hold open is a protocol error.
        if self._dialogue_contexts.get(context_id) is not True:
            return
        self._dialogue_contexts[context_id] = False
        await super()._close_context(context_id)

    def _stream_tts(self, text: str, context_id: str) -> AsyncGenerator[Frame, None]:
        return self._stream_dialogue(text, context_id)

    async def _stream_dialogue(self, text: str, context_id: str) -> AsyncGenerator[Frame, None]:
        """pipecat's ElevenLabsTTSService.run_tts, opening the context with its first input."""
        try:
            if not self._websocket or self._websocket.state is State.CLOSED:
                await self._connect()
            try:
                if not self.audio_context_available(context_id):
                    await self.create_audio_context(context_id)
                    await self.start_ttfb_metrics()
                    yield TTSStartedFrame(context_id=context_id)
                    self._cumulative_time = 0
                    self._partial_word = ""
                    self._partial_word_start_time = 0.0
                await self._send_text(text, context_id)
                await self.start_tts_usage_metrics(text)
            except Exception as e:  # noqa: BLE001 - as pipecat's parent: the reply ends with an error frame
                yield TTSStoppedFrame(context_id=context_id)
                yield ErrorFrame(error=f"Unknown error occurred: {e}")
                return
            yield None
        except Exception as e:  # noqa: BLE001 - as pipecat's parent: the reply ends with an error frame
            yield ErrorFrame(error=f"Unknown error occurred: {e}")

    # -- Receiving -------------------------------------------------------------

    def _normalise_message(self, msg: dict) -> dict | None:
        """A Text to Dialogue message in the Text to Speech socket's shape, or None to skip it."""
        if msg.get("error"):
            # ElevenLabs closes the connection after an error; the receive task reconnects.
            logger.error(
                "11labs Text to Dialogue error: %s (code=%s param=%s)",
                msg.get("error"),
                msg.get("code"),
                msg.get("param"),
            )
            return None
        context_id = msg.get("context_id")
        if not context_id or context_id == KEEPALIVE_CONTEXT_ID:
            return None
        if msg.get("is_final") is True:
            self._dialogue_contexts.pop(context_id, None)
            return {"contextId": context_id, "isFinal": True}
        out: dict[str, Any] = {"contextId": context_id}
        if msg.get("audio"):
            out["audio"] = msg["audio"]
        if isinstance(msg.get("alignment"), dict):
            out["alignment"] = _alignment(msg["alignment"])
        # is_final_audio_for_turn comes several times within a reply: nothing to play.
        return out if len(out) > 1 else None
