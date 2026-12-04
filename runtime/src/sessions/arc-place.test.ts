import { describe, expect, it } from "vitest";
import type { ArcMoveRow } from "./arc-move.js";
import { decideArcAttachAuthority, decideArcDetach, type ArcAttachFacts, type ArcDetachFacts } from "./arc-place.js";

const MAI = "agent:main:aa:mai-top";
const PLANNER = "agent:planner:aa:planner-top";
const MANAGER_A = "agent:main:subagent:manager-a";
const MANAGER_B = "agent:main:subagent:manager-b";
const WORKER = "agent:main:subagent:worker";
const HELPER = "agent:main:subagent:helper";

const ROWS: Record<string, ArcMoveRow & { arcApprovedAt?: number }> = {
  [MAI]: {},
  [PLANNER]: {},
  [MANAGER_A]: { spawnedBy: MAI, role: "manager", arcTeam: "div-a", arcTeamsLed: ["div-a"] },
  [MANAGER_B]: { spawnedBy: MAI, role: "manager", arcTeam: "div-b", arcTeamsLed: ["div-b"] },
  [WORKER]: { spawnedBy: MANAGER_A, role: "worker", arcTeam: "div-a" },
  [HELPER]: { spawnedBy: WORKER },
};

function isAbove(ancestorKey: string, sessionKey: string): boolean {
  let cursor = ROWS[sessionKey];
  for (let hops = 0; cursor && hops < 10; hops += 1) {
    const lead = cursor.reportsTo ?? cursor.spawnedBy;
    if (!lead) {
      return false;
    }
    if (lead === ancestorKey) {
      return true;
    }
    cursor = ROWS[lead];
  }
  return false;
}

function attachFacts(
  over: Partial<ArcAttachFacts> & Pick<ArcAttachFacts, "callerKey" | "sessionKey" | "underKey">,
): ArcAttachFacts {
  return {
    caller: ROWS[over.callerKey],
    session: ROWS[over.sessionKey],
    isAbove,
    ...over,
  };
}

function detachFacts(over: Partial<ArcDetachFacts> & Pick<ArcDetachFacts, "callerKey" | "sessionKey">): ArcDetachFacts {
  return {
    caller: ROWS[over.callerKey],
    session: ROWS[over.sessionKey],
    isAbove,
    running: [],
    ...over,
  };
}

describe("decideArcAttachAuthority", () => {
  it("allows a top-level chat with no arcApprovedAt to attach a top-level planner chat under itself", () => {
    expect(
      decideArcAttachAuthority(attachFacts({ callerKey: MAI, sessionKey: PLANNER, underKey: MAI })),
    ).toBeUndefined();
  });

  it("allows a trusted inside manager to attach a top-level chat under itself or below itself", () => {
    expect(
      decideArcAttachAuthority(attachFacts({ callerKey: MANAGER_A, sessionKey: PLANNER, underKey: MANAGER_A })),
    ).toBeUndefined();
    expect(
      decideArcAttachAuthority(attachFacts({ callerKey: MANAGER_A, sessionKey: PLANNER, underKey: WORKER })),
    ).toBeUndefined();
  });

  it("allows attaching an approved arc top chat at the pure authority layer (confirmed at the tool layer)", () => {
    const approved = { ...ROWS[PLANNER], arcApprovedAt: 123 };
    expect(
      decideArcAttachAuthority(attachFacts({ callerKey: MAI, sessionKey: PLANNER, underKey: MAI, session: approved })),
    ).toBeUndefined();
  });

  it("refuses outside turns, missing caller, workers, outside targets, Trash, and targets outside caller branch", () => {
    expect(
      decideArcAttachAuthority(
        attachFacts({ callerKey: MAI, sessionKey: PLANNER, underKey: MAI, turnRefusal: "sandboxed" }),
      ),
    ).toEqual({ ok: false, status: "forbidden", error: "sandboxed" });
    expect(
      decideArcAttachAuthority(attachFacts({ callerKey: MAI, caller: undefined, sessionKey: PLANNER, underKey: MAI })),
    ).toMatchObject({ ok: false, status: "forbidden" });
    expect(
      decideArcAttachAuthority(attachFacts({ callerKey: WORKER, sessionKey: PLANNER, underKey: WORKER })),
    ).toMatchObject({ ok: false, status: "not_manager" });
    expect(
      decideArcAttachAuthority(attachFacts({ callerKey: MAI, sessionKey: PLANNER, underKey: MAI, outside: true })),
    ).toMatchObject({ ok: false, status: "not_placeable" });
    expect(
      decideArcAttachAuthority(
        attachFacts({ callerKey: MAI, sessionKey: PLANNER, underKey: MAI, outside: true, undoOfOwnDetach: true }),
      ),
    ).toBeUndefined();
    expect(
      decideArcAttachAuthority(attachFacts({ callerKey: MAI, sessionKey: PLANNER, underKey: MAI, inTrash: true })),
    ).toMatchObject({ ok: false, status: "in_trash" });
    expect(
      decideArcAttachAuthority(attachFacts({ callerKey: MANAGER_A, sessionKey: PLANNER, underKey: MANAGER_B })),
    ).toMatchObject({ ok: false, status: "target_not_below" });
  });
});

describe("decideArcDetach", () => {
  it("detaches a finished session below the caller and refuses running, outside_branch, Trash and non-below sessions", () => {
    expect(decideArcDetach(detachFacts({ callerKey: MAI, sessionKey: WORKER }))).toMatchObject({
      ok: true,
      plan: { sessionKey: WORKER, from: { manager: MANAGER_A, division: "div-a", role: "worker" } },
    });
    expect(decideArcDetach(detachFacts({ callerKey: MAI, sessionKey: WORKER, running: [WORKER] }))).toMatchObject({
      ok: false,
      status: "running",
    });
    expect(decideArcDetach(detachFacts({ callerKey: MAI, sessionKey: WORKER, outsideBranch: true }))).toMatchObject({
      ok: false,
      status: "outside_branch",
    });
    expect(decideArcDetach(detachFacts({ callerKey: MAI, sessionKey: WORKER, inTrash: true }))).toMatchObject({
      ok: false,
      status: "in_trash",
    });
    expect(decideArcDetach(detachFacts({ callerKey: MANAGER_B, sessionKey: WORKER }))).toMatchObject({
      ok: false,
      status: "not_below",
    });
  });
});
