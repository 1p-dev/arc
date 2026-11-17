import { describe, expect, it } from "vitest";
import { decideArcMove, movedRowPatch, type ArcMoveFacts, type ArcMoveRow } from "./arc-move.js";

/**
 * The rule of a move (arc: re-organising): only a manager, or the top chat,
 * above both places moves a session, within its own branch, without a loop and
 * within the depth an arc holds. The links are a map here, so each case says
 * exactly what the store holds.
 */

const TOP = "agent:main:main";
const MANAGER_A = "agent:main:subagent:manager-a";
const MANAGER_B = "agent:main:subagent:manager-b";
const WORKER = "agent:main:subagent:worker";
const HELPER = "agent:main:subagent:helper";
const SUB = "agent:main:subagent:sub-manager";

const ROWS: Record<string, ArcMoveRow> = {
  [TOP]: { arcTeamsLed: ["div-top"] },
  [MANAGER_A]: { spawnedBy: TOP, role: "manager", arcTeam: "div-top", arcTeamsLed: ["div-a"], label: "a" },
  [MANAGER_B]: { spawnedBy: TOP, role: "manager", arcTeam: "div-top", arcTeamsLed: ["div-b"], label: "b" },
  [WORKER]: { spawnedBy: MANAGER_A, role: "worker", arcTeam: "div-a", label: "w" },
  [HELPER]: { spawnedBy: WORKER },
  [SUB]: { spawnedBy: MANAGER_A, role: "manager", arcTeam: "div-a", arcTeamsLed: ["div-sub"] },
};

function above(rows: Record<string, ArcMoveRow>) {
  return (ancestorKey: string, sessionKey: string): boolean => {
    let cursor = rows[sessionKey];
    for (let hops = 0; cursor && hops < 10; hops += 1) {
      const lead = cursor.reportsTo ?? cursor.spawnedBy;
      if (!lead) {
        return false;
      }
      if (lead === ancestorKey) {
        return true;
      }
      cursor = rows[lead];
    }
    return false;
  };
}

function facts(
  over: Partial<ArcMoveFacts> & Pick<ArcMoveFacts, "callerKey" | "sessionKey" | "underKey">,
): ArcMoveFacts {
  const rows = ROWS;
  return {
    caller: rows[over.callerKey],
    session: rows[over.sessionKey],
    under: rows[over.underKey],
    isAbove: above(rows),
    underDepth: 1,
    branchHeight: 0,
    ...over,
  };
}

describe("decideArcMove", () => {
  it("moves a worker from one manager to another, into the division the new manager leads", () => {
    const decided = decideArcMove(facts({ callerKey: TOP, sessionKey: WORKER, underKey: MANAGER_B }));
    expect(decided).toEqual({
      ok: true,
      plan: {
        sessionKey: WORKER,
        from: { manager: MANAGER_A, division: "div-a" },
        to: { manager: MANAGER_B, division: "div-b" },
        role: "worker",
        depth: 2,
      },
      unchanged: false,
    });
  });

  it("reads a move to the manager, division and role the session has as unchanged", () => {
    const decided = decideArcMove(facts({ callerKey: TOP, sessionKey: WORKER, underKey: MANAGER_A }));
    expect(decided).toMatchObject({
      ok: true,
      unchanged: true,
      plan: { to: { manager: MANAGER_A, division: "div-a" } },
    });
    const withRole = decideArcMove(facts({ callerKey: TOP, sessionKey: WORKER, underKey: MANAGER_A, role: "tester" }));
    expect(withRole).toMatchObject({ ok: true, unchanged: false });
  });

  it("refuses a division that exists under a manager not in it, naming its lead", () => {
    const decided = decideArcMove(
      facts({ callerKey: TOP, sessionKey: WORKER, underKey: MANAGER_B, arcDivision: "div-sub", divisionLead: SUB }),
    );
    expect(decided).toMatchObject({ ok: false, status: "division_refused" });
    expect(!decided.ok && decided.error).toMatch(
      /^div-sub is led by agent:main:subagent:sub-manager, and "b" is not in it\. /,
    );
    // Under its lead, the same move stands.
    const underLead = facts({
      callerKey: TOP,
      sessionKey: WORKER,
      underKey: SUB,
      arcDivision: "div-sub",
      divisionLead: SUB,
    });
    expect(decideArcMove(underLead)).toMatchObject({ ok: true, plan: { to: { manager: SUB, division: "div-sub" } } });
  });

  it("says a division led outside the caller's branch is joined only from above it", () => {
    const decided = decideArcMove(
      facts({
        callerKey: MANAGER_A,
        sessionKey: HELPER,
        underKey: MANAGER_A,
        arcDivision: "div-b",
        divisionLead: MANAGER_B,
      }),
    );
    expect(decided).toMatchObject({ ok: false, status: "division_refused" });
    expect(!decided.ok && decided.error).toContain(
      "It is not below you, so only a manager above it can move a session into div-b. Leave arcDivision out",
    );
    expect(!decided.ok && decided.error).not.toContain("Leave under out");
  });

  it("moves under the caller when under is the caller, and into a division it names", () => {
    const decided = decideArcMove(
      facts({ callerKey: MANAGER_A, sessionKey: HELPER, underKey: MANAGER_A, underDepth: 1, arcDivision: "div-a" }),
    );
    expect(decided.ok && decided.plan.to).toEqual({ manager: MANAGER_A, division: "div-a" });
  });

  it("keeps a division's manager in its own division with its role: only who it reports to changes", () => {
    const decided = decideArcMove(facts({ callerKey: TOP, sessionKey: SUB, underKey: MANAGER_B, branchHeight: 2 }));
    expect(decided.ok && decided.plan).toMatchObject({ role: "manager", to: { division: "div-a" }, depth: 2 });
    if (!decided.ok) {
      throw new Error(decided.error);
    }
    expect(movedRowPatch(decided.plan, TOP)).toEqual({
      reportsTo: MANAGER_B,
      arcTeam: "div-a",
      role: "manager",
      spawnDepth: 2,
      rootSessionKey: TOP,
    });
  });

  it("moves a division's manager only under a manager or the top chat, and keeps it a manager", () => {
    expect(decideArcMove(facts({ callerKey: TOP, sessionKey: SUB, underKey: WORKER }))).toMatchObject({
      ok: false,
      status: "division_refused",
    });
    const demoted = facts({ callerKey: TOP, sessionKey: SUB, underKey: MANAGER_B, role: "worker" });
    expect(decideArcMove(demoted)).toMatchObject({ ok: false, status: "division_refused" });
    expect(decideArcMove(facts({ callerKey: TOP, sessionKey: SUB, underKey: TOP, underDepth: 0 })).ok).toBe(true);
  });

  it("founds a division the moved session leads when it is moved as a manager under a new id", () => {
    const decided = decideArcMove(
      facts({ callerKey: TOP, sessionKey: HELPER, underKey: MANAGER_B, arcDivision: "div-new", role: "manager" }),
    );
    expect(decided.ok && decided.plan).toMatchObject({
      to: { manager: MANAGER_B, division: "div-new" },
      role: "manager",
      founds: "div-new",
      teamsLed: ["div-new"],
    });
    if (decided.ok) {
      expect(movedRowPatch(decided.plan, TOP)).toMatchObject({ arcTeam: "div-new", arcTeamsLed: ["div-new"] });
    }
  });

  describe("hostile", () => {
    it.each([
      ["a worker moving its own helper", WORKER, HELPER, WORKER, "not_manager"],
      ["a worker moving itself", WORKER, WORKER, MANAGER_B, "not_manager"],
      ["a manager moving itself", MANAGER_A, MANAGER_A, MANAGER_B, "not_below"],
      ["a sibling manager moving a peer's worker", MANAGER_B, WORKER, MANAGER_B, "not_below"],
      ["any manager moving the arc's top chat", MANAGER_A, TOP, MANAGER_A, "not_below"],
      ["a manager moving its worker under a peer it is not above", MANAGER_A, WORKER, MANAGER_B, "target_not_below"],
      ["a session moved under itself", TOP, WORKER, WORKER, "cycle"],
      ["a session moved under its own helper", TOP, WORKER, HELPER, "cycle"],
      ["a division moved under its own sub-division", TOP, MANAGER_A, SUB, "cycle"],
    ])("refuses %s", (_name, callerKey, sessionKey, underKey, status) => {
      expect(decideArcMove(facts({ callerKey, sessionKey, underKey }))).toMatchObject({ ok: false, status });
    });

    it("refuses the second of two moves that would make a loop: A under B, then B under A", () => {
      const movedA = { ...ROWS[MANAGER_A], reportsTo: MANAGER_B };
      const rows: Record<string, ArcMoveRow> = { ...ROWS, [MANAGER_A]: movedA };
      const second = decideArcMove({
        ...facts({ callerKey: TOP, sessionKey: MANAGER_B, underKey: MANAGER_A }),
        caller: rows[TOP],
        session: rows[MANAGER_B],
        under: rows[MANAGER_A],
        isAbove: above(rows),
      });
      expect(second).toMatchObject({ ok: false, status: "cycle" });
    });

    it("refuses a turn that may not move anything, before anything else", () => {
      const decided = decideArcMove(
        facts({ callerKey: TOP, sessionKey: WORKER, underKey: MANAGER_B, turnRefusal: "sandboxed" }),
      );
      expect(decided).toEqual({ ok: false, status: "forbidden", error: "sandboxed" });
    });

    it("refuses a new manager that runs sandboxed or for another instance", () => {
      const decided = decideArcMove(
        facts({ callerKey: TOP, sessionKey: WORKER, underKey: MANAGER_B, underClosed: "sandboxed manager" }),
      );
      expect(decided).toMatchObject({ ok: false, status: "forbidden" });
    });

    it("refuses a move across projects, and a session or manager that is not there", () => {
      const GONE = "agent:main:subagent:gone";
      const across = facts({ callerKey: TOP, sessionKey: WORKER, underKey: MANAGER_B, sessionProject: "p1" });
      expect(decideArcMove({ ...across, underProject: "p2" })).toMatchObject({ ok: false, status: "other_project" });
      const noSession = facts({ callerKey: TOP, sessionKey: GONE, underKey: MANAGER_B });
      expect(decideArcMove(noSession)).toMatchObject({ ok: false, status: "unknown_session" });
      const noManager = facts({ callerKey: TOP, sessionKey: WORKER, underKey: GONE });
      expect(decideArcMove(noManager)).toMatchObject({ ok: false, status: "unknown_session" });
    });

    it("refuses a branch that would end past eight levels below the top", () => {
      const deep = facts({ callerKey: TOP, sessionKey: WORKER, underKey: MANAGER_B, underDepth: 5, branchHeight: 3 });
      expect(decideArcMove(deep)).toMatchObject({ ok: false, status: "too_deep" });
      expect(decideArcMove({ ...deep, branchHeight: 2 }).ok).toBe(true);
    });

    it("refuses a session no link puts below the caller, whatever else its row says", () => {
      // The rule reads no stamp at all: the store's forged-root case is in teammate-move.test.ts.
      const forged = "agent:main:subagent:forged";
      const rows: Record<string, ArcMoveRow> = { ...ROWS, [forged]: {} };
      const decided = decideArcMove({
        ...facts({ callerKey: TOP, sessionKey: forged, underKey: MANAGER_B }),
        session: rows[forged],
        isAbove: above(rows),
      });
      expect(decided).toMatchObject({ ok: false, status: "not_below" });
    });

    it("refuses founding a division under a non-manager, and joining the one the session leads", () => {
      const founding = facts({ callerKey: TOP, sessionKey: HELPER, underKey: WORKER, arcDivision: "div-new" });
      expect(decideArcMove(founding)).toMatchObject({ ok: false, status: "division_refused" });
      const itsOwn = facts({ callerKey: TOP, sessionKey: SUB, underKey: MANAGER_B, arcDivision: "div-sub" });
      expect(decideArcMove(itsOwn)).toMatchObject({ ok: false, status: "division_refused" });
    });
  });
});
