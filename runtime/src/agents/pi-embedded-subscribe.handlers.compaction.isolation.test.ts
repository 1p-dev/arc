import { beforeEach, describe, expect, it, vi } from "vitest";

const hookMocks = {
  runner: {
    hasHooks: vi.fn(() => true),
    runBeforeCompaction: vi.fn(async () => {}),
    runAfterCompaction: vi.fn(async () => {}),
  },
};

import { handleAutoCompactionEnd, handleAutoCompactionStart } from "./pi-embedded-subscribe.handlers.compaction.js";

function createContext(agentId: string) {
  return {
    params: {
      agentId,
      runId: "run-1",
      sessionKey: `agent:${agentId}:session-1`,
      session: {
        messages: [{ role: "user", content: "private memory" }],
        sessionFile: "/tmp/session.jsonl",
      },
    },
    state: {
      compactionInFlight: false,
      activeCompactionOperationId: undefined,
    },
    ensureCompactionPromise: vi.fn(),
    incrementCompactionCount: vi.fn(),
    noteCompactionRetry: vi.fn(),
    resetForCompactionRetry: vi.fn(),
    maybeResolveCompactionWait: vi.fn(),
    getCompactionCount: vi.fn(() => 1),
    hookRunner: hookMocks.runner,
    log: {
      debug: vi.fn(),
      warn: vi.fn(),
    },
  };
}

describe("auto-compaction plugin isolation", () => {
  beforeEach(() => {
    hookMocks.runner.hasHooks.mockReset();
    hookMocks.runner.hasHooks.mockReturnValue(true);
    hookMocks.runner.runBeforeCompaction.mockClear();
    hookMocks.runner.runAfterCompaction.mockClear();
  });

  it("does not expose Engram messages or transcript paths to compaction hooks", () => {
    const ctx = createContext("engram");

    handleAutoCompactionStart(ctx as never, { reason: "overflow" });
    handleAutoCompactionEnd(
      ctx as never,
      {
        type: "agent_end",
        result: { summary: "compacted" },
        willRetry: false,
      } as never,
    );

    expect(hookMocks.runner.hasHooks).not.toHaveBeenCalled();
    expect(hookMocks.runner.runBeforeCompaction).not.toHaveBeenCalled();
    expect(hookMocks.runner.runAfterCompaction).not.toHaveBeenCalled();
  });

  it("retains compaction hooks for ordinary agents", async () => {
    const ctx = createContext("main");

    handleAutoCompactionStart(ctx as never, { reason: "overflow" });
    handleAutoCompactionEnd(
      ctx as never,
      {
        type: "agent_end",
        result: { summary: "compacted" },
        willRetry: false,
      } as never,
    );

    await vi.waitFor(() => {
      expect(hookMocks.runner.runBeforeCompaction).toHaveBeenCalledOnce();
      expect(hookMocks.runner.runAfterCompaction).toHaveBeenCalledOnce();
    });
  });
});
