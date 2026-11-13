"""One gateway's end of the voice tunnel, and the one owner of its streams.

How a streaming model request works. request_stream sends a `request` and
registers a queue under its correlation id; dispatch puts each `stream_chunk`
on that queue, and the reader (transport.TunnelStream) yields them. The stream
is then in one of four states, and only this module moves it between them:

- open: registered in _streams, so its chunks are queued.
- ended: the runtime sent `stream_end`. The entry goes and the reader gets the
  end sentinel.
- dropped: the tunnel went away (fail_all). Every entry goes and every reader
  gets the end sentinel. The runtime aborts what it had in flight when its
  socket closes, so nothing is sent.
- abandoned: the reader left before the end: its task was cancelled, the
  response was closed or the generator was finalised. A caller's barge-in
  ends a model call this way. release_stream takes the entry out and sends
  the runtime one `{"type": "cancel", "id": <correlation id>}`; the runtime
  aborts its local request, and its endpoint's disconnect handler aborts the
  run behind it.

The reader calls release_stream however it leaves, and only an open stream is
abandoned, so a cancel goes at most once per request and never for a stream
that ended or was dropped. Chunks and a `stream_end` arriving after the cancel
find no entry and are dropped.

The abandoning task is usually being cancelled, and a `finally` under
CancelledError cannot safely await, so the cancel goes from a task of its own,
held in _cancel_sends until it finishes. A failed send is logged and never
raised into the pipeline: the send fails only when the socket is going, and
the runtime aborts everything in flight when it goes.

An old runtime ignores the `cancel` type, so its run carries on as before.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any
from uuid import uuid4

from starlette.websockets import WebSocket

from voice_bot.auth import log_safe

logger = logging.getLogger(__name__)

REQUEST_TIMEOUT = 30.0


class TunnelConnection:
    """Wraps a single gateway's WebSocket tunnel.

    Provides correlation-based request/response dispatch and streaming
    support for SSE (LLM completions) via per-request asyncio.Queue.
    """

    def __init__(
        self,
        gateway_id: str,
        websocket: WebSocket,
        *,
        credential: str,
    ) -> None:
        self.gateway_id = gateway_id
        self.websocket = websocket
        # The key this gateway proved its id with when it connected, which
        # also signs its call starts (voice_bot/auth.py).
        self.credential = credential
        self.connected_at = time.monotonic()
        self.last_pong = time.monotonic()
        self._pending: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._streams: dict[str, asyncio.Queue[bytes | None]] = {}
        # Cancels being sent, held so a send is not collected before it runs.
        self._cancel_sends: set[asyncio.Task[None]] = set()
        self._lock = asyncio.Lock()

    # ------------------------------------------------------------------
    # Sending requests to the runtime
    # ------------------------------------------------------------------

    async def send_request(
        self,
        correlation_id: str,
        *,
        method: str,
        headers: dict[str, str] | None = None,
        body: Any = None,
    ) -> None:
        msg = {
            "type": "request",
            "id": correlation_id,
            "method": method,
            "headers": headers or {},
            "body": body,
        }
        await self.websocket.send_text(json.dumps(msg))

    async def request(
        self,
        method: str,
        *,
        headers: dict[str, str] | None = None,
        body: Any = None,
        timeout: float = REQUEST_TIMEOUT,
    ) -> dict[str, Any]:
        """Send a request and wait for the complete response."""
        correlation_id = str(uuid4())
        future: asyncio.Future[dict[str, Any]] = asyncio.get_event_loop().create_future()
        self._pending[correlation_id] = future
        try:
            await self.send_request(correlation_id, method=method, headers=headers, body=body)
            return await asyncio.wait_for(future, timeout=timeout)
        except asyncio.TimeoutError:
            raise TimeoutError(f"tunnel request {method} timed out after {timeout}s") from None
        finally:
            self._pending.pop(correlation_id, None)

    async def request_stream(
        self,
        method: str,
        *,
        headers: dict[str, str] | None = None,
        body: Any = None,
    ) -> tuple[str, asyncio.Queue[bytes | None]]:
        """Send a request and return (correlation_id, queue) for streaming."""
        correlation_id = str(uuid4())
        queue: asyncio.Queue[bytes | None] = asyncio.Queue()
        self._streams[correlation_id] = queue
        try:
            await self.send_request(correlation_id, method=method, headers=headers, body=body)
        except BaseException:
            # Cancelled mid-send, the request may have reached the runtime;
            # a cancel for an id it never saw is ignored there.
            self.release_stream(correlation_id)
            raise
        return correlation_id, queue

    def release_stream(self, correlation_id: str) -> None:
        """The reader is done with this stream, at its end or before it.

        Before its end means it was abandoned, and the runtime is told to stop
        (see the module docstring). Safe to call more than once.
        """
        if self._streams.pop(correlation_id, None) is None:
            # Ended, dropped, or already released.
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            logger.warning(
                "tunnel %s: stream %s abandoned outside the event loop; no cancel sent",
                log_safe(self.gateway_id),
                log_safe(correlation_id),
            )
            return
        task = loop.create_task(self._send_cancel(correlation_id))
        self._cancel_sends.add(task)
        task.add_done_callback(self._cancel_sends.discard)

    async def _send_cancel(self, correlation_id: str) -> None:
        try:
            await self.websocket.send_text(json.dumps({"type": "cancel", "id": correlation_id}))
        except Exception:
            logger.warning(
                "tunnel %s: cancel for stream %s not sent",
                log_safe(self.gateway_id),
                log_safe(correlation_id),
                exc_info=True,
            )

    # ------------------------------------------------------------------
    # Receiving messages from the runtime
    # ------------------------------------------------------------------

    async def dispatch(self, raw: str) -> None:
        """Dispatch an incoming message from the gateway."""
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            logger.warning("tunnel %s: invalid JSON", log_safe(self.gateway_id))
            return

        msg_type = msg.get("type")
        correlation_id = msg.get("id")

        if msg_type == "pong":
            self.last_pong = time.monotonic()
            return

        if msg_type == "response" and correlation_id:
            future = self._pending.pop(correlation_id, None)
            if future and not future.done():
                future.set_result(msg)
            return

        if msg_type == "stream_chunk" and correlation_id:
            queue = self._streams.get(correlation_id)
            if queue:
                data = msg.get("data", "")
                await queue.put(data.encode("utf-8") if isinstance(data, str) else data)
            return

        if msg_type == "stream_end" and correlation_id:
            queue = self._streams.pop(correlation_id, None)
            if queue:
                await queue.put(None)  # sentinel
            return

        # Handle incoming requests from the runtime (e.g. health.ping).
        if msg_type == "request" and correlation_id:
            method = msg.get("method", "")
            if method == "health.ping":
                await self.websocket.send_text(json.dumps({
                    "type": "response",
                    "id": correlation_id,
                    "status": 200,
                    "body": json.dumps({"ok": True}),
                }))
                return

        logger.debug("tunnel %s: unhandled message type=%s", log_safe(self.gateway_id), log_safe(msg_type))

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    def fail_all(self, reason: str) -> None:
        """Reject all in-flight requests (tunnel dropped)."""
        error = ConnectionError(reason)
        for future in self._pending.values():
            if not future.done():
                future.set_exception(error)
        self._pending.clear()
        for queue in self._streams.values():
            queue.put_nowait(None)
        self._streams.clear()

    def status_dict(self) -> dict[str, Any]:
        return {
            "connected": True,
            "connectedAt": self.connected_at,
            "lastPong": self.last_pong,
            "pendingRequests": len(self._pending),
            "activeStreams": len(self._streams),
        }
