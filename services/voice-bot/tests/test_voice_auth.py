"""Who may act for a gateway on the shared voice-bot (voice_bot/auth.py).

Each check has a test that fails without it, and what the runtime and the web
UI send today has a test that it is accepted: the runtime's tunnel handshake,
its signed start, and the end every web UI version sends. What runtimes before
the signed handshake sent (the runtime token on the tunnel, the shared-secret
start) is refused.
"""

import asyncio
import hashlib
import hmac
import json
import logging
import time
import unittest
from dataclasses import replace
from unittest.mock import AsyncMock, patch

import httpx
from starlette.websockets import WebSocketDisconnect

import voice_bot.app as app_module
import voice_bot.tunnel.registry as registry_module
from voice_bot.auth import sign_start
from voice_bot.control.player_one import end_voice_session
from voice_bot.models import SessionDescriptor
from voice_bot.tunnel.connection import TunnelConnection
from voice_bot.tunnel.endpoint import tunnel_endpoint
from voice_bot.tunnel.transport import TunnelTransport

# The label the runtime derives its tunnel credential from its token with
# (runtime/src/voice/gateway-identity.ts deriveVoiceBotCredential). The
# voice-bot never sees the token; the tests use it to build credentials of the
# real shape, and runtime/src/canon/held-stored-formats.test.ts pins this copy.
RUNTIME_CREDENTIAL_LABEL = "easy-voice-bot-credential-v1"

# Shared with runtime/src/voice/tunnel.test.ts: both sides must derive the
# same credential, gateway id and start signature from the same inputs.
VECTOR_TOKEN = "tok-abc"
VECTOR_CREDENTIAL = "df7c4f6449838fb593e23b35a2d18b304ee009acca4e63ef88080addfeb2e3f1"
VECTOR_GATEWAY_ID = "f66356aecd4433d026d4ba5cd465cdda"
VECTOR_START_TOKEN = "b3391084ee959fce752e1d0425e0f2052d4a0487d8d4e21555abfd357da447a7"

# A runtime token shaped like a real one; the tests only ever compare it.
RUNTIME_TOKEN = "3f9a0c1e7b2d4a6f8e0b1c3d5f7a9b2c4e6f8a0b1c3d5e7f"
OTHER_TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718"


def runtime_credential(token: str) -> str:
    """The credential a runtime sends: an HMAC of its token, never the token."""
    return hmac.new(token.encode(), RUNTIME_CREDENTIAL_LABEL.encode(), hashlib.sha256).hexdigest()


def gateway_id_for(token: str) -> str:
    """The id a runtime connects with: the first 32 hex of sha256(credential)."""
    return hashlib.sha256(runtime_credential(token).encode()).hexdigest()[:32]


def runtime_auth(token: str) -> dict:
    """The auth message the runtime sends on its tunnel."""
    return {"type": "auth", "gatewayId": gateway_id_for(token), "credential": runtime_credential(token)}


class FakeTunnelSocket:
    def __init__(self, auth_message):
        self._auth = json.dumps(auth_message)
        self._first = True
        self.sent = []
        self.closed = None
        self.release = asyncio.Event()

    async def accept(self):
        return None

    async def receive_text(self):
        if self._first:
            self._first = False
            return self._auth
        await self.release.wait()
        raise WebSocketDisconnect(code=1000)

    async def send_text(self, message):
        self.sent.append(json.loads(message))

    async def close(self, code=1000, reason=None):
        self.closed = (code, reason)
        self.release.set()


async def open_tunnel(auth_message):
    """Run the tunnel endpoint until it has answered the handshake."""
    socket = FakeTunnelSocket(auth_message)
    task = asyncio.create_task(tunnel_endpoint(socket))
    for _ in range(200):
        if socket.sent or socket.closed or task.done():
            break
        await asyncio.sleep(0)
    return socket, task


async def close_tunnel(socket, task):
    socket.release.set()
    await asyncio.wait_for(task, timeout=2)


async def sent_request(socket, method):
    """The first request the voice-bot sent down `socket` with `method`."""
    for _ in range(500):
        for message in socket.sent:
            if message.get("type") == "request" and message.get("method") == method:
                return message
        await asyncio.sleep(0)
    raise AssertionError(f"no {method} request was sent")


class FreshRegistryMixin:
    def fresh_registry(self):
        registry_module._registry = registry_module.TunnelRegistry()
        return registry_module._registry


class ParityVectorTests(unittest.TestCase):
    def test_credential_id_and_start_token_match_the_runtime(self):
        self.assertEqual(runtime_credential(VECTOR_TOKEN), VECTOR_CREDENTIAL)
        self.assertEqual(gateway_id_for(VECTOR_TOKEN), VECTOR_GATEWAY_ID)
        self.assertEqual(
            sign_start(
                VECTOR_CREDENTIAL,
                gateway_id=VECTOR_GATEWAY_ID,
                agent_id="main",
                session_key="agent:main:main",
                expires=1700000000,
            ),
            VECTOR_START_TOKEN,
        )


class TunnelAuthTests(FreshRegistryMixin, unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.registry = self.fresh_registry()

    async def asyncTearDown(self):
        registry_module._registry = None

    async def assert_refused(self, auth_message):
        socket, task = await open_tunnel(auth_message)
        await asyncio.wait_for(task, timeout=2)
        self.assertEqual(socket.closed[0], 4001)
        self.assertFalse(any(m.get("type") == "auth_ok" for m in socket.sent))
        return socket

    # -- accepted --

    async def test_the_runtime_s_handshake_is_accepted(self):
        gateway_id = gateway_id_for(RUNTIME_TOKEN)
        socket, task = await open_tunnel(runtime_auth(RUNTIME_TOKEN))

        self.assertIsNone(socket.closed)
        self.assertEqual(socket.sent[0]["type"], "auth_ok")
        self.assertEqual(socket.sent[0]["gatewayId"], gateway_id)
        self.assertIn("preparation-ack-v1", socket.sent[0]["capabilities"])
        # Calls on Eleven v4 and v4 Turbo: the runtime sends them only to a voice-bot that announces this.
        self.assertIn("elevenlabs-text-to-dialogue-v1", socket.sent[0]["capabilities"])
        conn = self.registry.get(gateway_id)
        self.assertEqual(conn.credential, runtime_credential(RUNTIME_TOKEN))
        self.assertNotIn(RUNTIME_TOKEN, json.dumps(vars(conn), default=str))
        await close_tunnel(socket, task)

    async def test_a_genuine_reconnect_replaces_its_own_tunnel(self):
        gateway_id = gateway_id_for(RUNTIME_TOKEN)
        first, first_task = await open_tunnel(runtime_auth(RUNTIME_TOKEN))
        second, second_task = await open_tunnel(runtime_auth(RUNTIME_TOKEN))

        self.assertIsNone(second.closed)
        self.assertIs(self.registry.get(gateway_id).websocket, second)
        await close_tunnel(first, first_task)
        await close_tunnel(second, second_task)

    async def test_closing_a_replaced_tunnel_keeps_the_newer_one(self):
        gateway_id = gateway_id_for(RUNTIME_TOKEN)
        first, first_task = await open_tunnel(runtime_auth(RUNTIME_TOKEN))
        second, second_task = await open_tunnel(runtime_auth(RUNTIME_TOKEN))
        newer = self.registry.get(gateway_id)

        await close_tunnel(first, first_task)

        self.assertIs(self.registry.get(gateway_id), newer)
        self.assertEqual(self.registry.connected_ids(), [gateway_id])
        await close_tunnel(second, second_task)
        self.assertIsNone(self.registry.get(gateway_id))

    async def test_status_omits_tenant_data_without_status_token(self):
        from fastapi.testclient import TestClient

        gateway_id = gateway_id_for(RUNTIME_TOKEN)
        socket, task = await open_tunnel(runtime_auth(RUNTIME_TOKEN))
        client = TestClient(app_module.app)

        with patch.object(app_module, "config", replace(app_module.config, runtime=replace(app_module.config.runtime, status_token=None))):
            res = client.get("/tunnel/status")

        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual(body, {"ok": True})
        self.assertNotIn("count", body)
        self.assertNotIn("tunnels", body)
        self.assertNotIn(gateway_id, json.dumps(body))
        await close_tunnel(socket, task)

    async def test_status_requires_bearer_token_and_lists_no_gateway_ids_when_configured(self):
        from fastapi.testclient import TestClient

        gateway_id = gateway_id_for(RUNTIME_TOKEN)
        socket, task = await open_tunnel(runtime_auth(RUNTIME_TOKEN))
        client = TestClient(app_module.app)
        authed_cfg = replace(
            app_module.config,
            runtime=replace(app_module.config.runtime, status_token="status-secret-value"),  # secret-scan-ok: test fixture
        )

        with patch.object(app_module, "config", authed_cfg):
            missing = client.get("/tunnel/status")
            wrong = client.get("/tunnel/status", headers={"Authorization": "Bearer wrong-token"})
            allowed = client.get("/tunnel/status", headers={"Authorization": "Bearer status-secret-value"})

        self.assertEqual(missing.status_code, 401)
        self.assertEqual(wrong.status_code, 401)
        self.assertEqual(allowed.status_code, 200)
        body = allowed.json()
        self.assertEqual(body["ok"], True)
        self.assertEqual(body["count"], 1)
        self.assertTrue(body["tunnels"][0]["connected"])
        self.assertNotIn(gateway_id, json.dumps(body))
        await close_tunnel(socket, task)

    # -- refused --

    async def test_a_tunnel_without_a_credential_is_refused_and_logged(self):
        victim = gateway_id_for(RUNTIME_TOKEN)
        with self.assertLogs("voice_bot.auth", level="WARNING") as logs:
            await self.assert_refused({"type": "auth", "gatewayId": victim})

        self.assertIsNone(self.registry.get(victim))
        self.assertEqual(
            logs.output,
            [f"WARNING:voice_bot.auth:voice-auth refused: check=tunnel reason=missing_credential gateway={victim}"],
        )

    async def test_a_credential_that_does_not_hash_to_the_claimed_id_is_refused(self):
        victim = gateway_id_for(RUNTIME_TOKEN)
        with self.assertLogs("voice_bot.auth", level="WARNING") as logs:
            await self.assert_refused(
                {"type": "auth", "gatewayId": victim, "credential": runtime_credential(OTHER_TOKEN)}
            )

        self.assertIsNone(self.registry.get(victim))
        self.assertIn("reason=credential_id_mismatch", logs.output[0])
        # The line names the id it was refused for, never a secret.
        self.assertFalse(any(runtime_credential(OTHER_TOKEN) in line for line in logs.output))

    async def test_the_token_handshake_of_runtimes_before_0_3_285_is_refused(self):
        # Those runtimes sent their runtime token with gatewayId = sha256(token)[:16].
        old_id = hashlib.sha256(RUNTIME_TOKEN.encode()).hexdigest()[:16]
        with self.assertLogs("voice_bot.auth", level="WARNING") as logs:
            await self.assert_refused({"type": "auth", "gatewayId": old_id, "token": RUNTIME_TOKEN})

        self.assertIsNone(self.registry.get(old_id))
        self.assertIn("reason=missing_credential", logs.output[0])
        self.assertFalse(any(RUNTIME_TOKEN in line for line in logs.output))

    async def test_a_shorter_id_cannot_be_claimed_with_its_own_credential(self):
        credential = runtime_credential(RUNTIME_TOKEN)
        short_id = hashlib.sha256(credential.encode()).hexdigest()[:16]
        await self.assert_refused({"type": "auth", "gatewayId": short_id, "credential": credential})
        self.assertIsNone(self.registry.get(short_id))

    async def test_an_unproven_tunnel_cannot_replace_a_proven_one(self):
        victim = gateway_id_for(RUNTIME_TOKEN)
        genuine, genuine_task = await open_tunnel(runtime_auth(RUNTIME_TOKEN))
        live = self.registry.get(victim)

        await self.assert_refused({"type": "auth", "gatewayId": victim})
        await self.assert_refused(
            {"type": "auth", "gatewayId": victim, "credential": runtime_credential(OTHER_TOKEN)}
        )

        self.assertIs(self.registry.get(victim), live)
        await close_tunnel(genuine, genuine_task)

    async def test_hostile_handshake_values_are_refused_not_raised(self):
        for message in (
            {"type": "auth", "gatewayId": "\ud800" * 32, "credential": "\ud800"},
            {"type": "auth", "gatewayId": "a" * 32, "credential": "\ud800"},
            {"type": "auth", "gatewayId": gateway_id_for(RUNTIME_TOKEN), "credential": {"not": "a string"}},
            {"type": "auth", "gatewayId": "x\ninjected", "credential": ""},
        ):
            with self.subTest(message=sorted(message)), self.assertLogs("voice_bot.auth", level="WARNING") as logs:
                await self.assert_refused(message)
            # A caller-controlled id cannot add a line of its own to the log.
            self.assertTrue(all("\n" not in line for line in logs.output))
        self.assertEqual(self.registry.status(), [])

    async def test_a_client_that_drops_before_auth_ok_leaves_nothing_registered(self):
        class DroppingSocket(FakeTunnelSocket):
            async def send_text(self, message):
                raise WebSocketDisconnect(code=1006)

        socket = DroppingSocket(runtime_auth(RUNTIME_TOKEN))
        task = asyncio.create_task(tunnel_endpoint(socket))
        await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), 2)

        self.assertEqual(self.registry.connected_ids(), [])
        self.assertIsNone(self.registry.get(gateway_id_for(RUNTIME_TOKEN)))

    # -- a call in progress follows its runtime across a reconnect --

    async def test_a_call_in_progress_reaches_the_runtime_s_new_tunnel(self):
        gateway_id = gateway_id_for(RUNTIME_TOKEN)
        before, before_task = await open_tunnel(runtime_auth(RUNTIME_TOKEN))
        await close_tunnel(before, before_task)
        after, after_task = await open_tunnel(runtime_auth(RUNTIME_TOKEN))
        conn = self.registry.get(gateway_id)

        # The spoken turn's model request.
        transport = TunnelTransport(gateway_id, self.registry)
        request = httpx.Request("POST", f"http://tunnel.{gateway_id}/v1/chat/completions", json={"stream": False})
        answering = asyncio.create_task(transport.handle_async_request(request))
        sent = await sent_request(after, "llm.completions")
        await conn.dispatch(json.dumps({"type": "response", "id": sent["id"], "status": 200, "body": "{}"}))
        self.assertEqual((await asyncio.wait_for(answering, 2)).status_code, 200)

        # And the call's end.
        ending = asyncio.create_task(end_voice_session(make_session(gateway_id=gateway_id)))
        sent = await sent_request(after, "control.end")
        await conn.dispatch(json.dumps({"type": "response", "id": sent["id"], "status": 200, "body": "{}"}))
        self.assertEqual(await asyncio.wait_for(ending, 2), {})
        await close_tunnel(after, after_task)

    async def test_the_model_transport_sends_only_model_requests(self):
        # A path that names a control action is still a model request: control
        # actions travel as control.* requests of their own.
        gateway_id = gateway_id_for(RUNTIME_TOKEN)
        socket, task = await open_tunnel(runtime_auth(RUNTIME_TOKEN))
        conn = self.registry.get(gateway_id)

        transport = TunnelTransport(gateway_id, self.registry)
        request = httpx.Request("POST", f"http://tunnel.{gateway_id}/__jobs__/voice-session/end", json={})
        answering = asyncio.create_task(transport.handle_async_request(request))
        sent = await sent_request(socket, "llm.completions")
        await conn.dispatch(json.dumps({"type": "response", "id": sent["id"], "status": 200, "body": "{}"}))
        await asyncio.wait_for(answering, 2)

        self.assertFalse(any(str(m.get("method", "")).startswith("control.") for m in socket.sent))
        await close_tunnel(socket, task)


def make_session(**overrides) -> SessionDescriptor:
    fields = dict(
        agent_id="main",
        call_id="call-test",
        instance_id="instance-test",
        session_key="agent:main:main",
        llm_provider="openai-compatible",
        llm_model="test-model",
        stt_provider="openai",
        stt_model="gpt-4o-mini-transcribe",
        stt_language="en",
        stt_api_key="test-key",
        tts_provider="openai",
        tts_model="gpt-4o-mini-tts",
        tts_voice_id="alloy",
        tts_api_key="test-key",
    )
    fields.update(overrides)
    return SessionDescriptor(**fields)


def start_body(gateway_id, **extra):
    body = make_session().model_dump(exclude_none=True)
    if gateway_id is not None:
        body["gatewayId"] = gateway_id
    body.update(extra)
    return body


class FakeRequest:
    def __init__(self, payload):
        self._payload = payload

    async def json(self):
        return self._payload


def player_one_config():
    return replace(
        app_module.config,
        runtime=replace(app_module.config.runtime, boot_mode="live"),
        chat=replace(app_module.config.chat, target="player-one"),
    )


class StartAuthTests(FreshRegistryMixin, unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.registry = self.fresh_registry()
        app_module.active_sessions.clear()
        app_module._pending_session_expiry_tasks.clear()
        self.gateway_id = gateway_id_for(RUNTIME_TOKEN)
        self.start_gateway = AsyncMock()

    async def asyncTearDown(self):
        for task in app_module._pending_session_expiry_tasks.values():
            task.cancel()
        app_module._pending_session_expiry_tasks.clear()
        app_module.active_sessions.clear()
        registry_module._registry = None

    def connect(self):
        conn = TunnelConnection(
            self.gateway_id,
            FakeTunnelSocket({}),
            credential=runtime_credential(RUNTIME_TOKEN),
        )
        self.registry.register(self.gateway_id, conn)
        return conn

    async def start(self, body):
        with (
            patch.object(app_module, "config", player_one_config()),
            patch.object(app_module, "start_voice_session", self.start_gateway),
        ):
            return await app_module.start_session(FakeRequest({"preparedSession": True, "body": body}))

    async def assert_start_refused(self, body, status_code):
        with self.assertRaises(app_module.HTTPException) as raised:
            await self.start(body)
        self.assertEqual(raised.exception.status_code, status_code)
        self.assertEqual(app_module.active_sessions, {})
        self.start_gateway.assert_not_awaited()

    def signed(self, *, agent_id="main", session_key="agent:main:main", gateway_id=None, token=RUNTIME_TOKEN, expires=None):
        expires = expires if expires is not None else int(time.time()) + 300
        return {
            "voiceExpires": expires,
            "voiceTokenV2": sign_start(
                runtime_credential(token),
                gateway_id=gateway_id or self.gateway_id,
                agent_id=agent_id,
                session_key=session_key,
                expires=expires,
            ),
        }

    # -- accepted --

    async def test_the_runtime_s_signed_start_on_its_own_tunnel_is_accepted(self):
        # The runtime's real shapes end to end: its handshake, then a start it
        # signs under the id it connected with.
        socket, task = await open_tunnel(runtime_auth(RUNTIME_TOKEN))

        response = await self.start(start_body(self.gateway_id, resumed=True, **self.signed()))

        self.assertIn(response["sessionId"], app_module.active_sessions)
        self.assertEqual(app_module.active_sessions[response["sessionId"]]["gateway_id"], self.gateway_id)
        await close_tunnel(socket, task)

    # -- refused --

    async def test_start_without_a_signature_is_refused(self):
        self.connect()
        with self.assertLogs("voice_bot.auth", level="WARNING") as logs:
            await self.assert_start_refused(start_body(self.gateway_id), 401)
        self.assertIn(f"check=start reason=gateway_token_missing gateway={self.gateway_id}", logs.output[0])

    async def test_start_signed_for_another_agent_chat_gateway_or_time_is_refused(self):
        self.connect()
        for signed in (
            dict(agent_id="other"),
            dict(session_key="agent:main:other"),
            dict(token=OTHER_TOKEN),
            dict(gateway_id=gateway_id_for(OTHER_TOKEN)),
            dict(expires=int(time.time()) - 1),
            dict(expires=int(time.time()) + 3600),
        ):
            with self.subTest(signed=signed):
                await self.assert_start_refused(start_body(self.gateway_id, **self.signed(**signed)), 401)

    async def test_start_for_a_gateway_whose_tunnel_is_not_connected_is_refused(self):
        # Correctly signed, but there is no tunnel to check the signature against.
        await self.assert_start_refused(start_body(self.gateway_id, **self.signed()), 503)
        # Nor any gateway at all.
        await self.assert_start_refused(start_body(None, **self.signed()), 503)

    async def test_the_shared_secret_start_of_older_runtimes_starts_nothing(self):
        # Runtimes before 0.3.282 sent only an HMAC of "<sessionKey>:<expires>"
        # under the cluster-wide VOICE_AUTH_SECRET, which binds no gateway.
        self.connect()
        expires = int(time.time()) + 300
        shared = hmac.new(b"cluster-wide-secret", f"agent:main:main:{expires}".encode(), hashlib.sha256).hexdigest()
        await self.assert_start_refused(
            start_body(self.gateway_id, voiceToken=shared, voiceExpires=expires),
            401,
        )

    async def test_hostile_token_values_are_refused_not_raised(self):
        self.connect()
        for extra in (
            {"voiceTokenV2": "\ud800", "voiceExpires": int(time.time()) + 60},
            {"voiceTokenV2": "0" * 64, "voiceExpires": float("inf")},
            {"voiceTokenV2": ["not", "a", "string"], "voiceExpires": True},
            {"voiceTokenV2": "0" * 64, "voiceExpires": "soon"},
        ):
            with self.subTest(extra=sorted(extra)):
                await self.assert_start_refused(start_body(self.gateway_id, **extra), 401)


class EndAndCallsAuthTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        app_module.active_sessions.clear()
        app_module._session_tasks.clear()
        self.session_id = "5d1f0c7e-voice-bot-session"
        self.session = make_session(gateway_id=VECTOR_GATEWAY_ID)
        app_module.active_sessions[self.session_id] = {
            **self.session.model_dump(exclude_none=True),
            "events": [{"phase": "stt_committed", "message": "STT committed: private words"}],
        }
        self.end_gateway = AsyncMock()

    async def asyncTearDown(self):
        app_module.active_sessions.clear()
        app_module._session_tasks.clear()

    async def end(self, payload):
        with (
            patch.object(app_module, "config", player_one_config()),
            patch.object(app_module, "end_voice_session", self.end_gateway),
        ):
            return await app_module.end_session(FakeRequest(payload))

    async def calls(self, **query):
        with patch.object(app_module, "config", player_one_config()):
            return await app_module.get_call("call-test", **query)

    async def assert_end_refused(self, payload):
        with self.assertRaises(app_module.HTTPException) as raised:
            await self.end(payload)
        self.assertEqual(raised.exception.status_code, 404)
        self.end_gateway.assert_not_awaited()
        self.assertIn(self.session_id, app_module.active_sessions)

    # -- refused --

    async def test_end_by_session_key_and_call_id_alone_is_refused(self):
        with self.assertLogs("voice_bot.auth", level="WARNING") as logs:
            await self.assert_end_refused({"sessionKey": "agent:main:main", "callId": "call-test"})
        self.assertIn("check=end reason=missing_call_capability", logs.output[0])

    async def test_end_with_a_guessed_id_is_refused(self):
        await self.assert_end_refused({"sessionId": "guessed"})
        await self.assert_end_refused({"sessionKey": "agent:main:main", "instanceId": "guessed"})

    async def test_call_view_without_the_call_s_id_is_refused(self):
        for query in ({}, {"instance_id": "guessed"}, {"session_id": "guessed"}):
            with self.subTest(query=query), self.assertRaises(app_module.HTTPException) as raised:
                await self.calls(**query)
            self.assertEqual(raised.exception.status_code, 404)

    # -- accepted --

    async def test_end_as_every_web_ui_version_sends_it_is_accepted(self):
        response = await self.end(
            {
                "sessionId": self.session_id,
                "sessionKey": "agent:main:main",
                "callId": "call-test",
                "instanceId": "instance-test",
            }
        )
        self.assertTrue(response["ok"])
        self.end_gateway.assert_awaited_once()

    async def test_end_of_a_call_whose_voice_bot_id_never_arrived_is_accepted_by_instance(self):
        # The orb ends a call it prepared before /start answered with
        # `sessionId: ""` and the runtime's instanceId.
        response = await self.end(
            {"sessionId": "", "sessionKey": "agent:main:main", "callId": "call-test", "instanceId": "instance-test"}
        )
        self.assertEqual(response["sessionId"], self.session_id)

    async def test_call_view_with_the_call_s_own_id_is_served(self):
        view = await self.calls(instance_id="instance-test")
        self.assertEqual(view["sessionId"], self.session_id)
        view = await self.calls(session_id=self.session_id)
        self.assertEqual(view["callId"], "call-test")

    def test_call_view_reads_the_runtime_s_query_over_http(self):
        # The runtime sends `?instanceId=` (runtime/src/voice/bot-http.ts):
        # FastAPI must map that spelling, not only a direct call.
        from fastapi.testclient import TestClient

        client = TestClient(app_module.app)  # no `with`: the lifespan warm-up is not run
        with patch.object(app_module, "config", player_one_config()):
            served = client.get("/calls/call-test", params={"instanceId": "instance-test"})
            refused = client.get("/calls/call-test")
        self.assertEqual(served.status_code, 200)
        self.assertEqual(served.json()["sessionId"], self.session_id)
        self.assertEqual(refused.status_code, 404)


class CallSlotTests(FreshRegistryMixin, unittest.IsolatedAsyncioTestCase):
    """A call replaces older attempts of the same call, never another gateway's."""

    async def asyncSetUp(self):
        self.registry = self.fresh_registry()
        app_module.active_sessions.clear()
        app_module._session_tasks.clear()
        app_module._pending_session_expiry_tasks.clear()

    async def asyncTearDown(self):
        for _, task in app_module._session_tasks.values():
            task.cancel()
        app_module._session_tasks.clear()
        for task in app_module._pending_session_expiry_tasks.values():
            task.cancel()
        app_module._pending_session_expiry_tasks.clear()
        app_module.active_sessions.clear()
        registry_module._registry = None

    async def test_a_call_on_one_gateway_leaves_another_gateway_s_call_with_the_same_key(self):
        # Every runtime has an `agent:main:main`; B is in a live call on it.
        other = make_session(gateway_id=gateway_id_for(OTHER_TOKEN))
        other_record = other.model_dump(exclude_none=True)
        app_module.active_sessions["gateway-b-call"] = other_record
        other_task = asyncio.create_task(asyncio.Event().wait())
        app_module._session_tasks[app_module._call_slot(other)] = ("gateway-b-call", other_task)

        mine_id = gateway_id_for(RUNTIME_TOKEN)
        self.registry.register(
            mine_id,
            TunnelConnection(mine_id, FakeTunnelSocket({}), credential=runtime_credential(RUNTIME_TOKEN)),
        )
        mine = make_session(gateway_id=mine_id)
        expires = int(time.time()) + 300
        body = {
            **mine.model_dump(exclude_none=True),
            "gatewayId": mine_id,
            "voiceExpires": expires,
            "voiceTokenV2": sign_start(
                runtime_credential(RUNTIME_TOKEN),
                gateway_id=mine_id,
                agent_id=mine.agent_id,
                session_key=mine.session_key,
                expires=expires,
            ),
        }

        class Socket:
            async def accept(self):
                return None

            async def send_text(self, message):
                return None

            async def close(self, *, code, reason):
                return None

        with (
            patch.object(app_module, "config", player_one_config()),
            patch.object(app_module, "acknowledge_voice_session", AsyncMock(return_value={"ok": True})),
            patch("voice_bot.bot.run_voice_session", new=AsyncMock()) as run_pipeline,
        ):
            started = await app_module.start_session(FakeRequest({"preparedSession": True, "body": body}))
            await app_module.websocket_endpoint(Socket(), started["sessionId"])

        run_pipeline.assert_awaited_once()
        self.assertIs(app_module.active_sessions.get("gateway-b-call"), other_record)
        self.assertFalse(other_task.done())
        self.assertEqual(app_module._session_tasks[app_module._call_slot(other)][0], "gateway-b-call")


if __name__ == "__main__":
    logging.basicConfig()
    unittest.main()
