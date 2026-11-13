import asyncio
import json
import unittest
from dataclasses import replace
from unittest.mock import AsyncMock, patch

import voice_bot.app as app_module
from voice_bot.failures import VOICE_TERMINAL_CLOSE_CODE, classify_voice_failure
from voice_bot.models import SessionDescriptor


class FakeRequest:
    def __init__(self, payload):
        self._payload = payload

    async def json(self):
        return self._payload


class FakeWebSocket:
    def __init__(self):
        self.messages = []
        self.close_calls = []

    async def accept(self):
        return None

    async def send_text(self, message):
        self.messages.append(message)

    async def close(self, *, code, reason):
        self.close_calls.append((code, reason))


def make_session() -> SessionDescriptor:
    return SessionDescriptor(
        agent_id="main",
        call_id="call-test",
        instance_id="instance-test",
        session_key="agent:main:voice-test",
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


class TerminalWebSocketTests(unittest.IsolatedAsyncioTestCase):
    async def test_terminal_failure_sends_safe_frame_then_closes_4003(self):
        secret = "secret-provider-response"  # secret-scan-ok: test fixture
        failure = classify_voice_failure(
            RuntimeError(f"OpenAI 401 invalid_api_key {secret}"),
            make_session(),
        )
        websocket = FakeWebSocket()

        await app_module._send_terminal_failure(websocket, failure)

        self.assertEqual(len(websocket.messages), 1)
        payload = json.loads(websocket.messages[0])
        self.assertEqual(payload["type"], "error")
        self.assertTrue(payload["data"]["terminal"])
        self.assertNotIn(secret, websocket.messages[0])
        self.assertEqual(websocket.close_calls[0][0], VOICE_TERMINAL_CLOSE_CODE)


class VoiceStartEndpointTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        app_module.active_sessions.clear()
        app_module._session_tasks.clear()
        app_module._pending_session_expiry_tasks.clear()
        # These tests are about the call's lifecycle once a start is let in;
        # who may start one is tests/test_voice_auth.py's.
        authorise = patch.object(app_module, "_authorise_start")
        authorise.start()
        self.addCleanup(authorise.stop)

    async def asyncTearDown(self):
        app_module.active_sessions.clear()
        for _, task in app_module._session_tasks.values():
            task.cancel()
        app_module._session_tasks.clear()
        for task in app_module._pending_session_expiry_tasks.values():
            task.cancel()
        app_module._pending_session_expiry_tasks.clear()

    async def test_missing_provider_key_returns_422_before_gateway_start(self):
        # The call carries no key: the voice-bot has none of its own to fall back to.
        providerless_config = replace(
            app_module.config,
            runtime=replace(
                app_module.config.runtime,
                boot_mode="live",
            ),
        )
        start_gateway = AsyncMock()
        request = FakeRequest(
            {
                "preparedSession": True,
                "body": {
                    "agentId": "main",
                    "sessionKey": "agent:main:missing-key",
                    "sttProvider": "elevenlabs",
                    "sttModel": "scribe_v2_realtime",
                    "sttLanguage": "en",
                    "ttsProvider": "elevenlabs",
                    "ttsModel": "eleven_flash_v2_5",
                    "ttsVoiceId": "test-voice-id",
                }
            }
        )

        with (
            patch.object(app_module, "config", providerless_config),
            patch.object(app_module, "start_voice_session", start_gateway),
            self.assertRaises(app_module.HTTPException) as raised,
        ):
            await app_module.start_session(request)

        self.assertEqual(raised.exception.status_code, 422)
        self.assertIn("Providers page", raised.exception.detail)
        start_gateway.assert_not_awaited()
        self.assertEqual(app_module.active_sessions, {})

    async def test_direct_start_resolves_credentials_then_acknowledges_on_socket(self):
        request_session = make_session()
        unresolved_body = request_session.model_dump(exclude_none=True)
        unresolved_body.pop("stt_api_key", None)
        unresolved_body.pop("tts_api_key", None)
        unresolved_body["sttCredentialId"] = "voice:openai:default"
        unresolved_body["ttsCredentialId"] = "voice:openai:default"
        resolved_session = make_session()
        acknowledge = AsyncMock(return_value={"ok": True})
        run_pipeline = AsyncMock()

        with (
            patch.object(
                app_module,
                "config",
                replace(
                    app_module.config,
                    runtime=replace(
                        app_module.config.runtime,
                        boot_mode="live",
                    ),
                ),
            ),
            patch.object(
                app_module,
                "start_voice_session",
                new=AsyncMock(return_value=resolved_session),
            ) as start_gateway,
            patch.object(
                app_module,
                "acknowledge_voice_session",
                acknowledge,
            ),
            patch("voice_bot.bot.run_voice_session", new=run_pipeline),
        ):
            response = await app_module.start_session(
                FakeRequest({"body": unresolved_body})
            )
            acknowledge.assert_not_awaited()
            await app_module.websocket_endpoint(
                FakeWebSocket(),
                response["sessionId"],
            )

        start_gateway.assert_awaited_once()
        acknowledge.assert_awaited_once()
        self.assertEqual(response["sessionKey"], resolved_session.session_key)

    async def test_prepared_start_acknowledges_only_after_audio_socket_connects(self):
        session = make_session()
        acknowledge = AsyncMock(return_value={"ok": True})
        run_pipeline = AsyncMock()

        with (
            patch.object(
                app_module,
                "config",
                replace(
                    app_module.config,
                    runtime=replace(
                        app_module.config.runtime,
                        boot_mode="live",
                    ),
                ),
            ),
            patch.object(
                app_module,
                "acknowledge_voice_session",
                acknowledge,
            ),
            patch("voice_bot.bot.run_voice_session", new=run_pipeline),
        ):
            response = await app_module.start_session(
                FakeRequest(
                    {
                        "preparedSession": True,
                        "body": session.model_dump(exclude_none=True),
                    }
                )
            )
            acknowledge.assert_not_awaited()
            await app_module.websocket_endpoint(
                FakeWebSocket(),
                response["sessionId"],
            )

        acknowledge.assert_awaited_once()
        acknowledged_session = acknowledge.await_args.args[0]
        self.assertEqual(acknowledged_session.instance_id, session.instance_id)
        self.assertEqual(response["instanceId"], session.instance_id)

    async def test_prepared_browser_start_resolves_credential_ids_over_gateway_tunnel(self):
        unresolved_body = make_session().model_dump(exclude_none=True)
        unresolved_body.pop("stt_api_key", None)
        unresolved_body.pop("tts_api_key", None)
        unresolved_body["sttCredentialId"] = "voice:openai:default"
        unresolved_body["ttsCredentialId"] = "voice:openai:default"
        resolved_session = make_session()

        with (
            patch.object(
                app_module,
                "config",
                replace(
                    app_module.config,
                    runtime=replace(
                        app_module.config.runtime,
                        boot_mode="live",
                    ),
                ),
            ),
            patch.object(
                app_module,
                "start_voice_session",
                new=AsyncMock(return_value=resolved_session),
            ) as start_gateway,
        ):
            response = await app_module.start_session(
                FakeRequest(
                    {
                        "preparedSession": True,
                        "body": unresolved_body,
                    }
                )
            )

        start_gateway.assert_awaited_once()
        self.assertEqual(response["sessionKey"], resolved_session.session_key)

    async def test_missing_prepared_instance_rolls_back_when_socket_connects(self):
        session = make_session()
        acknowledge = AsyncMock(
            side_effect=app_module.PlayerOneControlError(
                "Voice session not found",
                404,
            )
        )
        rollback_gateway = AsyncMock()
        run_pipeline = AsyncMock()
        websocket = FakeWebSocket()

        with (
            patch.object(
                app_module,
                "config",
                replace(
                    app_module.config,
                    runtime=replace(
                        app_module.config.runtime,
                        boot_mode="live",
                    ),
                ),
            ),
            patch.object(
                app_module,
                "acknowledge_voice_session",
                acknowledge,
            ),
            patch(
                "voice_bot.bot._end_gateway_session_safely",
                new=rollback_gateway,
            ),
            patch("voice_bot.bot.run_voice_session", new=run_pipeline),
        ):
            response = await app_module.start_session(
                FakeRequest(
                    {
                        "preparedSession": True,
                        "body": session.model_dump(exclude_none=True),
                    }
                )
            )
            await app_module.websocket_endpoint(websocket, response["sessionId"])

        rollback_gateway.assert_awaited_once()
        rolled_back_session = rollback_gateway.await_args.args[0]
        self.assertEqual(rolled_back_session.session_key, session.session_key)
        self.assertEqual(rolled_back_session.call_id, session.call_id)
        self.assertEqual(rolled_back_session.instance_id, session.instance_id)
        run_pipeline.assert_not_awaited()
        self.assertEqual(websocket.close_calls[0][0], VOICE_TERMINAL_CLOSE_CODE)
        self.assertEqual(app_module.active_sessions, {})

    async def test_pending_session_expires_if_its_audio_socket_never_connects(self):
        session = make_session()
        end_gateway = AsyncMock(return_value={"ok": True})
        test_config = replace(
            app_module.config,
            runtime=replace(
                app_module.config.runtime,
                boot_mode="live",
            ),
            chat=replace(app_module.config.chat, target="player-one"),
        )
        with (
            patch.object(app_module, "config", test_config),
            patch.object(app_module, "_PENDING_SESSION_TTL_SECONDS", 0.01),
            patch.object(app_module, "end_voice_session", end_gateway),
        ):
            response = await app_module.start_session(
                FakeRequest(
                    {
                        "preparedSession": True,
                        "body": session.model_dump(exclude_none=True),
                    }
                )
            )
            expiry_task = app_module._pending_session_expiry_tasks[
                response["sessionId"]
            ]
            await asyncio.wait_for(asyncio.shield(expiry_task), timeout=1.0)

        self.assertNotIn(response["sessionId"], app_module.active_sessions)
        end_gateway.assert_awaited_once()
        self.assertEqual(app_module.active_sessions, {})

    async def test_local_only_end_during_socket_ack_does_not_end_gateway(self):
        session = make_session()
        ack_started = asyncio.Event()
        release_ack = asyncio.Event()
        rollback_gateway = AsyncMock()

        async def delayed_ack(_session):
            ack_started.set()
            await release_ack.wait()
            return {"ok": True}

        test_config = replace(
            app_module.config,
            runtime=replace(
                app_module.config.runtime,
                boot_mode="live",
            ),
            chat=replace(app_module.config.chat, target="player-one"),
        )
        with (
            patch.object(app_module, "config", test_config),
            patch.object(
                app_module,
                "acknowledge_voice_session",
                new=AsyncMock(side_effect=delayed_ack),
            ),
            patch(
                "voice_bot.bot._end_gateway_session_safely",
                new=rollback_gateway,
            ),
        ):
            response = await app_module.start_session(
                FakeRequest(
                    {
                        "preparedSession": True,
                        "body": session.model_dump(exclude_none=True),
                    }
                )
            )
            socket_task = asyncio.create_task(
                app_module.websocket_endpoint(
                    FakeWebSocket(),
                    response["sessionId"],
                )
            )
            await ack_started.wait()
            ended = await app_module.end_session(
                FakeRequest(
                    {
                        "sessionId": response["sessionId"],
                        "sessionKey": session.session_key,
                        "callId": session.call_id,
                        "instanceId": session.instance_id,
                        "endGatewaySession": False,
                    }
                )
            )
            release_ack.set()
            await socket_task

        self.assertFalse(ended["gatewaySessionEnded"])
        rollback_gateway.assert_not_awaited()

    async def test_acknowledged_replacement_preserves_gateway_before_cancel(self):
        session = make_session()
        old_session_id = "old-local-attempt"
        old_session = {
            **session.model_dump(exclude_none=True),
            "_end_gateway_session": True,
        }
        app_module.active_sessions[old_session_id] = old_session
        old_task = asyncio.create_task(asyncio.Event().wait())
        app_module._session_tasks[app_module._call_slot(session)] = (old_session_id, old_task)

        with (
            patch.object(
                app_module,
                "config",
                replace(
                    app_module.config,
                    runtime=replace(
                        app_module.config.runtime,
                        boot_mode="live",
                    ),
                ),
            ),
            patch.object(
                app_module,
                "acknowledge_voice_session",
                new=AsyncMock(return_value={"ok": True}),
            ),
            patch("voice_bot.bot.run_voice_session", new=AsyncMock()),
        ):
            response = await app_module.start_session(
                FakeRequest(
                    {
                        "preparedSession": True,
                        "body": session.model_dump(exclude_none=True),
                    }
                )
            )
            self.assertFalse(old_task.cancelled())
            await app_module.websocket_endpoint(
                FakeWebSocket(),
                response["sessionId"],
            )

        self.assertFalse(old_session["_end_gateway_session"])
        self.assertTrue(old_task.cancelled())

    async def test_delayed_old_start_cannot_evict_newer_local_call(self):
        current = make_session().model_copy(update={"instance_id": "new-instance"})
        delayed = make_session().model_copy(update={"instance_id": "old-instance"})
        current_id = "current-local-attempt"
        current_record = {
            **current.model_dump(exclude_none=True),
            "_end_gateway_session": True,
        }
        app_module.active_sessions[current_id] = current_record
        current_task = asyncio.create_task(asyncio.Event().wait())
        app_module._session_tasks[app_module._call_slot(current)] = (
            current_id,
            current_task,
        )
        rollback_gateway = AsyncMock()
        websocket = FakeWebSocket()

        with (
            patch.object(
                app_module,
                "config",
                replace(
                    app_module.config,
                    runtime=replace(
                        app_module.config.runtime,
                        boot_mode="live",
                    ),
                ),
            ),
            patch.object(
                app_module,
                "acknowledge_voice_session",
                new=AsyncMock(
                    side_effect=app_module.PlayerOneControlError(
                        "Voice session not found",
                        404,
                    )
                ),
            ),
            patch(
                "voice_bot.bot._end_gateway_session_safely",
                new=rollback_gateway,
            ),
            patch("voice_bot.bot.run_voice_session", new=AsyncMock()) as run_pipeline,
        ):
            response = await app_module.start_session(
                FakeRequest(
                    {
                        "preparedSession": True,
                        "body": delayed.model_dump(exclude_none=True),
                    }
                )
            )
            self.assertIs(
                app_module.active_sessions[current_id],
                current_record,
            )
            self.assertFalse(current_task.done())

            await app_module.websocket_endpoint(
                websocket,
                response["sessionId"],
            )

        self.assertIs(app_module.active_sessions[current_id], current_record)
        self.assertFalse(current_task.done())
        self.assertEqual(
            app_module._session_tasks[app_module._call_slot(current)][0],
            current_id,
        )
        self.assertEqual(websocket.close_calls[0][0], VOICE_TERMINAL_CLOSE_CODE)
        rollback_gateway.assert_awaited_once()
        run_pipeline.assert_not_awaited()


class VoiceEndEndpointTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        app_module.active_sessions.clear()
        app_module._session_tasks.clear()
        self.session = make_session()
        self.session_id = "voice-bot-session-test"
        self.test_config = replace(
            app_module.config,
            chat=replace(app_module.config.chat, target="player-one"),
        )

    async def asyncTearDown(self):
        app_module.active_sessions.clear()
        app_module._session_tasks.clear()

    def _seed_session(self):
        app_module.active_sessions[self.session_id] = self.session.model_dump(
            exclude_none=True
        )

    async def test_end_gateway_session_false_only_discards_local_session(self):
        self._seed_session()
        end_gateway = AsyncMock()

        with (
            patch.object(app_module, "config", self.test_config),
            patch.object(app_module, "end_voice_session", end_gateway),
        ):
            response = await app_module.end_session(
                FakeRequest(
                    {
                        "sessionId": self.session_id,
                        "endGatewaySession": False,
                    }
                )
            )

        end_gateway.assert_not_awaited()
        self.assertFalse(response["gatewaySessionEnded"])
        self.assertNotIn(self.session_id, app_module.active_sessions)

    async def test_end_gateway_session_defaults_to_true(self):
        self._seed_session()
        end_gateway = AsyncMock()

        with (
            patch.object(app_module, "config", self.test_config),
            patch.object(app_module, "end_voice_session", end_gateway),
        ):
            response = await app_module.end_session(
                FakeRequest({"sessionId": self.session_id})
            )

        end_gateway.assert_awaited_once()
        self.assertTrue(response["gatewaySessionEnded"])

    async def test_stale_instance_cannot_end_a_newer_local_session(self):
        self._seed_session()
        end_gateway = AsyncMock()

        with (
            patch.object(app_module, "config", self.test_config),
            patch.object(app_module, "end_voice_session", end_gateway),
            self.assertRaises(app_module.HTTPException) as raised,
        ):
            await app_module.end_session(
                FakeRequest(
                    {
                        "sessionId": self.session_id,
                        "sessionKey": self.session.session_key,
                        "callId": self.session.call_id,
                        "instanceId": "stale-instance",
                    }
                )
            )

        self.assertEqual(raised.exception.status_code, 404)
        end_gateway.assert_not_awaited()
        self.assertIn(self.session_id, app_module.active_sessions)

    async def test_stable_locators_alone_cannot_end_a_call(self):
        # The chat's session key and the call id are predictable: only the
        # call's own ids end it (voice_bot/auth.py).
        self._seed_session()
        end_gateway = AsyncMock()

        with (
            patch.object(app_module, "config", self.test_config),
            patch.object(app_module, "end_voice_session", end_gateway),
            self.assertRaises(app_module.HTTPException) as raised,
        ):
            await app_module.end_session(
                FakeRequest(
                    {
                        "sessionKey": self.session.session_key,
                        "callId": self.session.call_id,
                    }
                )
            )

        self.assertEqual(raised.exception.status_code, 404)
        end_gateway.assert_not_awaited()
        self.assertIn(self.session_id, app_module.active_sessions)

        with (
            patch.object(app_module, "config", self.test_config),
            patch.object(app_module, "end_voice_session", end_gateway),
        ):
            response = await app_module.end_session(
                FakeRequest({"sessionId": self.session_id})
            )

        end_gateway.assert_awaited_once()
        self.assertTrue(response["gatewaySessionEnded"])

    def test_end_gateway_session_accepts_snake_case_false(self):
        self.assertFalse(
            app_module._should_end_gateway_session({"end_gateway_session": False})
        )


class GatewaySessionOwnershipTests(unittest.IsolatedAsyncioTestCase):
    """A dropped call's cleanup must never end the gateway session a newer
    reconnect has already taken over for the same slot.

    The live incident: call 1's browser socket dropped, its pipeline began a
    delayed 12s gateway-session cleanup, the browser reconnected on the same
    slot mid-window, and the stale cleanup ended the gateway session the
    reconnect was about to use -- so the reconnect's ack 404'd and the call
    reported `voice_session_expired`.
    """

    async def asyncSetUp(self):
        app_module.active_sessions.clear()
        app_module._session_tasks.clear()
        for task in app_module._pending_session_expiry_tasks.values():
            task.cancel()
        app_module._pending_session_expiry_tasks.clear()
        self._ttl = app_module._PENDING_SESSION_TTL_SECONDS

    async def asyncTearDown(self):
        app_module._PENDING_SESSION_TTL_SECONDS = self._ttl
        for task in app_module._pending_session_expiry_tasks.values():
            task.cancel()
        app_module._pending_session_expiry_tasks.clear()
        app_module.active_sessions.clear()
        app_module._session_tasks.clear()

    def test_newer_reconnect_overrides_stale_cleanup_decision(self):
        # The decision function both the pipeline cleanup and the pending
        # expiry consult. It flips to "preserve" the instant a newer attempt
        # exists for the slot, without waiting for that reconnect to ack.
        session = make_session()
        dropped = {**session.model_dump(exclude_none=True), "_end_gateway_session": True}
        app_module.active_sessions["dropped-call"] = dropped
        app_module._stamp_attempt(dropped)
        # Sampled before any reconnect, the stale call would end the session.
        self.assertTrue(app_module._should_end_gateway_for(dropped))

        reconnect = {**session.model_dump(exclude_none=True), "_end_gateway_session": True}
        app_module.active_sessions["reconnect"] = reconnect
        app_module._stamp_attempt(reconnect)
        # Now the stale cleanup must stand down; only the reconnect owns it.
        self.assertFalse(app_module._should_end_gateway_for(dropped))
        self.assertTrue(app_module._should_end_gateway_for(reconnect))

    async def test_stale_attempt_teardown_preserves_newer_reconnect_gateway(self):
        # End-to-end through the real teardown path (the pending-session
        # expiry), driven only through `/start`. Fails before the fix: the
        # stale attempt ends the shared gateway session the reconnect owns.
        session = make_session()
        end_gateway = AsyncMock()
        test_config = replace(
            app_module.config,
            runtime=replace(app_module.config.runtime, boot_mode="live"),
            chat=replace(app_module.config.chat, target="player-one"),
        )
        with (
            patch.object(app_module, "config", test_config),
            patch.object(app_module, "_authorise_start"),
            patch.object(app_module, "end_voice_session", end_gateway),
        ):
            # Don't let the auto-armed timers fire while we set the race up.
            app_module._PENDING_SESSION_TTL_SECONDS = 3600.0
            prepared = {"preparedSession": True, "body": session.model_dump(exclude_none=True)}

            dropped = await app_module.start_session(FakeRequest(prepared))
            reconnect = await app_module.start_session(FakeRequest(prepared))
            # The reconnect's audio socket connects: cancel its pending timer
            # the way `websocket_endpoint` does on accept.
            app_module._cancel_pending_session_expiry(reconnect["sessionId"])

            # The dropped attempt's stale cleanup fires after the reconnect has
            # claimed the slot.
            dropped_id = dropped["sessionId"]
            dropped_record = app_module.active_sessions[dropped_id]
            dropped_session = SessionDescriptor.from_payload(dropped_record, test_config)
            app_module._PENDING_SESSION_TTL_SECONDS = 0.0
            app_module._arm_pending_session_expiry(dropped_id, dropped_session, dropped_record)
            await app_module._pending_session_expiry_tasks[dropped_id]

        end_gateway.assert_not_awaited()
        # The reconnect's own record (and thus its gateway session) survives.
        self.assertIn(reconnect["sessionId"], app_module.active_sessions)


if __name__ == "__main__":
    unittest.main()
