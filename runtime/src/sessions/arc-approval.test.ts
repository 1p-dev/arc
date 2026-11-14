import { describe, expect, it } from "vitest";
import { approvedArcOf, type ApprovedArcDeps } from "./arc-approval.js";

/**
 * Which sessions work inside an arc the operator approved: the arc is the
 * journal's (the top of the session's tree, when it is in a team), its top
 * session carries the go-ahead, and the stored links must prove the session
 * below it. The top session itself is not inside.
 */

const MAIN = "agent:main:main";
const MANAGER = "agent:main:mgr";
const WORKER = "agent:builder:worker";

function deps(params: { approved?: number; arcOf?: Record<string, string | null>; below?: string[] }): ApprovedArcDeps {
  const arcOf = params.arcOf ?? { [MANAGER]: MAIN, [WORKER]: MAIN, [MAIN]: MAIN };
  return {
    arcOf: (sessionKey) => (sessionKey in arcOf ? { sessionKey, arc: arcOf[sessionKey] ?? null } : null),
    readEntry: (sessionKey) => (sessionKey === MAIN && params.approved ? { arcApprovedAt: params.approved } : {}),
    isBelow: ({ ancestorKey, sessionKey }) =>
      ancestorKey === MAIN && (params.below ?? [MANAGER, WORKER]).includes(sessionKey),
  };
}

describe("a session inside an arc the operator approved", () => {
  it("is every session in the arc's tree below its approved top", () => {
    for (const key of [MANAGER, WORKER]) {
      expect(approvedArcOf(key, deps({ approved: 1_700 }))).toEqual({ arcKey: MAIN, approvedAt: 1_700 });
    }
  });

  it("is none in an arc nobody approved", () => {
    expect(approvedArcOf(WORKER, deps({}))).toBeNull();
  });

  it("is never the arc's top session itself, nor a session in no team", () => {
    expect(approvedArcOf(MAIN, deps({ approved: 1 }))).toBeNull();
    expect(approvedArcOf(WORKER, deps({ approved: 1, arcOf: { [WORKER]: null } }))).toBeNull();
    expect(approvedArcOf("agent:main:unknown", deps({ approved: 1 }))).toBeNull();
  });

  it("is none when the stored links do not prove the session below the top, and fails closed on a store fault", () => {
    expect(approvedArcOf(WORKER, deps({ approved: 1, below: [MANAGER] }))).toBeNull();
    const broken = deps({ approved: 1 });
    broken.readEntry = () => {
      throw new Error("store unreadable");
    };
    expect(approvedArcOf(WORKER, broken)).toBeNull();
  });
});
