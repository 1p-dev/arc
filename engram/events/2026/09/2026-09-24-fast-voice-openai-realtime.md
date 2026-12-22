> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Fast voice: an agent's calls on OpenAI Realtime, opt-in, with the transcript saved (#821)

Lane `{v3}` for `{a80}`, 2026-09-24. Branch `lane/voice-realtime-mode`. Operator-approved shape.

## Behaviour

- Per agent, off by default: `realtimeMode` in the agent's `voice-config.json`. The switch "Fast voice (OpenAI Realtime)", Beta, is on the agent page under Advanced → Voice (`ui/src/components/AgentVoiceEditor.tsx`). It can be turned on only while an OpenAI voice credential exists, and can always be turned off.
- `voice.session.start` (`runtime/src/gateway/server-methods/voice.ts`) calls `resolveRealtimeVoiceSession` (`runtime/src/voice/realtime-mode.ts`). With the switch on and an OpenAI voice key:
  - both providers become openai, with the canon's openai STT and TTS models;
  - requested credential ids are ignored;
  - `ttsVoiceId` is the realtime voice, so the startup cues match;
  - the live session record gets `realtimeMode`, `realtimeModel`, `realtimeVoice` and `realtimeInstructions`.
  Otherwise the call is the ordinary one, even for an all-OpenAI agent.
- `sessions.ts` keeps the realtime fields across the voice-bot's own `control.start` (which carries none), each on its own. A realtime model alone means "available" ({L6}'s catalogue sets it for any one-provider session); only `realtimeMode` means "on". `browserVoiceSession` strips `realtimeInstructions` from the RPC answer to the browser, because it carries the operator's notes.
- Instructions (`buildRealtimeVoiceInstructions`):
  - the agent's name and a line saying it is on OpenAI Realtime with no tools;
  - `ROLE.md` (4k cap);
  - the standing instruction scopes via `readPresentInstructionScopes` (new in `agents/prompt-config/instruction-files.ts`: the same files and order as the prompt, without paths or write guidance);
  - the operator card's name and notes (6k cap; notes withheld where `withholdsOperatorFacts` withholds them).
  The whole is capped at 16k. The voice-bot appends its speaking rules (`providers.realtime_instructions`).
- The transcript: `voice_bot/realtime_transcript.py` taps sit either side of the Realtime service.
  - The caller's `TranscriptionFrame` travels upstream from it.
  - Reply `TTSTextFrame`s sit between `LLMFullResponseStartFrame` and `LLMFullResponseEndFrame`, or an `InterruptionFrame`. The call's own cues are outside a response and skipped.
  - A recorder numbers the lines and sends them in order through the tunnel, as `control.transcript` with `{sessionKey, callId, instanceId, role, text, seq}`. It stops on a 400 from an older runtime.
  - The gateway (`runtime/src/voice/realtime-transcript.ts`) appends only for a live realtime call on that exact attempt. It uses `appendUserTranscriptMessage` / `appendAssistantTranscriptMessage` with idempotency key `voice-realtime:<callId>:<instanceId>:<seq>`, then indexes the row.
- The orb and the Voice page no longer set `realtimeMode` by provider. The voice-bot ignored it for prepared calls anyway: that was #821.

## Remote MCP tools (not shipped)

OpenAI's GA Realtime API supports `tools: [{type: "mcp", server_label, server_url, authorization, headers, allowed_tools, require_approval}]`; OpenAI runs the calls, and the client must send `response.create` after they finish (https://developers.openai.com/api/docs/guides/realtime-mcp). It is not easy here:

- Pipecat 0.0.105 does not handle the MCP lifecycle.
- There is no per-call, agent-scoped, short-lived MCP key.
- `/mcp` must be reachable from OpenAI.
- OpenAI would hold the bearer for the call.

Proposed instead: Realtime `function` tools executed by the voice-bot over the tunnel (`memory_search`, `ask_agent`), so no key leaves Player One.

## Merge notes

- {L6}'s 80ee25a45 also edits `voice.ts`, `sessions.ts` and `setup-tool.ts`. It removes `OPENAI_REALTIME_VOICE_MODELS`, which `realtime-mode.ts` reads. After their batch lands, read the model with `curatedDefaultFor("openai", "realtime-voice")` and the voices with `realtimeVoicesFor("openai")`.
- The voice-bot needs its own image roll for the transcript taps and the instructions.

## Current retrieval

- an internal note
- an internal note
