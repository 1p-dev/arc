import { describe, expect, it, vi } from "vitest";
import { createEngramSleepCheckpointTool } from "./control-tools.js";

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
});
