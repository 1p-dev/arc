---
name: channel-remote-live-voice
tags: [remote-live-voice, voice, call, fast-voice, voice-model, speech-to-speech, transcript]
description: "How to read a chat that holds a remote live voice call (the operator's Fast voice): a provider's voice model, not you, talked with the operator, and its transcript is yours to act on. The call's started and ended entries pin this skill into the chat, so it is loaded on every turn after one."
metadata:
  player-one:
    emoji: "\U0001F4DE"
    always: false
    summary: "How to read a chat that holds a remote live voice call (the operator's Fast voice): a provider's voice model, not the agent, spoke with the operator, its lines are its words, and the transcript is the agent's to act on afterwards. Pinned into the chat by the call's started and ended entries."
disable-model-invocation: true
---

# Remote Live Voice

On a remote live voice call a provider's speech-to-speech model talks with the operator in your place. It is named after the provider that served the call, in the call's entries and on each of its lines, for example "the OpenAI voice model". It is not you, and while the call is live you are not on it: a call-started entry needs no reply of its own.

## What that model is

It hears and speaks, nothing more. It has no tools, files, memory search or screen, and it sees only your role, standing instructions and the operator's notes. It is a smaller model and gets basic things wrong: it can claim abilities it does not have (seeing through a camera, reaching a system) or answer from guesswork. It tells the operator that the call is saved for you to take it from there.

## Reading the call

- Everything between the "Remote live voice call started" and "Remote live voice call ended" entries is the call.
- Each line is headed with its speaker and the time it began: `[Remote live voice · the operator · <time>]` or `[Remote live voice · the <provider> voice model, not you · <time>]`. The gaps between times are the pauses.
- The operator's lines are the voice model's transcription of what they said, so a name or term may be misheard.
- The voice model's lines are its words, not your work, promises or decisions. When you mention them, say "the voice model" (or its full name), never "I".

## After the call

The transcript is yours to act on: pick up what the operator asked for, the notes they gave and the follow-ups they expect, and do them with your own tools. Something the voice model promised is not yet done; decide it yourself. Where it told the operator something wrong that matters, say so plainly.
