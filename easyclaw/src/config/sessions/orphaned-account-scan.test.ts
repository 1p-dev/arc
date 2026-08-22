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
  await Promise.all(
    created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
});

async function makeStateDir(
  stores: Record<string, Record<string, unknown>>,
): Promise<NodeJS.ProcessEnv> {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "orphan-scan-"));
  created.push(stateDir);
  for (const [agentId, store] of Object.entries(stores)) {
    const dir = path.join(stateDir, "agents", agentId, "sessions");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "sessions.json"), JSON.stringify(store), "utf8");
  }
  return { OPENCLAW_STATE_DIR: stateDir, HOME: stateDir };
}

const renamed = { telegram: { accounts: { "frank-mai-telegram-test": {} } } };

describe("scanOrphanedAccountSessions", () => {
  it("finds an orphaned session across every agent's store", async () => {
    const env = await makeStateDir({
      main: { "agent:main:telegram:frank-mai-test:direct:1": {} },
      beta: { "agent:beta:telegram:frank-mai-test:direct:2": {} },
    });
    const found = await scanOrphanedAccountSessions({ channels: renamed, env });
    expect(found).toHaveLength(2);
    expect(found.map((entry) => entry.agentId).sort()).toEqual(["beta", "main"]);
  });

  it("says nothing when every session names a configured account", async () => {
    const env = await makeStateDir({
      main: { "agent:main:telegram:frank-mai-telegram-test:direct:1": {} },
    });
    expect(await scanOrphanedAccountSessions({ channels: renamed, env })).toEqual([]);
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
    expect(
      await scanOrphanedAccountSessions({ channels: { telegram: { token: "x" } }, env }),
    ).toEqual([]);
  });

  it("treats an unreadable or malformed store as no keys rather than an error", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "orphan-scan-"));
    created.push(stateDir);
    const dir = path.join(stateDir, "agents", "main", "sessions");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "sessions.json"), "{ not json", "utf8");
    const env = { OPENCLAW_STATE_DIR: stateDir, HOME: stateDir };
    await expect(scanOrphanedAccountSessions({ channels: renamed, env })).resolves.toEqual([]);

    // A store that parses but is the wrong shape is the same non-event.
    await fs.writeFile(path.join(dir, "sessions.json"), "[1,2,3]", "utf8");
    await expect(scanOrphanedAccountSessions({ channels: renamed, env })).resolves.toEqual([]);
  });

  it("survives a state directory that does not exist", async () => {
    const env = {
      OPENCLAW_STATE_DIR: path.join(os.tmpdir(), "orphan-scan-missing-abc123"),
      HOME: os.tmpdir(),
    };
    await expect(scanOrphanedAccountSessions({ channels: renamed, env })).resolves.toEqual([]);
  });
});
