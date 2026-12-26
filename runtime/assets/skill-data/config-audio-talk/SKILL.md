---
name: config-audio-talk
description: "Writing to `audio.*`, `talk.*`, `broadcast.*` (and the embedded `messages.tts.*` TTS config). Covers transcription command, Talk-mode voice/model/output, ElevenLabs/OpenAI/Edge/Microsoft TTS providers, and broadcast fan-out routing. Read before enabling voice, before configuring broadcast distribution. Voice keeps no key here: it speaks on the provider's connection (Admin → Accounts & Pools)."
parent: config-safety
metadata:
  player-one:
    emoji: "\U0001F50A"
disable-model-invocation: true
---

# `audio.*`, `talk.*`, `broadcast.*`, `messages.tts.*`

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
talk.interruptOnSpeech                   -- default true
talk.silenceTimeoutMs                    -- ms of user silence before finalize
```

Legacy ElevenLabs-only keys (kept for migration; prefer the keyed form):

```
talk.voiceId       -- use talk.providers.elevenlabs.voiceId
talk.voiceAliases  -- use talk.providers.elevenlabs.voiceAliases
talk.modelId       -- use talk.providers.elevenlabs.modelId
talk.outputFormat  -- use talk.providers.elevenlabs.outputFormat
```

Don't add new writes under the legacy keys. Use `talk.providers.<id>.*`.

Talk takes no key or endpoint of its own: it speaks on the provider's connection, made once on the Accounts page (Admin → Accounts & Pools) or with the `providers` tool. `talk.apiKey`, `talk.providers.<id>.apiKey` and `talk.providers.<id>.baseUrl` were retired and are removed on load; neither `ELEVENLABS_API_KEY` nor the shell's profile files are read.

## `messages.tts.*` -- TTS for non-Talk text replies

`TtsConfigSchema` is strict and shared with `messages.tts`. Top-level keys:

```
tts.auto         -- "off" | "always" | "inbound" | "tagged"
tts.enabled
tts.mode         -- "final" | "all"
tts.provider     -- non-empty string (provider id)
tts.summaryModel
tts.modelOverrides.{enabled,allowText,allowProvider,allowVoice,allowModelId,allowVoiceSettings,allowNormalization,allowSeed}
tts.elevenlabs.{voiceId,modelId,seed,applyTextNormalization,languageCode,voiceSettings}
tts.elevenlabs.voiceSettings.{stability,similarityBoost,style,useSpeakerBoost,speed}
tts.openai.{model,voice,speed,instructions}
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

### Keys and endpoints: the provider's connection

ElevenLabs and OpenAI speak on their provider's connection (Admin → Accounts & Pools): its API key and endpoint, through the provider access seam, and nothing in this block. `tts.elevenlabs.apiKey` and `.baseUrl`, and `tts.openai.apiKey` and `.baseUrl`, were retired with the voice key store (on `messages.tts`, on Discord's `voice.tts`, and on the telephony plugin's `tts`); a stored copy is removed on load, and no environment key (`OPENAI_API_KEY`, `ELEVENLABS_API_KEY`, `XI_API_KEY`) or `OPENAI_TTS_BASE_URL` is read. A provider chosen in `tts.provider` whose connection cannot serve says so, with the Accounts page, and is never swapped for another voice. The telephony plugin's `streaming.openaiApiKey` went the same way: its Realtime transcription runs on the OpenAI connection.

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

```
site_admin({
  action: "update_config",
  section: "talk",
  updates: {
    provider: "elevenlabs",
    providers: {
      elevenlabs: {
        voiceId: "EXAVITQu4vr4xnSDxMaL"
      }
    }
  }
})
```

### Enable TTS for tagged messages only

```
site_admin({
  action: "update_config",
  section: "messages",
  updates: {
    tts: {
      enabled: true,
      auto: "tagged",
      provider: "openai",
      openai: { voice: "alloy" }
    }
  }
})
```

### Set up a broadcast

```
site_admin({
  action: "update_config",
  section: "broadcast",
  updates: {
    strategy: "parallel",
    "telegram:operator-main": ["slack:C0123", "discord:9876"]
  }
})
```

## Restart impact

Provider changes (`tts.provider`, `talk.provider`) take effect on next outbound. Voice/voice-settings hot-applies.

## Failure modes

- **`transcription.command[0]` unsafe.** Use absolute path, no shell metachars.
- **`voiceSettings.stability: 1.5`.** Out of 0..1 range. Load fails.
- **A speech or Talk key written into the config.** `talk.apiKey`, `talk.providers.<id>.apiKey` and `tts.<provider>.apiKey` were retired: a write fails validation and a stored one is removed on load. Connect the provider on the Accounts page instead.
- **Broadcast source key typo.** Schema accepts any string. Silently no-op at runtime. Verify the source peer id.
