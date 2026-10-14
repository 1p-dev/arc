import os
import unittest
from unittest.mock import patch

from voice_bot.chat.player_one import build_llm_service
from voice_bot.config import load_config
from voice_bot.models import SessionDescriptor
from voice_bot.wire import (
    PLAYER_ONE_CHAT_TARGET,
    PLAYER_ONE_HEADER_PREFIX,
    ROUTING_SURFACE_HEADER,
    TUNNEL_API_KEY,
    gateway_headers,
    gateway_token,
    is_player_one_target,
    normalise_chat_target,
)


def descriptor(**overrides):
    values = {
        "agent_id": "main",
        "session_key": "agent:main:voice:abc",
        "gateway_id": "gw-1",
        "llm_provider": "openai-compatible",
        "stt_provider": "openai",
        "stt_model": "gpt-4o-mini-transcribe",
        "stt_language": "en",
        "tts_provider": "openai",
        "tts_model": "gpt-4o-mini-tts",
    }
    values.update(overrides)
    return SessionDescriptor(**values)


class GatewayHeadersTest(unittest.TestCase):
    def test_every_header_is_under_the_player_one_prefix(self):
        headers = gateway_headers(descriptor(voice_model="gpt-4o-realtime", voice_model_provider="openai"), include_voice_model=True)
        self.assertTrue(headers)
        for name in headers:
            self.assertTrue(name.startswith(PLAYER_ONE_HEADER_PREFIX), name)

    def test_carries_the_session_the_agent_and_the_transport(self):
        headers = gateway_headers(descriptor())
        self.assertEqual(headers["x-player-one-session-key"], "agent:main:voice:abc")
        self.assertEqual(headers["x-player-one-agent-id"], "main")
        self.assertEqual(headers["x-player-one-transport"], "voice")
        self.assertEqual(headers[ROUTING_SURFACE_HEADER], "voice")

    def test_voice_model_pins_are_opt_in(self):
        session = descriptor(voice_model="gpt-4o-realtime", voice_model_provider="openai")

        without = gateway_headers(session)
        self.assertNotIn("x-player-one-voice-model", without)

        with_pin = gateway_headers(session, include_voice_model=True)
        self.assertEqual(with_pin["x-player-one-voice-model"], "gpt-4o-realtime")
        self.assertEqual(with_pin["x-player-one-voice-model-provider"], "openai")

    def test_a_provider_without_a_model_sends_neither_pin(self):
        session = descriptor(voice_model_provider="openai")
        headers = gateway_headers(session, include_voice_model=True)
        self.assertNotIn("x-player-one-voice-model-provider", headers)

    def test_the_spoken_turn_sends_the_headers_from_the_helper(self):
        # The control for the helper: the LLM service the bot actually builds
        # must carry them, or the headers are true only in this test file.
        session = descriptor(voice_model="gpt-4o-realtime", voice_model_provider="openai")
        config = load_config()
        service = build_llm_service(session, config)
        sent = service._client.default_headers  # noqa: SLF001 -- the built client
        for name, value in gateway_headers(session, include_voice_model=True).items():
            self.assertEqual(sent.get(name), value, name)


class GatewayTokenTest(unittest.TestCase):
    def test_reads_the_player_one_name(self):
        with patch.dict(os.environ, {"PLAYER_ONE_GATEWAY_TOKEN": "player-one-value"}, clear=False):
            self.assertEqual(gateway_token(), "player-one-value")

    def test_unset_is_none(self):
        env = dict(os.environ)
        env.pop("PLAYER_ONE_GATEWAY_TOKEN", None)
        with patch.dict(os.environ, env, clear=True):
            self.assertIsNone(gateway_token())


class ChatTargetTest(unittest.TestCase):
    def test_player_one_is_the_player_one_target(self):
        self.assertTrue(is_player_one_target(PLAYER_ONE_CHAT_TARGET))
        self.assertTrue(is_player_one_target("  Player-One  "))

    def test_another_target_is_not_player_one(self):
        self.assertFalse(is_player_one_target("openai"))
        self.assertFalse(is_player_one_target(""))
        self.assertFalse(is_player_one_target(None))

    def test_normalisation_trims_and_lowers(self):
        self.assertEqual(normalise_chat_target(" Player-One "), "player-one")
        self.assertEqual(normalise_chat_target(" OpenAI "), "openai")

    def test_load_config_defaults_to_player_one(self):
        env = dict(os.environ)
        env.pop("VOICE_CHAT_TARGET", None)
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(load_config().chat.target, "player-one")


class TunnelApiKeyTest(unittest.TestCase):
    def test_the_placeholder_is_not_a_matched_value(self):
        # The OpenAI SDK requires an api_key; the gateway rebuilds
        # `Authorization` from its own token and copies only the wire headers,
        # so this string is never matched at either end. Pinned so a reader
        # does not mistake it for a credential.
        self.assertEqual(TUNNEL_API_KEY, "player-one-tunnel")


if __name__ == "__main__":
    unittest.main()
