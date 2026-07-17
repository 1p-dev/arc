---
name: audio-respond
description: "Reply with inline audio in webchat using the `audio_say` tool. A successful call appears automatically as a compact player, so never construct or paste audio HTML yourself. Use when the operator asks you to 'say it / read this out / send an audio / voice this / pronounce / speak that' or when the answer is genuinely better heard than read (pronunciations, accent demos, short voice messages). Auto-detects whichever TTS provider (ElevenLabs / OpenAI) has a credential configured; if none, ask the operator for a key via `user_prompt` (secret), save with `voice_setup save_credential`, then retry. NEVER use `oc_tts` for inline webchat audio; that tool is for live voice calls and silently produces nothing visible in chat."
metadata:
  openclaw:
    emoji: "🔊"
    always: false
disable-model-invocation: true
---

# Inline Audio Reply

For audio you want the operator to hear **inside the chat bubble**, use
`audio_say`. It generates a short MP3 from text, saves it to the workspace,
and returns media metadata that the web UI consumes automatically. The tool
result, not model-written HTML, is the authority for when the player appears.

## Speak-back mode

A typed conversation-mode entry says when Speak back is active. Whilst it is
active, every webchat reply uses `audio_say`: decide the wording, make the tool
call first with exactly that text, wait for it to succeed, then write the same
wording as ordinary reply text. A later mode-change entry saying Speak back is
off ends this standing behaviour.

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

## When NOT to use this

- **Live voice calls** -- the operator started a real voice call. That's
  `oc_tts` and the voice pipeline, not this. `audio_say` is for inline
  chat bubbles only.
- **Long-form narration** -- if it's more than a few sentences, ask first.
  Inline audio is for short clips; long clips bloat the workspace and
  burn provider credits.
- **Every reply by default** -- only whilst Speak back is active and live voice
  is not. Otherwise use audio when the operator asked or the medium is clearly
  better.

## NEVER use `oc_tts` for inline chat

`oc_tts` is wired into the live voice-call pipeline. In webchat it will
return *"Generated audio reply"* and produce nothing the operator can
hear or see. If you find yourself thinking *"the audio reply didn't
show up"*, you reached for the wrong tool. Switch to `audio_say`.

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

After the tool succeeds, write the exact wording passed to `audio_say` as
ordinary reply text. This is the readable transcript and must match what the
operator hears. The operator sees the tool activity and compact speaker button
first, followed by that transcript at normal message size. The speaker plays or
pauses the clip and gains a rotating border while playback is active. The
adjacent disclosure opens the full timeline, speed, and volume controls inline.
The player has no separate title or caption.

### 2. Handle `no_credential`

If the tool returns `error: no_credential`, no TTS provider key is
configured. Don't fall back to shell hacks (espeak, festival, python urllib
to ElevenLabs). Instead:

1. **Ask the operator** which provider the key belongs to and collect it with
   `user_prompt` of type `secret` in the same form.

   ```
   user_prompt({
     title: "Connect speech",
     fields: [
       {
         type: "choice",
         id: "provider",
         label: "Provider",
         options: [
           { value: "openai", label: "OpenAI" },
           { value: "elevenlabs", label: "ElevenLabs" }
         ],
         required: true
       },
       {
         type: "secret",
         id: "api_key",
         label: "TTS API key",
         description: "Paste the API key for the provider selected above."
       }
     ],
     skippable: true
   })
   ```

2. Stop after `user_prompt`. On the next turn, pass its opaque, reusable `vault:`
   value directly to `voice_setup`. Do not inspect its shape or read its value.

3. **Save and validate the credential** with the selected provider:
   ```
   voice_setup({ action: "save_credential", provider: "<provider>", apiKey: "<vault reference>" })
   ```

4. Continue only when the result includes `validated: true`, then retry
   `audio_say` with the same text. After that succeeds, invalidate the temporary
   token with `vault_resolve(action: "invalidate", token: "<vault reference>")`.
   Saving does not consume the token. If it expired first, issue the same secure
   prompt again. If provider validation fails, show its actionable error.

Never repeat the API key back to the operator -- `voice_setup` returns a
masked preview which is what you confirm against.

### 3. Voice selection (when it matters)

`audio_say` defaults to:
- the agent's per-agent `ttsVoiceId` from `voice-config.json` (the same
  voice used for live calls -- Heather for `main`, Daniel for `coordinator`,
  etc.)
- failing that, the provider's house default (Rachel on ElevenLabs, alloy
  on OpenAI).

You only need to pass `voiceId` if the operator specifically asked for a
different voice (e.g. *"say it in a French accent"* -- pick a French voice
via `voice_setup list_voices` first, then pass the id to `audio_say`).

## Anti-patterns

- **Don't** shell out to `espeak`, `festival`, `pico2wave`, `python -m gtts`,
  `python urllib -> elevenlabs`. The 2026-05-17 Chenonceau session burnt
  six minutes on exactly this path before the agent stumbled onto the env
  var. `audio_say` is the one move.
- **Don't** call `oc_tts` and trust its "Generated audio reply" message in
  webchat. It is silently a no-op there.
- **Don't** save the MP3 to `/tmp` or return only a file-card link. Let
  `audio_say` finish and let the web UI render its successful result.
- **Don't** construct, predict, or paste audio HTML. A guessed path can be
  requested before the file exists and leave the real clip missing.
- **Don't** make every reply audio unless Speak back is active. Operators get
  to decide the channel; respect the current mode.

## Speed / personality

If the operator wants a different speed, instruction, or voice persona,
use `voice_setup set_voice` to persist it on the agent (then future
`audio_say` calls pick it up). One-off tweaks per call are not supported
yet -- if the operator asks for a one-off, set it, use it, and offer to
revert if they want.
