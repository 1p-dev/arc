import { describe, expect, it } from "vitest";
import {
  MAX_LINEAGE_DEPTH,
  isTeamExcludedSessionKey,
  leadKeyOf,
  leadLinkOf,
  lineageEntryFields,
  lineageUnder,
  lineageFromEntry,
  isMadeByAgentWork,
  resolveLineageChain,
  storedPlaceOf,
  TOP_LEVEL_MARKER,
} from "./session-lineage.js";

const LEAD = "agent:main:chat:lead";
const HELPER = "agent:main:subagent:helper";

describe("leadKeyOf", () => {
  it("has no lead for a row with neither relationship", () => {
    expect(leadKeyOf({})).toBeNull();
    expect(leadKeyOf(null)).toBeNull();
  });

  it("reads either relationship, and prefers spawnedBy when a row carries both", () => {
    expect(leadKeyOf({ spawnedBy: LEAD })).toBe(LEAD);
    expect(leadKeyOf({ parentSessionKey: LEAD })).toBe(LEAD);
    // Both are real fields written by different paths. The tie-break has to be
    // stable, or the same row would group into two different teams depending on
    // which surface asked.
    expect(leadKeyOf({ spawnedBy: LEAD, parentSessionKey: "agent:main:chat:other" })).toBe(LEAD);
  });

  it("treats blank and whitespace-only values as no lead", () => {
    expect(leadKeyOf({ spawnedBy: "   " })).toBeNull();
    expect(leadKeyOf({ spawnedBy: "  ", parentSessionKey: `  ${LEAD}  ` })).toBe(LEAD);
  });

  // A move rewrites who a session reports to and leaves who started it: the
  // place is reportsTo, and spawnedBy stays as history.
  it("reads reportsTo first, so a moved session is under its new manager", () => {
    const NEW_MANAGER = "agent:main:subagent:new-manager";
    expect(leadKeyOf({ reportsTo: NEW_MANAGER, spawnedBy: LEAD })).toBe(NEW_MANAGER);
    expect(leadKeyOf({ reportsTo: NEW_MANAGER, parentSessionKey: LEAD })).toBe(NEW_MANAGER);
    expect(leadKeyOf({ reportsTo: NEW_MANAGER })).toBe(NEW_MANAGER);
    expect(leadKeyOf({ reportsTo: "  ", spawnedBy: LEAD })).toBe(LEAD);
    expect(lineageFromEntry(HELPER, { reportsTo: NEW_MANAGER, spawnedBy: LEAD }).leadKey).toBe(NEW_MANAGER);
  });
});

// What the Trash records as a chat's parent and checks before a restore: the
// place, in the field the restore writes it back into.
describe("leadLinkOf", () => {
  it("is the lead, with the field a restore writes it into", () => {
    expect(leadLinkOf({})).toBeNull();
    expect(leadLinkOf({ spawnedBy: LEAD })).toEqual({ key: LEAD, relation: "spawnedBy" });
    expect(leadLinkOf({ parentSessionKey: LEAD })).toEqual({ key: LEAD, relation: "parentSessionKey" });
    const dashboardChild = { parentSessionKey: LEAD, reportsTo: LEAD };
    expect(leadLinkOf(dashboardChild)).toEqual({ key: LEAD, relation: "parentSessionKey" });
  });

  it("names a moved session's new manager, not the one that started it", () => {
    const NEW_MANAGER = "agent:main:subagent:new-manager";
    const moved = { spawnedBy: LEAD, reportsTo: NEW_MANAGER };
    expect(leadLinkOf(moved)).toEqual({ key: NEW_MANAGER, relation: "spawnedBy" });
    // An adopted chat had no link of its own: it is written back as a spawn link.
    expect(leadLinkOf({ reportsTo: NEW_MANAGER })).toEqual({ key: NEW_MANAGER, relation: "spawnedBy" });
  });
});

describe("lineageFromEntry", () => {
  it("makes a chat with no lead its own root at depth 0", () => {
    expect(lineageFromEntry(LEAD, {})).toEqual({
      leadKey: null,
      rootKey: LEAD,
      depth: 0,
      isHelper: false,
    });
  });

  it("reads the stored root and depth when the row carries them", () => {
    expect(lineageFromEntry(HELPER, { spawnedBy: LEAD, rootSessionKey: LEAD, spawnDepth: 2 })).toEqual({
      leadKey: LEAD,
      rootKey: LEAD,
      depth: 2,
      isHelper: true,
    });
  });

  it("still reports a helper correctly on a row written before the lineage fields existed", () => {
    // The sidebar filter asks only "is this a helper", and an unbackfilled row
    // must answer that correctly or every historic helper floods the default
    // view. Only the exact level is provisional.
    const lineage = lineageFromEntry(HELPER, { spawnedBy: LEAD });
    expect(lineage.isHelper).toBe(true);
    expect(lineage.depth).toBe(1);
    expect(lineage.rootKey).toBe(LEAD);
  });

  it("ignores a stored depth that contradicts having a lead", () => {
    // depth 0 means root lead, so a row with a lead cannot be at 0. Trusting
    // the blob here would put a helper back in the default sidebar view.
    expect(lineageFromEntry(HELPER, { spawnedBy: LEAD, spawnDepth: 0 }).depth).toBe(1);
    expect(lineageFromEntry(HELPER, { spawnedBy: LEAD, spawnDepth: -3 }).depth).toBe(1);
    expect(lineageFromEntry(HELPER, { spawnedBy: LEAD, spawnDepth: Number.NaN }).depth).toBe(1);
  });

  it("caps a pathological stored depth", () => {
    expect(lineageFromEntry(HELPER, { spawnedBy: LEAD, spawnDepth: 9_000 }).depth).toBe(MAX_LINEAGE_DEPTH);
  });
});

describe("lineageUnder", () => {
  it("stamps a chat with no spawner as a root lead", () => {
    expect(lineageUnder({ sessionKey: LEAD, leadKey: null })).toEqual({
      leadKey: null,
      rootKey: LEAD,
      depth: 0,
      isHelper: false,
    });
  });

  it("stamps a helper of a root lead at depth 1, rooted at the lead", () => {
    expect(lineageUnder({ sessionKey: HELPER, leadKey: LEAD, leadEntry: {} })).toEqual({
      leadKey: LEAD,
      rootKey: LEAD,
      depth: 1,
      isHelper: true,
    });
  });

  it("carries the root down a third level rather than re-rooting at the lead", () => {
    const grandchild = lineageUnder({
      sessionKey: "agent:main:subagent:grandchild",
      leadKey: HELPER,
      leadEntry: { spawnedBy: LEAD, rootSessionKey: LEAD, spawnDepth: 1 },
    });
    expect(grandchild).toEqual({
      leadKey: HELPER,
      rootKey: LEAD,
      depth: 2,
      isHelper: true,
    });
  });

  it("treats a row that names itself as its lead as a root, not a one-node cycle", () => {
    expect(lineageUnder({ sessionKey: LEAD, leadKey: LEAD }).isHelper).toBe(false);
  });

  it("caps depth so a runaway spawn chain cannot grow without bound", () => {
    const deep = lineageUnder({
      sessionKey: HELPER,
      leadKey: LEAD,
      leadEntry: { spawnedBy: "agent:main:chat:above", spawnDepth: MAX_LINEAGE_DEPTH },
    });
    expect(deep.depth).toBe(MAX_LINEAGE_DEPTH);
  });

  it("roots a helper at its lead when the spawner did not hold the lead's row", () => {
    const lineage = lineageUnder({ sessionKey: HELPER, leadKey: LEAD, leadEntry: null });
    expect(lineage).toEqual({ leadKey: LEAD, rootKey: LEAD, depth: 1, isHelper: true });
  });
});

describe("lineageEntryFields", () => {
  it("writes only the two fields the row does not already carry", () => {
    // The lead is NOT among them: that stays spawnedBy / parentSessionKey, the
    // two fields schema v3 indexes, so there is one owner per fact.
    const fields = lineageEntryFields({ leadKey: LEAD, rootKey: LEAD, depth: 1, isHelper: true });
    expect(fields).toEqual({ spawnDepth: 1, rootSessionKey: LEAD });
    expect(Object.keys(fields).toSorted()).toEqual(["rootSessionKey", "spawnDepth"]);
  });
});

describe("isTeamExcludedSessionKey", () => {
  // Operator ruling, 2026-09-15: a team contains only chats spawned from a
  // chat. Thousands of nightly cron runs under one chat would drown it.
  it("excludes cron runs, which are spawned by a schedule and not by a chat", () => {
    expect(isTeamExcludedSessionKey("agent:main:cron:nightly:run:abc")).toBe(true);
    expect(isTeamExcludedSessionKey("agent:main:cron:nightly")).toBe(true);
  });

  it("excludes flow runtime children", () => {
    expect(isTeamExcludedSessionKey("agent:main:flowdown:run-1")).toBe(true);
  });

  it("excludes infrastructure passthrough sessions", () => {
    expect(isTeamExcludedSessionKey("agent:passthrough:auto-title:x")).toBe(true);
    expect(isTeamExcludedSessionKey("agent:passthrough:openai:x")).toBe(true);
  });

  it("keeps the operator's own passthrough chats, which are ordinary chats", () => {
    expect(isTeamExcludedSessionKey("agent:passthrough:aa:my-chat")).toBe(false);
  });

  it("keeps the four kinds a team is made of", () => {
    expect(isTeamExcludedSessionKey("agent:main:subagent:job-1")).toBe(false);
    expect(isTeamExcludedSessionKey("agent:main:subagent:a2a-1")).toBe(false);
    expect(isTeamExcludedSessionKey("agent:main:acp:child")).toBe(false);
    expect(isTeamExcludedSessionKey("agent:main:chat:lead")).toBe(false);
  });

  it("refuses to make an excluded chat a helper even when its row names a lead", () => {
    // The row may well carry spawnedBy -- a cron run started from a chat does.
    // The rule wins, or one chat collects thousands of nightly runs.
    const cron = "agent:main:cron:nightly:run:abc";
    expect(lineageFromEntry(cron, { spawnedBy: LEAD }).isHelper).toBe(false);
    expect(lineageFromEntry(cron, { spawnedBy: LEAD }).rootKey).toBe(cron);
    expect(lineageUnder({ sessionKey: cron, leadKey: LEAD }).isHelper).toBe(false);
  });
});

// teammate action=place, 2026-11-24: a detached session reports to nobody,
// though who started it is still in spawnedBy.
describe("the detached mark", () => {
  const detached = { reportsTo: TOP_LEVEL_MARKER, spawnedBy: LEAD, parentSessionKey: LEAD };

  it("reads as no lead, whatever spawnedBy and parentSessionKey say", () => {
    expect(leadKeyOf(detached)).toBeNull();
    expect(leadKeyOf({ ...detached, reportsTo: " !TOP " })).toBeNull();
    expect(leadLinkOf(detached)).toBeNull();
  });

  it("makes the session the root of its own chain, and its children its own", () => {
    const rows: Record<string, object> = { [HELPER]: detached, [LEAD]: {} };
    expect(resolveLineageChain({ sessionKey: HELPER, read: (key) => rows[key] })).toMatchObject({
      rootKey: HELPER,
      depth: 0,
      proven: true,
    });
  });

  it("is written back whole, where a lead would be", () => {
    expect(storedPlaceOf(detached)).toBe(TOP_LEVEL_MARKER);
    expect(storedPlaceOf({ spawnedBy: LEAD })).toBe(LEAD);
    expect(storedPlaceOf({})).toBeUndefined();
  });

  it("marks a session an agent's work made, and no chat the operator or a channel opened", () => {
    expect(isMadeByAgentWork(detached)).toBe(true);
    expect(isMadeByAgentWork({ spawnedBy: LEAD })).toBe(true);
    expect(isMadeByAgentWork({})).toBe(false);
    expect(isMadeByAgentWork({ parentSessionKey: LEAD })).toBe(false);
    expect(isMadeByAgentWork({ spawnedBy: "  " })).toBe(false);
  });

  it("can never be a session's key: a key has a colon", () => {
    expect(TOP_LEVEL_MARKER.includes(":")).toBe(false);
  });
});
