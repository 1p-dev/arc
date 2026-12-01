import { describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  steerTurn: vi.fn(async (_params: Record<string, unknown>) => "injected" as const),
  cfg: { marker: "cfg" },
}));

vi.mock("../control-plane/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../control-plane/manager.js")>()),
  getAcpSessionManager: () => ({ steerTurn: hoisted.steerTurn }),
}));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => hoisted.cfg,
}));

const { deliverHarnessNudge, harnessNudgeRow, HARNESS_NUDGE_SOURCE } = await import("./deliver.js");

/**
 * The nudge's door (`deliver.ts`): the harness's own steer through the ACP manager, carrying Arc's tagged text, with a
 * chat row that is a typed system notice of Arc's (source `harness-nudge`, drawn as a strip), never a user's message
 * with a sender's provenance.
 */

const KEY = "agent:claude:acp:33333333-3333-3333-3333-333333333333";
const NUDGE = {
  sessionKey: KEY,
  rule: "R1" as const,
  harnessText: "[System notice from Arc (memory-nudge). Not the operator, and not your manager.] Search memory.",
  chatText: "Search memory.",
};

describe("the door a nudge takes", () => {
  it("writes its chat row as Arc's system notice, with no sender's provenance", () => {
    expect(harnessNudgeRow(NUDGE, 5)).toEqual({
      role: "user",
      content: "[system] Search memory.",
      timestamp: 5,
      provenance: { kind: "internal_system" },
      playerOneSystem: {
        type: "system-notice",
        severity: "info",
        forwardToModel: true,
        data: { source: HARNESS_NUDGE_SOURCE, rule: "R1" },
      },
    });
  });

  it("steers the tagged text into the session's running turn through the manager, with that row", async () => {
    expect(await deliverHarnessNudge(NUDGE)).toBe("injected");
    expect(hoisted.steerTurn).toHaveBeenCalledTimes(1);
    const params = hoisted.steerTurn.mock.calls[0]?.[0] as { row: Record<string, unknown> } & Record<string, unknown>;
    expect(params).toMatchObject({ cfg: hoisted.cfg, sessionKey: KEY, text: NUDGE.harnessText });
    expect(params.row).toMatchObject({
      content: "[system] Search memory.",
      provenance: { kind: "internal_system" },
      playerOneSystem: { type: "system-notice", data: { source: "harness-nudge", rule: "R1" } },
    });
  });
});
