> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# audio_say: narration route, ElevenLabs voice settings, one owner for speech defaults (#802)

Lane `{v3}` for `{a80}`, 2026-09-24. Branch `lane/voice-v3`. Issue #802.

## What was wrong

- audio_say's `model` description named `eleven_turbo_v2_5` as the default, but a real call resolves explicit `model` > the agent's stored `ttsModel` (only when its `ttsProvider` is the provider chosen) > the tool's fallback. `voice_setup set_voice` and the Voice settings page both store `eleven_flash_v2_5`, so every configured agent rendered on Flash. Turbo was reached only by an agent with no voice config, and ElevenLabs lists Turbo as deprecated in favour of Flash.
- Four "defaults" existed: `voice/setup-tool.ts` (Flash, stored into voice-config.json), `voice/audio-say-tool.ts` (Turbo fallback), `gateway/server-methods/voice.ts` (Flash, live calls only), `tts/tts.ts` (`eleven_multilingual_v2`, `oc_tts` for messaging channels only, configured separately under `messages.tts`).
- audio_say sent no `voice_settings`, so every render used the voice's stored settings, and a take could not be reproduced setting by setting.
- A 403 `subscription_required` (for example `mp3_44100_192`, Creator tier and above) came back as a generic `tts_failed`, which reads as a key fault.
- The already_spoken guard from the report was already gone (`378d201f9`, #748).

## What changed

- `runtime/src/canon/voice-speech-models.ts` owns the per-provider speech defaults by purpose (`stt`, `reply` = Flash, `narration` = `eleven_v3`), the `"narration"` model alias and ElevenLabs' v3 stability presets (Creative 0, Natural 0.5, Robust 1, descriptive only). setup-tool, the live-call start and audio_say import it; the UI's `VoiceSettingsContext` defaults and the voice-bot's `config.py` env defaults are pinned by `voice-speech-models.test.ts`. audio_say's fallback moved from Turbo to Flash.
- audio_say: `model: "narration"` resolves to the agent's `narrationModel`, else `eleven_v3`. Optional ElevenLabs `stability`, `similarityBoost`, `style`, `speed` (numbers, validated against ElevenLabs' documented ranges before anything is billed); on the narration route the agent's `narrationStability` fills an unset stability. Only what is set is sent. The result echoes `model` and `voiceSettings` (what was sent; unlisted = the voice's own) so an approved read can be repeated. `plan_limit` (`subscription_required`, `feature_not_available`) and `out_of_credits` (402, `insufficient_credits`) are distinct errors. One call takes up to 4,000 characters (under OpenAI's 4,096 and v3's 5,000); no chunking. Output stays `mp3_44100_128`, which needs no plan.
- `runtime/src/voice/elevenlabs-api.ts`: failure reading (`detail.code`, else the legacy `detail.status`), `readElevenLabsVoice` (GET /v1/voices/{id}: `verified_languages`, `high_quality_base_model_ids`, stored `settings`), `readElevenLabsAccount` (GET /v1/user/subscription; a key without account read permission gets a plain `missing_permission` answer naming `user_read`).
- voice_setup: `narrationModel` and `narrationStability` on `set_voice` (no provider needed; stored as given like `ttsModel`, the alias itself refused), and `get_voice` / `get_account` actions.
- Request timeout: 30 s for a reply, 120 s for a narration render, meaning the narration route OR any `eleven_v3` render (an approved take is repeated by passing its model id explicitly, so both paths are long-form). A timeout now says "ElevenLabs TTS timed out after N s." instead of "aborted".
- Skills: a new deferred skill `voiceover` (reached from `media-production-router` and skills_search) holds the narration guidance: it points at the provider's prompting guide for the exact model rather than copying tag lists, keeps the stable rules, and takes new lessons in its notes. `audio-respond`, force-loaded in Speak back, keeps a one-line pointer so it stays lean. voice-setup covers the new settings and actions.

## Operator rulings (2026-09-24, via {a80})

- No stability default: the voice's own settings apply unless the call or the agent's `narrationStability` sets one.
- 120 s timeout for narration renders only; replies keep 30 s.
- Narration guidance lives in its own on-demand skill (`voiceover`), not in audio-respond.
- No narration-model field on the Voice page.

## Verified against ElevenLabs' docs (2026-09-24)

- Audio tags are free-form; the published list is examples ("Non-Exhaustive"). `[emphasized]` is in no list, and a live test found it left audible gaps. Tags go immediately before or after the segment they modify. v3: capitals increase emphasis, ellipses add pause and weight, no SSML `<break>`. https://elevenlabs.io/docs/best-practices/prompting/eleven-v3
- v3 is "not suitable for real-time or conversational use cases"; Flash is. No v3 latency figure is published. https://elevenlabs.io/docs/help-center/product/core-capabilities/text-to-speech/what-is-eleven-v3-alpha
- API price: v3 $0.10 per 1K characters, Flash/Turbo $0.05. https://elevenlabs.io/pricing/api
- Character limits: v3 5,000, Flash v2.5 40,000, Multilingual v2 10,000. Concurrency is tabled for Multilingual v2 and Flash only. https://elevenlabs.io/docs/overview/models
- Stability presets (UI names): Creative, Natural, Robust; "Robust reduces responsiveness to directional prompts". PVCs "not fully optimized for Eleven v3". Same voice IDs across models.
- Errors are `{ detail: { type, code, message, status, request_id, param } }`. https://elevenlabs.io/docs/eleven-api/resources/errors

## Unverified, deliberately not built on

- The API numbers behind the presets: 0 / 0.5 / 1 and v3 refusing other values (`invalid_ttd_stability`) come from two third-party sources, not ElevenLabs' docs.
- Whether a partial `voice_settings` keeps the voice's stored values for unsent fields or resets them to API defaults.
- Whether stability Natural keeps an accented PVC's accent on v3. The live read that did differed from the failing audio_say read in script, style, similarity and speed too, so there is NO narration stability default.
- Whether v3 honours `style` and `speed` on the TTS endpoint. The docs say v3 speed is also steered by tags.
- How long a long v3 render actually takes; 120 s is a budget, not a measurement. The skill still says to render a section per call.

## Current retrieval

- an internal note
- [voice pipeline](../../../concepts/projects/voice-pipeline.md)
