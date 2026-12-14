import { describe, expect, it, vi } from "vitest";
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
      held_back: [
        { path: "held-back/security-review.md", reason: "Contains exploit reproduction steps." },
      ],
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
        heldBackNotes: [
          expect.objectContaining({ name: "security-review.md", path: "held-back/security-review.md" }),
        ],
      },
    });
  });
});
