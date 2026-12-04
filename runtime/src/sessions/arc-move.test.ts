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
const RECRUIT = "agent:main:subagent:recruit";
const CO_MANAGER = "agent:main:subagent:co-manager";

/**
 * Each manager leads the division it belongs to (`arcTeam` equal to
 * `arcTeamsLed`), as a start gives it, and the main chat leads none. RECRUIT is
 * a manager that leads nothing, under B; CO_MANAGER is one of div-a's managers,
 * under the main chat.
 */
const ROWS: Record<string, ArcMoveRow> = {
  [TOP]: {},
  [MANAGER_A]: { spawnedBy: TOP, role: "manager", arcTeam: "div-a", arcTeamsLed: ["div-a"], label: "a" },
  [MANAGER_B]: { spawnedBy: TOP, role: "manager", arcTeam: "div-b", arcTeamsLed: ["div-b"], label: "b" },
  [WORKER]: { spawnedBy: MANAGER_A, role: "worker", arcTeam: "div-a", label: "w" },
  [HELPER]: { spawnedBy: WORKER },
  [SUB]: { spawnedBy: MANAGER_A, role: "manager", arcTeam: "div-sub", arcTeamsLed: ["div-sub"] },
  [RECRUIT]: { spawnedBy: MANAGER_B, role: "manager", arcTeam: "div-b", label: "recruit" },
  [CO_MANAGER]: { spawnedBy: TOP, role: "manager", arcTeam: "div-a", label: "co" },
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
  rows: Record<string, ArcMoveRow> = ROWS,
): ArcMoveFacts {
  return {
    caller: rows[over.callerKey],
    session: rows[over.sessionKey],
    under: rows[over.underKey],
    isAbove: above(rows),
    underDepth: 1,
    branchHeight: 0,
    // Both sit in one project unless a case says otherwise: a move fails closed on a project it cannot read.
    sessionProject: "p1",
    underProject: "p1",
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
    expect(decided.ok && decided.plan).toMatchObject({ role: "manager", to: { division: "div-sub" }, depth: 2 });
    if (!decided.ok) {
      throw new Error(decided.error);
    }
    expect(movedRowPatch(decided.plan, TOP)).toEqual({
      reportsTo: MANAGER_B,
      arcTeam: "div-sub",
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

  // A division may have several managers (Frank, 2026-11-17: "the parent
  // division was the main manager"): moved under the manager above a division,
  // a manager becomes one more of its managers, in it and leading nothing.
  describe("a manager moved into a division that has one", () => {
    const toDivisionA = (over: Partial<ArcMoveFacts> = {}) =>
      decideArcMove(
        facts({
          callerKey: TOP,
          sessionKey: RECRUIT,
          underKey: TOP,
          underDepth: 0,
          arcDivision: "div-a",
          divisionLead: MANAGER_A,
          role: "manager",
          ...over,
        }),
      );

    it("goes under the manager above the division, in it as a manager that leads nothing", () => {
      const decided = toDivisionA();
      expect(decided).toMatchObject({
        ok: true,
        unchanged: false,
        plan: { to: { manager: TOP, division: "div-a" }, role: "manager", depth: 1 },
      });
      if (!decided.ok) {
        throw new Error(decided.error);
      }
      expect(decided.plan).not.toHaveProperty("founds");
      expect(decided.plan).not.toHaveProperty("teamsLed");
      const patch = movedRowPatch(decided.plan, TOP);
      expect(patch).toMatchObject({ reportsTo: TOP, arcTeam: "div-a", role: "manager" });
      expect(patch).not.toHaveProperty("arcTeamsLed");
    });

    it("takes the role the session has when the move names none, and a worker's is not one", () => {
      expect(toDivisionA({ role: undefined })).toMatchObject({ ok: true, plan: { to: { manager: TOP } } });
      // A worker is joined under the division's own manager: not under the manager above it.
      const worker = toDivisionA({ sessionKey: HELPER, role: "worker" });
      expect(worker).toMatchObject({ ok: false, status: "division_refused" });
    });

    it("goes under a manager that is above the division's lead, not only the top chat", () => {
      // B is above A here: the main manager of div-a is B.
      const rows = { ...ROWS, [MANAGER_A]: { ...ROWS[MANAGER_A], spawnedBy: MANAGER_B } };
      const decided = decideArcMove(
        facts(
          {
            callerKey: TOP,
            sessionKey: RECRUIT,
            underKey: MANAGER_B,
            arcDivision: "div-a",
            divisionLead: MANAGER_A,
            role: "manager",
          },
          rows,
        ),
      );
      expect(decided).toMatchObject({ ok: true, plan: { to: { manager: MANAGER_B, division: "div-a" } } });
    });

    it("is refused under a manager that is not above the division's lead", () => {
      // B and A are siblings: B has no reach over div-a.
      const decided = toDivisionA({ underKey: MANAGER_B, underDepth: 1 });
      expect(decided).toMatchObject({ ok: false, status: "division_refused" });
      expect(!decided.ok && decided.error).toMatch(
        /^div-a is led by agent:main:subagent:manager-a, and "b" is not in it\. /,
      );
    });

    it("says to add it as a manager under you when the move names a manager that cannot take it", () => {
      const decided = toDivisionA({ underKey: MANAGER_B, underDepth: 1 });
      expect(!decided.ok && decided.error).toContain(
        'Leave under out to add "recruit" as a manager of div-a under you, or leave arcDivision out',
      );
    });

    it("is refused for a session that is above the division's lead itself", () => {
      // CO_MANAGER manages A here, so it cannot become one of div-a's managers beside it.
      const rows = { ...ROWS, [MANAGER_A]: { ...ROWS[MANAGER_A], spawnedBy: CO_MANAGER } };
      const decided = decideArcMove(
        facts(
          {
            callerKey: TOP,
            sessionKey: CO_MANAGER,
            underKey: TOP,
            underDepth: 0,
            arcDivision: "div-a",
            divisionLead: MANAGER_A,
            role: "manager",
          },
          rows,
        ),
      );
      expect(decided).toMatchObject({ ok: false, status: "division_refused" });
    });

    it("is refused under a manager below the division's lead", () => {
      const decided = toDivisionA({ underKey: SUB, underDepth: 2 });
      expect(decided).toMatchObject({ ok: false, status: "division_refused" });
    });

    it("keeps today's move under a manager inside the division, which is under that manager", () => {
      const decided = toDivisionA({ underKey: MANAGER_A, underDepth: 1 });
      expect(decided).toMatchObject({ ok: true, plan: { to: { manager: MANAGER_A, division: "div-a" } } });
      expect(decided.ok && decided.plan).not.toHaveProperty("founds");
    });

    it("is unchanged when the session is already one of the division's managers under that manager", () => {
      const decided = toDivisionA({ sessionKey: CO_MANAGER });
      expect(decided).toMatchObject({ ok: true, unchanged: true, plan: { to: { manager: TOP, division: "div-a" } } });
    });

    it("never founds the division again: a division no session leads is still a new id", () => {
      const decided = toDivisionA({ arcDivision: "div-new", divisionLead: null });
      expect(decided).toMatchObject({ ok: true, plan: { founds: "div-new", teamsLed: ["div-new"] } });
    });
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

    it("refuses a move across projects unless allowCrossProject is set, and refuses missing session or manager", () => {
      const GONE = "agent:main:subagent:gone";
      const across = facts({ callerKey: TOP, sessionKey: WORKER, underKey: MANAGER_B, sessionProject: "p1" });
      expect(decideArcMove({ ...across, underProject: "p2" })).toMatchObject({ ok: false, status: "other_project" });
      expect(decideArcMove({ ...across, underProject: "p2", allowCrossProject: true })).toMatchObject({
        ok: true,
        plan: { sessionKey: WORKER, to: { manager: MANAGER_B, division: "div-b" } },
      });
      const noSession = facts({ callerKey: TOP, sessionKey: GONE, underKey: MANAGER_B });
      expect(decideArcMove(noSession)).toMatchObject({ ok: false, status: "unknown_session" });
      const noManager = facts({ callerKey: TOP, sessionKey: WORKER, underKey: GONE });
      expect(decideArcMove(noManager)).toMatchObject({ ok: false, status: "unknown_session" });
    });

    it("refuses a move when the catalogue holds no project for the session or for the new manager", () => {
      const base = facts({ callerKey: TOP, sessionKey: WORKER, underKey: MANAGER_B });
      expect(decideArcMove({ ...base, sessionProject: undefined })).toMatchObject({
        ok: false,
        status: "other_project",
        error: expect.stringMatching(/no project on record/),
      });
      expect(decideArcMove({ ...base, underProject: undefined })).toMatchObject({
        ok: false,
        status: "other_project",
        error: expect.stringMatching(/no project on record/),
      });
      expect(decideArcMove(base)).toMatchObject({ ok: true });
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

    it("refuses founding a division under a non-manager, and a division's manager joining another division", () => {
      const founding = facts({ callerKey: TOP, sessionKey: HELPER, underKey: WORKER, arcDivision: "div-new" });
      expect(decideArcMove(founding)).toMatchObject({ ok: false, status: "division_refused" });
      // SUB leads div-sub and keeps it: naming another division is refused, from any manager above it.
      const other = facts({ callerKey: TOP, sessionKey: SUB, underKey: MANAGER_B, arcDivision: "div-b" });
      expect(decideArcMove(other)).toMatchObject({ ok: false, status: "division_refused" });
      // Naming its own division is only a way of leaving it where it is.
      const itsOwn = facts({ callerKey: TOP, sessionKey: SUB, underKey: MANAGER_B, arcDivision: "div-sub" });
      expect(decideArcMove(itsOwn)).toMatchObject({ ok: true, plan: { to: { division: "div-sub" } } });
    });
  });
});
