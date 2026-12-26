---
name: ui-voice
description: "The Admin Voice page (/admin/voice): Agents, each agent's voice and what happens when you call it; You (/admin/voice/you), the microphone, dictation, auto send, shortcut, call language and playback speed; and Services (/admin/voice/services), what speaks, what turns speech into text and how calls work. Load when the operator asks what an agent sounds like, how to change its voice or its calls, which service speaks or transcribes, or why voice is not working."
tags: [voice, voice-models, agents, you, services, standard-voice, standard-call, fast-call, same-as-other-agents, voice-on-fast-calls, hear-it, sample, change, what-speaks, what-turns-speech-into-text, how-calls-work, kind-of-call, services-allowed-on-calls, pause-before-your-turn-ends, reading-aloud-with-expression, speech, replies-only, elevenlabs, microsoft, grok, add-a-voice-provider, reset-the-order, spoken-replies, listens-with, tts, stt, transcription, voice-notes, dictation, voice-service, narration, live-call, realtime, call-mode, voice-health, voice-checks, check-again, diagnostics, microphone, auto-send, continue-listening, shortcut, call-language, playback-speed, speak-back, page, tab]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F399"
disable-model-invocation: true
---

# Admin → Voice

**Voice** has its own line in the Admin menu, under AI Providers, with three tabs split by who a setting is for, each its own route: **Agents** (`/admin/voice`, one agent; `/admin/voice?agent=<id>` opens that agent), **You** (`/admin/voice/you`, the person in this browser) and **Services** (`/admin/voice/services`, every agent on the installation). The old addresses (`/admin/voice/transcription`, `/admin/voice/calls`, `/admin/voice/health`, `/admin/routing/other/voice*` and `/settings/voice*`) open the matching part of Services.

Talk to the operator about "the voice your agents answer with" or "the model that transcribes voice notes", not config keys. The page's words and the tools' words:

| On the page | In the `voice` and `models` tools |
| --- | --- |
| Standard voice | no voice of its own (`voice` `clear_voice`): the lists decide |
| Standard call | `callMode` `chained` |
| Fast call (Beta) | `callMode` `realtime` |
| Same as other agents | no `callMode` of its own (`clear_voice` with `setting: "call-mode"`) |
| Voice on fast calls | `realtimeProvider` and `realtimeVoice` |
| What speaks | the Speech list (`spoken-replies`) |
| Voice notes | the Transcription list (`transcription`) |
| Dictation and calls | the Listening on calls list (`call-listening`) |
| Fast calls | the Realtime list (`realtime`) |
| Services allowed on calls | the Live calls switches (`live-voice`) |

## Agents

The list names every agent with its voice in a line ("Willow", or "Standard voice · Fast calls"), or why it doesn't speak in a chat (sandboxed, relay only, on a coding harness, or set on the installation it runs on). **Find an agent** searches it. Beside the list, the page opens on the first agent that speaks. The chosen agent's pane says, from the one voice resolver every voice path asks:

- **Voice**: its voice, who speaks it now and what it is used for, with **Hear it** where the voice has a sample (ElevenLabs voices do; OpenAI's and Grok's have none) and **Change**. Change opens one list: **Standard voice** first, then a connected service's voices, with a switch between services when more than one is connected, a search, filters by trait, a count and **Refresh voices**. Nothing is saved until the button that names the choice is pressed ("Use Clementine"). Choosing Standard voice also clears the agent's own speech model, model for reading with expression and listening service on calls, and the window says so when any is set. Choosing a voice on another service moves the agent there and clears the models chosen for the old one. A voice the account's plan refuses, or replies its service can't speak, is said in this row.
- **When you call it**: what a call does now, then **Same as other agents** (the installation's kind of call), **Standard call** (the agent itself listens, thinks and speaks in its own voice) or **Fast call** (one live model hears, thinks and speaks: quicker, but not the agent itself; it can look things up and pass requests to the agent, and says so at the start of each call). Fast call can be chosen while OpenAI or Grok (xAI) can run one. While its calls are fast, **Voice on fast calls** names the service and voice they run on: **Default** (the first of Fast calls on Services that can serve, or its own voice's service when that runs one) or a voice of each service that can serve now. A saved one that can't stays shown, marked so, and its calls run as Default until it can.
- **Voice notes you send it**: the service that turns them into text, the same for every agent, with a link to Services.
- **Also set for this agent**: shown only when something with no control here is set for it (a speech model, a model for reading with expression, a listening service on calls, a language, a speed, a speaking style, steadiness when reading). Each is changed by asking the agent, with the `voice` tool.

A sandboxed agent's voice can still be chosen: it speaks in no chat here, but its spoken replies in a messaging app use it.

## You

Kept in the operator's browser, so you can explain these and cannot read or change them: **When you tap the mic** (Dictate or Voice note), **Microphone** (with more than one), **Auto send** and its **Pause before sending**, **Continue listening** (and, while it is on, **Pause after a few hands-free turns**), **Shortcut** (not on a phone), **Language you speak on calls** (Automatic uses each agent's language, then English) and **Playback speed**. The voice options beside the mic in a chat change the same settings. **Speak back** is on or off in each chat, beside the message box and in that chat's Chat settings.

## Services

Each row says in a sentence what is used now, how it bills, and what takes over if it can't. **Change** opens the full settings in place (**Done** closes them) on the shared list the `ui-models` skill describes: the order, **Only when you pick it**, **Turned off**, **Allow** on a row that needs the operator's OK, **Test**, **Reset the order** and **Add a voice provider**. "Takes over" means the next service for a reply, a voice note or dictation, and for a call the one chosen when it starts: a running call never changes service.

- **What speaks**: the standard voice, for every agent without a voice of its own. Its order decides spoken replies, narration, `audio_say` and what a standard call speaks on (its first row that can serve a call). The free Microsoft voice speaks replies only. Each row holds the service's one voice model, for replies and calls alike; when a call can't stream it, the row says which model its calls speak with instead. **Reading aloud with expression** is each connected service's model for voiceovers and stories (narration).
- **What turns speech into text**: one choice puts a service first for voice notes and dictation together; it offers only a service that can do both now, says why for the others, and turns nothing on. Under it, **Voice notes** (voice notes, recordings and audio files in chats) and **Dictation and calls** (live dictation in the chat box, and what a standard call hears) each keep their own order, and each service's **Listens with** model is on its row in Dictation and calls. When the two uses differ, the row names both services. A transcriber installed on the machine, such as Whisper, or one listed in the config, takes Discord voice channels and the mention check on group voice notes first. Phone lines always listen with OpenAI. The platform's own transcription is listed as **Player One Voice**, Included.
- **How calls work**: **Kind of call** (Standard or Fast, for agents without a choice of their own); the live model **Fast calls** run on (when none can serve, the call is a standard one); **Pause before your turn ends** (Short, Normal or Long, for every call, from the next one); **Services allowed on calls**, a switch for each service that holds for every step of a call and has no order; and whether **Calls can connect**, with the four checks behind **Details** and **Check again**. The checks run when the page opens; you can read a failing check and explain what to fix, but you do not run them.

Voice runs on each service's one connection on Accounts & Pools; there is no separate voice key.

## When a change seems to do nothing

**The order that decides**: the agent's own voice setting first, then the pick on Services for the agent's provider, then the catalogue's default. So an agent that chose a voice or a model for itself keeps it whatever Services says. When the operator asks why moving a service first changed nothing, look at the agent's line in Agents first, then answer from `models(action: "voice", agent: "<id>")`, which gives the resolver's answer for every voice use of that agent (`answers`: spoken replies, audio, narration, the phone plugin, voice notes and calls), each with the level that decided it (`request`, `agent`, `call-mode`, `call`, `list`, `config`). The gateway logs the same answer once for every call, spoken reply, clip and transcription (`evt=voice-call-route`).

When the operator asks why a call did not use the voice model they chose, check whether it is one a call can stream before anything else. A provider turned off for spoken replies speaks nothing (an agent's own voice included), and no new call starts on one turned off for live calls.

## Acting on this page

- **Choosing the installation's voice models**: the operator picks on a service's row or under a list, or you set one provider's pick with the `models` tool's `set` (setting `speech`, `narration`, `realtime-transcription` or `realtime-voice`, a `provider/model` from its `list` with that kind). As the main agent it applies at once; any other agent's set asks the operator on an approval card in its chat. A live-call pick must be a model that streams; the runtime refuses one that does not. The orders are the operator's, here: the lists are written on the page, and `/tts provider` puts a provider first on What speaks. As the main agent you may reorder What speaks, Fast calls or Dictation and calls with the `models` tool's `reorder` (the order of Services allowed on calls decides no call, so it is refused) (`kind` `spoken-replies`, `realtime` or `call-listening`, `order` the row keys, first first), which moves rows within the ones used automatically only, and move one row below the line for a kind with `block`; moving one up across the line can bill, so that stays the operator's. The order of Voice notes is the operator's too: to put voice notes and dictation on one service, point them to **Service for voice notes and dictation**, under What turns speech into text.
- **An agent's own voice** (provider, voice, speed, its own model pins, and its kind of call: Same as other agents, Standard call or Fast call) is set on its pane here (its voice also on that agent's page, Settings > Voice, and in a chat's Chat settings, All chats › **Voice**), or with the `voice` tool, which lists the voices, sets the agent's voice and clears it (`set_voice`, `clear_voice`). When the operator asks to "change the voice", act on the agent, not Services. Leaving models out of a voice setup follows the picks on Services.

## The same settings elsewhere

- A chat's Chat settings, All chats › **Voice**: the chat's agent's voice with **Change** over the chat, **Speak back** for that chat alone, and **Open** for You.
- An agent's page, Settings > **Voice**: its voice with **Change**, and **Open** for its pane here.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Accounts](/admin/accounts)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- One agent's voice and calls -- `/admin/voice?agent=<id>`
- How you talk and listen -- `/admin/voice/you`
- What speaks -- `/admin/voice/services?open=speaks`
- What turns speech into text -- `/admin/voice/services?open=text`
- Whether calls can connect -- `/admin/voice/services?open=checks`
- Accounts & Pools, to connect a voice service -- `/admin/accounts`
- Phone lines, for telephone numbers -- `/admin/phone-lines`
- Voice Harness (Advanced) -- `/admin/voice-harness`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `voice-router` skill -- how a choice is made, setting a voice up, and testing one for real.
- The `player-one-voice` skill -- the consumer picture of voice on Arc (what it feels like, how a call starts).
- The `channel-voice` skill -- speech-style rules during a live call (no markdown, stop means stop). It is about talking on a call, not configuring voice.

## Coverage

Partial: you set an agent's voice and calls with your tools and can explain the rest; what bills is the operator's to turn on, the You tab is the browser's own, and the checks are read-only.
