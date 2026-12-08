import { describe, expect, it } from "vitest";
import { OUTSIDE_ANY_TURN, runInTurnUseScope } from "../turn-use-scope.js";
import { describeAccessRefusal, describeConnectionUnavailable } from "./provider-access-message.js";

// A turn refusal's fallback sentence is worded for the turn the call answers (T-1207 refusal words): the explicit
// context a caller passes, joined with the run's scope as the doors judge it. An outsider is told the reason only.
const OUTSIDER = "This isn't used for other people's chats.";
const OUTSIDE = { unattended: false, outside: true };
const INSIDE = { unattended: false, outside: false };

describe("describeConnectionUnavailable words a turn refusal for its reader", () => {
  it("tells an explicit outside turn the reason only, with no scope around the call", () => {
    const sentence = describeConnectionUnavailable("openai", "not-for-others", OUTSIDE);
    expect(sentence).toBe(OUTSIDER);
    expect(sentence).not.toMatch(/OpenAI|turn it on|Turn it on|account window/);
  });

  it("keeps the explicit outside turn when the run's scope is the operator's own (stricter wins)", () => {
    expect(runInTurnUseScope(INSIDE, () => describeConnectionUnavailable("openai", "not-for-others", OUTSIDE))).toBe(
      OUTSIDER,
    );
  });

  it("reads the run's scope when the call states no turn", () => {
    expect(runInTurnUseScope(OUTSIDE, () => describeConnectionUnavailable("openai", "not-for-others"))).toBe(OUTSIDER);
  });

  it("names the provider and where to turn it on for a call for no turn (a screen, a probe)", () => {
    const sentence = describeConnectionUnavailable("openai", "not-for-others", OUTSIDE_ANY_TURN);
    expect(sentence).toContain("OpenAI");
    expect(sentence).not.toBe(OUTSIDER);
  });

  it("passes the explicit turn through describeAccessRefusal, and shows the seam's own message as it is", () => {
    expect(describeAccessRefusal({ provider: "openai", reason: "not-for-others" }, OUTSIDE)).toBe(OUTSIDER);
    expect(
      describeAccessRefusal({ provider: "openai", reason: "not-for-others", message: "Seam words." }, OUTSIDE),
    ).toBe("Seam words.");
  });
});
