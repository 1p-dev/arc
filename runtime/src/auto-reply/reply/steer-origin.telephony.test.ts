/**
 * Item 38 (trust, 24 Nov 10:10): a phone call's turn is never stamped the operator's for a steer, the operator's own
 * number included (Frank, 08:47: caller ID can be spoofed). An owner call's follow-up steer is outside, so it never
 * joins an inside turn.
 */
import { afterEach, describe, expect, it } from "vitest";
import { __testing, setActiveEmbeddedRun } from "../../agents/pi-embedded-runner/runs.js";
import { __testingPendingSteers } from "../../agents/steering-pending.js";
import { steerIntoActiveRun } from "../../agents/steering.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../agents/turn-origin.js";
import { stampSteerProvenance } from "./steer-origin.js";

const SESSION = "agent:main:main";

afterEach(() => {
  __testing.resetActiveEmbeddedRuns();
  __testingPendingSteers.reset();
  resetRunTurnOriginsForTest();
});

describe("a phone call's follow-up steer (item 38)", () => {
  it("is stamped contact, even from the operator's own number with owner authority", () => {
    const stamped = stampSteerProvenance({
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      telephonyTurn: true,
    });
    expect(stamped.origin).toBe("contact");
  });

  it("and does not join an inside turn", () => {
    const steered: unknown[] = [];
    setActiveEmbeddedRun(
      "sid-main",
      {
        runId: "run-inside",
        queueMessage: async () => {},
        steerCustom: (message) => {
          steered.push(message);
          return message;
        },
        steerMessage: (message) => message,
        isStreaming: () => true,
        isCompacting: () => false,
        abort: () => {},
      },
      SESSION,
      "main",
    );
    const release = holdRunTurnOrigin("run-inside", { origin: "operator", passedOn: false }, SESSION);
    const ok = steerIntoActiveRun("sid-main", "start a harness", {
      source: "user",
      sessionKey: SESSION,
      inputProvenance: stampSteerProvenance({
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        telephonyTurn: true,
      }),
    });
    expect(ok).toBe(false);
    expect(steered).toHaveLength(0);
    release();
  });

  it("control: the operator's own dashboard message is still stamped operator", () => {
    expect(stampSteerProvenance({ senderIsOwner: true, ownerAuthoritySource: "connection" }).origin).toBe("operator");
  });
});
