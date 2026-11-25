import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionIndexGet, sessionIndexSetLineage } from "../chat-catalog/session-index.js";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { repairCatalogueLineage } from "./catalogue-lineage-repair.js";

/**
 * The repair a build with A-1125-11 runs once the lineage sweep is done: the
 * catalogue-only rows an earlier move or detach left in their old tree go under
 * their lead's root; a row sessions.db stamps is the sweep's and stays as it is.
 */

const MAIN = "agent:main:aa:top";
const LEAD = "agent:main:subagent:division-manager";
const GHOST = "agent:record-keeper:subagent:a2a-ghost";
const STAMPED = "agent:main:subagent:stamped-helper";

let tempRoot = "";
let previousStateDir: string | undefined;

function storePath(): string {
  return path.join(tempRoot, "state", "agents", "main", "sessions", "sessions.json");
}

beforeEach(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "catalogue-lineage-repair-"));
  const stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(path.dirname(storePath()), { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
  clearConfigCache();
  // The lead was detached: its rows say it is a top-level chat.
  for (const [key, entry] of [
    [MAIN, {}],
    [LEAD, { spawnedBy: MAIN, reportsTo: "!top", rootSessionKey: LEAD, spawnDepth: 0 }],
    // A helper sessions.db stamps under the old root: the sweep's to judge, not this repair's.
    [STAMPED, { spawnedBy: LEAD, reportsTo: LEAD, rootSessionKey: MAIN, spawnDepth: 2 }],
  ] as Array<[string, Partial<SessionEntry>]>) {
    await SessionStore.upsert(storePath(), key, { sessionId: `sid-${key}`, updatedAt: 1, ...entry } as SessionEntry);
  }
  sessionIndexSetLineage(MAIN, { leadKey: null, rootKey: MAIN, depth: 0 });
  sessionIndexSetLineage(LEAD, { leadKey: null, rootKey: LEAD, depth: 0 });
  sessionIndexSetLineage(STAMPED, { leadKey: LEAD, rootKey: MAIN, depth: 2 });
  // A start that never got a sessions.db row, left under the old root.
  sessionIndexSetLineage(GHOST, { leadKey: LEAD, rootKey: MAIN, depth: 2 });
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  clearConfigCache();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("repairCatalogueLineage", () => {
  it("lists on a dry run what it would move, and writes nothing", () => {
    expect(repairCatalogueLineage({ dryRun: true })).toEqual([
      { key: GHOST, leadKey: LEAD, fromRoot: MAIN, toRoot: LEAD, fromDepth: 2, toDepth: 1 },
    ]);
    expect(sessionIndexGet(GHOST)).toMatchObject({ rootKey: MAIN, depth: 2 });
  });

  it("moves a catalogue-only row under its lead's root, leaves a stamped one, and finds nothing the second time", () => {
    expect(repairCatalogueLineage().map((fix) => fix.key)).toEqual([GHOST]);
    expect(sessionIndexGet(GHOST)).toMatchObject({ leadKey: LEAD, rootKey: LEAD, depth: 1 });
    expect(sessionIndexGet(STAMPED)).toMatchObject({ rootKey: MAIN, depth: 2 });
    expect(repairCatalogueLineage()).toEqual([]);
  });
});
