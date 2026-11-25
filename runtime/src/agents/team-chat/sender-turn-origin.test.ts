/**
 * The origin a teammate send carries (`sender-turn-origin.ts`): the sending
 * run's own, never widened by an origin the caller states, the stated one when
 * there is no run, and outside for a run that has ended.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";

vi.mock("../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-origin.js")>()),
  noticeOriginForSession: () => "operator",
  readSessionNoticeOrigin: () => "operator",
}));

const { resolveSenderTurnOrigin } = await import("./sender-turn-origin.js");

const SENDER = "agent:main:main";
const operator = { origin: "operator" as const, passedOn: false };

afterEach(() => {
  resetRunTurnOriginsForTest();
});

describe("the sending turn's origin", () => {
  it("is the run's own when the sender names its run", () => {
    holdRunTurnOrigin("run-1", { origin: "contact", passedOn: false }, SENDER);
    expect(resolveSenderTurnOrigin({ agentSessionKey: SENDER, runId: "run-1" })).toEqual({
      origin: "contact",
      passedOn: false,
    });
  });

  it("is never widened by a stated origin: the run's outside origin wins", () => {
    holdRunTurnOrigin("run-2", { origin: "contact", passedOn: false }, SENDER);
    expect(
      resolveSenderTurnOrigin({
        agentSessionKey: SENDER,
        operatorDeviceTurn: { runId: "run-2", origin: operator },
      }).origin,
    ).toBe("contact");
  });

  it("is the stated one when there is no run (a harness's session MCP states its turn's)", () => {
    expect(
      resolveSenderTurnOrigin({ agentSessionKey: SENDER, operatorDeviceTurn: { origin: { passedOn: true } } }),
    ).toEqual({ passedOn: true });
  });

  it("is an ended run's: outside", () => {
    expect(resolveSenderTurnOrigin({ agentSessionKey: SENDER, runId: "run-gone" })).toEqual({ passedOn: true });
  });
});
