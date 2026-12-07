/**
 * The turn a take-on card's note wakes runs under the ASKING turn's origin, not whatever turn landed in that chat while
 * the card waited (T-1207, review of 687567ef2a): the note carries the asking turn's origin and jobs on its system
 * input (`take-on-card.pending.test.ts`), which `systemInputProvenance` turns into the woken run's provenance. So a lead
 * working a contact's ticket stays under the ticket's limits after a yes, even if the operator wrote in its chat
 * meanwhile: a different changing device call in the woken turn is still refused. Read through the REAL turn reader,
 * as `turn-origin.system-entry.test.ts` does.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageOrigin } from "../../../sessions/message-origin.js";

const rows = vi.hoisted(() => ({
  session: new Map<string, MessageOrigin>(),
  lastTurn: new Map<string, MessageOrigin>(),
}));

vi.mock("../../../sessions/session-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../sessions/session-origin.js")>();
  return {
    ...actual,
    readSessionOrigin: (sessionKey: string) => rows.session.get(sessionKey),
    noticeOriginForSession: (sessionKey: string | undefined) => (sessionKey ? rows.session.get(sessionKey) : undefined),
    readSessionNoticeOrigin: (sessionKey: string | undefined) =>
      sessionKey ? rows.session.get(sessionKey) : undefined,
    readSessionLastTurnOrigin: (sessionKey: string) => rows.lastTurn.get(sessionKey),
    readSessionScheduledJobs: () => ({}),
    readSessionLastTurnScheduledJobs: () => ({}),
  };
});
vi.mock("../../../sessions/turn-start-transcript.js", () => ({ readSessionTurnStartIsLatest: () => true }));
vi.mock("../../../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));
vi.mock("../../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));
vi.mock("../../../sessions/root-session-key.js", () => ({
  resolveRootSessionKey: (sessionKey: string) => sessionKey,
}));
vi.mock("../../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));

const { readTurnOrigin } = await import("../../turn-origin.js");
const { recordSessionLastTurn, resetSessionLastTurnsForTests } =
  await import("../../pi-embedded-runner/run/session-last-turn.js");
const { systemInputProvenance } = await import("../../session-input/system-input-provenance.js");
const { resolveOperatorDeviceRefusal } = await import("./operator-devices.js");
const { takeOnCardNoteInput } = await import("./take-on-card.js");

const LEAD = "agent:arc-manager:subagent:a2a-lead";

function recordTurn(sessionKey: string, inputProvenance: Record<string, unknown>): void {
  recordSessionLastTurn({ sessionKey, prompt: "work", inputProvenance } as unknown as Parameters<
    typeof recordSessionLastTurn
  >[0]);
}

beforeEach(() => {
  rows.session.clear();
  rows.lastTurn.clear();
  resetSessionLastTurnsForTests();
});
afterEach(() => resetSessionLastTurnsForTests());

describe("the turn a take-on note wakes", () => {
  it("keeps the asking turn's outside origin after an operator turn landed in that chat", () => {
    // The ask came from the lead working a contact's ticket.
    const asking = { origin: "direct" as const, passedOn: true, scheduledJobs: ["job-1"] };
    // Then the operator wrote in the lead's chat before answering the card.
    recordTurn(LEAD, { kind: "external_user", sourceChannel: "webchat", origin: "operator" });

    const input = takeOnCardNoteInput({
      approvalId: "card-1",
      line: "Click Export",
      event: "completed",
      text: "The operator said yes on the card. Send the same call again.",
      origin: asking,
    });
    expect(input.origin).toBe("direct");
    const woken = readTurnOrigin({ sessionKey: LEAD, ...systemInputProvenance(input) });

    expect(woken.origin).toBe("direct");
    expect(woken.passedOn).toBe(true);
    // A different changing call in the woken turn meets the inside rule as the ticket's work did.
    expect(
      resolveOperatorDeviceRefusal({ sessionKey: LEAD, runId: "run-woken", origin: woken, turnAct: true }, "computer"),
    ).toContain("Refused");
  });

  it("never stamps the operator's origin because the operator answered", () => {
    const input = takeOnCardNoteInput({
      approvalId: "card-2",
      line: "Click Export",
      event: "completed",
      text: "x",
      origin: { origin: "direct", passedOn: true },
    });
    expect(input.origin).not.toBe("operator");
    // With no asking origin known it carries none; the helper then records the note and wakes nothing, since an
    // unstamped turn would continue whatever turn the chat had last (`take-on-card.pending.test.ts`).
    const bare = takeOnCardNoteInput({ approvalId: "card-3", line: "x", event: "completed", text: "x" });
    expect(bare.origin).toBeUndefined();
  });
});
