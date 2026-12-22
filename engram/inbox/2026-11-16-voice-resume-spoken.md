---
date: 2026-11-16
kind: decision
tags: [voice, reconnect, resume, voice-bot, voice-resume-v1, tunnel-capability, openai-http, inputSystemEntry, operator-provenance, chained-pipeline]
topic: After a reconnect mid-reply, the agent says the rest out loud, through a voice-bot that asks for it itself
---

# A reconnect mid-reply is continued out loud (2026-11-16)

Frank (relayed by ARC, after 4.0.34): "the agent should say the rest out loud". Landed as 9a848c0663 and 757775e7b8.

## Why the voice-bot asks

A voice-bot speaks only its own model stream, so a turn the gateway starts (voice-resume.ts, from 7be35177b5) is written in the chat and never heard. The voice-bot runs the continue itself and speaks it.

## How

- **Capability and call mark.** The voice-bot announces `voice-resume-v1`. `voice.session.start` and the tunnel's `control.start` mark a chained call it serves `voiceResume: true`, never a Fast voice call. The record reaches the voice-bot through `browserVoiceSession`, so the gateway and the voice-bot agree per call.
- **Browser.** After a reconnect while the bot was speaking, it sends `reconnect-notice`, `interrupted-text` and then `resume-reply` with the heard words.
- **Voice-bot.** On a marked call, `NonSpeechFilter` consumes the interrupted text and pushes `LLMMessagesAppendFrame` with the user message `[[e:voice-resume]]` (`run_llm`). `TunnelLLMService.build_chat_completion_params` adds `x-player-one-voice-resume: 1` and `-heard` (percent-encoded, at most 600 chars) whenever the context's last user message is that placeholder, so Pipecat's empty-reply retry carries it too. `MessageBufferProcessor` adds nothing to the placeholder and plays no send beep.
- **Gateway.** `/v1/chat/completions` with the header runs on the typed `system-notice` resume entry (`resolveVoiceBotResume`), tool-free, one per request (`runId`), never on the messages. On a call not marked, a Fast voice call or a hosted chat it answers with an empty reply: run as an ordinary turn it would replay the caller's last words as new ones. The headers live in `canon/wire-headers.ts` (`lint:wire:header-names`).
- **No double reply.** `voice.event` with `resume: true` starts nothing on a marked call (`voice_bot`). An older voice-bot gets no mark and keeps the written continuation.

## Rollout

Safe in any order. A new voice-bot with an old gateway gets no mark and does nothing new; a new gateway with an old voice-bot marks nothing. It needs the voice-bot, the gateway and the UI on dev-host for a live check.

## The cut turn is stopped for a resume (narrows the 2026-11-13 rule)

Frank said yes (2026-11-16, via the Arc coordinator) to stopping the cut turn so the rest is spoken at once, on the coordinator's condition: only while that turn writes text. The live check had measured about 15 s from the reconnect to speech: 7.7 s queued behind the cut turn (which ran on, by the 2026-11-13 rule "only a caller's interruption stops the run behind a reply"), about 3 s to the first event and about 6.6 s of `xhigh` thinking.

- `/v1/chat/completions` tracks each voice turn (`routingSurface` "voice") while its request is open, with its tools in flight from the `tool` start and result events (`trackLiveVoiceRun` in voice-resume.ts). An accepted resume calls `abortCutVoiceRuns`: every tracked turn on the chat but its own is aborted (`superseded`, "the call reconnected and the voice resumed the reply") unless one has a tool running. Then none is stopped and the resume waits, as before.
- What stays: a hang-up with no reconnect, an error and a closed tunnel still stop nothing, and an interruption still cancels as before.
- Recorded in docs/technical/subsystems/voice.md (beside the 2026-11-13 rule), the TunnelLLMService docstring and the channel-voice skill (the agent's reply before the drop was stopped where the caller stopped hearing, unless a tool ran).
- The effort cap (lowering thinking for voice turns) is a no: Frank says effort is routing's job.
