import json
import unittest
from unittest.mock import patch

import voice_bot.providers as providers_module
from voice_bot.config import (
    AppConfig,
    ChatConfig,
    ProviderConfig,
    RuntimeConfig,
    VoiceDefaults,
    load_config,
)
from voice_bot.failures import (
    VoiceConfigurationError,
    build_rtvi_error_message,
    classify_voice_failure,
    is_terminal_provider_error,
    validate_voice_session_configuration,
)
from voice_bot.models import SessionDescriptor


def make_config() -> AppConfig:
    return AppConfig(
        runtime=RuntimeConfig(
            host="127.0.0.1",
            port=7860,
            log_level="info",
            log_path=None,
            boot_mode="live",
        ),
        chat=ChatConfig(
            target="player-one",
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
            stt_base_url=None,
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
        self.assertIn("Accounts page", raised.exception.failure.guidance)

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

    def test_an_openai_call_needs_no_speech_model_named(self):
        # The voice-bot speaks OpenAI with a model of its own, so its session check
        # does not ask for one, realtime or not.
        validate_voice_session_configuration(make_session(tts_model=""), make_config())
        validate_voice_session_configuration(
            make_session(realtime_mode=True, realtime_voice="marin", tts_model=""), make_config()
        )
        with self.assertRaises(VoiceConfigurationError) as raised:
            validate_voice_session_configuration(
                make_session(tts_provider="elevenlabs", tts_model="", tts_voice_id="v"), make_config()
            )
        self.assertEqual(raised.exception.failure.code, "voice_provider_model_missing")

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

    def test_realtime_runs_on_the_session_key_from_the_connection(self):
        session = make_session(
            realtime_mode=True,
            stt_api_key=None,
            tts_api_key="session-openai-key",  # secret-scan-ok: test fixture
        )
        config = make_config()

        with patch.object(
            providers_module,
            "FastVoiceRealtimeLLMService",
            return_value=object(),
        ) as service:
            providers_module.build_realtime_service(session, config)

        self.assertEqual(service.call_args.kwargs["api_key"], "session-openai-key")

    def test_a_call_with_no_key_fails_and_no_environment_key_stands_in(self):
        # VOICE_STT_API_KEY and VOICE_TTS_API_KEY were retired (one provider
        # connection, phase 6): the key comes only with the call.
        session = make_session(
            realtime_mode=True,
            stt_api_key=None,
            tts_api_key=None,
        )
        with patch.dict(
            "os.environ",
            {"VOICE_STT_API_KEY": "environment-key", "VOICE_TTS_API_KEY": "environment-key"},  # secret-scan-ok: test fixture
        ):
            config = load_config()
        self.assertFalse(hasattr(config.providers, "stt_api_key"))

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
        self.assertIn("Accounts page", data["guidance"])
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

    def test_an_xai_403_names_credit_and_permissions(self):
        # mai, 2026-11-16: xAI refused both sockets of a call with a bare 403, and the key was out of credit; the
        # message only said to replace the key.
        session = make_session(
            stt_provider="xai",
            stt_model="grok-voice-transcribe-2.0",
            tts_provider="xai",
            tts_model="grok-tts",
        )
        failure = classify_voice_failure(
            "Unable to connect to xAI STT: server rejected WebSocket connection: HTTP 403",
            session,
        )

        self.assertEqual(failure.code, "voice_provider_permission_denied")
        self.assertEqual(failure.provider, "xai")
        self.assertTrue(failure.terminal)
        self.assertEqual(
            failure.message,
            "xAI refused the call: its key may be out of credit or not allowed to use voice.",
        )
        self.assertIn("credits and spending limit", failure.guidance)
        self.assertIn("speech-to-text and text-to-speech", failure.guidance)
        self.assertNotIn("Replace", failure.guidance)

        # The speaking socket's 403 names no provider; the call's own provider decides.
        tts = classify_voice_failure(
            "Unknown error occurred: server rejected WebSocket connection: HTTP 403", session
        )
        self.assertEqual(tts.message, failure.message)

    def test_another_providers_403_still_asks_for_a_key_that_can_use_voice(self):
        failure = classify_voice_failure(
            "OpenAI returned HTTP 403 forbidden",
            make_session(),
        )

        self.assertEqual(failure.code, "voice_provider_permission_denied")
        self.assertEqual(
            failure.message,
            "OpenAI does not allow this API key to use the selected voice service.",
        )
        self.assertIn("Replace the OpenAI API key", failure.guidance)

    def test_a_model_openai_no_longer_serves_ends_the_call_and_says_so(self):
        # OpenAI's own words for one, code and message; no "model not found" in them.
        error = (
            "OpenAI Realtime TTS error [model_not_found]: The model `gpt-4o-mini-tts` does not exist "
            "or you do not have access to it."
        )
        self.assertTrue(is_terminal_provider_error(error))
        self.assertEqual(classify_voice_failure(error, make_session()).code, "voice_provider_selection_invalid")

    def test_missing_runtime_key_is_terminal(self):
        self.assertTrue(is_terminal_provider_error("Missing STT API key"))


if __name__ == "__main__":
    unittest.main()
