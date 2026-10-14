import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanOrphanedAccountSessions } from "./orphaned-account-scan.js";

/**
 * #566, the half that touches a disk. The detection itself is pure and tested
 * separately; what matters here is that this reads the right file, and that it
 * stays quiet and harmless when there is nothing to read.
 */

const created: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => {})));
});

async function makeStateDir(stores: Record<string, Record<string, unknown>>): Promise<NodeJS.ProcessEnv> {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "orphan-scan-"));
  created.push(stateDir);
  for (const [agentId, store] of Object.entries(stores)) {
    const dir = path.join(stateDir, "agents", agentId, "sessions");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "sessions.json"), JSON.stringify(store), "utf8");
  }
  return { PLAYER_ONE_STATE_DIR: stateDir, HOME: stateDir };
}

const renamed = { telegram: { accounts: { "frank-mai-telegram-test": {} } } };

describe("scanOrphanedAccountSessions", () => {
  it("finds an orphaned session across every agent's store", async () => {
    const env = await makeStateDir({
      main: { "agent:main:telegram:frank-mai-test:direct:1": {} },
      beta: { "agent:beta:telegram:frank-mai-test:direct:2": {} },
    });
    const found = (await scanOrphanedAccountSessions({ channels: renamed, env })).orphaned;
    expect(found).toHaveLength(2);
    expect(found.map((entry) => entry.agentId).toSorted()).toEqual(["beta", "main"]);
  });

  it("says nothing when every session names a configured account", async () => {
    const env = await makeStateDir({
      main: { "agent:main:telegram:frank-mai-telegram-test:direct:1": {} },
    });
    expect((await scanOrphanedAccountSessions({ channels: renamed, env })).orphaned).toEqual([]);
  });

  it("yields nothing for a channel with no accounts map, whatever the store holds", async () => {
    // The precondition's short-circuit is a COST optimisation and provably
    // cannot change the answer: without it the store is read and every key is
    // then discarded for the same reason. So this asserts the result, and the
    // skip itself is covered by anyChannelNamesAccounts's own tests. Claiming
    // "the disk was never touched" here would be asserting something this
    // assertion cannot see.
    const env = await makeStateDir({
      main: { "agent:main:telegram:frank-mai-test:direct:1": {} },
    });
    expect((await scanOrphanedAccountSessions({ channels: { telegram: { token: "x" } }, env })).orphaned).toEqual([]);
  });

  it("treats an unreadable or malformed store as no keys rather than an error", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "orphan-scan-"));
    created.push(stateDir);
    const dir = path.join(stateDir, "agents", "main", "sessions");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "sessions.json"), "{ not json", "utf8");
    const env = { PLAYER_ONE_STATE_DIR: stateDir, HOME: stateDir };
    expect((await scanOrphanedAccountSessions({ channels: renamed, env })).orphaned).toEqual([]);

    // A store that parses but is the wrong shape is the same non-event.
    await fs.writeFile(path.join(dir, "sessions.json"), "[1,2,3]", "utf8");
    expect((await scanOrphanedAccountSessions({ channels: renamed, env })).orphaned).toEqual([]);
  });

  it("finds an orphan in the SQLITE store, which is where sessions actually live", async () => {
    // The defect this closes: the scan read only `sessions.json`, which on mai
    // existed for ONE of 59 agents. The other 58 hold their rows in the shared
    // `sessions.db`, so the detection was inert and its silence was
    // indistinguishable from "nothing orphaned" (#566). Written through the
    // store's own `dbUpsertEntry` so the namespace is derived exactly as the
    // real writer derives it.
    const { setSessionsDbPathForTests, dbUpsertEntry } = await import("./sessions-db.js");
    const { resolveDefaultSessionStorePath } = await import("./paths.js");

    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "orphan-scan-db-"));
    created.push(stateDir);
    // The agent dir must exist: that is how the scan enumerates agents. It is
    // deliberately EMPTY of sessions.json, which is the shape on a migrated box.
    await fs.mkdir(path.join(stateDir, "agents", "main", "sessions"), { recursive: true });

    const env = { PLAYER_ONE_STATE_DIR: stateDir, HOME: stateDir };
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
    try {
      const storePath = resolveDefaultSessionStorePath("main");
      expect(dbUpsertEntry(storePath, "agent:main:telegram:frank-mai-test:direct:1", {} as never)).toBe(true);

      const scan = await scanOrphanedAccountSessions({ channels: renamed, env });
      expect(scan.sessionStoreFound).toBe(true);
      expect(scan.orphaned.map((entry) => entry.accountId)).toEqual(["frank-mai-test"]);
    } finally {
      setSessionsDbPathForTests(null);
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
    }
  });

  it("says it could not check, rather than nothing, when no store can be read", async () => {
    // The control that makes the failure above impossible to repeat quietly:
    // zero keys across every agent is reported, never returned as silence.
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "orphan-scan-empty-"));
    created.push(stateDir);
    await fs.mkdir(path.join(stateDir, "agents", "main", "sessions"), { recursive: true });
    const scan = await scanOrphanedAccountSessions({
      channels: renamed,
      env: { PLAYER_ONE_STATE_DIR: stateDir, HOME: stateDir },
    });
    expect(scan.orphaned).toEqual([]);
    expect(scan.sessionStoreFound).toBe(false);
  });

  it("survives a state directory that does not exist", async () => {
    const env = {
      PLAYER_ONE_STATE_DIR: path.join(os.tmpdir(), "orphan-scan-missing-abc123"),
      HOME: os.tmpdir(),
    };
    expect((await scanOrphanedAccountSessions({ channels: renamed, env })).orphaned).toEqual([]);
  });
});
