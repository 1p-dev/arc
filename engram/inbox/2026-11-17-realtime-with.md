---
date: 2026-11-17
kind: decision
tags: [voice, realtime, realtime-with, call-mode, xai, grok, voice-resolver, agent-voice-page, calls-tab]
topic: Realtime with, one choice under Call mode, names the provider and voice an agent's realtime calls run on
---

# Realtime with (2026-11-17)

The operator could not find where to make an agent's realtime calls run on Grok (xAI). It was implicit: an agent whose own voice was on xAI took xAI's Realtime row, otherwise the operator had to move Grok above the line on Voice Models › Calls › Realtime, and the voice picker folds away once Call mode is Realtime.

## Stored shape

`voice-config.json` (`AgentVoiceConfig`, `runtime/src/voice/config.ts`) gains `realtimeProvider` (a Realtime list provider: `openai`, or `xai` where the voice service announces `realtime-xai-v1`) and `realtimeVoice` (a voice of that provider's realtime model). Absent is Default. `voice.config.set` with `realtimeProvider: null` removes both; naming another provider with no voice drops the stored voice (`staleOnProviderChange`). Follow the voice lists keeps both, as it keeps the call mode.

## Resolver order

`realtimeCallChoice` (`runtime/src/voice/resolver/realtime.ts`), once the call mode is realtime: the agent's Realtime with provider's row (decidedBy `agent`), else its own voice's provider's row, else the Realtime list's first row that can serve (decidedBy `call-mode` or `config`, as before). Each of the first two brings its provider's pick into the order for that agent's calls (`ownProvider` in `realtime-kind.ts`). A Realtime with provider with no candidate row (not run by the voice service, connection cannot serve, row turned off or kept out) falls to the next level and the conversing step carries `passedBy: [{ key, why }]`. Voice: the Realtime with voice when the row's model lists it, else the agent's own voice on that provider when listed, else the provider default. Agents that set nothing behave as before.

`realtimeWithOptions` answers what the control can offer, by the same rule per provider; `voice.config.get` returns it with `realtimeWith: true`.

## Surfaces

- `RealtimeWithSetting` (`ui/src/components/agent-voice/`), under Call mode in `AgentVoiceEditor` (agent page and Chat settings › Voice › Calls), shown while the agent's calls are realtime. One Radix select: Default, then each provider's voices grouped under "Provider · Model name".
- The Calls tab's agents table names "its Realtime with" or "Realtime with: Default" on a realtime call; Right now names an agent whose Realtime with decides.
- The `voice` tool: `set_voice` takes `realtimeProvider` and `realtimeVoice`, `clear_voice` takes `setting: "realtime-with"`, and explain's change text points at it.
- `voice.config.get` route's `call.fastVoice` was renamed `call.realtime` (the `models` tool's voice description had kept the retired name).

## Left as it was

Call mode's Realtime choice is still gated on OpenAI being connected for voice and taking live calls (`useAgentVoice` `available`), so an instance with only xAI connected cannot choose Realtime on the agent page.
