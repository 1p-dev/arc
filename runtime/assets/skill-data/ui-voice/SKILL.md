---
name: ui-voice
description: "The Admin Voice Models page (/admin/voice): the models that speak, narrate, transcribe and run Fast voice, and on its Health and agents tab the voice checks and each agent's voice. Load when the operator asks which model speaks or transcribes, why voice is not working, or where an agent's voice is set."
tags: [voice, voice-models, speech, spoken-replies, tts, stt, transcription, voice-notes, narration, live-call, realtime, fast-voice, voice-key, player-one-provider, included, files, voice-health, health-and-agents, voice-checks, diagnostics, per-agent, per-provider, models, page, tab]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F399"
disable-model-invocation: true
---

# Admin → Voice Models

The page is **Voice Models**; the Admin menu lists it under Models. It has two tabs, each its own route: **Models** (`/admin/voice`) and **Health and agents** (`/admin/voice/health`). Talk to the operator about "the model that speaks your agents' replies" or "the model that transcribes voice notes", not config keys.

## Models

Six lists, each in the admin model pages' layout (spoken replies also has the provider order, below): a group per voice provider with its logo, the catalogue's **Default** marked, and a check on the model in use. A provider whose connection cannot serve voice is greyed out with the reason ("Not connected.", or "Connected by a sign-in. Add an API key to it on the Providers page.") and a link to Providers. Voice runs on the provider's one connection: there is no voice key and no voice key step (the `voice-setup` skill has the flow).

- **Spoken replies**: first the order the providers speak in, then each provider's model. The order is **two lists**, Routable and Not routable, one for spoken replies, narration and `audio_say`: a row is a speech provider (OpenAI, ElevenLabs), and the free Microsoft voice, which needs no key, is a row like the others and last by default. The first provider that can serve speaks, and the next one does when it fails, and the reply says which provider spoke when it was not the first. A provider the call names, and the provider of an agent's own voice, are never moved to another: an agent whose voice is on a provider that cannot serve stays unspoken, with the reason. **Reset to the default order** returns it. Below it, each provider's model for spoken replies, on live calls and when it speaks a reply aloud (the `audio_say` tool).
- **Narration**: the model an agent narrates with when it reads something expressively, such as a voiceover.
- **Transcription: files**: the models that turn voice notes, chat recordings and audio attachments into text, as **two lists**: the **Routable** list is the one chain every transcription follows, first row first, and the next row transcribes when one cannot; the **Not routable** list is never picked by itself or as a failover. There is no Automatic card: **Reset to the default order** returns it, which puts the platform's own transcription first where it has one, then the connected providers in the operator's provider order. The platform's own is listed as **Player One Provider**, labelled Included: it only transcribes, never runs chat. Each row shows its account kind (API, Subscription or Included), and a row whose provider is not connected or is switched off is greyed with the reason and a link to Providers. Each transcribes on its connection under Providers: xAI on the xAI account, ElevenLabs (Scribe) on the ElevenLabs account, which has its own card there. A transcriber the machine runs itself and one the config lists by hand (command-line) run before the list, and the page says so when the config has some.
- **Live calls**: the order of voice providers a live call starts on for an agent with no voice of its own: **two lists**, Routable and Not routable, one row per voice provider (OpenAI, ElevenLabs). The first provider that can serve is the one the call starts on, where two connected providers and nothing stored used to refuse the call. The provider is chosen once, before the call starts, and fixed for the call: nothing switches provider during a call, and a provider that cannot serve fails the start with its reason. An agent with a voice of its own is never moved by this order. **Reset to the default order** returns it (the catalogue's order).
- **Transcription: live calls**: the model that listens on a live call. Only models that stream are listed.
- **Fast voice**: the speech-to-speech model a call runs on when an agent has Fast voice switched on. That stays each agent's own switch, off by default, on the agent's page; choosing a model here switches nothing on.

Every list but the three ordered ones (the providers of spoken replies, Files and Live calls) is **one pick per voice provider**, because a voice job runs on the provider the agent's voice is set on: the card in use on each provider is its pick, else its default. Picking the default goes back to following the catalogue. When a saved pick was retired and replaced by a newer model, or is no longer offered for that job, the list says so and shows the model actually in use.

**The order that decides a model**, for each job: the agent's own voice setting first, then the pick on this page for the agent's provider, then the catalogue's default. So an agent that chose a model for itself keeps it whatever this page says.

## Health and agents

- **Voice Health** traces the real voice path (the runtime's tunnel to the shared voice-bot): configured, connected, round-trip, and which voice providers are connected. The checks run from the page; you can read a failing check and explain what to fix, but you do not run them.
- **Agents' voices** is a table of every agent: the voice it speaks with (and its gender and accent where the provider states them), the speech and live transcription models it chose for itself ("Follows the defaults" where it chose none), and whether Fast voice is on. Each agent links to its own voice page. The table is read-only. Under a voice the account's ElevenLabs plan cannot use (a Voice Library voice on the free plan) it says so: that agent's calls speak with a premade voice until it is given one, or the plan is upgraded. The agent's own voice page shows the same note.

## Acting on this page

- **Choosing the installation's voice models**: the operator picks on the Models tab, or you set one provider's pick with the `models` tool's `set` (setting `speech`, `narration`, `realtime-transcription` or `realtime-voice`, a `provider/model` from its `list` with that kind). As the main agent it applies at once; any other agent's set asks the operator on an approval card in its chat. A live-call pick must be a model that streams; the runtime refuses one that does not. The orders (spoken replies' providers, and files) are the operator's, here: the lists are written on the page, and `/tts provider` puts a provider first in the spoken replies list.
- **An agent's own voice** (provider, voice, speed, its own model pins, Fast voice) is set on that agent's page, Settings > Voice, or with the `voice_setup` tool, which saves provider keys, lists the voices and sets the agent's voice. When the operator asks to "change the voice", act on the agent, not this page. Leaving models out of a voice setup follows this page's picks.
- **The browser's own voice options** (the recorder cog's Microphone, Speak back, Continue listening and Auto send, and the Voice Harness's call profile) are saved in the operator's browser; the `player-one-voice` skill describes them.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Providers](/admin/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- An agent's voice -- `/agents/<name>/settings/voice`
- Voice checks and agents' voices -- `/admin/voice/health`
- Connect a model provider -- `/admin/providers`
- Voice Harness (Advanced) -- `/admin/voice-harness`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `player-one-voice` skill -- the consumer picture of voice on Player One (what it feels like, how a call starts).
- The `channel-voice` skill -- speech-style rules during a live call (no markdown, stop means stop). It is about talking on a call, not configuring voice.

## Coverage

Partial: you speak, transcribe and set an agent's own voice with your tools, and can explain the models; the installation's voice models are the operator's pick on the Models tab, or yours through the `models` tool with their approval unless you are the main agent , and the health checks are read-only.
