import { describe, expect, it, vi } from "vitest";
import { chooseDivisionManager } from "./arc-division-managers.js";

/**
 * Who a session joining a division goes under when no manager is named: the
 * division's lead while it lives, else a live manager of the division the
 * mover can reach, never a dead lead. The store reading is on the real path in
 * `teammate-move.test.ts` and `arc-move-rpc.test.ts`; this is the choice.
 */

const LEAD = "agent:main:subagent:lead";
const CO_A = "agent:main:subagent:co-a";
const CO_B = "agent:main:subagent:co-b";

const choose = (over: Partial<Parameters<typeof chooseDivisionManager>[0]> = {}) =>
  chooseDivisionManager({
    team: "div-x",
    lead: LEAD,
    leadName: () => '"xl"',
    coManagers: () => [CO_A, CO_B],
    isEnded: () => false,
    canTake: () => true,
    ...over,
  });

describe("the manager a session joining a division goes under", () => {
  it("is the lead while it lives, and the co-managers are not even read", () => {
    const coManagers = vi.fn(() => [CO_A]);
    expect(choose({ coManagers })).toEqual({ ok: true, key: LEAD });
    expect(coManagers).not.toHaveBeenCalled();
  });

  it("is the first live co-manager once the lead has ended", () => {
    expect(choose({ isEnded: (key) => key === LEAD })).toEqual({ ok: true, key: CO_A });
  });

  it("skips a co-manager that has ended, or that the mover cannot reach", () => {
    expect(choose({ isEnded: (key) => key === LEAD || key === CO_A })).toEqual({ ok: true, key: CO_B });
    expect(choose({ isEnded: (key) => key === LEAD, canTake: (key) => key !== CO_A })).toEqual({
      ok: true,
      key: CO_B,
    });
  });

  it("never lists the lead as its own fallback", () => {
    const refused = choose({ isEnded: () => true, coManagers: () => [LEAD] });
    expect(refused.ok).toBe(false);
  });

  it("is refused when nobody in the division lives, saying how to add a manager", () => {
    expect(choose({ isEnded: () => true })).toEqual({
      ok: false,
      error:
        'div-x has no live manager: its lead "xl" has ended, and no other manager in it is running. Add a manager to div-x from above (a start into div-x with role manager), or name a live manager with under. Nothing was moved.',
    });
  });
});
