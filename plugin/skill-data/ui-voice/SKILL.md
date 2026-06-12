---
name: ui-voice
description: "The Settings → Voice tab: the browser-local default speech settings and the Voice Health diagnostics. The actionable voice config (which voice an agent speaks with) is NOT here -- it is per-agent on the agent's detail page, set with the voice setup tool. Load easy-voice for the consumer picture, channel-voice for in-call speech style."
parent: ui-settings
metadata:
  openclaw:
    emoji: "\U0001F399"
disable-model-invocation: true
---

# Settings → Voice

Two things on this tab, and neither is the real per-agent voice config:

- **Voice Defaults** -- the default speech-to-text / text-to-speech provider and
  model. These are saved **in the operator's browser** (local to this device).
  You cannot read or write them; they are a per-browser preference. If the
  operator wants to change a default here, tell them it is set on this form,
  on this device.
- **Voice Health** -- traces the real voice path (gateway tunnel to the shared
  voice-bot): VOICE_BOT_URL configured, tunnel connected, round-trip ping, and
  whether voice credentials are stored. The checks run from the page; you can
  read a failing check and explain what to fix (the tunnel is not configured /
  not connected, or no credentials are saved), but you do not run them.

## Where the real voice work happens

Choosing the voice an agent actually speaks with -- the provider, the voice, the
speed, the credentials -- is **per-agent, on that agent's detail page**, done
with the voice setup tool (it saves provider credentials, lists the available
voices, and sets the agent's voice config). When the operator asks to "change
the voice", that is the surface to act on, not this settings tab. Point them
there and do it from the agent.

## Tools and events

- Voice setup tool -- per-agent voice credentials and voice selection (acts on
  the agent surface, not this tab).
- `voice.tunnel.status` / `voice.tunnel.ping` -- back the health checks; useful
  to understand what a red check means.
- No live events on this tab; nothing here updates from a tool you call.

## Deep material

- `easy-voice` -- the consumer picture of voice on Easy (what it feels like, how
  a call starts).
- `channel-voice` -- speech-style rules during a live call (no markdown, stop
  means stop). It is about talking on a call, not configuring voice.

Coverage is partial by nature: the defaults are browser-local, the health panel
is read-only, and the part you can actually act on lives on the agent page.
