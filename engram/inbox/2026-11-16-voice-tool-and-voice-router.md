---
date: 2026-11-16
kind: decision
tags: [voice, voice-routing, voice-tool, voice-router, voice-setup, explain, voice-test, renamed-skills, owner-rule, 4.0.35]
topic: One voice tool replaces voice_setup as the agents' voice surface, taught by the voice-router skill; voice_setup keeps its name and code
---

# The `voice` tool and the `voice-router` skill, phase 2 of voice routing (2026-11-16)

Frank's decision of 2026-11-16 (an internal plan): one `voice` tool, taught by one `voice-router` skill, with `voice_setup` kept under its old name.

## What it is

`runtime/src/voice/tool/voice-tool.ts`, registered in `core-tools-install.ts` with the session key and the run's operator-device facts (the models tool's own, so a card it raises comes from the operator's chat). Actions:

- `explain` (the first call for any voice question): the voice resolver's `explainAgentVoice`, through `tool/explain-view.ts`, which adds to each step `change`, the call that changes the level that decided it (`clear_voice` or `set_voice` for `agent`, `order`/`list` for `list`, the agent's page for `fast-voice`). `function` narrows it to one function.
- `list` (`speech`, `transcription`, `live-calls`): the models tool's `executeListKind`, the same rows as `models(action=list, kind=...)`.
- `voices` (with `voiceId`: one voice's verified languages and models) and `account`: `voice_setup`'s `list_voices`, `get_voice` and `get_account`.
- `test` (`tool/voice-test.ts`): `spoken-reply` speaks a sentence through `textToSpeech` as a reply would and says which provider spoke; `transcription` speaks one and transcribes it back through `transcriptionChain`; `call` asks the resolver's `resolveNewChatCall` (the call from a chat that names nothing, which `explain` asks too, so the realtime choice stays inside the resolver and its guard holds), the voice service's tunnel and `resolveVoiceCallConnections`, and starts nothing.
- `order` (Speech, Live calls) and `set` (`job`: `speech`, `narration`, `calls-listening`, `fast-voice`): the models tool's own `reorder`, `block` (`below`: one row below the line) and `set`, so its rules hold (instance-wide moves are the main agent's; another agent's `set` asks on a card).
- `set_voice` and `clear_voice`: `voice_setup`'s `set_voice` and `follow_lists`; `clear_voice` with `setting` (`speed`, `instructions`, `language`, `narration`, `speech-model`, `listens-with`) removes those fields only.

## The owner rule

An agent changes its own voice; the main agent changes any agent's (plan section 04). `refuseOtherAgentsVoice(caller, agentId)` in `setup-tool.ts` applies to `voice_setup`'s `set_voice` and `follow_lists` and to `voice`'s `set_voice` and `clear_voice` alike. The caller is its session's agent, else the agent the tool was registered for (`core-tools-install.ts` passes both); a registration naming neither is refused, as the models tool refuses a caller it cannot read; only a tool built with no registration at all (the unit tests) is not checked. Error: `not_your_voice`. The review found the first version failed open on a blank session key.

## `voice_setup`

`runVoiceSetupAction(action, params, sessionKey)` is its six actions, which `voice` runs too; `createVoiceSetupTool({ sessionKey })` is the old name. It stays in the `voice` toolset, the coordinator and worker groups and the tool summaries beside `voice`.

## The skill

`runtime/assets/skills/voice-router/SKILL.md` replaces `voice-setup`, which is gone; `RENAMED_SKILLS` maps `voice-setup` to `voice-router`, so `skills_load({ skill: "voice-setup" })` from an older flow still loads it. `common-router`, `audio-respond`, `channel-voice`, `voiceover`, `models-providers`, `ui-voice`, `shakedown-comms`, `providers-readd`, the UI's repair prompts (`voiceRepairRequest.ts`) and the runtime's refusal messages name `voice` and `voice-router`. `platform-tests/unit/voice-setup-skill.test.ts` reads voice-router now.

## Review findings fixed before landing

- `test` returned a provider's own error text, which can name an endpoint or a key's prefix: it now returns our sentences only.
- `explain`'s hint for a Transcription row named `order`, which refuses Transcription: it now points at the page.
- `voice-setup` was renamed but not added to the retired lists (`build-skills-index.mjs`, `sync.ts`), so the old synced folder would have stayed on instances.
- The toolsets and advertised-tools snapshots in platform-tests needed `voice`.
- `set` took `provider` but ignored it: a bare model id is now named on it.
- Landing checks: the tool summaries' one-line limit (250 characters) and the voice resolver guard (no file outside the resolver asks `realtimeCallChoice`) failed first; both summaries are shorter and the call test asks `resolveNewChatCall`.

## Not done here

- Call mode (chained or realtime) is phase 3; `set_voice` sets no Fast voice, which stays the operator's switch on the agent's page.
- Spoken replies still speak with the speech settings' voice (`messages.tts`), not the agent's own voice id or the Speech row's pick; the skill and `explain` say so. Making them speak with the agent's own voice is a question for Frank: a free ElevenLabs plan refuses Voice Library voices through the API, so the change needs the call path's house-voice fallback too.
