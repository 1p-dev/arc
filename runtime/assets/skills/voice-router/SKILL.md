---
name: voice-router
description: "Any voice task with the `voice` tool: why an agent spoke, listened or called with a provider or voice, and how to change it; an agent's own voice (setting it, clearing it so the standard voice decides, speed, narration model); the Speech, Transcription and Live calls lists (reading, reordering, a provider's model for a job); how long a caller may pause before their turn ends; testing a spoken reply, a transcription or whether a call would start; getting ElevenLabs or OpenAI connected; a voice's verified languages and the ElevenLabs plan; fixing a call that will not start or speaks in the wrong voice. How to talk on a call is `channel-voice`; speaking on purpose is `audio-respond` and `voiceover`; phone numbers are `phone-lines`."
tier: deferred
tags: [voice, voice-router, voice-setup, explain, why-that-voice, own-voice, follow-the-lists, no-voice-of-its-own, speech, transcription, live-calls, fast-voice, elevenlabs, openai, xai, microsoft, tts, stt, narration-model, speed, turn-pause, cut-off, voice-test, plan, characters, connection, call-will-not-start, wrong-voice]
metadata:
  player-one:
    tools: [voice]
    emoji: "🎙️"
---

# Voice router

One tool, `voice`, for every voice task. Voice keeps no key of its own. Never ask the user to paste an API key into ordinary chat.

## How a choice is made

Three capabilities make every voice function: speaking (text to audio), listening (audio to text) and conversing (one speech-to-speech model, a realtime call). Each function reads one list on Admin > Voice > Services for the capability it needs. The page calls no voice of its own **Standard voice**, a chained call a **Standard call** and a realtime call a **Fast call**:

| Function | Reads |
| --- | --- |
| Spoken replies (channels, the `oc_tts` tool, Talk), `audio_say`, narration, the phone plugin's speech | Speech (What speaks) |
| Voice notes, recordings and audio attachments | Transcription (What turns speech into text, Voice notes) |
| A chained call | Listening: the agent's own "listens with", else Listening on calls (What turns speech into text, Dictation and calls). Speaking: the agent's own voice, else Speech, on the first row that can serve a call |
| A realtime call (its call mode) | Realtime (Fast calls), one speech-to-speech model for the whole call |

One resolver answers every path, highest first: what may be used at all (a provider turned off for that use serves nothing, named or not), then **the request** (a provider a call or a directive names), then **the agent's own** (its voice; its Call mode and Realtime with, for a call), then **the list**. An agent's voice is part of the agent, who is speaking, so no list moves it: with one, it speaks on that voice's provider or stays unspoken and says why. Its stored voice and its Call mode are the operator's own choice, so they run on their account as named; a list row whose account bills and was never allowed for that use waits and says Needs your OK (`models-providers` has the rule).

## Explain first, then change the level that decided

`voice(action: "explain", agent: "<id>")` is the first call for any voice question ("why did my call use ElevenLabs?"). It gives every function's answer: each step's provider, model and voice, `decidedBy` (`request`, `agent`, `call-mode`, `call`, `list`, `config`), whether it is fixed or fails over and to what, the rows it passed by and why, and `change`, the call that changes that level. Answer from it, never from your own reading of the lists, and change the level that decided, never one below it: reordering Speech does nothing for an agent whose own voice decided. What a call, reply or transcription really used is logged once per answer as `evt=voice-call-route` in the gateway's file log (`/tmp/player-one/player-one-<date>.log`, not the journal).

- **"Change the voice" means the agent, not a list.** `set_voice` with `provider` and `voiceId` (from `voices`); `clear_voice` with no `setting` leaves it with no voice of its own, so the lists decide ("use Microsoft", "follow the order I set"); `clear_voice` with `setting` clears one of its own settings (`speed`, `instructions`, `language`, `narration`, `speech-model`, `listens-with`, `call-mode`, `realtime-with`). An agent changes its own voice; the main agent any agent's.
- **The lists are the instance's.** `list` shows one (`speech`, `transcription`, `calls-listening`, `realtime`, `live-calls`); `order` moves rows of Speech, Listening on calls or Realtime first, or one row `below` the line (used only when picked). Live calls' order decides no call now (an order there is refused, saying where a call's choices live); its switches still hold for every step of a call, so `below` still moves a provider out of calls, and `set` a provider's model for a `job` (`speech`, `narration`, `calls-listening`, `realtime`). They run the `models` tool's own rules: the main agent's apply, a move up across the line can bill and stays the operator's on the page, and another agent's `set` asks the operator on a card. Say who an order does not reach: the agents `explain` names with a voice of their own.
- **The call mode** says whether an agent's calls run realtime, wholly on one speech-to-speech model (Realtime: faster, but not the agent's usual model), or chained (listening, thinking with the agent's model, speaking). The agent's own is **When you call it** on its pane on Admin > Voice, or `set_voice` with `callMode` (`realtime` or `chained`); `clear_voice` with `setting: "call-mode"` leaves it to the installation's, `agents.defaults.callMode`, **Kind of call** on Admin > Voice > Services (chained unless set). A realtime call runs on the provider its **Realtime with** names (**Voice on fast calls** on its pane, or `set_voice` with `realtimeProvider` and `realtimeVoice`, a voice from `voices` with that provider), else on its own voice's provider when the Realtime list has a row there, else on the first row of the Realtime list (`list`/`order` with `realtime`) that can serve. "Run this agent's calls on Grok" is Realtime with `xai`, not a list order. A provider it names that cannot serve now leaves the call to the next of these, and `explain` names it under the call's `passedBy` with why; `clear_voice` with `setting: "realtime-with"` returns it to Default.
- **The pause before a caller's turn ends** is the installation's, one for every call, chained or realtime: Short, Normal (the default, about a second) or Long, on Admin > Voice > Services (`agents.defaults.callTurnPause`: `short`, `normal` or `long`; unset is `normal`), from the next call. A caller whose words post in pieces, or who is answered before they finish, wants Long; one who waits too long for an answer, Short.

- **`test`** runs one function for real and says what it used: `spoken-reply` speaks a sentence, `transcription` speaks one and transcribes it back, `call` checks a call would start (its choices, both accounts and the voice service) without starting one. A spoken test costs a few characters; say so before testing on a paid plan.

What each provider can do, as its row says: ElevenLabs and OpenAI speak replies, calls and `audio_say`; xAI (Grok) speaks calls and spoken replies, not `audio_say` or narration, and its Speech row starts below the line, so only an agent whose own voice is xAI's, or a pick, speaks on it; the free Microsoft voice (Edge's read-aloud, unofficial) speaks spoken replies only, never a call, a clip or the phone plugin. Spoken replies, calls and `audio_say` all speak with the agent's own voice (an xAI reply comes as an audio file, not a voice bubble); a reply takes its own speech model, else the Speech row's pick, else the speech settings. On a free ElevenLabs plan a Voice Library voice cannot speak through the API, so a reply or a call speaks with a premade voice and says so. Voice notes in chats follow the Transcription list alone; Discord voice and the mention check on group voice notes run a transcriber the config names, or one installed on the machine, first; phone lines listen with OpenAI.

## Setting a voice up

1. `explain` for the agent; `voice(action: "voices", provider)` lists a provider's voices, or says why its connection cannot serve.
2. A provider that cannot serve answers `error: "provider_not_connected"`, with `reason` (`not-connected`, `switched-off`, `unavailable`, `needs-api-key`) and a `message` naming the Accounts page: tell the operator what it says. Voice needs an API-key account; a provider connected only by a sign-in (a ChatGPT subscription) needs an API-key account added on the same provider. When the operator has no preference, offer **ElevenLabs (recommended)** first, the better-integrated voice with their own voices and its library, and **OpenAI** too. Connecting is once, for chat and voice alike: the operator connects it on the Accounts page (Admin > Accounts & Pools), or, as the main agent, collect the key in a form card with one required `VaultField` (the `fields` recipe) and call `providers(action: "connect", provider: "<provider>", credentialRef: <native vault reference>)`. There is no voice key step and no voice key store.
3. Let them choose a voice, then `set_voice` with `agent`, `provider`, `voiceId` and `voiceName`. It stores a speech model only when the call names one (`speechModel`); otherwise the agent follows the Speech row's pick, then the catalogue's. A model calls cannot stream is stored for replies, and the result says what calls speak with instead. Changing the provider drops models stored for the old one.
4. `explain` again, and say done only when the agent's calls and replies name the chosen provider and voice.

Speed is 0.7 to 1.2 (`set_voice` with `speed` alone). `audio_say`'s `model: "narration"` renders with the agent's `narrationModel`, else its provider's pick for Reading aloud with expression on Services (`eleven_v4` on ElevenLabs unless set); choose one the voice is verified on: `voices` with `voiceId` shows a voice's verified languages, accents and models, and `account` the ElevenLabs plan and characters left.

## Boundaries

- On a free ElevenLabs plan a Voice Library voice (category `professional` or `shared`) cannot speak through the API: a call on it speaks with a premade voice and the agent's pane on Admin > Voice says why. Choose a premade voice, or tell the operator it needs a paid plan.
- A call that could not start leaves `Voice call failed to start: <reason>` in its chat. A key, provider, model or voice reason is yours to repair here; a voice service that could not be reached or refused the call is the platform's: tell the operator what it said, and do not diagnose it with shell commands.
- The model a call thinks with is the routing rules' for the voice surface (`routing`), except on a realtime call.
- `voice_setup` is the older name of these agent actions (`list_voices`, `set_voice`, `follow_lists`, `get_config`, `get_voice`, `get_account`), kept for flows that name it.
- Never repeat, log or show a key; do not infer a provider from a native vault reference, use the one the operator chose.
