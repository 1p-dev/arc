import { describe, expect, it } from "vitest";
import { UNKNOWN_TURN_USE_CONTEXT } from "../sessions/turn-use-context.js";
import {
  OUTSIDE_ANY_TURN,
  currentTurnUseScope,
  effectiveTurnUseContext,
  isOutsideAnyTurn,
  runInTurnUseScope,
} from "./turn-use-scope.js";

const INSIDE = { unattended: false, outside: false };
const OUTSIDER = { unattended: false, outside: true };
const UNATTENDED = { unattended: true, outside: false };

describe("effectiveTurnUseContext", () => {
  it("judges a call with no context outside any run as an unknown turn: no context is never no check", () => {
    expect(effectiveTurnUseContext(undefined)).toEqual(UNKNOWN_TURN_USE_CONTEXT);
  });

  it("takes the caller's context outside any run", () => {
    expect(effectiveTurnUseContext(OUTSIDER)).toEqual(OUTSIDER);
    expect(effectiveTurnUseContext(INSIDE)).toEqual(INSIDE);
    expect(effectiveTurnUseContext({ unattended: true })).toEqual(UNATTENDED);
  });

  it("reads OUTSIDE_ANY_TURN as the operator's own call outside a run", () => {
    expect(isOutsideAnyTurn(OUTSIDE_ANY_TURN)).toBe(true);
    expect(isOutsideAnyTurn(INSIDE)).toBe(false);
    expect(effectiveTurnUseContext(OUTSIDE_ANY_TURN)).toEqual(INSIDE);
  });

  it("takes the run's turn for a call that passes nothing, awaited work included", async () => {
    await runInTurnUseScope(OUTSIDER, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      expect(effectiveTurnUseContext(undefined)).toEqual(OUTSIDER);
      expect(currentTurnUseScope()).toEqual(OUTSIDER);
    });
    expect(currentTurnUseScope()).toBeUndefined();
  });

  it("never widens an outsider's run: an inside context or OUTSIDE_ANY_TURN passed in it stays outside", () => {
    runInTurnUseScope(OUTSIDER, () => {
      expect(effectiveTurnUseContext(INSIDE)).toEqual(OUTSIDER);
      expect(effectiveTurnUseContext(OUTSIDE_ANY_TURN)).toEqual(OUTSIDER);
    });
  });

  it("joins each flag the stricter of the two, in a nested scope too", () => {
    runInTurnUseScope(UNATTENDED, () => {
      expect(effectiveTurnUseContext(OUTSIDER)).toEqual({ unattended: true, outside: true });
      runInTurnUseScope(INSIDE, () => {
        expect(currentTurnUseScope()).toEqual(UNATTENDED);
      });
    });
  });
});
