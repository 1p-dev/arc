---
date: 2026-12-13
kind: note
tags: [acp, antigravity, harness, spawn-relay, timeout, error]
topic: Antigravity terminal error chunks fail the turn and 6 h spawn-relay timeouts report live status and update child metadata
---

# Antigravity terminal error chunks and spawn-relay timeout status (T-1213)

Antigravity CLI (`agy acp` 1.5.18) surfaces upstream provider 4xx/5xx failures (for example, `⚠ NOT_FOUND (code 404): Requested entity was not found.`) as an ordinary `agent_message_chunk` followed by a normal `stopReason: "end_turn"` instead of an ACP JSON-RPC error. `ANTIGRAVITY_HARNESS.acp.terminalErrorChunks` (`runtime/src/canon/harnesses/antigravity.ts`) now declares the narrow error-line prefix pattern (`/^⚠\s+([A-Z][A-Z0-9_]*)\s+\(code\s+([45]\d{2})\):\s*(.+)$/su`), and `runHarnessTurn` (`runtime/src/acp/harness-client/turn.ts`) checks only the trimmed final `text_delta` chunk of a resolved turn against that adapter-declared list so matching turns end via `finishWithError` instead of `done`. No other harness declares `terminalErrorChunks`, avoiding general free-text error matching across adapters.

When the 6 h lifetime timer fires in `startAcpSpawnParentStreamRelay` (`runtime/src/agents/acp-spawn-parent-stream.ts`), the relay now reads `hasRunningTurn` and the child's `lastActivityAt`, tells the parent whether the child is still running (with `quiet since HH:MM UTC`) or not running, updates the child's `acp.state` (`running` or `error`) and `lastError` without stopping the child or overwriting `lastActivityAt`, and calls `noteManagerTold`. Normal completed turns remain silent so harnesses continue to report for themselves.
