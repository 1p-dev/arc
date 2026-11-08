---
name: audio-respond
description: "Reply with inline audio in webchat through the audio_say tool, which renders as a compact player. Use when asked to say it, read this out, pronounce or speak that. Narration or voiceover: voiceover. No TTS credential: voice-setup. Never oc_tts for webchat."
tags: [audio, tts, speak, voice, say, read-aloud, pronounce, audio_say, webchat, player, speech]
metadata:
  player-one:
    emoji: "🔊"
    always: false
    summary: "Speak a reply aloud in webchat with audio_say, an inline audio player in the chat bubble: for say it, read this out, send me an audio or voice message, how do you pronounce X, a different voice or accent, and every reply while Speak back is on; a missing text-to-speech key (no_credential) goes to voice-setup. Not live voice calls (channel-voice), not narration or voiceover (voiceover), never oc_tts for webchat."
disable-model-invocation: true
---

# Inline Audio Reply

For audio you want the operator to hear **inside the chat bubble**, use `audio_say`. It renders an MP3 from text, saves it to the workspace, and returns media metadata that the web UI consumes automatically. The tool result, not model-written HTML, is the authority for when the player appears.

## Speak-back mode

A typed conversation-mode entry says when Speak back is active. Whilst it is active, every webchat reply uses `audio_say`: decide the wording, make the tool call once, first, with exactly that text, and wait for it to succeed. The chat shows those words in a voice quote under the player; reply text is only for anything you add, such as detail, a list or a link. Do not call it again for the same reply. A later mode-change entry saying Speak back is off ends this standing behaviour.

Live voice takes precedence. Whilst a `live-voice` mode is active, pause Speak
back: do not call `audio_say` or create an inline player. Follow the
`channel-voice` skill for the call. Speak back resumes automatically after the
live voice mode ends if it is still enabled for the chat.

The platform force-loads this skill and the `audio_say` tool for an active
Speak-back mode. Do not call `skills_load` or `tools_load` for them.

## When to use this

- Operator asks: *"say it / read this out / send me an audio / voice this /
  pronounce / how do you say X"*
- The answer is genuinely better as audio than as text: a pronunciation, an
  accent demo, a short spoken reply when text would feel clinical, an
  ambience-style response for a casual chat.
- You want a short voice clip embedded in your normal text reply -- not a
  live voice call.
- A narration or voiceover: load `voiceover`.

## When NOT to use this

- **Live voice calls** -- the operator started a real voice call. The voice
  pipeline speaks your reply text itself, so you need no audio tool at all.
  `audio_say` is for inline chat bubbles only.
- **Every reply by default** -- only whilst Speak back is active and live voice
  is not. Otherwise use audio when the operator asked or the medium is clearly
  better.

## NEVER use `oc_tts` for inline chat

`oc_tts` attaches audio to a reply payload, which suits messaging channels
that deliver voice notes -- Telegram, WhatsApp, Signal, Discord. Webchat
does not render that attachment, so the tool returns *"Generated audio
reply"* and produces nothing the operator can hear or see. If you find
yourself thinking *"the audio reply didn't show up"*, you reached for the
wrong tool. Switch to `audio_say`.

It is not available on live voice calls, and does not need to be: that
pipeline synthesises your reply text itself.

## Workflow

### 1. Call the tool before writing the reply

Make `audio_say` the first response action. Do not emit a preamble, title,
transcript, or any other assistant text before the tool call. This puts the tool
activity and successful player at the start of the reply, so the operator can
begin listening without waiting for later text to stream.

```
audio_say({ text: "<short text to speak>" })
```

Wait for the tool result. Never predict a workspace path or write an `<audio>`
tag before the call has completed. A failed or pending call must not look like
playable audio.

The tool auto-resolves provider, voice, and workspace. On success, the web UI
renders its media result automatically at the tool call's position. Treat the
returned player metadata as internal. Do not paste an audio tag or workspace
link into the reply unless the operator explicitly asks for the file itself.

After the tool succeeds, the operator sees the tool activity and the compact speaker button, then the words passed to `audio_say` in a voice quote (a speaker icon and an accent bar, the same quote a live call's spoken words wear). That quote is the readable transcript, so leave those words out of the reply text. Write reply text only for what you add: detail, a list, a link, anything better read than heard. The speaker plays or pauses the clip and gains a rotating border while playback is active. The adjacent disclosure opens the full timeline, speed, and volume controls inline. The player has no separate title or caption.

### 2. Handle `no_credential`

If the tool returns `error: no_credential`, no TTS provider key is configured. Don't fall back to shell hacks (espeak, festival, python urllib to ElevenLabs). Load `voice-setup` and follow its setup or repair flow. That skill owns provider choice, the ElevenLabs recommendation, permanent secure collection, validation, and recovery from an expired reference.

Once `voice_setup` reports `validated: true`, retry `audio_say` with the original text.

### 3. Narration and voiceover

Narration or a voiceover file where delivery matters (emphasis, emotion, an accented voice) renders through `audio_say`'s narration route: load `voiceover` first.

### 4. Voice selection (when it matters)

`audio_say` defaults to:
- the agent's per-agent `ttsVoiceId` from `voice-config.json` (the same
  voice used for live calls -- Heather for `main`, Daniel for `coordinator`,
  etc.)
- failing that, the provider's house default (Alice, a premade voice every
  plan renders, on ElevenLabs; alloy on OpenAI).

You only need to pass `voiceId` if the operator specifically asked for a
different voice (e.g. *"say it in a French accent"* -- pick a French voice
via `voice_setup list_voices` first, then pass the id to `audio_say`).

ElevenLabs' free plan refuses Voice Library voices through the API (`voice_needs_paid_plan`: the plan, not the key or the credits). Pick a premade voice (`list_voices` shows each voice's category), or tell the operator that voice needs a paid plan. A live call on such a voice speaks with the house default instead, and the agent's Voice page and Admin > Voice Models > Health and agents say why.

## Anti-patterns

- **Don't** shell out to `espeak`, `festival`, `pico2wave`, `python -m gtts`,
  `python urllib -> elevenlabs`. The 2026-05-17 Chenonceau session burnt
  six minutes on exactly this path before the agent stumbled onto the env
  var. `audio_say` is the one move.
- **Don't** call `oc_tts` and trust its "Generated audio reply" message in
  webchat. Webchat does not render its attachment, so it is a no-op there.
- **Don't** save the MP3 to `/tmp` or return only a file-card link. Let
  `audio_say` finish and let the web UI render its successful result.
- **Don't** construct, predict, or paste audio HTML. A guessed path can be
  requested before the file exists and leave the real clip missing.
- **Don't** make every reply audio unless Speak back is active. Operators get
  to decide the channel; respect the current mode.

## Speed / personality

`audio_say` takes `speed`, `stability`, `similarityBoost` and `style` per call on ElevenLabs. `voice_setup set_voice` stores the agent's voice, reply model, narration model and narration stability for `audio_say`; its `ttsSpeed` and `ttsInstructions` apply to live calls.
