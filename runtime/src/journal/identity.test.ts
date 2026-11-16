import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import { JOURNAL_LIMITS } from "./fields.js";
import { identifyJournalSession, type JournalIdentityDeps } from "./identity.js";

/**
 * A journal entry's writer, manager and root are what the writer's own session
 * row says, through the one lineage owner. The store here is a map.
 */

type Row = Pick<
  SessionEntry,
  "label" | "spawnedBy" | "parentSessionKey" | "rootSessionKey" | "spawnDepth" | "arcTeam" | "role" | "arcTeamsLed"
>;

function deps(rows: Record<string, Row>): JournalIdentityDeps {
  return {
    load: (sessionKey) => ({ canonicalKey: sessionKey.toLowerCase(), entry: rows[sessionKey.toLowerCase()] }),
    readLead: (sessionKey) => rows[sessionKey],
    projectOf: (sessionKey) => (sessionKey === MAIN ? "proj-main" : "proj-work"),
  };
}

const MAIN = "agent:main:main";
const MANAGER = "agent:main:subagent:mgr";
const WORKER = "agent:main:subagent:w1";

describe("a journal writer's identity", () => {
  it("is its label, its lead and its stamped root", () => {
    const store = {
      [MAIN]: {},
      [MANAGER]: { label: "build-manager", spawnedBy: MAIN, rootSessionKey: MAIN, spawnDepth: 1 },
      [WORKER]: { label: " worker-one ", spawnedBy: MANAGER, rootSessionKey: MAIN, spawnDepth: 2 },
    };
    expect(identifyJournalSession(WORKER, deps(store))).toEqual({
      sessionKey: WORKER,
      who: "worker-one",
      managerKey: MANAGER,
      rootKey: MAIN,
      role: null,
      teams: [],
      arc: null,
      project: "proj-work",
    });
  });

  it("is its key when it has no label, and a session with no lead is its own root", () => {
    expect(identifyJournalSession(MAIN, deps({ [MAIN]: {} }))).toEqual({
      sessionKey: MAIN,
      who: MAIN,
      managerKey: null,
      rootKey: MAIN,
      role: null,
      teams: [],
      arc: null,
      project: "proj-main",
    });
  });

  it("an unstamped helper climbs its stored chain to the real root", () => {
    const store = {
      [MAIN]: {},
      [MANAGER]: { parentSessionKey: MAIN },
      [WORKER]: { spawnedBy: MANAGER },
    };
    expect(identifyJournalSession(WORKER, deps(store))).toMatchObject({ managerKey: MANAGER, rootKey: MAIN });
  });

  it("answers to the canonical key the store answers to", () => {
    expect(identifyJournalSession("AGENT:MAIN:MAIN", deps({ [MAIN]: {} }))).toMatchObject({ sessionKey: MAIN });
  });

  it("a long label is cut to the writer field's limit", () => {
    const identity = identifyJournalSession(MAIN, deps({ [MAIN]: { label: "x".repeat(1_000) } }));
    expect(identity?.who).toHaveLength(JOURNAL_LIMITS.whoChars);
  });

  it("stamps Arc's reading of the stored role, in an arc or not: a manager, and any other role as a worker", () => {
    const store: Record<string, Row> = {
      [MAIN]: { arcTeamsLed: ["team-arc"] },
      [MANAGER]: { spawnedBy: MAIN, arcTeam: "team-arc", role: "Manager", arcTeamsLed: ["team-ui"] },
      [WORKER]: { spawnedBy: MANAGER, arcTeam: "team-ui", role: "specialist" },
    };
    expect(identifyJournalSession(MANAGER, deps(store))?.role).toBe("manager");
    expect(identifyJournalSession(WORKER, deps(store))?.role).toBe("worker");
    expect(identifyJournalSession(MAIN, deps(store))?.role).toBeNull();
    // Outside an arc too: the role the start named is stamped, with no division (protocol test 2).
    const outside: Record<string, Row> = { [MAIN]: {}, [WORKER]: { spawnedBy: MAIN, role: "specialist" } };
    expect(identifyJournalSession(WORKER, deps(outside))).toMatchObject({ role: "worker", teams: [], arc: null });
  });

  it("names the arc, the session at the top of its tree, only for a session in a team", () => {
    const store: Record<string, Row> = {
      [MAIN]: { arcTeamsLed: ["team-arc"] },
      [MANAGER]: { spawnedBy: MAIN, rootSessionKey: MAIN, arcTeam: "team-arc", role: "manager" },
      [WORKER]: { spawnedBy: MANAGER, rootSessionKey: MAIN, arcTeam: "team-arc", role: "worker" },
    };
    expect(identifyJournalSession(WORKER, deps(store))?.arc).toBe(MAIN);
    expect(identifyJournalSession(MAIN, deps(store))?.arc).toBe(MAIN);
    // Outside an arc there is no arc to name.
    expect(identifyJournalSession(WORKER, deps({ [MAIN]: {}, [WORKER]: { spawnedBy: MAIN } }))?.arc).toBeNull();
  });

  it("a session the store does not hold has no identity", () => {
    expect(identifyJournalSession(WORKER, deps({}))).toBeNull();
  });
});
