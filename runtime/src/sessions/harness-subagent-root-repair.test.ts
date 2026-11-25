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
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { decideHarnessSubagentRoot, repairHarnessSubagentRoots } from "./harness-subagent-root-repair.js";

/**
 * The repair for A-1125-13 (25 Nov 2026): 36 harness subagents on mai were rooted at their harness chat, which has a
 * lead in the arc, instead of at the chat's root. Only rows a harness subagent's recorder wrote are touched.
 */

const TOP = "agent:main:aa:top";
const MANAGER = "agent:arc-manager:subagent:a2a-manager";
const HARNESS = "agent:main:acp:harness-in-arc";
const STRAY = "agent:main:subagent:harness-stray";
const RIGHT = "agent:main:subagent:harness-right";
const HELPER = "agent:main:subagent:ordinary-helper";
const LONE = "agent:main:acp:lone-harness";
const LONE_CHILD = "agent:main:subagent:harness-lone-child";

describe("decideHarnessSubagentRoot", () => {
  const harnessSubagent = { harness: "claude", parentSessionKey: HARNESS };
  const parent = { spawnedBy: TOP, reportsTo: MANAGER, rootSessionKey: TOP, spawnDepth: 2 };

  it("moves a subagent rooted at its harness chat to the chat's root, one level below the chat", () => {
    expect(
      decideHarnessSubagentRoot({ entry: { harnessSubagent, spawnedBy: HARNESS, rootSessionKey: HARNESS }, parent }),
    ).toEqual({ leadKey: HARNESS, root: TOP, depth: 3 });
  });

  it("leaves a subagent already right, a row no recorder wrote, and a chat that proves nothing", () => {
    expect(
      decideHarnessSubagentRoot({ entry: { harnessSubagent, spawnedBy: HARNESS, rootSessionKey: TOP }, parent }),
    ).toBeUndefined();
    expect(
      decideHarnessSubagentRoot({ entry: { spawnedBy: HARNESS, rootSessionKey: HARNESS }, parent }),
    ).toBeUndefined();
    expect(
      decideHarnessSubagentRoot({ entry: { harnessSubagent, spawnedBy: HARNESS }, parent: undefined }),
    ).toBeUndefined();
    // A chat with a lead and no stored root yet: its root is not proven here.
    expect(
      decideHarnessSubagentRoot({ entry: { harnessSubagent, spawnedBy: HARNESS }, parent: { reportsTo: MANAGER } }),
    ).toBeUndefined();
  });

  it("roots a top-level harness chat's subagent at the chat itself", () => {
    expect(
      decideHarnessSubagentRoot({ entry: { harnessSubagent, spawnedBy: LONE, rootSessionKey: TOP }, parent: {} }),
    ).toEqual({ leadKey: LONE, root: LONE, depth: 1 });
  });
});

describe("repairHarnessSubagentRoots", () => {
  let tempRoot = "";
  let previousStateDir: string | undefined;
  const storePath = () => path.join(tempRoot, "state", "agents", "main", "sessions", "sessions.json");

  beforeEach(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "harness-subagent-root-repair-"));
    const stateDir = path.join(tempRoot, "state");
    fs.mkdirSync(path.dirname(storePath()), { recursive: true });
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
    setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
    clearConfigCache();
    const marked = (parentSessionKey: string) => ({ harness: "claude", parentSessionKey });
    for (const [key, entry] of [
      [TOP, {}],
      [HARNESS, { spawnedBy: TOP, reportsTo: MANAGER, rootSessionKey: TOP, spawnDepth: 2 }],
      [
        STRAY,
        {
          spawnedBy: HARNESS,
          reportsTo: HARNESS,
          rootSessionKey: HARNESS,
          spawnDepth: 3,
          harnessSubagent: marked(HARNESS),
        },
      ],
      [
        RIGHT,
        {
          spawnedBy: HARNESS,
          reportsTo: HARNESS,
          rootSessionKey: TOP,
          spawnDepth: 3,
          harnessSubagent: marked(HARNESS),
        },
      ],
      // Not a harness subagent: the lineage sweep's to judge, never this repair's.
      [HELPER, { spawnedBy: HARNESS, reportsTo: HARNESS, rootSessionKey: HARNESS, spawnDepth: 3 }],
      [LONE, {}],
      [
        LONE_CHILD,
        { spawnedBy: LONE, reportsTo: LONE, rootSessionKey: LONE, spawnDepth: 1, harnessSubagent: marked(LONE) },
      ],
    ] as Array<[string, Partial<SessionEntry>]>) {
      await SessionStore.upsert(storePath(), key, { sessionId: `sid-${key}`, updatedAt: 1, ...entry } as SessionEntry);
    }
    sessionIndexSetLineage(STRAY, { leadKey: HARNESS, rootKey: HARNESS, depth: 3 });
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

  it("lists on a dry run what it would move, and writes nothing", async () => {
    const fixes = await repairHarnessSubagentRoots({ dryRun: true });
    expect(fixes.map((fix) => [fix.key, fix.fromRoot, fix.toRoot, fix.depth])).toEqual([[STRAY, HARNESS, TOP, 3]]);
    expect(loadSessionEntry(STRAY).entry?.rootSessionKey).toBe(HARNESS);
  });

  it("moves the stray subagent in both stores, leaves every other row, and finds nothing the second time", async () => {
    expect((await repairHarnessSubagentRoots()).map((fix) => fix.key)).toEqual([STRAY]);
    expect(loadSessionEntry(STRAY).entry).toMatchObject({ rootSessionKey: TOP, spawnDepth: 3, reportsTo: HARNESS });
    expect(sessionIndexGet(STRAY)).toMatchObject({ leadKey: HARNESS, rootKey: TOP, depth: 3 });
    expect(loadSessionEntry(HELPER).entry?.rootSessionKey).toBe(HARNESS);
    expect(loadSessionEntry(LONE_CHILD).entry?.rootSessionKey).toBe(LONE);
    expect(await repairHarnessSubagentRoots()).toEqual([]);
  });
});
