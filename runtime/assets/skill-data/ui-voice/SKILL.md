---
name: ui-voice
description: "The Admin Voice Models page: Speech (/admin/voice), Transcription (/admin/voice/transcription) and Live calls (/admin/voice/calls), each the ordered providers or models for that use with the model each provider speaks, listens or narrates with, and Health and agents (/admin/voice/health) with the voice checks and each agent's voice. Load when the operator asks which model speaks or transcribes, why voice is not working, or where an agent's voice is set."
tags: [voice, voice-models, speech, replies-only, elevenlabs, microsoft, add-a-voice-provider, reset-the-order, agents-voices, spoken-replies, used-automatically, right-now, voice-model, listens-with, speaks-with, tts, stt, transcription, voice-notes, narration, live-call, realtime, fast-voice, voice-key, player-one-provider, included, files, voice-health, health-and-agents, voice-checks, diagnostics, per-agent, per-provider, models, page, tab]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F399"
disable-model-invocation: true
---

# Admin → Voice Models

The page is **Voice Models**; the Admin menu lists it under AI Providers. It has a tab for each kind of voice use, each its own route and its own list, so a link from the Accounts page lands on its list: **Speech** (`/admin/voice`, the page's bare route, so an older link to the page opens it), **Transcription** (`/admin/voice/transcription`), **Live calls** (`/admin/voice/calls`), and **Health and agents** (`/admin/voice/health`). On a phone the tabs that do not fit go under More. Talk to the operator about "the voice your agents answer with" or "the model that transcribes voice notes", not config keys.

## The lists

Speech, Transcription and Live calls are each the same list as Agent Models. **Right now** at the top names what would serve now and what takes over when it cannot. **Used automatically** is the order they are tried in, first row first; **Only when you pick it**, below the line, is never used by itself and still works when a call or an agent's own voice names it. The operator drags a row by its grip (or moves it with Alt and the arrow keys, or its menu), or moves it across the line from the row's options, the sliders button at its right as on Accounts (**Use automatically** below the line, **Stop using automatically** above it, then **Open account**, which opens Accounts on that provider's connection with its Used for panel open; a provider that needs no account has no Open account): a drag changes only the order, and a move across the line is that one row's switch. A row that can add to a bill asks once before it is used automatically. No control takes a row off the page for this use alone: below the line it is never used by itself, and its account's Used for switch on Accounts keeps it below the line; its rows go only when the account is removed. A row an account's Used for switch keeps below the line says its account is off for this use, with a link to Accounts. **Reset the order** returns the default order. Each row shows its account's kind (API, Subscription or Included) and how it bills (In your plan, Included, Free, Pay per use, or Plan, can cost extra). A provider that was never connected has no row: **Add a voice provider** under the list opens the Add an account dialog on its Voice group instead. A row whose account cannot serve (signed out, switched off, or connected only by a sign-in where voice needs an API key) stays in its list, greyed with the reason and an **Open Accounts** link. Voice runs on the provider's one connection: there is no voice key and no voice key step (the `voice-setup` skill has the flow).

- **Speech** (`/admin/voice`): the providers spoken replies, narration and `audio_say` choose by. A row is a speech provider (OpenAI, ElevenLabs), and the free Microsoft voice, which needs no account, is a row like the others and last by default. The first provider that can serve speaks, the next one does when it fails, and the reply says which provider spoke when it was not the first. Each provider's row carries its **Voice model**, the model it speaks with on replies, on live calls and in `audio_say`, chosen from a menu on the row. A live call streams its replies, so a model a call cannot stream is marked **Replies only** in the menu: chosen, it speaks replies and `audio_say`, and the tab says calls speak with the provider's default instead. ElevenLabs' Eleven v4 and v4 Turbo are served only on its Text to Dialogue socket, so they are Replies only unless the connected voice-bot announces that it speaks that socket; on one that does, calls speak them, and on any other the tab says calls speak with the default. Under the list, **Narration**: the model each provider narrates with when an agent reads something expressively, such as a voiceover; narration speaks on the provider the list puts first.
- **Transcription** (`/admin/voice/transcription`): the models that turn voice notes, chat recordings and audio attachments into text, the one chain every transcription follows. The default order puts the platform's own transcription first where it has one, listed as **Player One Provider** and labelled Included (it only transcribes, never runs chat), then the connected providers in the operator's provider order. Each transcribes on its connection on the Accounts page: xAI on the xAI account, ElevenLabs (Scribe) on the ElevenLabs account, which has its own card there. Command-line transcribers the config lists by hand run before the list, and the page says so when the config has some.
- **Live calls** (`/admin/voice/calls`): the providers a live call starts on for an agent with no voice of its own, one row per voice provider (OpenAI, ElevenLabs). The first provider that can serve is the one the call starts on. The provider is chosen once, before the call starts, and fixed for the call: nothing switches provider during a call, and a provider that cannot serve fails the start with its reason. Each row carries the models the call **Listens with** (only models that stream) and **Speaks with**: the model a call really speaks with, offering only the models a call can stream. It is the same pick as the provider's voice model on Speech, so choosing one here changes spoken replies too; when the voice model on Speech is one a call cannot stream, Speaks with shows the default the call uses instead and the tab says why. So when the operator asks why a call did not use the voice model they chose, check whether it is one a call can stream before anything else. Under the list, **Fast voice**: the speech-to-speech model a call runs on when an agent has Fast voice switched on. That stays each agent's own switch, off by default, on the agent's page; choosing a model here switches nothing on.

A model on a row, and narration's and Fast voice's under a list, is **one pick per voice provider**, because a voice job runs on the provider the agent's voice is set on: the model in use on each provider is its pick, else the catalogue's default. Picking the default goes back to following the catalogue. When a saved pick was retired and replaced by a newer model, or is no longer offered for that job, the tab says so and shows the model actually in use.

**The order that decides a model**, for each job: the agent's own voice setting first, then the pick on this page for the agent's provider, then the catalogue's default. So an agent that chose a model for itself keeps it whatever this page says. An agent with a voice of its own speaks and calls on that voice's provider, whatever the lists say, and an agent whose voice is on a provider that cannot serve stays unspoken, with the reason.

## Health and agents

- **Voice Health** traces the real voice path (the runtime's tunnel to the shared voice-bot): configured, connected, round-trip, and which voice providers are connected, with a note when a connected provider's own endpoint takes no live call. The checks run when the page opens and again with **Run**; you can read a failing check and explain what to fix, but you do not run them.
- **Agents' voices** is a table of every agent: the voice it speaks with (and its gender and accent where the provider states them), the speech and live transcription models it chose for itself ("Follows the defaults" where it chose none), and whether Fast voice is on; under an agent's own speech model a call cannot stream, the model its calls speak with instead. Each agent links to its own voice page. The table is read-only. Under a voice the account's ElevenLabs plan cannot use (a Voice Library voice on the free plan) it says so: that agent's calls speak with a premade voice until it is given one, or the plan is upgraded. The agent's own voice page shows the same note.

## Acting on this page

- **Choosing the installation's voice models**: the operator picks on a provider's row or under a list, or you set one provider's pick with the `models` tool's `set` (setting `speech`, `narration`, `realtime-transcription` or `realtime-voice`, a `provider/model` from its `list` with that kind). As the main agent it applies at once; any other agent's set asks the operator on an approval card in its chat. A live-call pick must be a model that streams; the runtime refuses one that does not. The orders (Speech, Transcription and Live calls) are the operator's, here: the lists are written on the page, and `/tts provider` puts a provider first on Speech. The main agent may move one row below the line for a kind with the `models` tool's `block`; moving one up can bill, so that stays the operator's.
- **An agent's own voice** (provider, voice, speed, its own model pins, Fast voice) is set on that agent's page, Settings > Voice (its voice and Fast voice also in a chat's Chat settings, All chats › Messages › **Voice for <agent>**), or with the `voice_setup` tool, which saves provider keys, lists the voices and sets the agent's voice. When the operator asks to "change the voice", act on the agent, not this page. Leaving models out of a voice setup follows this page's picks.
- **The browser's own voice options** (the chat recorder's Voice options dialog: Speak back, Continue listening, Auto send and its pause, and the Microphone, and the Voice Harness's call profile) are saved in the operator's browser; the `player-one-voice` skill describes them.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Accounts](/admin/accounts)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- An agent's voice -- `/agents/<name>/settings/voice`
- Speech, the voices agents answer with -- `/admin/voice`
- Transcription of voice notes and recordings -- `/admin/voice/transcription`
- Live calls -- `/admin/voice/calls`
- Voice checks and agents' voices -- `/admin/voice/health`
- Accounts, to connect a voice provider -- `/admin/accounts`
- Voice Harness (Advanced) -- `/admin/voice-harness`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `player-one-voice` skill -- the consumer picture of voice on Player One (what it feels like, how a call starts).
- The `channel-voice` skill -- speech-style rules during a live call (no markdown, stop means stop). It is about talking on a call, not configuring voice.

## Coverage

Partial: you speak, transcribe and set an agent's own voice with your tools, and can explain the models; the installation's voice models are the operator's pick on this page, or yours through the `models` tool with their approval unless you are the main agent , and the health checks are read-only.
