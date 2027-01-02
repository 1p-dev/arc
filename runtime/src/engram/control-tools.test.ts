import { describe, expect, it, vi } from "vitest";
import { toToolDefinitions } from "../agents/pi-tool-definition-adapter.js";
import { isToolResultError } from "../agents/pi-tool-result-error.js";
import { createEngramSleepCheckpointTool, createEngramSleepCompleteTool } from "./control-tools.js";

describe("Engram sleep checkpoint tool", () => {
  it("returns a benign instruction when no health check is due", async () => {
    const checkpointSleep = vi.fn().mockResolvedValue({
      slug: "legal-memory",
      status: "not_due",
      nextHealthCheckAt: 1_234,
    });
    const tool = createEngramSleepCheckpointTool(
      { agentId: "engram", sessionKey: "agent:engram:sleep:legal-memory:run-1" },
      { getCoordinator: () => ({ checkpointSleep }) as never },
    );

    const result = await tool.execute("call", {});

    expect(result.details).toMatchObject({
      result: { slug: "legal-memory", status: "not_due", nextHealthCheckAt: 1_234 },
      message: expect.stringContaining("No health check is awaiting acknowledgement"),
    });
    expect(result.details).not.toHaveProperty("error");
  });

  it("forwards held_back notes to completeSleep on memory_system_sleep_complete", async () => {
    const completeSleep = vi.fn().mockResolvedValue({
      slug: "div-fold-spaces",
      status: "completed",
      pendingBefore: 1,
      pendingAfter: 0,
      heldBackNotes: [
        {
          name: "security-review.md",
          path: "held-back/security-review.md",
          reason: "Contains exploit reproduction steps.",
          heldAt: "2026-12-14T20:00:00.000Z",
        },
      ],
      message: "Completion accepted.",
    });
    const tool = createEngramSleepCompleteTool(
      { agentId: "engram", sessionKey: "agent:engram:sleep:div-fold-spaces:run-1" },
      {
        getCoordinator: () => ({ completeSleep }) as never,
        flushFoldNotifications: vi.fn().mockResolvedValue(undefined),
      },
    );

    const result = await tool.execute("call-complete-1", {
      summary: { processed: 0, remaining: 0 },
      held_back: [{ path: "held-back/security-review.md", reason: "Contains exploit reproduction steps." }],
    });

    expect(completeSleep).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: "call-complete-1",
        heldBack: [{ path: "held-back/security-review.md", reason: "Contains exploit reproduction steps." }],
      }),
    );
    expect(result.details).toMatchObject({
      result: {
        status: "completed",
        heldBackNotes: [expect.objectContaining({ name: "security-review.md", path: "held-back/security-review.md" })],
      },
    });
  });

  it("returns remaining inbox paths without yielding or flagging an error on a zero-progress retry", async () => {
    const completeSleep = vi.fn().mockResolvedValue({
      slug: "dex-memory",
      status: "retry",
      pendingBefore: 2,
      pendingAfter: 2,
      remainingInboxPaths: ["memory/inbox/a.md", "memory/inbox/b.md"],
      message:
        "None of the admitted inbox notes have been removed yet, so this run is still open. Still in the inbox: memory/inbox/a.md, memory/inbox/b.md. Delete the ones you already filed (or move them out of the inbox), then call memory_system_sleep_complete again.",
    });
    const onYield = vi.fn();
    const flushFoldNotifications = vi.fn().mockResolvedValue(undefined);
    const tool = createEngramSleepCompleteTool(
      { agentId: "engram", sessionKey: "agent:engram:sleep:dex-memory:run-1", onYield },
      {
        getCoordinator: () => ({ completeSleep }) as never,
        flushFoldNotifications,
      },
    );

    const result = await tool.execute("call-retry-1", {
      summary: { processed: 2, remaining: 0 },
    });

    expect(onYield).not.toHaveBeenCalled();
    expect(flushFoldNotifications).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({
      result: {
        slug: "dex-memory",
        status: "retry",
        remainingInboxPaths: ["memory/inbox/a.md", "memory/inbox/b.md"],
      },
      message: expect.stringContaining("memory/inbox/a.md"),
    });
    expect(result.details).not.toHaveProperty("error");
    expect(isToolResultError(result)).toBe(false);
  });

  it("marks memory_system_sleep_complete sequential so same-turn deletes run before completion", () => {
    const tool = createEngramSleepCompleteTool({
      agentId: "engram",
      sessionKey: "agent:engram:sleep:dex-memory:run-1",
    });

    expect(tool.executionMode).toBe("sequential");
    expect(toToolDefinitions([tool])[0]?.executionMode).toBe("sequential");
  });
});
