---
date: 2026-11-16
kind: decision
tags: [voice, voice-routing, voice-resolver, explain, voice-call-route, spoken-replies, audio-say, transcription, fast-voice, live-calls, guard-test, right-now, 4.0.35]
topic: One voice resolver answers what every voice path uses and why; every path asks it, logs it once, and the pages and the models tool show it
---

# The voice resolver, phase 1 of voice routing (2026-11-16)

Frank said yes to the voice-routing plan's four recommendations on 2026-11-16 (an internal plan `decisions/2026-nov/`): one `voice` tool and the `voice-router` skill (phase 2), calls put together from Speech and a listening list with no Live calls list (phase 3), the free Microsoft voice kept as an opt-in (phase 4), and an agent's voice as its own identity that outranks the lists. Also that day: an agent's stored voice and its Fast voice switch are the operator's own choice under the billing consent guard (they run on their account as named); every other use that bills waits for Needs your OK. Phase 1 changes no answer.

## Where it lives

`runtime/src/voice/resolver/`:

- `answer.ts`: the answer's shape. `VoiceFunction` (`spoken-reply`, `audio-say`, `narration`, `phone-speech`, `transcription`, `call`), `VoiceLevel` (`request`, `agent`, `fast-voice`, `call`, `list`, `config`, `fixed`), steps (`listening`, `speaking`, `conversing`) with provider, model, voice, `decidedBy`, `fixed`, `candidates` (each with `access`: `named`, `allowed`, `automatic`), `passedBy`, `replaced`; a `refusal` with a code and the sentence.
- `call.ts` `resolveCallRoute`: the call's two providers (`call-providers.ts`, moved from `voice/call-voice-route.ts`), the models (`liveTranscriptionModel`, `liveCallSpeechModel`), the voice, the realtime model, the account use of each direction (`liveCallUse`) and the credential ids, and the refusals voice.session.start throws (incomplete, turned off, no listening or speaking model). A refused start still carries the steps it chose. `chainedCallProvider` for the plan check.
- `realtime.ts`: the Fast voice rule (`realtimeVoiceEnabled`, `realtimeVoiceFor`, `realtimeCallChoice`), moved out of `realtime-mode.ts`, whose `resolveRealtimeVoiceSession` now asks it and builds the instructions, tools, opening and context as before (agreed with the realtime voice session).
- `speech.ts` `resolveSpeaking`: spoken replies, Talk and the phone plugin's speech; `tts.ts` `planSpeech` asks it and passes the list in, so the resolver needs only types from tts.ts. The consent guard lane's refusal of a provider the agent names in its reply's TTS directive while its row is held (`overrideByAgent`, `heldRowOf`, `needsOkRefusal`, e528330589) is the resolver's `namedByAgent` with a `heldRefusal` dep. `spokenReplySettings` reports the model and voice the speech provider reads.
- `audio-say.ts` `resolveAudioSay` and `audioSayVoiceModel`: `audio_say`'s provider choice, refusals (same codes and words) and its voice and model.
- `transcription.ts` `resolveTranscribing` and `transcriptionChain` (logs): the Transcription list's chain (`recordingTranscribersOf`, split out of `resolveRecordingTranscribers`, which is gone with `resolveRecordingTranscriber`; their test reads the chain through the resolver). The workspace attachment preprocessor, `agent-audio-transcription.ts` (web and channel voice notes) and the chat attachment manifest ask `transcriptionChain`; the media runner's audio path asks it with `configured` (the config's first running entry) or `local` (a transcriber found on this machine), which run there before the list.
- `explain.ts` `explainAgentVoice`: every function's answer for an agent, plus the 4.0.34 `call` and `speech` shapes the pages read. Replaces `voice/agent-voice-route.ts`. `voice.config.get` with `route` returns it, and a read that throws leaves `route` out rather than failing the config read.
- `log.ts`: one line per answer that starts something, `evt=voice-call-route` for every function (the call-start line keeps its exact message and fields, plus `fn`, `mode`, `passedBy`). An id that is not id-shaped logs as `custom` (a directive's model or an `audio_say` argument is the agent's own text), and the same answer again within 60 s logs once (a long recording's segments, every line of a phone call); the call line always logs.
- `voice-resolver.guard.test.ts`: fails when a file outside the resolver uses a call chooser, the realtime rule, the Speech order, the Transcription chain, `defaultVoiceModelFor` or `HOUSE_SPEECH_VOICES`, except the files it names with their kind (`list`, `rule`, `not a choice`, `on purpose`); and pins that the eight paths that start something ask the resolver.

## Shown

- Voice Models: Right now (`RightNow` gained a `children` slot, `KindLists` `rightNowExtra`) names, under the list's answer, the agents whose own voice or Fast voice decides instead (`VoiceRightNowAgents`, `data-voice-list-bypass`, moved from the notice above the list), and on Transcription a transcriber on this machine (`data-voice-right-now-local`).
- The agent's voice page: "What this agent uses now" (`agent-voice/AgentVoiceAnswers.tsx`), each use in the Used for words (`voiceUseLabel`), the provider, the voice and the deciding level.
- `models(action=voice)` returns `answers` too.

## Found on the way (not changed in phase 1)

- **Voice notes do not use a transcriber on this machine or one the config names.** Web and channel voice notes, recordings and attachments go through `transcribeAudioAttachments` (`agent-audio-transcription.ts`) and the chain alone; the media runner, which runs the config's entries and the local probe (sherpa-onnx, whisper.cpp, Whisper) first, serves Discord voice channels, the mention check on group voice notes (`audio-preflight.ts`) and plugins' `transcribeAudioFile`, since inbound turns skip audio in `apply.ts`. The Transcription tab's line, its config notice, `ui-voice` and `models-providers` said the local one takes every voice note; they now say what it takes. The 4.0.34 release note repeats the old claim.
- **Spoken replies do not speak with the agent's own voice or model, nor with the Speech row's Voice model pick.** They speak on the agent's provider, but `synthesize` reads `messages.tts` (`resolveTtsConfig`: `elevenlabs.voiceId` default `pMsXgVXv3BLzUgSXRplE`, `modelId` from the config or the catalogue's default); nothing reads `agents.defaults.voiceModels.speech` for replies. `audio_say` and calls do use the agent's voice. The old `agent-voice-route.ts` claimed the agent's voice id for replies; explain now reports the voice they really speak with. Recommended for phase 2: replies speak with the agent's own voice and model, else the row's pick.
- The 4.0.34 `agent-voice-route.test.ts` mocked `liveVoiceKindOrder` as `{}`, which `logKindRouteDecision` (added at c347600246 the same morning) cannot read; the moved test gives the mock `candidates: []`.
- The secret scan reads a commit's diff against HEAD: amending a local commit that had removed a line, then restoring it, shows the line as added and the scan flags the sherpa-onnx vocabulary file's path variable in `runner.ts` as a secret. `git reset --soft <base>` and one fresh commit diffs against the base instead.
