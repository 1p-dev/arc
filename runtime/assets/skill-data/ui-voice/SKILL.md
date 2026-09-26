---
name: ui-voice
description: "The Admin Voice Models page (/admin/voice): the installation's voice models (spoken replies, narration, file and live-call transcription, Fast voice), one pick per voice provider, and on its Health and agents tab (/admin/voice/health) the voice checks and each agent's voice. Load when the operator asks which model speaks or transcribes, why voice is not working, or where an agent's voice is set; easy-voice is the consumer picture."
tags: [voice, speech, tts, stt, transcription, voice-notes, narration, realtime, fast-voice, voice-models, voice-health, diagnostics, per-agent, per-provider, models, page, tab]
parent: ui-admin
metadata:
  easy:
    emoji: "\U0001F399"
disable-model-invocation: true
---

# Admin → Voice Models

The page is **Voice Models**; the Admin menu lists it under Models. It has two tabs, each its own route: **Models** (`/admin/voice`) and **Health and agents** (`/admin/voice/health`). Talk to the operator about "the model that speaks your agents' replies" or "the model that transcribes voice notes", not config keys.

## Models

Five lists, each in the admin model pages' layout: a group per voice provider with its logo, the catalogue's **Default** marked, and a check on the model in use. A provider whose voice key is missing is greyed out and says voice needs its own key (the voice key store is separate from the provider connection on Providers).

- **Spoken replies**: the model an agent speaks its replies with, on live calls and when it speaks a reply aloud (`audio_say`).
- **Narration**: the model an agent narrates with when it reads something expressively, such as a voiceover.
- **Transcription: files**: the model that turns voice notes, chat recordings and audio attachments into text, one pick for the whole installation, or **Automatic** (the platform's own transcription where it has one, else a connected provider). Only providers the operator has connected are listed, each labelled with its account kind (API, Subscription or Included). xAI transcribes on the xAI account connected under Providers; ElevenLabs (Scribe) on its voice key, since ElevenLabs connects only through voice. When the config lists its own audio models by hand, the page says so, and a pick asks before replacing that list.
- **Transcription: live calls**: the model that listens on a live call. Only models that stream are listed.
- **Fast voice**: the speech-to-speech model a call runs on when an agent has Fast voice switched on. That stays each agent's own switch, off by default, on the agent's page; choosing a model here switches nothing on.

Every list but Files is **one pick per voice provider**, because a voice job runs on the provider the agent's voice is set on: the card in use on each provider is its pick, else its default. Picking the default goes back to following the catalogue. When a saved pick was retired and replaced by a newer model, or is no longer offered for that job, the list says so and shows the model actually in use.

**The order that decides a model**, for each job: the agent's own voice setting first, then the pick on this page for the agent's provider, then the catalogue's default. So an agent that chose a model for itself keeps it whatever this page says.

## Health and agents

- **Voice Health** traces the real voice path (the runtime's tunnel to the shared voice-bot): configured, connected, round-trip, and whether voice credentials are stored. The checks run from the page; you can read a failing check and explain what to fix, but you do not run them.
- **Agents' voices** is a table of every agent: the voice it speaks with (and its gender and accent where the provider states them), the speech and live transcription models it chose for itself ("Follows the defaults" where it chose none), and whether Fast voice is on. Each agent links to its own voice page. The table is read-only.

## Acting on this page

- **Choosing the installation's voice models** is the operator's pick on the Models tab: `agents.defaults.voiceModels` (`speech`, `narration`, `realtimeTranscription`, `realtimeVoice`, each by provider) and `tools.media.audio.models` for files. You can explain the models and change them through config if asked (the `config-safety` skill governs that write). A live-call pick must be a model that streams; the runtime refuses one that does not.
- **An agent's own voice** (provider, voice, speed, its own model pins, Fast voice) is set on that agent's page, Advanced > Voice, or with the voice setup tool, which saves provider keys, lists the voices and sets the agent's voice. When the operator asks to "change the voice", act on the agent, not this page. Leaving models out of a voice setup follows this page's picks.
- **The browser's own voice options** (the recorder cog's Microphone, Speak back, Continue listening and Auto send, and the Voice Harness's call profile) are saved in the operator's browser; the `easy-voice` skill describes them.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Providers](/admin/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- An agent's voice -- `/agents/<name>/advanced/voice`
- Voice checks and agents' voices -- `/admin/voice/health`
- Connect a model provider -- `/admin/providers`
- Voice Harness (Advanced) -- `/admin/voice-harness`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `easy-voice` skill -- the consumer picture of voice on Easy (what it feels like, how a call starts).
- The `channel-voice` skill -- speech-style rules during a live call (no markdown, stop means stop). It is about talking on a call, not configuring voice.

## Coverage

Partial: you speak, transcribe and set an agent's own voice with your tools, and can explain the models; choosing the installation's voice models on the Models tab is the operator's pick (config settings), and the health checks are read-only.
