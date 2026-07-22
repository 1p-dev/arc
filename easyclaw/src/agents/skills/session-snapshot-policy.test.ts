import { describe, expect, it, vi } from "vitest";
import { resolveAgentSkillsSnapshotForRun } from "./session-snapshot-policy.js";

describe("agent skills snapshot policy", () => {
  it("does not discover or persist workspace skills for Engram", () => {
    const resolveOrdinarySnapshot = vi.fn(() => ({
      skillsSnapshot: { prompt: "workspace skills" },
      needsPersistence: true,
    }));

    expect(
      resolveAgentSkillsSnapshotForRun({
        agentId: "engram",
        resolveOrdinarySnapshot,
      }),
    ).toEqual({ skillsSnapshot: undefined, needsPersistence: false });
    expect(resolveOrdinarySnapshot).not.toHaveBeenCalled();
  });

  it("leaves ordinary-agent snapshot resolution unchanged", () => {
    const resolution = {
      skillsSnapshot: { prompt: "workspace skills" },
      needsPersistence: true,
    };
    const resolveOrdinarySnapshot = vi.fn(() => resolution);

    expect(
      resolveAgentSkillsSnapshotForRun({
        agentId: "main",
        resolveOrdinarySnapshot,
      }),
    ).toBe(resolution);
    expect(resolveOrdinarySnapshot).toHaveBeenCalledOnce();
  });
});
