import { describe, expect, it } from "vitest";
import { UNKNOWN_TURN_USE_CONTEXT } from "../sessions/turn-use-context.js";
import {
  OUTSIDE_ANY_TURN,
  accountRefForReader,
  currentTurnUseScope,
  effectiveTurnUseContext,
  isOutsideAnyTurn,
  isSandboxedReader,
  refusalMayNameAccounts,
  runForSandboxedReader,
  runInTurnUseScope,
  withoutTurnUseScope,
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
    expect(effectiveTurnUseContext({ unattended: true, outside: false })).toEqual(UNATTENDED);
  });

  it("reads a flag the caller leaves out as an unknown turn's: outside, not unattended", () => {
    expect(effectiveTurnUseContext({})).toEqual(OUTSIDER);
    expect(effectiveTurnUseContext({ unattended: false })).toEqual(OUTSIDER);
    expect(effectiveTurnUseContext({ outside: undefined })).toEqual(OUTSIDER);
    expect(effectiveTurnUseContext({ outside: false })).toEqual(INSIDE);
  });

  it("takes only the one OUTSIDE_ANY_TURN value as no turn: a look-alike is an unknown turn", () => {
    const lookAlike = { outsideAnyTurn: true } as unknown as typeof OUTSIDE_ANY_TURN;
    expect(isOutsideAnyTurn(lookAlike)).toBe(false);
    expect(effectiveTurnUseContext(lookAlike)).toEqual(OUTSIDER);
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

  // T-1208: detaching from an ambient scope clears it to undefined (never NO_TURN_CONTEXT), so unscoped key calls
  // still fail closed as unknown (outside), while a woken run entering its own scope is judged by that run alone.
  it("withoutTurnUseScope leaves an unscoped key call as unknown (outside) and detaches nested runs", () => {
    runInTurnUseScope(OUTSIDER, () => {
      withoutTurnUseScope(() => {
        expect(currentTurnUseScope()).toBeUndefined();
        expect(effectiveTurnUseContext(undefined)).toEqual(UNKNOWN_TURN_USE_CONTEXT);
        runInTurnUseScope(INSIDE, () => {
          expect(currentTurnUseScope()).toEqual(INSIDE);
          expect(effectiveTurnUseContext(undefined)).toEqual(INSIDE);
        });
      });
      expect(currentTurnUseScope()).toEqual(OUTSIDER);
    });
  });
});

describe("refusalMayNameAccounts", () => {
  it("lets a refusal name accounts to the operator's own turn and to a call for no turn, never to an outsider", () => {
    expect(refusalMayNameAccounts(INSIDE)).toBe(true);
    expect(refusalMayNameAccounts(UNATTENDED)).toBe(true);
    expect(refusalMayNameAccounts(OUTSIDE_ANY_TURN)).toBe(true);
    expect(refusalMayNameAccounts(OUTSIDER)).toBe(false);
    expect(refusalMayNameAccounts(undefined)).toBe(false);
  });

  it("names none to a sandboxed reader, awaited work included, and leaves the turn it is judged by as it is", async () => {
    expect(isSandboxedReader()).toBe(false);
    await runInTurnUseScope(UNATTENDED, async () => {
      await runForSandboxedReader(async () => {
        await Promise.resolve();
        expect(isSandboxedReader()).toBe(true);
        expect(refusalMayNameAccounts(undefined)).toBe(false);
        expect(refusalMayNameAccounts(OUTSIDE_ANY_TURN)).toBe(false);
        expect(effectiveTurnUseContext(undefined)).toEqual(UNATTENDED);
      });
      expect(isSandboxedReader()).toBe(false);
      expect(refusalMayNameAccounts(undefined)).toBe(true);
    });
  });
});

describe("accountRefForReader", () => {
  const ID = "openai:sam@example.com";

  it("is the id itself to any reader but a sandboxed one", () => {
    expect(accountRefForReader(ID)).toBe(ID);
    expect(runInTurnUseScope(INSIDE, () => accountRefForReader(ID))).toBe(ID);
  });

  it("never is the id when the scope was handed no way to show one", async () => {
    const [first, again, other, bare] = await runForSandboxedReader(async () => {
      await Promise.resolve();
      return [ID, ID, "openai:alex@example.com", "sam@example.com"].map(accountRefForReader);
    });
    expect(first).toMatch(/^openai:acct-[0-9a-f]{10}$/u);
    expect(again).toBe(first);
    expect(other).not.toBe(first);
    expect(bare).toMatch(/^account:acct-[0-9a-f]{10}$/u);
  });

  it("is what the caller handed in, also in a scope inside it that hands in nothing", () => {
    const shown = runForSandboxedReader(
      () => [accountRefForReader(ID), runForSandboxedReader(() => accountRefForReader(ID))],
      () => "openai:acct-handed-in",
    );
    expect(shown).toEqual(["openai:acct-handed-in", "openai:acct-handed-in"]);
  });
});
