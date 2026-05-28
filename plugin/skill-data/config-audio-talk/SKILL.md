---
name: config-audio-talk
description: "Writing to `audio.*`, `talk.*`, `broadcast.*` (and the embedded `messages.tts.*` TTS config). Covers transcription command, Talk-mode voice/model/output, ElevenLabs/OpenAI/Edge/Microsoft TTS providers, and broadcast fan-out routing. Read before enabling voice, before rotating a voice API key, before configuring broadcast distribution."
parent: config-safety
metadata:
  openclaw:
    emoji: "\U0001F50A"
disable-model-invocation: true
---

# `audio.*`, `talk.*`, `broadcast.*`, `messages.tts.*`

Schemas in [openclaw/src/config/zod-schema.core.ts](../../../openclaw/src/config/zod-schema.core.ts) (`TtsConfigSchema`, `TranscribeAudioSchema`, `BroadcastSchema`) and [openclaw/src/config/zod-schema.agents.ts](../../../openclaw/src/config/zod-schema.agents.ts) (`AudioSchema`, `BroadcastSchema`).

## `audio.transcription`

```jsonc
{
  "audio": {
    "transcription": {
      "command": ["whisper-cli", "--model", "small", "{input}"],   // required if set; first token must be safe executable
      "timeoutSeconds": 60                                          // positive int
    }
  }
}
```

`AudioSchema` is strict. `transcription.command[0]` is validated by `isSafeExecutableValue` -- unsafe path/name (shell-injection patterns, dangerous chars) is rejected.

Use a pinned absolute path or a known-safe binary on PATH.

## `talk.*` -- voice synthesis (Talk mode)

```
talk.provider                            -- active Talk provider id (e.g. "elevenlabs")
talk.providers.<id>.voiceId
talk.providers.<id>.voiceAliases         -- map for Talk directives
talk.providers.<id>.modelId
talk.providers.<id>.outputFormat
talk.providers.<id>.apiKey               -- SecretRef preferred
talk.interruptOnSpeech                   -- default true
talk.silenceTimeoutMs                    -- ms of user silence before finalize
```

Legacy ElevenLabs-only keys (kept for migration; prefer the keyed form):

```
talk.voiceId       -- use talk.providers.elevenlabs.voiceId
talk.voiceAliases  -- use talk.providers.elevenlabs.voiceAliases
talk.modelId       -- use talk.providers.elevenlabs.modelId
talk.outputFormat  -- use talk.providers.elevenlabs.outputFormat
talk.apiKey        -- use talk.providers.elevenlabs.apiKey (fallback ELEVENLABS_API_KEY)
```

Don't add new writes under the legacy keys. Use `talk.providers.<id>.*`.

## `messages.tts.*` -- TTS for non-Talk text replies

`TtsConfigSchema` is strict and shared with `messages.tts`. Top-level keys:

```
tts.auto         -- "off" | "always" | "inbound" | "tagged"
tts.enabled
tts.mode         -- "final" | "all"
tts.provider     -- non-empty string (provider id)
tts.summaryModel
tts.modelOverrides.{enabled,allowText,allowProvider,allowVoice,allowModelId,allowVoiceSettings,allowNormalization,allowSeed}
tts.elevenlabs.{apiKey,baseUrl,voiceId,modelId,seed,applyTextNormalization,languageCode,voiceSettings}
tts.elevenlabs.voiceSettings.{stability,similarityBoost,style,useSpeakerBoost,speed}
tts.openai.{apiKey,baseUrl,model,voice,speed,instructions}
tts.edge.{enabled,voice,lang,outputFormat,pitch,rate,volume,saveSubtitles,proxy,timeoutMs}
tts.microsoft.{enabled,voice,lang,outputFormat,pitch,rate,volume,saveSubtitles,proxy,timeoutMs}
tts.prefsPath
tts.maxTextLength    -- positive int
tts.timeoutMs        -- 1000..120000
```

### Numeric bounds

- `voiceSettings.stability`, `voiceSettings.similarityBoost`, `voiceSettings.style`: 0..1.
- `voiceSettings.speed`: 0.5..2.
- `openai.speed`: 0.25..4.
- `openai.elevenlabs.seed`: 0..4294967295 (uint32).
- `edge.timeoutMs`, `microsoft.timeoutMs`, top-level `timeoutMs`: 1000..120000.

Out-of-range values fail load.

### Sensitive fields

`elevenlabs.apiKey` and `openai.apiKey` are marked sensitive. Always SecretRef.

## `broadcast.*`

```jsonc
{
  "broadcast": {
    "strategy": "parallel",     // "parallel" | "sequential"
    "<source-peer-id>": ["<dest-peer-id>", "<dest-peer-id>"]
    // additional keys are destination arrays (catchall)
  }
}
```

`BroadcastSchema` has `strategy` typed and a `catchall(z.array(z.string()))` for arbitrary source keys. Source key = source peer id; value = destination peer ids array.

**Audit aggressively.** Broadcast amplifies one inbound message to many destinations. Wrong key = unintended fan-out. Keep lists explicit and reviewed.

## Common writes

### Set Talk to use ElevenLabs

```bash
openclaw config set --batch-json '[
  {"path":"talk.provider","value":"elevenlabs"},
  {"path":"talk.providers.elevenlabs.voiceId","value":"EXAVITQu4vr4xnSDxMaL"},
  {"path":"talk.providers.elevenlabs.apiKey","ref":{"source":"env","provider":"default","id":"ELEVENLABS_API_KEY"}}
]' --dry-run
```

### Enable TTS for tagged messages only

```bash
openclaw config set --batch-json '[
  {"path":"messages.tts.enabled","value":true},
  {"path":"messages.tts.auto","value":"tagged"},
  {"path":"messages.tts.provider","value":"openai"},
  {"path":"messages.tts.openai.voice","value":"alloy"}
]' --strict-json --dry-run
```

### Set up a broadcast

```bash
openclaw config set broadcast '{"strategy":"parallel","telegram:operator-main":["slack:C0123","discord:9876"]}' --strict-json --dry-run
```

## Restart impact

Provider changes (`tts.provider`, `talk.provider`) take effect on next outbound. Voice/voice-settings hot-applies.

## Failure modes

- **`transcription.command[0]` unsafe.** Use absolute path, no shell metachars.
- **`voiceSettings.stability: 1.5`.** Out of 0..1 range. Load fails.
- **Legacy `talk.apiKey` and new `talk.providers.elevenlabs.apiKey` both set.** New keyed form takes precedence; legacy is ignored. Stick to keyed.
- **Broadcast source key typo.** Schema accepts any string. Silently no-op at runtime. Verify the source peer id.
