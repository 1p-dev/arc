import { describe, expect, it } from "vitest";
import { stoppedTargetFields } from "./stopped-target.js";

// A-1125-42 (25 Nov 2026): Mai's ping to a session she had stopped was answered "accepted", and the session's turn
// then failed with nobody told.
describe("a send to a stopped session tells its sender", () => {
  const LEAD = "agent:arc-manager:subagent:a2a-lead";
  const MAI = "agent:main:aa:operator-chat";
  const stopped = { haltedAt: 1_700_000_000_000, spawnedBy: LEAD };

  it("says it is stopped, that it got the message, and who resumes it, when the sender cannot", () => {
    expect(stoppedTargetFields({ entry: stopped, fromSessionKey: MAI, senderHalted: false })).toEqual({
      sessionStopped: true,
      sessionStoppedNote:
        "The session is stopped: it got your message, but it will not run until it is resumed. " +
        `A message from its lead (${LEAD}) or from the operator resumes it.`,
    });
  });

  it("says nothing more when the send is the lead's own, which resumes it", () => {
    expect(stoppedTargetFields({ entry: stopped, fromSessionKey: LEAD, senderHalted: false })).toBeUndefined();
  });

  it("tells a halted lead too: its message lifts no halt", () => {
    expect(stoppedTargetFields({ entry: stopped, fromSessionKey: LEAD, senderHalted: true })?.sessionStopped).toBe(
      true,
    );
  });

  it("says nothing for a session that is not stopped", () => {
    expect(
      stoppedTargetFields({ entry: { spawnedBy: LEAD }, fromSessionKey: MAI, senderHalted: false }),
    ).toBeUndefined();
  });

  it("names only the operator for a session with no lead", () => {
    expect(
      stoppedTargetFields({ entry: { haltedAt: 1 }, fromSessionKey: MAI, senderHalted: false })?.sessionStoppedNote,
    ).toContain("A message from the operator resumes it.");
  });
});
