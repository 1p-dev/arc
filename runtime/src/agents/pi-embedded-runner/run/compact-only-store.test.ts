import { describe, expect, it, vi } from "vitest";
import { captureVerboseLogs } from "../../../../test/helpers/extensions/log-capture.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import { requestSessionCompaction, type SessionCompactionDeps } from "../../compaction-request.js";
import { storeCompactOnlyCheckpoint } from "./compact-only-store.js";
import type { CompactionCacheCallCheckpoint } from "./compaction-cache-call-seam.js";

// The summary call's figures ride the checkpoint into the run that only
// compacts, and from its outcome onto evt=compaction_request: the line that
// says whether the call read the conversation from the cache.

const SESSION_KEY = "agent:main:aa:chat";
const USAGE = { input: 1_844, output: 12_373, cacheRead: 697_766, cacheWrite: 0 };

function engine(): ContextEngine {
  return {
    info: { id: "test-engine", name: "Test engine", version: "0.0.1" },
    ingest: async () => ({ ingested: true }),
    assemble: async ({ messages }: { messages: unknown[] }) => ({ messages, estimatedTokens: 1 }),
    compact: vi.fn(async () => ({ ok: true, compacted: true, result: { tokensAfter: 9_000 } })),
  } as unknown as ContextEngine;
}

function store(checkpoint: CompactionCacheCallCheckpoint) {
  return storeCompactOnlyCheckpoint({
    contextEngine: engine(),
    runtimeContext: {},
    request: { operationId: "cmp-first", requestSource: "auto", autoCause: "idle" },
    checkpoint,
    runId: "compact-cmp-first",
    sessionId: "session-1",
    sessionKey: SESSION_KEY,
    sessionFile: "/tmp/session-1.jsonl",
    tokenBudget: 100_000,
  });
}

describe("a stored compact-only summary", () => {
  it("returns the summary call's figures with the compaction", async () => {
    const outcome = await store({ summary: "## Goal\n- go", firstKeptEntryId: "e-3", usage: USAGE });

    expect(outcome).toEqual({ compacted: true, tokensAfter: 9_000, usage: USAGE });
  });

  it("puts them on the compacted line and the request's outcome", async () => {
    const deps: SessionCompactionDeps = {
      offerToRunningTurn: () => ({ accepted: false, reason: "no_live_run" }),
      turnUnderWay: () => false,
      readLastTurn: () => ({
        sessionId: "session-1",
        sessionKey: SESSION_KEY,
        sessionFile: "/tmp/session-1.jsonl",
        workspaceDir: "/tmp/workspace",
        provider: "anthropic",
        model: "claude-test",
      }),
      latchRequest: () => ({ episodeId: "cmp-first", started: true }),
      releaseRequest: () => undefined,
      runCompactOnly: async () => await store({ summary: "## Goal\n- go", firstKeptEntryId: "e-3", usage: USAGE }),
    };
    const logs = captureVerboseLogs();
    try {
      const outcome = await requestSessionCompaction(
        { sessionKey: SESSION_KEY, sessionId: "session-1", source: "auto", autoCause: "idle", joinRunningTurn: false },
        deps,
      );

      expect(outcome).toMatchObject({ status: "compacted", by: "cache_call", usage: USAGE });
      const line = logs
        .text()
        .split("\n")
        .find((entry) => entry.includes("evt=compaction_request outcome=compacted by=cache_call"));
      expect(line).toContain("cacheRead=697766 cacheWrite=0 input=1844 output=12373");
    } finally {
      logs.restore();
    }
  });
});
