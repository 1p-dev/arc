from __future__ import annotations

import asyncio
import json
import logging
from typing import Any
from uuid import uuid4

import httpx

from voice_bot.tunnel.registry import TunnelRegistry

logger = logging.getLogger(__name__)


class TunnelStream(httpx.AsyncByteStream):
    """Async byte stream backed by tunnel stream_chunk messages.

    Yields raw bytes (SSE lines) from the tunnel queue until a
    stream_end sentinel (None) is received.
    """

    def __init__(self, queue: asyncio.Queue[bytes | None], correlation_id: str, cleanup) -> None:
        self._queue = queue
        self._correlation_id = correlation_id
        self._cleanup = cleanup

    async def __aiter__(self):
        try:
            while True:
                chunk = await self._queue.get()
                if chunk is None:
                    break
                yield chunk
        finally:
            self._cleanup(self._correlation_id)

    async def aclose(self) -> None:
        self._cleanup(self._correlation_id)


class TunnelTransport(httpx.AsyncBaseTransport):
    """Routes HTTP requests through a WebSocket tunnel to a specific gateway.

    Designed to be injected into an httpx.AsyncClient so that the OpenAI
    SDK's HTTP calls are transparently proxied through the tunnel.
    """

    def __init__(self, gateway_id: str, registry: TunnelRegistry) -> None:
        self._gateway_id = gateway_id
        self._registry = registry

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        # A call in progress: it follows its runtime across a restart under its
        # other id (TunnelRegistry.get_for_call).
        tunnel = self._registry.get_for_call(self._gateway_id)
        if tunnel is None:
            raise httpx.ConnectError(f"no tunnel for gateway {self._gateway_id}")

        # Serialise the request for the tunnel protocol.
        headers = dict(request.headers)
        body_bytes = await request.aread()
        try:
            body: Any = json.loads(body_bytes) if body_bytes else {}
        except json.JSONDecodeError:
            body = body_bytes.decode("utf-8", errors="replace")

        is_streaming = body.get("stream", False) if isinstance(body, dict) else False

        method = "llm.completions"
        path = str(request.url.raw_path, "utf-8") if isinstance(request.url.raw_path, bytes) else str(request.url.raw_path)
        if "voice-session" in path:
            method = "control." + path.rsplit("/", 1)[-1]

        if is_streaming:
            correlation_id, queue = await tunnel.request_stream(
                method, headers=headers, body=body,
            )
            stream = TunnelStream(queue, correlation_id, tunnel.unregister_stream)
            return httpx.Response(
                status_code=200,
                headers={"content-type": "text/event-stream"},
                stream=stream,
            )
        else:
            result = await tunnel.request(method, headers=headers, body=body)
            status = result.get("status", 200)
            resp_body = result.get("body", "")
            if isinstance(resp_body, dict):
                resp_body = json.dumps(resp_body)
            return httpx.Response(
                status_code=status,
                headers={"content-type": "application/json"},
                content=resp_body.encode("utf-8") if isinstance(resp_body, str) else resp_body,
            )
