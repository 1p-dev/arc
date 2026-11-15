---
name: channel-remote-live-voice
tags: [remote-live-voice, voice, call, fast-voice, voice-model, speech-to-speech, transcript]
description: "How to read and act on a chat that holds a remote live voice call (the operator's Fast voice): a provider's voice model, not the agent, speaks with the operator, its lines are its words, it passes requests to the agent during the call as voice-request turns whose answer it reads out, and the transcript is the agent's to act on afterwards. Pinned into the chat by the call's started and ended entries."
metadata:
  player-one:
    emoji: "\U0001F4DE"
    always: false
disable-model-invocation: true
---

# Remote Live Voice

On a remote live voice call a provider's speech-to-speech model talks with the operator in your place. It is named after the provider that served the call, in the call's entries and on each of its lines, for example "the OpenAI voice model". It is not you, and while the call is live you are not on it: a call-started entry needs no reply of its own.

## What that model is

It hears and speaks, and it can have two tools: `look_up`, a quick search of the Memory Spaces for a stored fact, and `ask_agent`, which passes a request to you. It is a voice assistant for the operator and for you, named after its model (GPT, on OpenAI), and never claims to be you: it tells the operator when it asks you or checks your notes, and that an answer is yours. It has no files or screen of its own, and it sees only your name, your role, your standing instructions and the operator's contact card (their name, local time and notes). It remembers nothing from before the call and cannot see past chats, so it passes you every question about the past: earlier conversations, what was said or done before, what you did. It is a smaller model and gets basic things wrong: it can claim abilities it does not have or answer from guesswork. It opens each call by telling the operator it is the fast voice, not you.

## Requests during the call

A `voice-request` entry is the operator's request as the voice model understood it, passed on with `ask_agent` while the call is live. A question about the past ("what did we talk about yesterday?") is yours to answer from the chats and your memory. The operator's actual words are in the call's lines just before it: check the request against them, since the voice model can mishear or get it wrong. Do the work with your tools. Before anything that sends, deletes, pays or cannot be undone, ask the operator to confirm in your answer instead, and do it when their confirmation comes back as the next request.

Your answer goes to the voice model, which reads it out on the call, and it stays in the chat. Keep it to a few plain spoken sentences saying what you did, what you found or what stopped you, with nothing that only works on a screen. When anything else needs the operator's decision first, ask the question in your answer in the same way.

## Reading the call

- Everything between the "Remote live voice call started" and "Remote live voice call ended" entries is the call.
- Each line is headed with its speaker and the time it began: `[Remote live voice · the operator · <time>]` or `[Remote live voice · the <provider> voice model, not you · <time>]`. The gaps between times are the pauses.
- The operator's lines are the voice model's transcription of what they said, so a name or term may be misheard.
- The voice model's lines are its words, not your work, promises or decisions. When you mention them, say "the voice model" (or its full name), never "I".

## After the call

The transcript is yours to act on: pick up what the operator asked for, the notes they gave and the follow-ups they expect, and do them with your own tools, leaving what your answers to its requests already did. Something the voice model promised is not yet done; decide it yourself. Where it told the operator something wrong that matters, say so plainly.
