import { describe, expect, it } from "vitest";
import { MAX_HALTED_INPUT_CHARS, MAX_HALTED_INPUTS } from "../halted-inputs.js";
import { stoppedTargetFields } from "./stopped-target.js";

// A-1125-42 (25 Nov 2026): Mai's ping to a session she had stopped was answered "accepted", and the session's turn
// then failed with nobody told.
describe("a send to a stopped session tells its sender", () => {
  const LEAD = "agent:arc-manager:subagent:a2a-lead";
  const MAI = "agent:main:aa:operator-chat";
  const stopped = { haltedAt: 1_700_000_000_000, spawnedBy: LEAD };

  it("says it is stopped, that the message is kept and wakes nothing, and who resumes it, when the sender cannot", () => {
    expect(stoppedTargetFields({ entry: stopped, fromSessionKey: MAI, senderHalted: false, messageChars: 7 })).toEqual({
      sessionStopped: true,
      messageKept: true,
      sessionStoppedNote:
        "The session is stopped: your message is kept, and it wakes nothing. It is given to the session when it is " +
        `resumed, after the message that resumes it. A message from its lead (${LEAD}) or from the operator resumes it.`,
    });
  });

  // A-1125-49: the lead's cap, so a halted session cannot be filled up by others.
  const held = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      idempotencyKey: `k${i}`,
      queuedAt: i,
      from: MAI,
      preview: "p",
      input: { text: "p", teamChat: { record: { replyId: `r${i}` } } },
      afterHalt: true as const,
    })) as never;

  it("says the message was not kept when the row holds as many as it keeps", () => {
    const fields = stoppedTargetFields({
      entry: { ...stopped, haltedInputs: held(MAX_HALTED_INPUTS) },
      fromSessionKey: MAI,
      senderHalted: false,
      messageChars: 7,
    });
    expect(fields).toMatchObject({ sessionStopped: true, messageKept: false });
    expect(fields?.sessionStoppedNote).toContain("your message was not kept");
  });

  it("says a message too long to keep was not kept", () => {
    expect(
      stoppedTargetFields({
        entry: stopped,
        fromSessionKey: MAI,
        senderHalted: false,
        messageChars: MAX_HALTED_INPUT_CHARS + 1,
      })?.messageKept,
    ).toBe(false);
  });

  it("says kept when the queue had already held this very message on the row before the send read it", () => {
    expect(
      stoppedTargetFields({
        entry: { ...stopped, haltedInputs: held(MAX_HALTED_INPUTS) },
        fromSessionKey: MAI,
        senderHalted: false,
        messageChars: 7,
        replyId: "r3",
      })?.messageKept,
    ).toBe(true);
  });

  it("says nothing more when the send is the lead's own, which resumes it", () => {
    expect(
      stoppedTargetFields({ entry: stopped, fromSessionKey: LEAD, senderHalted: false, messageChars: 7 }),
    ).toBeUndefined();
  });

  it("tells a halted lead too: its message lifts no halt", () => {
    expect(
      stoppedTargetFields({ entry: stopped, fromSessionKey: LEAD, senderHalted: true, messageChars: 7 })
        ?.sessionStopped,
    ).toBe(true);
  });

  it("says nothing for a session that is not stopped", () => {
    expect(
      stoppedTargetFields({ entry: { spawnedBy: LEAD }, fromSessionKey: MAI, senderHalted: false, messageChars: 7 }),
    ).toBeUndefined();
  });

  it("names only the operator for a session with no lead", () => {
    expect(
      stoppedTargetFields({ entry: { haltedAt: 1 }, fromSessionKey: MAI, senderHalted: false, messageChars: 7 })
        ?.sessionStoppedNote,
    ).toContain("A message from the operator resumes it.");
  });
});
