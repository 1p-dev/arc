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

Pipecat 1.x has an ElevenLabsDialogueTTSService of its own; this one stays
because it shares the guard above with the Text to Speech service.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from typing import Any, ClassVar
from urllib.parse import urlencode

from pipecat.services.elevenlabs.tts import ElevenLabsTTSSettings
from websockets.protocol import State

from voice_bot.providers import GuardedElevenLabsTTSService

logger = logging.getLogger(__name__)

# The context that only keeps the connection open between replies.
KEEPALIVE_CONTEXT_ID = "player-one-keepalive"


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


@dataclass
class DialogueSettings(ElevenLabsTTSSettings):
    """The Text to Speech service's settings, as Text to Dialogue reads them.

    A change to a voice setting closes the reply's context so the next one
    opens with it. Text to Dialogue reads stability alone, and a closed context
    takes no more text, so a speed tag mid-reply (bot.py's
    SpeedCommandProcessor) would otherwise cut the rest of the reply for
    nothing; Pipecat logs a speed change here as a setting it does not apply.
    """

    VOICE_SETTINGS_FIELDS: ClassVar[frozenset[str]] = frozenset({"stability"})


class GuardedElevenLabsDialogueTTSService(GuardedElevenLabsTTSService):
    """GuardedElevenLabsTTSService on ElevenLabs' Text to Dialogue socket."""

    Settings = DialogueSettings

    def __init__(self, **kwargs):
        # Consecutive inputs are joined verbatim: without the trailing space one
        # sentence's last word runs into the next one's first.
        super().__init__(append_trailing_space=True, **kwargs)
        # Each context this connection opened: True while open, False once its
        # close was sent and until ElevenLabs' is_final for it.
        self._dialogue_contexts: dict[str, bool] = {}
        # Contexts whose first input, which starts a new turn, is still to come.
        self._new_turn_pending: set[str] = set()

    def _set_voice_settings(self):
        stability = getattr(self._settings, "stability", None)
        return {"stability": stability} if isinstance(stability, (int, float)) else None

    # -- Connection ------------------------------------------------------------

    def _build_websocket_url(self) -> str:
        # Pipecat builds the URL right before it connects.
        logger.info("ElevenLabs Text to Dialogue: connecting, model=%s", self._settings.model)
        return dialogue_socket_url(self._url, str(self._settings.model), self._output_format)

    async def _on_websocket_connected(self):
        # A connection opened in place, to send the text at hand, skips the
        # disconnect that clears this.
        self._clear_connection_state()
        await self._open_context(KEEPALIVE_CONTEXT_ID)

    def _clear_connection_state(self):
        super()._clear_connection_state()
        self._dialogue_contexts.clear()
        self._new_turn_pending.clear()

    async def _send_keepalive(self):
        """Keep the connection open between replies; Pipecat sends this every ten seconds."""
        if (
            self._websocket
            and self._websocket.state is State.OPEN
            and self._dialogue_contexts.get(KEEPALIVE_CONTEXT_ID) is True
        ):
            await self._websocket.send(json.dumps({"context_id": KEEPALIVE_CONTEXT_ID, "keep_alive": True}))

    # -- Contexts --------------------------------------------------------------

    async def _open_context(self, context_id: str) -> None:
        msg: dict[str, Any] = {"context_id": context_id, "voices": [self._settings.voice]}
        if self._voice_settings and context_id != KEEPALIVE_CONTEXT_ID:
            msg["voice_settings"] = self._voice_settings
        await self._get_websocket().send(json.dumps(msg))
        self._dialogue_contexts[context_id] = True
        if context_id != KEEPALIVE_CONTEXT_ID:
            self._new_turn_pending.add(context_id)

    async def _send_context_init(self, context_id: str):
        """Register the reply's context, once; Pipecat calls this when the reply's audio starts."""
        if context_id not in self._dialogue_contexts:
            await self._open_context(context_id)

    async def _send_text(self, text: str, context_id: str):
        if not self._websocket or not context_id:
            return
        state = self._dialogue_contexts.get(context_id)
        if state is False:
            logger.warning("Text to Dialogue context %s is closing; %d chars for it are not spoken", context_id, len(text))
            return
        if state is None:
            await self._open_context(context_id)
        new_turn = context_id in self._new_turn_pending
        self._new_turn_pending.discard(context_id)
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
        self._new_turn_pending.discard(context_id)
        await super()._close_context(context_id)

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
            self._new_turn_pending.discard(context_id)
            return {"contextId": context_id, "isFinal": True}
        out: dict[str, Any] = {"contextId": context_id}
        if msg.get("audio"):
            out["audio"] = msg["audio"]
        if isinstance(msg.get("alignment"), dict):
            out["alignment"] = _alignment(msg["alignment"])
        # is_final_audio_for_turn comes several times within a reply: nothing to play.
        return out if len(out) > 1 else None
