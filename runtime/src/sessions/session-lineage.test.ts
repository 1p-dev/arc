import { describe, expect, it } from "vitest";
import {
  MAX_LINEAGE_DEPTH,
  isTeamExcludedSessionKey,
  leadKeyOf,
  lineageEntryFields,
  lineageForNewChat,
  lineageFromEntry,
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

describe("lineageForNewChat", () => {
  it("stamps a chat with no spawner as a root lead", () => {
    expect(lineageForNewChat({ sessionKey: LEAD, leadKey: null })).toEqual({
      leadKey: null,
      rootKey: LEAD,
      depth: 0,
      isHelper: false,
    });
  });

  it("stamps a helper of a root lead at depth 1, rooted at the lead", () => {
    expect(lineageForNewChat({ sessionKey: HELPER, leadKey: LEAD, leadEntry: {} })).toEqual({
      leadKey: LEAD,
      rootKey: LEAD,
      depth: 1,
      isHelper: true,
    });
  });

  it("carries the root down a third level rather than re-rooting at the lead", () => {
    const grandchild = lineageForNewChat({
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
    expect(lineageForNewChat({ sessionKey: LEAD, leadKey: LEAD }).isHelper).toBe(false);
  });

  it("caps depth so a runaway spawn chain cannot grow without bound", () => {
    const deep = lineageForNewChat({
      sessionKey: HELPER,
      leadKey: LEAD,
      leadEntry: { spawnedBy: "agent:main:chat:above", spawnDepth: MAX_LINEAGE_DEPTH },
    });
    expect(deep.depth).toBe(MAX_LINEAGE_DEPTH);
  });

  it("roots a helper at its lead when the spawner did not hold the lead's row", () => {
    const lineage = lineageForNewChat({ sessionKey: HELPER, leadKey: LEAD, leadEntry: null });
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
    expect(lineageForNewChat({ sessionKey: cron, leadKey: LEAD }).isHelper).toBe(false);
  });
});
