import json
import unittest
from dataclasses import replace
from unittest.mock import patch

import voice_bot.providers as providers_module
from voice_bot.config import (
    AppConfig,
    ChatConfig,
    ProviderConfig,
    RuntimeConfig,
    VoiceDefaults,
)
from voice_bot.failures import (
    VoiceConfigurationError,
    build_rtvi_error_message,
    classify_voice_failure,
    is_terminal_provider_error,
    validate_voice_session_configuration,
)
from voice_bot.models import SessionDescriptor


def make_config(
    *,
    stt_api_key: str | None = None,
    tts_api_key: str | None = None,
) -> AppConfig:
    return AppConfig(
        runtime=RuntimeConfig(
            host="127.0.0.1",
            port=7860,
            log_level="info",
            log_path=None,
            boot_mode="live",
            auth_secret=None,
        ),
        chat=ChatConfig(
            target="player_one",
            api_base_url="http://gateway.test/v1",
            api_key=None,
            default_model="test-model",
        ),
        defaults=VoiceDefaults(
            agent_id="main",
            llm_provider="openai-compatible",
            llm_model="test-model",
            stt_provider="openai",
            stt_model="gpt-4o-mini-transcribe",
            stt_language="en",
            tts_provider="openai",
            tts_model="gpt-4o-mini-tts",
            tts_voice_id="alloy",
            tts_instructions=None,
        ),
        providers=ProviderConfig(
            stt_api_key=stt_api_key,  # secret-scan-ok: test fixture parameter
            stt_base_url=None,
            tts_api_key=tts_api_key,  # secret-scan-ok: test fixture parameter
            tts_base_url=None,
        ),
    )


def make_session(**overrides) -> SessionDescriptor:
    values = {
        "agent_id": "main",
        "session_key": "agent:main:test",
        "llm_provider": "openai-compatible",
        "llm_model": "test-model",
        "stt_provider": "openai",
        "stt_model": "gpt-4o-mini-transcribe",
        "stt_language": "en",
        "stt_api_key": "openai-test-key",
        "tts_provider": "openai",
        "tts_model": "gpt-4o-mini-tts",
        "tts_voice_id": "alloy",
        "tts_api_key": "openai-test-key",
    }
    values.update(overrides)
    return SessionDescriptor(**values)


class VoiceConfigurationValidationTests(unittest.TestCase):
    def test_missing_provider_credential_fails_before_socket_start(self):
        session = make_session(
            stt_provider="elevenlabs",
            stt_model="scribe_v2_realtime",
            stt_api_key=None,
        )

        with self.assertRaises(VoiceConfigurationError) as raised:
            validate_voice_session_configuration(session, make_config())

        self.assertEqual(raised.exception.failure.code, "voice_provider_missing_credential")
        self.assertEqual(raised.exception.failure.provider, "elevenlabs")
        self.assertIn("Voice settings", raised.exception.failure.guidance)

    def test_cross_provider_model_is_rejected(self):
        session = make_session(
            tts_provider="elevenlabs",
            tts_model="gpt-4o-mini-tts",
            tts_voice_id="elevenlabs-voice-id",
            tts_api_key="elevenlabs-test-key",  # secret-scan-ok: test fixture
        )

        with self.assertRaises(VoiceConfigurationError) as raised:
            validate_voice_session_configuration(session, make_config())

        self.assertEqual(raised.exception.failure.code, "voice_provider_model_mismatch")
        self.assertEqual(raised.exception.failure.provider, "elevenlabs")

    def test_realtime_rejects_mixed_speech_providers(self):
        session = make_session(
            realtime_mode=True,
            stt_provider="openai",
            tts_provider="elevenlabs",
            tts_model="eleven_flash_v2_5",
            tts_voice_id="elevenlabs-voice-id",
            tts_api_key="elevenlabs-test-key",  # secret-scan-ok: test fixture
        )

        with self.assertRaises(VoiceConfigurationError) as raised:
            validate_voice_session_configuration(session, make_config())

        self.assertEqual(raised.exception.failure.code, "voice_realtime_provider_mismatch")

    def test_realtime_accepts_one_openai_key_for_the_unified_connection(self):
        session = make_session(
            realtime_mode=True,
            stt_api_key=None,
            tts_api_key="openai-test-key",  # secret-scan-ok: test fixture
        )

        validate_voice_session_configuration(session, make_config())

    def test_realtime_rejects_a_legacy_non_realtime_voice(self):
        session = make_session(
            realtime_mode=True,
            realtime_voice="nova",
        )

        with self.assertRaises(VoiceConfigurationError) as raised:
            validate_voice_session_configuration(session, make_config())

        self.assertEqual(raised.exception.failure.code, "voice_realtime_voice_invalid")

    def test_realtime_accepts_current_realtime_voice(self):
        session = make_session(
            realtime_mode=True,
            realtime_voice="cedar",
        )

        validate_voice_session_configuration(session, make_config())

    def test_realtime_prefers_a_valid_session_key_over_untyped_env_fallbacks(self):
        session = make_session(
            realtime_mode=True,
            stt_api_key=None,
            tts_api_key="session-openai-key",  # secret-scan-ok: test fixture
        )
        config = make_config(
            stt_api_key="environment-key-for-another-provider",  # secret-scan-ok: test fixture
            tts_api_key=None,
        )
        config = replace(
            config,
            defaults=replace(config.defaults, stt_provider="elevenlabs"),
        )

        with patch.object(
            providers_module,
            "OpenAIRealtimeLLMService",
            return_value=object(),
        ) as service:
            providers_module.build_realtime_service(session, config)

        self.assertEqual(service.call_args.kwargs["api_key"], "session-openai-key")

    def test_realtime_rejects_an_env_key_owned_by_another_provider(self):
        session = make_session(
            realtime_mode=True,
            stt_api_key=None,
            tts_api_key=None,
        )
        config = make_config(stt_api_key="environment-elevenlabs-key")  # secret-scan-ok: test fixture
        config = replace(
            config,
            defaults=replace(config.defaults, stt_provider="elevenlabs"),
        )

        with self.assertRaises(VoiceConfigurationError) as raised:
            validate_voice_session_configuration(session, config)

        self.assertEqual(
            raised.exception.failure.code,
            "voice_provider_missing_credential",
        )


class VoiceFailureClassificationTests(unittest.TestCase):
    def test_authentication_error_is_safe_and_actionable(self):
        secret = "provider-secret-that-must-not-reach-the-browser"  # secret-scan-ok: test fixture
        failure = classify_voice_failure(
            RuntimeError(f"OpenAI returned 401 invalid_api_key: {secret}"),
            make_session(),
        )
        payload = build_rtvi_error_message(failure)
        data = json.loads(payload)["data"]

        self.assertEqual(data["code"], "voice_provider_authentication_failed")
        self.assertEqual(data["provider"], "openai")
        self.assertTrue(data["terminal"])
        self.assertIn("Voice settings", data["guidance"])
        self.assertNotIn(secret, payload)
        self.assertNotIn("invalid_api_key", payload)

    def test_quota_error_points_to_provider_billing(self):
        failure = classify_voice_failure(
            "ElevenLabs insufficient credits for this request",
            make_session(
                stt_provider="elevenlabs",
                stt_model="scribe_v2_realtime",
                tts_provider="elevenlabs",
                tts_model="eleven_flash_v2_5",
            ),
        )

        self.assertEqual(failure.code, "voice_provider_quota_exhausted")
        self.assertEqual(failure.provider, "elevenlabs")
        self.assertIn("billing", failure.guidance)

    def test_missing_runtime_key_is_terminal(self):
        self.assertTrue(is_terminal_provider_error("Missing STT API key"))


if __name__ == "__main__":
    unittest.main()
