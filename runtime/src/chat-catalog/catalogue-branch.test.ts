import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  planCatalogueLineageRepair,
  readCatalogueBranch,
  reRootCatalogueBranch,
  type CatalogueLineageRow,
} from "./catalogue-branch.js";
import { sessionIndexGet, sessionIndexSetLineage } from "./session-index.js";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "./store.js";

/**
 * The catalogue's own branch and its repair (A-1125-11, 25 Nov 2026): five
 * catalogue-only rows stayed under the operator's chat after their leads were
 * detached, because the detach re-rooted only what sessions.db holds.
 */

const MAIN = "agent:main:aa:top";
const LEAD = "agent:main:subagent:lead";
const GHOST = "agent:record-keeper:subagent:a2a-ghost";
const GRANDCHILD = "agent:main:subagent:grandchild";

const row = (key: string, leadKey: string | null, rootKey: string | null, depth: number): CatalogueLineageRow => ({
  key,
  leadKey,
  rootKey,
  depth,
});

describe("planCatalogueLineageRepair", () => {
  it("puts a row under the root and at the depth its lead chain gives", () => {
    // The lead was detached (its own row is top-level); its ghost still says the old root.
    const rows = [row(MAIN, null, MAIN, 0), row(LEAD, null, LEAD, 0), row(GHOST, LEAD, MAIN, 2)];
    expect(planCatalogueLineageRepair(rows, () => true)).toEqual([
      { key: GHOST, leadKey: LEAD, fromRoot: MAIN, toRoot: LEAD, fromDepth: 2, toDepth: 1 },
    ]);
  });

  it("corrects a depth an earlier move left short, deep in a chain", () => {
    // The 19 Nov bay: its lead moved one level deeper, and it kept its old depth.
    const rows = [
      row(LEAD, null, LEAD, 0),
      row("agent:x:subagent:a", LEAD, LEAD, 1),
      row("agent:x:subagent:b", "agent:x:subagent:a", LEAD, 2),
      row(GHOST, "agent:x:subagent:b", MAIN, 2),
    ];
    expect(planCatalogueLineageRepair(rows, () => true)).toEqual([
      { key: GHOST, leadKey: "agent:x:subagent:b", fromRoot: MAIN, toRoot: LEAD, fromDepth: 2, toDepth: 3 },
    ]);
  });

  it("leaves a row the chain does not prove: a lead the catalogue lacks, a loop, a run in no team", () => {
    const rows = [
      row(GHOST, "agent:main:subagent:gone", MAIN, 2),
      row("agent:x:subagent:p", "agent:x:subagent:q", MAIN, 1),
      row("agent:x:subagent:q", "agent:x:subagent:p", MAIN, 1),
      row("agent:main:cron:nightly", LEAD, MAIN, 1),
      row(LEAD, null, LEAD, 0),
    ];
    expect(planCatalogueLineageRepair(rows, () => true)).toEqual([]);
  });

  it("leaves a row the caller keeps (one sessions.db stamps), and a row that is right", () => {
    const rows = [row(LEAD, null, LEAD, 0), row(GHOST, LEAD, MAIN, 2), row(GRANDCHILD, LEAD, LEAD, 1)];
    expect(planCatalogueLineageRepair(rows, (key) => key !== GHOST)).toEqual([]);
    expect(planCatalogueLineageRepair(rows, () => true).map((fix) => fix.key)).toEqual([GHOST]);
  });
});

describe("the catalogue's branch", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "catalogue-branch-"));
    setChatCatalogDbPathForTests(join(dir, "1p.db"));
  });
  afterEach(() => {
    closeChatCatalogDbForTests();
    setChatCatalogDbPathForTests(null);
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads every row below a session by the catalogue's lead links, and re-roots them", () => {
    sessionIndexSetLineage(MAIN, { leadKey: null, rootKey: MAIN, depth: 0 });
    sessionIndexSetLineage(LEAD, { leadKey: MAIN, rootKey: MAIN, depth: 1 });
    sessionIndexSetLineage(GHOST, { leadKey: LEAD, rootKey: MAIN, depth: 2 });
    sessionIndexSetLineage(GRANDCHILD, { leadKey: GHOST, rootKey: MAIN, depth: 3 });
    expect(readCatalogueBranch(LEAD)).toEqual([
      { key: GHOST, leadKey: LEAD, depth: 1 },
      { key: GRANDCHILD, leadKey: GHOST, depth: 2 },
    ]);
    expect(reRootCatalogueBranch({ sessionKey: LEAD, rootKey: LEAD, depth: 0 })).toEqual([GHOST, GRANDCHILD]);
    expect(sessionIndexGet(GHOST)).toMatchObject({ leadKey: LEAD, rootKey: LEAD, depth: 1 });
    expect(sessionIndexGet(GRANDCHILD)).toMatchObject({ leadKey: GHOST, rootKey: LEAD, depth: 2 });
    // The session itself and what is above it are not the branch's.
    expect(sessionIndexGet(MAIN)).toMatchObject({ rootKey: MAIN, depth: 0 });
  });

  it("stops at a loop and at the depth an arc holds", () => {
    sessionIndexSetLineage("agent:x:subagent:p", { leadKey: "agent:x:subagent:q", rootKey: MAIN, depth: 1 });
    sessionIndexSetLineage("agent:x:subagent:q", { leadKey: "agent:x:subagent:p", rootKey: MAIN, depth: 1 });
    expect(readCatalogueBranch("agent:x:subagent:p").map((node) => node.key)).toEqual(["agent:x:subagent:q"]);
    let lead = LEAD;
    for (let level = 1; level <= 12; level += 1) {
      const key = `agent:x:subagent:deep-${level}`;
      sessionIndexSetLineage(key, { leadKey: lead, rootKey: MAIN, depth: level });
      lead = key;
    }
    expect(readCatalogueBranch(LEAD).length).toBe(8);
  });
});
