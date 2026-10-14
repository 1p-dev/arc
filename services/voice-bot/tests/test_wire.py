import os
import unittest
from unittest.mock import patch

from voice_bot.chat.player_one import build_llm_service
from voice_bot.config import ChatConfig, load_config
from voice_bot.models import SessionDescriptor
from voice_bot.wire import (
    PLAYER_ONE_CHAT_TARGET,
    PLAYER_ONE_HEADER_PREFIX,
    LEGACY_CHAT_TARGET,
    LEGACY_HEADER_PREFIX,
    ROUTING_SURFACE_HEADER,
    TUNNEL_API_KEY,
    gateway_headers,
    gateway_token,
    is_player_one_target,
    normalise_chat_target,
    paired_header,
    read_env,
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
    """One voice-bot serves a whole cluster, so every paired header goes out in
    both spellings with identical values: an old gateway reads the twin it
    knows, a new one prefers the Player One twin and gets the same value."""

    def test_emits_both_spellings_of_every_paired_header(self):
        headers = gateway_headers(descriptor())

        player_one = {k: v for k, v in headers.items() if k.startswith(PLAYER_ONE_HEADER_PREFIX)}
        legacy = {k: v for k, v in headers.items() if k.startswith(LEGACY_HEADER_PREFIX)}

        # Every legacy name has an Easy twin carrying the same value.
        self.assertTrue(legacy)
        for name, value in legacy.items():
            twin = PLAYER_ONE_HEADER_PREFIX + name[len(LEGACY_HEADER_PREFIX):]
            self.assertIn(twin, player_one)
            self.assertEqual(player_one[twin], value)

        # And the only Player One name without a legacy twin is the born-Player-One one.
        unpaired = {
            name
            for name in player_one
            if LEGACY_HEADER_PREFIX + name[len(PLAYER_ONE_HEADER_PREFIX):] not in legacy
        }
        self.assertEqual(unpaired, {ROUTING_SURFACE_HEADER})

    def test_carries_the_session_the_agent_and_the_transport(self):
        headers = gateway_headers(descriptor())
        self.assertEqual(headers["x-player-one-session-key"], "agent:main:voice:abc")
        self.assertEqual(headers["x-player-one-session-key"], "agent:main:voice:abc")
        self.assertEqual(headers["x-player-one-agent-id"], "main")
        self.assertEqual(headers["x-player-one-agent-id"], "main")
        self.assertEqual(headers["x-player-one-transport"], "voice")
        self.assertEqual(headers["x-player-one-transport"], "voice")
        self.assertEqual(headers[ROUTING_SURFACE_HEADER], "voice")

    def test_voice_model_pins_are_paired_too_and_are_opt_in(self):
        session = descriptor(voice_model="gpt-4o-realtime", voice_model_provider="openai")

        without = gateway_headers(session)
        self.assertNotIn("x-player-one-voice-model", without)
        self.assertNotIn("x-player-one-voice-model", without)

        with_pin = gateway_headers(session, include_voice_model=True)
        self.assertEqual(with_pin["x-player-one-voice-model"], "gpt-4o-realtime")
        self.assertEqual(with_pin["x-player-one-voice-model"], "gpt-4o-realtime")
        self.assertEqual(with_pin["x-player-one-voice-model-provider"], "openai")
        self.assertEqual(with_pin["x-player-one-voice-model-provider"], "openai")

    def test_a_provider_without_a_model_sends_neither_pin(self):
        session = descriptor(voice_model_provider="openai")
        headers = gateway_headers(session, include_voice_model=True)
        self.assertNotIn("x-player-one-voice-model-provider", headers)
        self.assertNotIn("x-player-one-voice-model-provider", headers)

    def test_paired_header_is_the_one_place_a_pair_is_written(self):
        self.assertEqual(
            paired_header("thing", "value"),
            {"x-player-one-thing": "value", "x-player-one-thing": "value"},
        )

    def test_the_spoken_turn_sends_the_headers_from_the_helper(self):
        # The control for the helper: the LLM service the bot actually builds
        # must carry them, or the pairing is true only in this test file.
        session = descriptor(voice_model="gpt-4o-realtime", voice_model_provider="openai")
        config = load_config()
        service = build_llm_service(session, config)
        sent = service._client.default_headers  # noqa: SLF001 -- the built client
        for name, value in gateway_headers(session, include_voice_model=True).items():
            self.assertEqual(sent.get(name), value, name)


class EnvPrecedenceTest(unittest.TestCase):
    def test_the_player_one_name_wins_when_both_are_set(self):
        with patch.dict(
            os.environ,
            {"PLAYER_ONE_GATEWAY_TOKEN": "player-one-value", "PLAYER_ONE_GATEWAY_TOKEN": "legacy-value"},
            clear=False,
        ):
            self.assertEqual(gateway_token(), "player-one-value")

    def test_the_legacy_name_still_works_on_its_own(self):
        env = dict(os.environ)
        env.pop("PLAYER_ONE_GATEWAY_TOKEN", None)
        env["PLAYER_ONE_GATEWAY_TOKEN"] = "legacy-value"
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(gateway_token(), "legacy-value")

    def test_neither_set_is_none(self):
        env = dict(os.environ)
        env.pop("PLAYER_ONE_GATEWAY_TOKEN", None)
        env.pop("PLAYER_ONE_GATEWAY_TOKEN", None)
        with patch.dict(os.environ, env, clear=True):
            self.assertIsNone(gateway_token())

    def test_an_empty_player_one_value_is_still_a_choice(self):
        # An explicitly empty variable means "no token", not "fall through to
        # the old one" -- otherwise clearing the Player One name silently revives a
        # stale legacy token.
        with patch.dict(
            os.environ,
            {"PLAYER_ONE_GATEWAY_TOKEN": "", "PLAYER_ONE_GATEWAY_TOKEN": "legacy-value"},
            clear=False,
        ):
            self.assertEqual(read_env("PLAYER_ONE_GATEWAY_TOKEN", "PLAYER_ONE_GATEWAY_TOKEN"), "")

    def test_read_env_without_an_alias(self):
        with patch.dict(os.environ, {"PLAYER_ONE_ONLY_NAME": "value"}, clear=False):
            self.assertEqual(read_env("PLAYER_ONE_ONLY_NAME"), "value")
            self.assertIsNone(read_env("PLAYER_ONE_ABSENT_NAME"))


class ChatTargetAliasTest(unittest.TestCase):
    def test_player_one_is_the_same_target_as_player_one(self):
        self.assertTrue(is_player_one_target(PLAYER_ONE_CHAT_TARGET))
        self.assertTrue(is_player_one_target(LEGACY_CHAT_TARGET))
        self.assertTrue(is_player_one_target("  Player One  "))
        self.assertTrue(is_player_one_target("PLAYER_ONE"))

    def test_another_target_is_not_player_one(self):
        self.assertFalse(is_player_one_target("openai"))
        self.assertFalse(is_player_one_target(""))
        self.assertFalse(is_player_one_target(None))

    def test_normalisation_canonicalises_to_player_one_and_leaves_others_alone(self):
        self.assertEqual(normalise_chat_target("player_one"), "player_one")
        self.assertEqual(normalise_chat_target("player_one"), "player_one")
        self.assertEqual(normalise_chat_target(" OpenAI "), "openai")

    def test_load_config_canonicalises_the_legacy_env_value(self):
        with patch.dict(os.environ, {"VOICE_CHAT_TARGET": "player_one"}, clear=False):
            self.assertEqual(load_config().chat.target, "player_one")

    def test_load_config_defaults_to_player_one(self):
        env = dict(os.environ)
        env.pop("VOICE_CHAT_TARGET", None)
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(load_config().chat.target, "player_one")

    def test_a_directly_built_config_still_reads_either_name(self):
        # `ChatConfig` is built directly in several places, so the predicate --
        # not a normalise-once at load time -- is what makes the alias true.
        legacy = ChatConfig(
            target="player_one", api_base_url="http://x/v1", api_key=None, default_model=None
        )
        self.assertTrue(is_player_one_target(legacy.target))


class TunnelApiKeyTest(unittest.TestCase):
    def test_the_placeholder_is_not_a_matched_value(self):
        # The OpenAI SDK requires an api_key; the gateway rebuilds
        # `Authorization` from its own token and copies only the wire headers,
        # so this string is never matched at either end. Pinned so a reader
        # does not mistake it for a credential.
        self.assertEqual(TUNNEL_API_KEY, "player-one-tunnel")


if __name__ == "__main__":
    unittest.main()
