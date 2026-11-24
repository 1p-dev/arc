/**
 * A phone call from the operator's own number is outside for what the inside rule guards: coding harnesses, the
 * nodes tool, exec on the paired computer and the harness door (Frank, 24 Nov 2026, 08:47; T-inside-rule, item 26).
 * Caller ID routes a call; it does not authenticate. The call still carries the operator's owner authority for
 * owner-only tools (`senderIsOwner`, the phone line's verdict), which is a separate decision.
 */
import { describe, expect, it } from "vitest";
import { resolveEntryOrigin, resolveTurnOrigin, turnIsInside } from "../../sessions/message-origin.js";
import { buildTelephonyCallInstructions } from "./entries.js";

/** The door facts a phone turn reaches the run with (`gateway/openai-http.ts`, `commands/agent.ts`). */
const operatorCall = { senderIsOwner: true, telephonyTurn: true } as const;

describe("a call from the operator's own number", () => {
  it("is a contact's turn at the door, whatever owner-authority source it is given", () => {
    expect(resolveEntryOrigin(operatorCall)).toBe("contact");
    for (const ownerAuthoritySource of ["connection", "channel-owner", "telephony-line", "delegated"]) {
      expect(resolveEntryOrigin({ ...operatorCall, ownerAuthoritySource })).toBe("contact");
    }
  });

  it("is not inside, so it drives no harness and reaches no paired computer", () => {
    const turn = resolveTurnOrigin({
      fromAnotherSession: false,
      systemEntry: false,
      entry: { ...operatorCall, ownerAuthoritySource: "connection" },
    });
    expect(turn.origin).not.toBe("operator");
    expect(turnIsInside(turn)).toBe(false);
  });

  it("still tells the model the caller holds the operator's authority for owner-only tools, and not the computer", () => {
    const text = buildTelephonyCallInstructions({
      lineId: "line-1",
      direction: "inbound",
      provider: "vapi",
      from: "+15550000001",
      ownerAuthority: true,
    });
    expect(text).toContain("owner-only tools");
    expect(text).toContain("coding harnesses");
  });
});
