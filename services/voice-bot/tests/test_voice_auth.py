"""Who may act for a gateway on the shared voice-bot (voice_bot/auth.py).

Each check has a test that fails without it, and the callers that exist today
have tests that `enforce` still accepts them: the tunnel handshake every
released runtime sends, the shared-secret start of runtimes 0.3.278 to
0.3.281, and the end every web UI version sends.
"""

import asyncio
import hashlib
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
from voice_bot.auth import (
    START_PROOF_CAPABILITY,
    parse_auth_mode,
    sign_start,
    tunnel_credential_from_token,
)
from voice_bot.control.player_one import PlayerOneControlError, end_voice_session, start_voice_session
from voice_bot.models import SessionDescriptor
from voice_bot.tunnel.connection import TunnelConnection
from voice_bot.tunnel.endpoint import tunnel_endpoint
from voice_bot.tunnel.transport import TunnelTransport

# Shared with runtime/src/voice/tunnel.test.ts: both sides must derive the
# same credential and the same start signature from the same inputs.
VECTOR_TOKEN = "tok-abc"
VECTOR_GATEWAY_ID = "0b9f31c5403adf5a"
VECTOR_CREDENTIAL = "df7c4f6449838fb593e23b35a2d18b304ee009acca4e63ef88080addfeb2e3f1"
VECTOR_START_TOKEN = "d2363214a1a9aaa2fbb07baed0cedcaf654a45a8f51ce9be5728646bf0e3ba10"
# The id the runtime now connects with, and a start it signs under that id.
VECTOR_CREDENTIAL_GATEWAY_ID = "f66356aecd4433d026d4ba5cd465cdda"
VECTOR_CREDENTIAL_START_TOKEN = "b3391084ee959fce752e1d0425e0f2052d4a0487d8d4e21555abfd357da447a7"

# A runtime token shaped like a real one; the tests only ever compare it.
RUNTIME_TOKEN = "3f9a0c1e7b2d4a6f8e0b1c3d5f7a9b2c4e6f8a0b1c3d5e7f"
OTHER_TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718"
SHARED_SECRET = "cluster-wide-voice-secret"  # secret-scan-ok: test fixture


def gateway_id_for(token: str) -> str:
    """What runtimes up to 0.3.283 send: sha256 of the runtime token, 16 hex."""
    return hashlib.sha256(token.encode()).hexdigest()[:16]


def released_runtime_auth(token: str) -> dict:
    """The auth message of runtimes 0.3.255 to 0.3.281, byte for byte in shape."""
    return {"type": "auth", "gatewayId": gateway_id_for(token), "token": token}


def credential_gateway_id_for(token: str) -> str:
    """What the runtime connects with now: runtime/src/voice/gateway-identity.ts deriveGatewayId."""
    return hashlib.sha256(tunnel_credential_from_token(token).encode()).hexdigest()[:32]


def credential_runtime_auth(token: str) -> dict:
    """The auth message the runtime sends now: the credential, never the token."""
    return {
        "type": "auth",
        "gatewayId": credential_gateway_id_for(token),
        "credential": tunnel_credential_from_token(token),
        "capabilities": [START_PROOF_CAPABILITY],
    }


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


async def open_tunnel(auth_message, mode):
    """Run the tunnel endpoint until it has answered the handshake."""
    socket = FakeTunnelSocket(auth_message)
    task = asyncio.create_task(tunnel_endpoint(socket, auth_mode=mode))
    for _ in range(200):
        if socket.sent or socket.closed or task.done():
            break
        await asyncio.sleep(0)
    return socket, task


async def close_tunnel(socket, task):
    socket.release.set()
    await asyncio.wait_for(task, timeout=2)


async def churn_tunnel(auth_message, mode="warn"):
    """A tunnel that connects and goes away again."""
    socket, task = await open_tunnel(auth_message, mode)
    await close_tunnel(socket, task)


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
    def test_credential_and_start_token_match_the_runtime(self):
        self.assertEqual(gateway_id_for(VECTOR_TOKEN), VECTOR_GATEWAY_ID)
        self.assertEqual(tunnel_credential_from_token(VECTOR_TOKEN), VECTOR_CREDENTIAL)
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

    def test_credential_id_and_its_start_token_match_the_runtime(self):
        self.assertEqual(credential_gateway_id_for(VECTOR_TOKEN), VECTOR_CREDENTIAL_GATEWAY_ID)
        self.assertEqual(
            sign_start(
                VECTOR_CREDENTIAL,
                gateway_id=VECTOR_CREDENTIAL_GATEWAY_ID,
                agent_id="main",
                session_key="agent:main:main",
                expires=1700000000,
            ),
            VECTOR_CREDENTIAL_START_TOKEN,
        )

    def test_mode_defaults_to_warn(self):
        self.assertEqual(parse_auth_mode(None), "warn")
        self.assertEqual(parse_auth_mode(""), "warn")
        self.assertEqual(parse_auth_mode("enforced"), "warn")
        self.assertEqual(parse_auth_mode(" Enforce "), "enforce")
        self.assertEqual(parse_auth_mode("off"), "off")


class TunnelAuthTests(FreshRegistryMixin, unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.registry = self.fresh_registry()

    async def asyncTearDown(self):
        registry_module._registry = None

    # -- refused in enforce --

    async def test_tunnel_without_proof_is_refused(self):
        victim = gateway_id_for(RUNTIME_TOKEN)
        socket, task = await open_tunnel({"type": "auth", "gatewayId": victim}, "enforce")
        await asyncio.wait_for(task, timeout=2)

        self.assertEqual(socket.closed[0], 4001)
        self.assertIsNone(self.registry.get(victim))
        self.assertFalse(any(m.get("type") == "auth_ok" for m in socket.sent))

    async def test_token_that_does_not_hash_to_the_claimed_id_is_refused(self):
        victim = gateway_id_for(RUNTIME_TOKEN)
        socket, task = await open_tunnel(
            {"type": "auth", "gatewayId": victim, "token": OTHER_TOKEN}, "enforce"
        )
        await asyncio.wait_for(task, timeout=2)

        self.assertEqual(socket.closed[0], 4001)
        self.assertIsNone(self.registry.get(victim))

    async def test_unproven_tunnel_cannot_replace_a_proven_one(self):
        victim = gateway_id_for(RUNTIME_TOKEN)
        genuine, genuine_task = await open_tunnel(released_runtime_auth(RUNTIME_TOKEN), "enforce")
        live = self.registry.get(victim)
        self.assertTrue(live.verified)

        intruder, intruder_task = await open_tunnel({"type": "auth", "gatewayId": victim}, "enforce")
        await asyncio.wait_for(intruder_task, timeout=2)

        self.assertEqual(intruder.closed[0], 4001)
        self.assertIs(self.registry.get(victim), live)
        await close_tunnel(genuine, genuine_task)

    async def test_registry_never_puts_an_unverified_tunnel_over_a_verified_one(self):
        victim = gateway_id_for(RUNTIME_TOKEN)
        genuine, genuine_task = await open_tunnel(released_runtime_auth(RUNTIME_TOKEN), "enforce")
        live = self.registry.get(victim)

        unverified = TunnelConnection(victim, FakeTunnelSocket({}))
        self.assertFalse(self.registry.register(victim, unverified, auth_mode="enforce"))
        self.assertIs(self.registry.get(victim), live)
        await close_tunnel(genuine, genuine_task)

    async def test_a_different_credential_for_a_pinned_id_is_refused(self):
        # Two secrets whose hashes share the 16-hex prefix: a collision the
        # registry must not settle in the newcomer's favour.
        victim = gateway_id_for(RUNTIME_TOKEN)
        genuine, genuine_task = await open_tunnel(released_runtime_auth(RUNTIME_TOKEN), "enforce")
        live = self.registry.get(victim)

        forged = TunnelConnection(
            victim,
            FakeTunnelSocket({}),
            verified=True,
            credential=tunnel_credential_from_token(OTHER_TOKEN),
        )
        self.assertFalse(self.registry.register(victim, forged, auth_mode="enforce"))
        self.assertIs(self.registry.get(victim), live)

        # The pin outlives the connection: an offline gateway's id is held too.
        await close_tunnel(genuine, genuine_task)
        self.assertIsNone(self.registry.get(victim))
        self.assertFalse(self.registry.register(victim, forged, auth_mode="enforce"))

    async def test_closing_a_replaced_tunnel_keeps_the_newer_one(self):
        gateway_id = gateway_id_for(RUNTIME_TOKEN)
        first, first_task = await open_tunnel(released_runtime_auth(RUNTIME_TOKEN), "enforce")
        second, second_task = await open_tunnel(released_runtime_auth(RUNTIME_TOKEN), "enforce")
        newer = self.registry.get(gateway_id)

        await close_tunnel(first, first_task)

        self.assertIs(self.registry.get(gateway_id), newer)
        # The table itself, not only routing: a call could still reach the
        # newer tunnel through its credential while the id's entry was gone.
        self.assertEqual(self.registry.connected_ids(), [gateway_id])
        await close_tunnel(second, second_task)
        self.assertIsNone(self.registry.get(gateway_id))

    async def test_status_lists_no_gateway_ids(self):
        gateway_id = gateway_id_for(RUNTIME_TOKEN)
        socket, task = await open_tunnel(released_runtime_auth(RUNTIME_TOKEN), "enforce")

        status = await app_module.tunnel_status()

        self.assertEqual(status["count"], 1)
        self.assertTrue(status["tunnels"][0]["connected"])
        self.assertTrue(status["tunnels"][0]["verified"])
        self.assertNotIn(gateway_id, json.dumps(status))
        await close_tunnel(socket, task)

    # -- compatibility: what existing gateways send is accepted in enforce --

    async def test_every_released_runtime_handshake_is_accepted(self):
        gateway_id = gateway_id_for(RUNTIME_TOKEN)
        socket, task = await open_tunnel(released_runtime_auth(RUNTIME_TOKEN), "enforce")

        self.assertIsNone(socket.closed)
        self.assertEqual(socket.sent[0]["type"], "auth_ok")
        self.assertEqual(socket.sent[0]["gatewayId"], gateway_id)
        self.assertIn("preparation-ack-v1", socket.sent[0]["capabilities"])
        conn = self.registry.get(gateway_id)
        self.assertTrue(conn.verified)
        # The runtime token is never kept, only the key derived from it.
        self.assertEqual(conn.credential, tunnel_credential_from_token(RUNTIME_TOKEN))
        self.assertNotIn(RUNTIME_TOKEN, json.dumps(vars(conn), default=str))
        await close_tunnel(socket, task)

    async def test_a_genuine_reconnect_replaces_its_own_tunnel(self):
        gateway_id = gateway_id_for(RUNTIME_TOKEN)
        first, first_task = await open_tunnel(released_runtime_auth(RUNTIME_TOKEN), "enforce")
        second, second_task = await open_tunnel(released_runtime_auth(RUNTIME_TOKEN), "enforce")

        self.assertIsNone(second.closed)
        self.assertIs(self.registry.get(gateway_id).websocket, second)
        await close_tunnel(first, first_task)
        await close_tunnel(second, second_task)

    async def test_hostile_handshake_values_are_refused_not_raised(self):
        for message in (
            {"type": "auth", "gatewayId": "\ud800" * 16, "token": "\ud800"},
            {"type": "auth", "gatewayId": "a" * 32, "credential": "\ud800"},
            {"type": "auth", "gatewayId": gateway_id_for(RUNTIME_TOKEN), "token": {"not": "a string"}},
            {"type": "auth", "gatewayId": "x\ninjected", "capabilities": "start-proof-v1"},
        ):
            with self.subTest(message=sorted(message)):
                socket, task = await open_tunnel(message, "enforce")
                await asyncio.wait_for(task, timeout=2)
                self.assertEqual(socket.closed[0], 4001)
        self.assertEqual(self.registry.status(), [])

    async def test_the_runtime_s_credential_handshake_is_verified_in_enforce(self):
        socket, task = await open_tunnel(credential_runtime_auth(RUNTIME_TOKEN), "enforce")

        self.assertIsNone(socket.closed)
        self.assertEqual(socket.sent[0]["type"], "auth_ok")
        conn = self.registry.get(credential_gateway_id_for(RUNTIME_TOKEN))
        self.assertTrue(conn.verified)
        self.assertIn(START_PROOF_CAPABILITY, conn.capabilities)
        await close_tunnel(socket, task)

    # -- a call follows its runtime across the id change --

    async def test_a_call_started_before_an_upgrade_follows_the_runtime_to_its_new_id(self):
        old_id = gateway_id_for(RUNTIME_TOKEN)
        before, before_task = await open_tunnel(released_runtime_auth(RUNTIME_TOKEN), "warn")
        # The runtime restarts on the new version: its token tunnel closes and
        # its credential tunnel opens under the new id.
        await close_tunnel(before, before_task)
        self.assertIsNone(self.registry.get_for_call(old_id))
        after, after_task = await open_tunnel(credential_runtime_auth(RUNTIME_TOKEN), "warn")

        # A call started under the old id reaches the runtime's new tunnel.
        self.assertIs(self.registry.get_for_call(old_id).websocket, after)
        await close_tunnel(after, after_task)
        self.assertIsNone(self.registry.get_for_call(old_id))

    async def test_the_call_follows_when_the_new_tunnel_opens_before_the_old_one_closes(self):
        old_id = gateway_id_for(RUNTIME_TOKEN)
        before, before_task = await open_tunnel(released_runtime_auth(RUNTIME_TOKEN), "warn")
        after, after_task = await open_tunnel(credential_runtime_auth(RUNTIME_TOKEN), "warn")
        self.assertIs(self.registry.get_for_call(old_id).websocket, before)

        await close_tunnel(before, before_task)

        self.assertIs(self.registry.get_for_call(old_id).websocket, after)
        await close_tunnel(after, after_task)

    async def test_a_call_follows_a_rollback_to_the_token_form_too(self):
        new_id = credential_gateway_id_for(RUNTIME_TOKEN)
        after, after_task = await open_tunnel(credential_runtime_auth(RUNTIME_TOKEN), "warn")
        await close_tunnel(after, after_task)
        before, before_task = await open_tunnel(released_runtime_auth(RUNTIME_TOKEN), "warn")

        self.assertIs(self.registry.get_for_call(new_id).websocket, before)
        await close_tunnel(before, before_task)

    async def test_a_call_in_progress_follows_through_the_model_transport(self):
        old_id = gateway_id_for(RUNTIME_TOKEN)
        await churn_tunnel(released_runtime_auth(RUNTIME_TOKEN))
        after, after_task = await open_tunnel(credential_runtime_auth(RUNTIME_TOKEN), "warn")
        conn = self.registry.get(credential_gateway_id_for(RUNTIME_TOKEN))

        transport = TunnelTransport(old_id, self.registry)
        request = httpx.Request("POST", f"http://tunnel.{old_id}/v1/chat/completions", json={"stream": False})
        answering = asyncio.create_task(transport.handle_async_request(request))
        sent = await sent_request(after, "llm.completions")
        await conn.dispatch(json.dumps({"type": "response", "id": sent["id"], "status": 200, "body": "{}"}))

        self.assertEqual((await asyncio.wait_for(answering, 2)).status_code, 200)
        await close_tunnel(after, after_task)

    async def test_control_for_a_call_in_progress_follows_but_starting_one_does_not(self):
        old_id = gateway_id_for(RUNTIME_TOKEN)
        await churn_tunnel(released_runtime_auth(RUNTIME_TOKEN))
        after, after_task = await open_tunnel(credential_runtime_auth(RUNTIME_TOKEN), "warn")
        conn = self.registry.get(credential_gateway_id_for(RUNTIME_TOKEN))
        session = make_session(gateway_id=old_id)

        with self.assertRaises(PlayerOneControlError):
            await start_voice_session(session, app_module.config)
        self.assertEqual([m for m in after.sent if m.get("type") == "request"], [])

        ending = asyncio.create_task(end_voice_session(session))
        sent = await sent_request(after, "control.end")
        await conn.dispatch(json.dumps({"type": "response", "id": sent["id"], "status": 200, "body": "{}"}))
        self.assertEqual(await asyncio.wait_for(ending, 2), {})
        await close_tunnel(after, after_task)

    async def test_an_earlier_id_stops_following_a_few_hours_after_its_tunnel_closed(self):
        now = [1000.0]
        self.registry = registry_module._registry = registry_module.TunnelRegistry(clock=lambda: now[0])
        old_id = gateway_id_for(RUNTIME_TOKEN)
        await churn_tunnel(released_runtime_auth(RUNTIME_TOKEN))
        after, after_task = await open_tunnel(credential_runtime_auth(RUNTIME_TOKEN), "warn")

        now[0] += registry_module.ALIAS_TTL_SECONDS
        self.assertIs(self.registry.get_for_call(old_id).websocket, after)
        now[0] += 1
        self.assertIsNone(self.registry.get_for_call(old_id))
        # And the id itself never answers for the other one.
        self.assertIsNone(self.registry.get(old_id))
        await close_tunnel(after, after_task)

    async def test_when_the_new_tunnel_closes_first_the_old_one_takes_its_calls(self):
        new_id = credential_gateway_id_for(RUNTIME_TOKEN)
        before, before_task = await open_tunnel(released_runtime_auth(RUNTIME_TOKEN), "warn")
        after, after_task = await open_tunnel(credential_runtime_auth(RUNTIME_TOKEN), "warn")

        await close_tunnel(after, after_task)

        self.assertIs(self.registry.get_for_call(new_id).websocket, before)
        await close_tunnel(before, before_task)

    async def test_a_flood_of_throwaway_ids_evicts_its_own_pins_not_older_ones(self):
        victim = gateway_id_for(RUNTIME_TOKEN)
        with patch.object(registry_module, "MAX_PINNED_GATEWAYS", 3):
            await churn_tunnel(released_runtime_auth(RUNTIME_TOKEN))
            for n in range(6):
                await churn_tunnel(released_runtime_auth(f"throwaway-{n}-" + "x" * 40))

            # The victim's credential is still remembered while it is offline.
            forged = TunnelConnection(
                victim,
                FakeTunnelSocket({}),
                verified=True,
                credential=tunnel_credential_from_token(OTHER_TOKEN),
            )
            self.assertFalse(self.registry.register(victim, forged, auth_mode="enforce"))

    async def test_a_runtime_that_connects_at_the_pin_limit_keeps_its_own_pin(self):
        victim = gateway_id_for(RUNTIME_TOKEN)
        with patch.object(registry_module, "MAX_PINNED_GATEWAYS", 2):
            await churn_tunnel(released_runtime_auth("throwaway-a-" + "x" * 40))
            await churn_tunnel(released_runtime_auth("throwaway-b-" + "x" * 40))
            genuine, genuine_task = await open_tunnel(released_runtime_auth(RUNTIME_TOKEN), "enforce")
            live = self.registry.get(victim)

            forged = TunnelConnection(
                victim,
                FakeTunnelSocket({}),
                verified=True,
                credential=tunnel_credential_from_token(OTHER_TOKEN),
            )
            self.assertFalse(self.registry.register(victim, forged, auth_mode="enforce"))
            self.assertIs(self.registry.get(victim), live)
            await close_tunnel(genuine, genuine_task)

    async def test_an_id_whose_runtime_is_connected_under_its_other_id_keeps_its_pin(self):
        old_id = gateway_id_for(RUNTIME_TOKEN)
        with patch.object(registry_module, "MAX_PINNED_GATEWAYS", 3):
            await churn_tunnel(released_runtime_auth("throwaway-a-" + "x" * 40))
            await churn_tunnel(released_runtime_auth("throwaway-b-" + "x" * 40))
            await churn_tunnel(released_runtime_auth(RUNTIME_TOKEN))
            # The upgrade: the newest idle pin is the old id, and a call may be
            # following it to the runtime's new tunnel.
            after, after_task = await open_tunnel(credential_runtime_auth(RUNTIME_TOKEN), "warn")

            self.assertIs(self.registry.get_for_call(old_id).websocket, after)
            await close_tunnel(after, after_task)

    async def test_a_client_that_drops_before_auth_ok_leaves_nothing_registered(self):
        class DroppingSocket(FakeTunnelSocket):
            async def send_text(self, message):
                raise WebSocketDisconnect(code=1006)

        socket = DroppingSocket(released_runtime_auth(RUNTIME_TOKEN))
        task = asyncio.create_task(tunnel_endpoint(socket, auth_mode="enforce"))
        await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), 2)

        self.assertEqual(self.registry.connected_ids(), [])
        self.assertIsNone(self.registry.get(gateway_id_for(RUNTIME_TOKEN)))

    async def test_another_runtime_never_receives_a_call_started_under_this_id(self):
        old_id = gateway_id_for(RUNTIME_TOKEN)
        before, before_task = await open_tunnel(released_runtime_auth(RUNTIME_TOKEN), "warn")
        await close_tunnel(before, before_task)
        other, other_task = await open_tunnel(credential_runtime_auth(OTHER_TOKEN), "warn")
        # An unverified claim of a credential-shaped id does not alias either.
        claim, claim_task = await open_tunnel(
            {"type": "auth", "gatewayId": "c" * 32, "credential": tunnel_credential_from_token(RUNTIME_TOKEN) + "x"},
            "warn",
        )

        self.assertIsNone(self.registry.get_for_call(old_id))
        await close_tunnel(other, other_task)
        await close_tunnel(claim, claim_task)

    async def test_credential_form_is_accepted_without_the_runtime_token(self):
        credential = tunnel_credential_from_token(RUNTIME_TOKEN)
        gateway_id = hashlib.sha256(credential.encode()).hexdigest()[:32]
        socket, task = await open_tunnel(
            {"type": "auth", "gatewayId": gateway_id, "credential": credential}, "enforce"
        )

        self.assertIsNone(socket.closed)
        self.assertTrue(self.registry.get(gateway_id).verified)
        await close_tunnel(socket, task)

        # Neither form can claim an id of the other's length.
        socket, task = await open_tunnel(
            {"type": "auth", "gatewayId": gateway_id_for(RUNTIME_TOKEN), "credential": credential},
            "enforce",
        )
        await asyncio.wait_for(task, timeout=2)
        self.assertEqual(socket.closed[0], 4001)

    # -- warn and off: nothing refused --

    async def test_warn_registers_and_logs_one_line_without_the_token(self):
        victim = gateway_id_for(RUNTIME_TOKEN)
        genuine, genuine_task = await open_tunnel(released_runtime_auth(RUNTIME_TOKEN), "warn")

        with self.assertLogs("voice_bot", level="WARNING") as logs:
            intruder, intruder_task = await open_tunnel(
                {"type": "auth", "gatewayId": victim, "token": OTHER_TOKEN}, "warn"
            )

        self.assertIsNone(intruder.closed)
        self.assertIs(self.registry.get(victim).websocket, intruder)
        auth_lines = [line for line in logs.output if "voice-auth" in line]
        self.assertEqual(len(auth_lines), 2)
        self.assertIn("would refuse: check=tunnel reason=token_id_mismatch", auth_lines[0])
        self.assertIn("reason=unverified_replaces_verified", auth_lines[1])
        self.assertTrue(all(f"gateway={victim}" in line for line in auth_lines))
        self.assertFalse(any(OTHER_TOKEN in line or RUNTIME_TOKEN in line for line in logs.output))
        await close_tunnel(genuine, genuine_task)
        await close_tunnel(intruder, intruder_task)

    async def test_off_registers_without_logging_a_check(self):
        victim = gateway_id_for(RUNTIME_TOKEN)
        with self.assertNoLogs("voice_bot.auth", level="WARNING"):
            socket, task = await open_tunnel({"type": "auth", "gatewayId": victim}, "off")
        self.assertIsNone(socket.closed)
        self.assertIsNotNone(self.registry.get(victim))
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
    body["gatewayId"] = gateway_id
    body.update(extra)
    return body


def shared_secret_token(session_key, expires, secret=SHARED_SECRET):
    import hmac

    return hmac.new(secret.encode(), f"{session_key}:{expires}".encode(), hashlib.sha256).hexdigest()


class FakeRequest:
    def __init__(self, payload):
        self._payload = payload

    async def json(self):
        return self._payload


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

    def config(self, mode, secret=None):
        return replace(
            app_module.config,
            runtime=replace(app_module.config.runtime, boot_mode="live", auth_secret=secret, auth_mode=mode),
            chat=replace(app_module.config.chat, target="player-one"),
        )

    def connect(self, capabilities=()):
        conn = TunnelConnection(
            self.gateway_id,
            FakeTunnelSocket({}),
            verified=True,
            credential=tunnel_credential_from_token(RUNTIME_TOKEN),
            capabilities=frozenset(capabilities),
        )
        self.assertTrue(self.registry.register(self.gateway_id, conn, auth_mode="enforce"))
        return conn

    async def start(self, body, mode, secret=None):
        with (
            patch.object(app_module, "config", self.config(mode, secret)),
            patch.object(app_module, "start_voice_session", self.start_gateway),
        ):
            return await app_module.start_session(FakeRequest({"preparedSession": True, "body": body}))

    def gateway_token(self, *, agent_id="main", session_key="agent:main:main", gateway_id=None, token=RUNTIME_TOKEN, expires=None):
        expires = expires if expires is not None else int(time.time()) + 300
        return expires, sign_start(
            tunnel_credential_from_token(token),
            gateway_id=gateway_id or self.gateway_id,
            agent_id=agent_id,
            session_key=session_key,
            expires=expires,
        )

    # -- refused in enforce --

    async def test_start_with_no_auth_at_all_is_refused(self):
        self.connect()
        with self.assertRaises(app_module.HTTPException) as raised:
            await self.start(start_body(self.gateway_id), "enforce")

        self.assertEqual(raised.exception.status_code, 503)
        self.assertEqual(app_module.active_sessions, {})
        self.start_gateway.assert_not_awaited()

    async def test_shared_secret_cannot_start_a_call_on_a_gateway_that_signs_its_own(self):
        # A valid shared-secret token, naming a gateway that signs its own.
        self.connect(capabilities=[START_PROOF_CAPABILITY])
        expires = int(time.time()) + 300
        body = start_body(
            self.gateway_id,
            voiceToken=shared_secret_token("agent:main:main", expires),
            voiceExpires=expires,
        )
        with self.assertRaises(app_module.HTTPException) as raised:
            await self.start(body, "enforce", secret=SHARED_SECRET)

        self.assertEqual(raised.exception.status_code, 401)
        self.assertEqual(app_module.active_sessions, {})

    async def test_gateway_token_signed_for_another_agent_chat_or_gateway_is_refused(self):
        self.connect(capabilities=[START_PROOF_CAPABILITY])
        for signed in (
            dict(agent_id="other"),
            dict(session_key="agent:main:other"),
            dict(token=OTHER_TOKEN),
            dict(expires=int(time.time()) - 1),
        ):
            expires, token = self.gateway_token(**signed)
            body = start_body(self.gateway_id, voiceTokenV2=token, voiceExpires=expires)
            with self.subTest(signed=signed), self.assertRaises(app_module.HTTPException) as raised:
                await self.start(body, "enforce")
            self.assertEqual(raised.exception.status_code, 401)
        self.assertEqual(app_module.active_sessions, {})

    async def test_start_for_a_gateway_whose_tunnel_is_not_connected_is_refused(self):
        # A valid shared-secret token naming a gateway with no verified tunnel
        # here: its tunnel is what says whether it signs its own starts.
        expires = int(time.time()) + 300
        body = start_body(
            self.gateway_id,
            voiceToken=shared_secret_token("agent:main:main", expires),
            voiceExpires=expires,
        )
        with self.assertRaises(app_module.HTTPException) as raised:
            await self.start(body, "enforce", secret=SHARED_SECRET)

        self.assertEqual(raised.exception.status_code, 503)
        self.assertEqual(app_module.active_sessions, {})

    async def test_hostile_token_values_are_refused_not_raised(self):
        self.connect(capabilities=[START_PROOF_CAPABILITY])
        for extra in (
            {"voiceTokenV2": "\ud800", "voiceExpires": int(time.time()) + 60},
            {"voiceTokenV2": "0" * 64, "voiceExpires": float("inf")},
            {"voiceTokenV2": ["not", "a", "string"], "voiceExpires": True},
        ):
            with self.subTest(extra=sorted(extra)), self.assertRaises(app_module.HTTPException) as raised:
                await self.start(start_body(self.gateway_id, **extra), "enforce", secret=SHARED_SECRET)
            self.assertEqual(raised.exception.status_code, 401)

        # The same runtime reconnected without signing: the shared-token path.
        self.connect()
        for extra in (
            {"voiceToken": "\ud800", "voiceExpires": int(time.time()) + 60},
            {"voiceToken": "0" * 64, "voiceExpires": float("inf")},
        ):
            with self.subTest(extra=sorted(extra)), self.assertRaises(app_module.HTTPException) as raised:
                await self.start(start_body(self.gateway_id, **extra), "enforce", secret=SHARED_SECRET)
            self.assertEqual(raised.exception.status_code, 401)
        self.assertEqual(app_module.active_sessions, {})

    # -- compatibility --

    async def test_shared_secret_start_of_a_released_runtime_is_accepted(self):
        # Runtimes 0.3.278 to 0.3.281 start the call themselves with the
        # shared-secret token; 0.3.255 to 0.3.277 browsers send the same body.
        self.connect()
        expires = int(time.time()) + 300
        body = start_body(
            self.gateway_id,
            voiceToken=shared_secret_token("agent:main:main", expires),
            voiceExpires=expires,
            resumed=True,
        )
        response = await self.start(body, "enforce", secret=SHARED_SECRET)

        self.assertEqual(response["sessionKey"], "agent:main:main")
        self.assertIn(response["sessionId"], app_module.active_sessions)

    async def test_a_start_naming_a_runtime_s_earlier_id_is_refused_in_every_mode(self):
        # After the upgrade the runtime is connected under its new id only. A
        # start naming the earlier 16-hex id, with a valid shared-secret token,
        # must not reach it through the route calls in progress follow.
        old_id = gateway_id_for(RUNTIME_TOKEN)
        await churn_tunnel(released_runtime_auth(RUNTIME_TOKEN))
        after, after_task = await open_tunnel(credential_runtime_auth(RUNTIME_TOKEN), "warn")
        expires = int(time.time()) + 300
        body = start_body(
            old_id,
            voiceToken=shared_secret_token("agent:main:main", expires),
            voiceExpires=expires,
        )
        for mode in ("off", "warn", "enforce"):
            with self.subTest(mode=mode), self.assertRaises(app_module.HTTPException) as raised:
                await self.start(body, mode, secret=SHARED_SECRET)
            self.assertEqual(raised.exception.status_code, 503)
        self.assertEqual(app_module.active_sessions, {})
        self.start_gateway.assert_not_awaited()
        await close_tunnel(after, after_task)

    async def test_the_runtime_s_signed_start_under_its_credential_id_is_accepted(self):
        # The runtime's real shapes end to end: its handshake, then a start it
        # signs under the 32-hex id it connected with.
        socket, task = await open_tunnel(credential_runtime_auth(RUNTIME_TOKEN), "enforce")
        gateway_id = credential_gateway_id_for(RUNTIME_TOKEN)
        expires, token = self.gateway_token(gateway_id=gateway_id)
        body = start_body(gateway_id, voiceTokenV2=token, voiceExpires=expires)

        response = await self.start(body, "enforce")

        self.assertIn(response["sessionId"], app_module.active_sessions)
        self.assertEqual(app_module.active_sessions[response["sessionId"]]["gateway_id"], gateway_id)
        await close_tunnel(socket, task)

    async def test_gateway_signed_start_is_accepted_without_a_shared_secret(self):
        self.connect(capabilities=[START_PROOF_CAPABILITY])
        expires, token = self.gateway_token()
        body = start_body(self.gateway_id, voiceTokenV2=token, voiceExpires=expires)

        response = await self.start(body, "enforce")

        self.assertIn(response["sessionId"], app_module.active_sessions)

    async def test_a_new_runtime_also_sends_the_shared_token_for_an_old_voice_bot(self):
        # What the runtime now sends on a cluster: both tokens. Accepted on the
        # signed one, whatever the shared one says.
        self.connect(capabilities=[START_PROOF_CAPABILITY])
        expires, token = self.gateway_token()
        body = start_body(
            self.gateway_id,
            voiceToken=shared_secret_token("agent:main:main", expires),
            voiceTokenV2=token,
            voiceExpires=expires,
        )
        response = await self.start(body, "enforce", secret=SHARED_SECRET)
        self.assertIn(response["sessionId"], app_module.active_sessions)

    async def test_warn_accepts_an_unauthenticated_start_and_logs_it(self):
        self.connect()
        with self.assertLogs("voice_bot.auth", level="WARNING") as logs:
            response = await self.start(start_body(self.gateway_id), "warn")

        self.assertIn(response["sessionId"], app_module.active_sessions)
        self.assertEqual(len(logs.output), 1)
        self.assertIn(
            f"would refuse: check=start reason=no_auth_configured gateway={self.gateway_id}",
            logs.output[0],
        )

    async def test_wrong_shared_token_is_still_refused_in_every_mode(self):
        # The check that existed before is not relaxed by warn or off.
        self.connect()
        expires = int(time.time()) + 300
        body = start_body(self.gateway_id, voiceToken="0" * 64, voiceExpires=expires)
        for mode in ("off", "warn", "enforce"):
            with self.subTest(mode=mode), self.assertRaises(app_module.HTTPException) as raised:
                await self.start(body, mode, secret=SHARED_SECRET)
            self.assertEqual(raised.exception.status_code, 401)


class EndAndCallsAuthTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        app_module.active_sessions.clear()
        app_module._session_tasks.clear()
        self.session_id = "5d1f0c7e-voice-bot-session"
        self.session = make_session(gateway_id="0b9f31c5403adf5a")
        app_module.active_sessions[self.session_id] = {
            **self.session.model_dump(exclude_none=True),
            "events": [{"phase": "stt_committed", "message": "STT committed: private words"}],
        }
        self.end_gateway = AsyncMock()

    async def asyncTearDown(self):
        app_module.active_sessions.clear()
        app_module._session_tasks.clear()

    def config(self, mode):
        return replace(
            app_module.config,
            runtime=replace(app_module.config.runtime, auth_mode=mode),
            chat=replace(app_module.config.chat, target="player-one"),
        )

    async def end(self, payload, mode):
        with (
            patch.object(app_module, "config", self.config(mode)),
            patch.object(app_module, "end_voice_session", self.end_gateway),
        ):
            return await app_module.end_session(FakeRequest(payload))

    async def calls(self, mode, **query):
        with patch.object(app_module, "config", self.config(mode)):
            return await app_module.get_call("call-test", **query)

    # -- refused in enforce --

    async def test_end_by_session_key_and_call_id_alone_is_refused(self):
        with self.assertRaises(app_module.HTTPException) as raised:
            await self.end({"sessionKey": "agent:main:main", "callId": "call-test"}, "enforce")

        self.assertEqual(raised.exception.status_code, 404)
        self.end_gateway.assert_not_awaited()
        self.assertIn(self.session_id, app_module.active_sessions)

    async def test_call_view_without_the_call_s_id_is_refused(self):
        for query in ({}, {"instance_id": "guessed"}, {"session_id": "guessed"}):
            with self.subTest(query=query), self.assertRaises(app_module.HTTPException) as raised:
                await self.calls("enforce", **query)
            self.assertEqual(raised.exception.status_code, 404)

    # -- compatibility --

    async def test_end_as_every_web_ui_version_sends_it_is_accepted(self):
        response = await self.end(
            {
                "sessionId": self.session_id,
                "sessionKey": "agent:main:main",
                "callId": "call-test",
                "instanceId": "instance-test",
            },
            "enforce",
        )
        self.assertTrue(response["ok"])
        self.end_gateway.assert_awaited_once()

    async def test_end_of_a_call_whose_voice_bot_id_never_arrived_is_accepted_by_instance(self):
        # The orb ends a call it prepared before /start answered with
        # `sessionId: ""` and the runtime's instanceId.
        response = await self.end(
            {"sessionId": "", "sessionKey": "agent:main:main", "callId": "call-test", "instanceId": "instance-test"},
            "enforce",
        )
        self.assertEqual(response["sessionId"], self.session_id)

    async def test_call_view_with_the_runtime_s_instance_id_is_served(self):
        view = await self.calls("enforce", instance_id="instance-test")
        self.assertEqual(view["sessionId"], self.session_id)
        view = await self.calls("enforce", session_id=self.session_id)
        self.assertEqual(view["callId"], "call-test")

    def test_call_view_reads_the_runtime_s_query_over_http(self):
        # The runtime sends `?instanceId=` (runtime/src/voice/bot-http.ts):
        # FastAPI must map that spelling, not only a direct call.
        from fastapi.testclient import TestClient

        client = TestClient(app_module.app)  # no `with`: the lifespan warm-up is not run
        with patch.object(app_module, "config", self.config("enforce")):
            served = client.get("/calls/call-test", params={"instanceId": "instance-test"})
            refused = client.get("/calls/call-test")
        self.assertEqual(served.status_code, 200)
        self.assertEqual(served.json()["sessionId"], self.session_id)
        self.assertEqual(refused.status_code, 404)

    async def test_warn_ends_and_serves_as_before_and_logs(self):
        with self.assertLogs("voice_bot.auth", level="WARNING") as logs:
            view = await self.calls("warn")
            response = await self.end({"sessionKey": "agent:main:main"}, "warn")

        self.assertEqual(view["sessionId"], self.session_id)
        self.assertTrue(response["ok"])
        self.assertEqual(len(logs.output), 2)
        self.assertIn("check=calls reason=missing_call_capability gateway=0b9f31c5403adf5a", logs.output[0])
        self.assertIn("check=end reason=missing_call_capability gateway=0b9f31c5403adf5a", logs.output[1])


class CallSlotTests(unittest.IsolatedAsyncioTestCase):
    """A call replaces older attempts of the same call, never another gateway's."""

    async def asyncSetUp(self):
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

    async def test_a_call_on_one_gateway_leaves_another_gateway_s_call_with_the_same_key(self):
        # Every runtime has an `agent:main:main`; B is in a live call on it.
        other = make_session(gateway_id="b" * 16)
        other_record = other.model_dump(exclude_none=True)
        app_module.active_sessions["gateway-b-call"] = other_record
        other_task = asyncio.create_task(asyncio.Event().wait())
        app_module._session_tasks[app_module._call_slot(other)] = ("gateway-b-call", other_task)

        mine = make_session(gateway_id="a" * 16)

        class Socket:
            async def accept(self):
                return None

            async def send_text(self, message):
                return None

            async def close(self, *, code, reason):
                return None

        config = replace(
            app_module.config,
            runtime=replace(app_module.config.runtime, boot_mode="live", auth_mode="off"),
            chat=replace(app_module.config.chat, target="player-one"),
        )
        with (
            patch.object(app_module, "config", config),
            patch.object(app_module, "acknowledge_voice_session", AsyncMock(return_value={"ok": True})),
            patch("voice_bot.bot.run_voice_session", new=AsyncMock()) as run_pipeline,
        ):
            started = await app_module.start_session(
                FakeRequest({"preparedSession": True, "body": mine.model_dump(exclude_none=True)})
            )
            await app_module.websocket_endpoint(Socket(), started["sessionId"])

        run_pipeline.assert_awaited_once()
        self.assertIs(app_module.active_sessions.get("gateway-b-call"), other_record)
        self.assertFalse(other_task.done())
        self.assertEqual(app_module._session_tasks[app_module._call_slot(other)][0], "gateway-b-call")


if __name__ == "__main__":
    logging.basicConfig()
    unittest.main()
