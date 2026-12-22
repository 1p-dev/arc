---
date: 2026-12-03
kind: note
tags: [acp, harness, codex, claude, antigravity, team-chat, inter_session, lifecycle, blank-turn]
topic: Silent ACP harness turns on session-originated input end quietly instead of throwing ACP_TURN_FAILED
---

# Silent ACP harness turns on session-originated input (T-1203)

`runtime/src/commands/agent.ts` runs all ACP coding harnesses (Codex, Claude Code, Antigravity, and the other registered ACP harnesses) through the single `acpResolution?.kind === "ready"` turn path. Its blank-turn guard (originally added on 2026-11-13 so a silent Codex turn on a person's message does not leave the chat looking dead) throws `AcpRuntimeError("ACP_TURN_FAILED", "<agent> finished the turn without replying or running any step. Send your message again.")` when `!turnTranscript.hasOutput()`.

Team-chat guidance explicitly instructs harnesses to stay silent on info-only messages ("No reply needed"). Previously, that silence tripped the blank-turn guard, which emitted lifecycle `phase: "error"` instead of `phase: "end"`. That single throw caused three linked symptoms: `runtime/src/gateway/server-chat.ts` appended an `api-error` system entry into the person's chat, `runtime/src/gateway/session-end-notices.ts` (via `runtime/src/journal/lifecycle-events.ts`) reported `"died: its run failed"` to the sender/lead (whereas `outcome === "ended"` is suppressed as `toldElsewhere` for harness sessions), and `chat-lifecycle` logged `run error:` instead of `run end:` (creating unmatched `run start:` lines without `run end:`).

The guard now exempts session-originated inputs via `isReceivedSessionMessage(opts.inputProvenance)` (`runtime/src/sessions/input-provenance.ts`, covering `kind: "inter_session"` and harness session reports) and incoming team-chat deliveries (`opts.teamChat?.record.direction === "incoming"`). A blank turn on the person's own message (`external_user` or unstated provenance without incoming `teamChat`) still throws `ACP_TURN_FAILED`, and a real error thrown by `acpManager.runTurn` on an inter-session turn still fails as before.
