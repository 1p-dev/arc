---
name: ui-voice
description: "The Settings → Voice tab: the browser-local default speech settings and the Voice Health diagnostics. The actionable voice config (which voice an agent speaks with) is NOT here -- it is per-agent on the agent's detail page. The easy-voice skill is the consumer picture; the channel-voice skill is in-call speech style."
parent: ui-settings
metadata:
  openclaw:
    emoji: "\U0001F399"
disable-model-invocation: true
---

# Settings → Voice

Two things on this tab, and neither is the real per-agent voice config:

- **Voice Defaults** -- the default speech-to-text / text-to-speech provider and model, plus capture options (streaming and silence detection). These are saved **in the operator's browser** (local to this device), as is the microphone choice made from the recorder or a live call -- none of them follow the operator to another machine. You cannot read or write them; they are a per-browser preference. If the operator wants to change a default here, tell them it is set on this form, on this device. The model a call speaks with is decided by the routing rules for the voice surface -- the `ui-models` skill covers that page.
- **Voice Health** -- a panel that traces the real voice path (the gateway's tunnel to the shared voice-bot) and reports whether it is configured, connected, responding, and whether voice credentials are stored. The checks run from the page; you can read a failing check and explain what to fix (the tunnel is not configured or not connected, or no credentials are saved), but you do not run them.

## Where the real voice work happens

Choosing the voice an agent actually speaks with -- the provider, the voice, the speed, the credentials -- is **per-agent, on that agent's detail page**, done with the voice setup tool (it saves provider credentials, lists the available voices, and sets the agent's voice). When the operator asks to "change the voice", that is the surface to act on, not this settings tab. Point them there and do it from the agent. The recorder cog groups Microphone, Speak back, Continue listening and Auto send; the main composer Speak back button shares the same setting, and the microphone choice is also reachable from the caret on the mute button during a live call -- one browser-local choice covering both, applied immediately even mid-call or mid-recording. The `easy-voice` skill describes these day-to-day controls.

## Deep material

- The `easy-voice` skill -- the consumer picture of voice on Easy (what it feels like, how a call starts).
- The `channel-voice` skill -- speech-style rules during a live call (no markdown, stop means stop). It is about talking on a call, not configuring voice.

Coverage is partial by nature: the defaults are browser-local, the health panel is read-only, and the part you can act on lives on the agent page.
