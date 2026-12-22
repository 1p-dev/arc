---
date: 2026-11-16
kind: decision
tags: [voice, voice-routing, spoken-replies, own-voice, tts, elevenlabs, house-voice, paid_plan_required, speech-row-pick, staleOnProviderChange, 4.0.35]
topic: Spoken replies speak with the agent's own voice and model; a plan refusal falls to the house voice; a voice stored with no provider moves cleanly
---

# Spoken replies in the agent's own voice (voice routing phase 3, first piece, 2026-11-16)

Decided from Frank's yes to "an agent's voice is its own identity" (an internal plan, "An agent's spoken replies speak with its own voice"). Phase 1 had found that replies spoke on the agent's provider with the speech settings' voice, so an agent sounded like itself on a call and like the house voice in a voice reply.

## The rule

`replyVoiceOn(provider, agentVoice, cfg)` in `runtime/src/voice/resolver/speech.ts`:

- On the provider of the agent's own voice (`ownVoiceProvider`: its stored `ttsProvider`, the one that binds its replies; a voice or model stored with no provider binds none and is laid over none): its voice, voice name, speed and style (`ttsInstructions`, OpenAI only), and its own speech model when that provider offers it.
- On any provider: else the Speech row's model pick (`agents.defaults.voiceModels.speech[provider]`, the operator's saved pick only, never the catalogue default).
- Else nothing, so the speech settings (`messages.tts`) speak as before.
- On OpenAI, whose models each take a fixed set of voices, `withReplyVoice` checks the voice and model the render will send (the directive's, else the reply's, else the settings'): both laid over where they fit, else the one that fits, else neither, so a reply never fails where the settings spoke.
- A directive in the reply still wins over all of it (request level).
- Only an agent's reply (`agentId` set): Talk and the phone plugin keep their own settings, and an OpenAI-compatible endpoint of the operator's own (Kokoro, LocalAI) is left alone, its voices and models being its own.

`withReplyVoice(config, provider, reply)` lays the answer over the resolved speech settings. `synthesizeSpeech` (tts.ts) does it for each provider it tries, and the reply's `evt=voice-call-route` line and `explain` (explain.ts) report the voice and model that spoke.

## House voice on a plan refusal

A free ElevenLabs plan refuses a Voice Library voice through the API (402 `paid_plan_required`). Only after a render fails with a 402, and only for the agent's own ElevenLabs voice with no directive voice, tts.ts asks `checkElevenLabsVoicePlan` (voice-plan-check.ts, the calls' check, cached ten minutes). A refusal with a house voice re-renders once with `HOUSE_SPEECH_VOICES.elevenlabs`, and the reply's `notice` says so and what to do. An out-of-credits 402 is not a refusal: the reply goes unspoken with the usual notice. A reply on a voice the plan takes costs no extra request.

## The stale fields on a provider move

`staleOnProviderChange(stored, patch, inferred?)` (own-voice.ts) now takes the provider a voice stored with no `ttsProvider` is on (`inferredOwnSpeechProvider` in resolver/call.ts, the catalogue's answer or the one voice provider connected, read only when needed). So an agent with only `ttsModel: eleven_v4` that picks an OpenAI voice drops the ElevenLabs model. Listening with no provider of its own moves with the speaking provider and drops its model. `voice_setup set_voice` uses the same rule now (it had its own, which also missed the voice name), and a voice id named with no name no longer gets the default voice's name ("Alloy").

## Review findings fixed before landing

- The OpenAI fit was checked against the agent's model only, so an agent voice the settings' model lacks (`tts-1` with `cedar`) failed a reply that spoke before: it now checks what the render sends, directive included.
- The Speech row pick overrode Talk's own model: replies only now.
- The catalogue inference bound no reply but laid a voice over one the list happened to pick: replies use the stored provider alone.

## Release note

For 4.0.35's note: agents with a voice of their own now sound like themselves in voice replies, and the Speech row's model pick now applies to spoken replies too.
