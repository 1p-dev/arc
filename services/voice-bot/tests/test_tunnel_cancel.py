"""A model reply the caller interrupts is cancelled on the runtime too.

On mai on 2026-11-13 the caller paused for 0.3 s and carried on. The voice-bot
cancelled its own model call, but nothing told the runtime: the run went on
for 77 s, the caller's next turn waited 75 s behind it in the session lane,
and the unheard reply added 8 assistant messages and 11 tool results to the
chat. These pin the rule the connection owns (tunnel/connection.py): a
streaming request abandoned before its stream_end for an interruption sends
one `cancel`, and one that ended, was dropped, or was abandoned for any other
reason (the call ending) sends none, so its run finishes (operator,
2026-11-13).
"""

import asyncio
import json
import unittest
import unittest.mock

import httpx

from pipecat.services.openai.base_llm import OpenAILLMSettings
from pipecat.services.openai.llm import OpenAILLMService

from voice_bot.chat.player_one import TunnelLLMService
from voice_bot.tunnel.connection import TunnelConnection
from voice_bot.tunnel.registry import TunnelRegistry
from voice_bot.tunnel.transport import TunnelTransport

GATEWAY_ID = "gw-cancel-test"
URL = f"http://tunnel.{GATEWAY_ID}/v1/chat/completions"


class FakeSocket:
    def __init__(self, *, fail_cancel: bool = False, hold_requests: bool = False):
        self.sent = []
        self.fail_cancel = fail_cancel
        self.hold_requests = hold_requests

    async def send_text(self, message):
        msg = json.loads(message)
        if msg.get("type") == "cancel" and self.fail_cancel:
            raise RuntimeError("socket is closing")
        self.sent.append(msg)
        if msg.get("type") == "request" and self.hold_requests:
            await asyncio.Event().wait()

    def cancels(self):
        return [msg for msg in self.sent if msg.get("type") == "cancel"]


def make_tunnel(*, interrupted=lambda: True, **socket_options):
    """A tunnel whose transport reads `interrupted` as the LLM service's mark (an interruption by default)."""
    socket = FakeSocket(**socket_options)
    conn = TunnelConnection(GATEWAY_ID, socket, credential="test-credential")  # secret-scan-ok: test fixture
    registry = TunnelRegistry()
    registry.register(GATEWAY_ID, conn)
    return socket, conn, TunnelTransport(GATEWAY_ID, registry, interrupted=interrupted)


async def settle():
    for _ in range(10):
        await asyncio.sleep(0)


async def open_reply(socket, transport):
    """Start a streaming model request and read it in a task, as the LLM service does."""
    response = await transport.handle_async_request(httpx.Request("POST", URL, json={"stream": True}))
    request_id = socket.sent[0]["id"]
    received = []

    async def read():
        async for chunk in response.aiter_raw():
            received.append(chunk)

    return response, request_id, received, asyncio.create_task(read())


def chunk(request_id, data):
    return json.dumps({"type": "stream_chunk", "id": request_id, "data": data})


def stream_end(request_id):
    return json.dumps({"type": "stream_end", "id": request_id})


class AbandonedReplyCancelTests(unittest.IsolatedAsyncioTestCase):
    async def test_a_reply_interrupted_mid_stream_sends_the_runtime_one_cancel(self):
        socket, conn, transport = make_tunnel()
        response, request_id, received, reading = await open_reply(socket, transport)
        await conn.dispatch(chunk(request_id, "data: {}\n\n"))
        await settle()
        self.assertEqual(received, [b"data: {}\n\n"])

        # The caller barges in: the reading task is cancelled, then the
        # service closes the response as well.
        reading.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await reading
        await response.aclose()
        await settle()

        self.assertEqual(socket.cancels(), [{"type": "cancel", "id": request_id}])
        self.assertEqual(conn._cancel_sends, set())
        self.assertEqual(conn.status_dict()["activeStreams"], 0)

    async def test_a_reply_abandoned_without_an_interruption_sends_no_cancel(self):
        # The call ended mid-reply: Pipecat cancels the LLM service's task the
        # same way, but the service marks no interruption, so the run finishes.
        socket, conn, transport = make_tunnel(interrupted=lambda: False)
        response, request_id, _received, reading = await open_reply(socket, transport)
        await settle()
        reading.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await reading
        await response.aclose()
        await settle()

        self.assertEqual(socket.cancels(), [])
        self.assertEqual(conn.status_dict()["activeStreams"], 0)

    async def test_the_llm_service_marks_an_interruption_only_while_pipecat_cancels_the_reply(self):
        service = TunnelLLMService(
            gateway_id=GATEWAY_ID,
            api_key="tunnel",
            base_url=f"http://tunnel.{GATEWAY_ID}/v1",
            settings=OpenAILLMSettings(model="agent:main"),
        )
        seen = []

        async def pipecat_cancels_the_reply(_self):
            seen.append(service._is_interrupting())

        self.assertFalse(service._is_interrupting())
        with unittest.mock.patch.object(OpenAILLMService, "_start_interruption", pipecat_cancels_the_reply):
            await service._start_interruption()
        self.assertEqual(seen, [True])
        self.assertFalse(service._is_interrupting())

    async def test_a_reply_that_ended_sends_no_cancel(self):
        socket, conn, transport = make_tunnel()
        response, request_id, received, reading = await open_reply(socket, transport)
        await conn.dispatch(chunk(request_id, "data: [DONE]\n\n"))
        await conn.dispatch(stream_end(request_id))
        await asyncio.wait_for(reading, 2)
        await response.aclose()
        await settle()

        self.assertEqual(received, [b"data: [DONE]\n\n"])
        self.assertEqual(socket.cancels(), [])

    async def test_a_reply_the_tunnel_dropped_sends_no_cancel(self):
        socket, conn, transport = make_tunnel()
        response, request_id, received, reading = await open_reply(socket, transport)
        await settle()
        conn.fail_all("tunnel disconnected")
        await asyncio.wait_for(reading, 2)
        await response.aclose()
        await settle()

        self.assertEqual(socket.cancels(), [])

    async def test_releasing_a_stream_twice_sends_one_cancel(self):
        socket, conn, _ = make_tunnel()
        request_id, _queue = await conn.request_stream("llm.completions", body={"stream": True})
        conn.release_stream(request_id, interrupted=True)
        conn.release_stream(request_id, interrupted=True)
        await settle()

        self.assertEqual(socket.cancels(), [{"type": "cancel", "id": request_id}])

    async def test_chunks_after_the_cancel_are_dropped(self):
        socket, conn, _ = make_tunnel()
        request_id, queue = await conn.request_stream("llm.completions", body={"stream": True})
        conn.release_stream(request_id, interrupted=True)
        await conn.dispatch(chunk(request_id, "data: late\n\n"))
        await conn.dispatch(stream_end(request_id))
        await settle()

        self.assertTrue(queue.empty())
        self.assertEqual(len(socket.cancels()), 1)

    async def test_a_request_cancelled_while_it_is_being_sent_is_cancelled_on_the_runtime(self):
        socket, conn, transport = make_tunnel(hold_requests=True)
        sending = asyncio.create_task(
            transport.handle_async_request(httpx.Request("POST", URL, json={"stream": True}))
        )
        await settle()
        request_id = socket.sent[0]["id"]
        sending.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await sending
        await settle()

        self.assertEqual(socket.cancels(), [{"type": "cancel", "id": request_id}])
        self.assertEqual(conn.status_dict()["activeStreams"], 0)

    async def test_a_cancel_that_cannot_be_sent_is_logged_and_never_raised(self):
        socket, conn, transport = make_tunnel(fail_cancel=True)
        response, request_id, _received, reading = await open_reply(socket, transport)
        await settle()

        with self.assertLogs("voice_bot.tunnel.connection", level="WARNING") as logs:
            reading.cancel()
            # Only the cancellation the pipeline asked for comes back.
            with self.assertRaises(asyncio.CancelledError):
                await reading
            await response.aclose()
            await settle()

        self.assertTrue(any("cancel for stream" in line for line in logs.output))
        self.assertEqual(conn._cancel_sends, set())


if __name__ == "__main__":
    unittest.main()
