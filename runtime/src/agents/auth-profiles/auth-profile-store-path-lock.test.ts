import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { __testing, withAuthProfileStorePathLocks } from "./auth-profile-store-path-lock.js";
import { acquireAuthStoreTransactionLock } from "./auth-store-transaction-lock.js";
import { AUTH_STORE_LOCK_OPTIONS } from "./constants.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-profile-path-lock-"));
  tempDirs.push(dir);
  return dir;
}

async function waitForPath(filePath: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (fs.existsSync(filePath)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${filePath}`);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("withAuthProfileStorePathLocks", () => {
  it("deduplicates symlink aliases and sorts resolved SQLite identities", () => {
    const root = createTempDir();
    const canonical = path.join(root, "canonical", "auth-profiles.json");
    const alias = path.join(root, "alias", "auth-profiles.json");
    const source = path.join(root, "source", "auth-profiles.json");
    fs.mkdirSync(path.dirname(canonical), { recursive: true });
    fs.mkdirSync(path.dirname(alias), { recursive: true });
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(canonical, "{}\n", "utf8");
    fs.writeFileSync(source, "{}\n", "utf8");
    fs.symlinkSync(canonical, alias);

    const plan = __testing.buildAuthProfileStoreLockPlan([source, alias, canonical, alias]);

    expect(plan).toEqual([fs.realpathSync(canonical), fs.realpathSync(source)].toSorted());
  });

  it("waits for an in-flight SQLite writer before entering the migration task", async () => {
    const root = createTempDir();
    const authPath = path.join(root, "source", "auth-profiles.json");
    fs.mkdirSync(path.dirname(authPath), { recursive: true });
    fs.writeFileSync(authPath, "{}\n", "utf8");
    const writerLock = await acquireAuthStoreTransactionLock(authPath, AUTH_STORE_LOCK_OPTIONS);
    let entered = false;

    const operation = withAuthProfileStorePathLocks({
      authPaths: [authPath],
      task: async () => {
        entered = true;
      },
    });
    try {
      await waitForPath(`${authPath}.lock.sqlite`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(entered).toBe(false);
    } finally {
      await writerLock.release();
      await operation;
    }
    expect(entered).toBe(true);
  });

  it("acquires SQLite identities in stable sorted order", async () => {
    const root = createTempDir();
    const first = path.join(root, "a", "auth-profiles.json");
    const second = path.join(root, "b", "auth-profiles.json");
    fs.mkdirSync(path.dirname(first), { recursive: true });
    fs.mkdirSync(path.dirname(second), { recursive: true });
    fs.writeFileSync(first, "{}\n", "utf8");
    fs.writeFileSync(second, "{}\n", "utf8");
    const secondWriter = await acquireAuthStoreTransactionLock(second, AUTH_STORE_LOCK_OPTIONS);
    let entered = false;

    const operation = withAuthProfileStorePathLocks({
      authPaths: [second, first],
      task: async () => {
        entered = true;
      },
    });
    try {
      await waitForPath(`${first}.lock.sqlite`);
      let firstHeld = false;
      for (let attempt = 0; attempt < 100 && !firstHeld; attempt += 1) {
        try {
          const competing = await acquireAuthStoreTransactionLock(first, {
            ...AUTH_STORE_LOCK_OPTIONS,
            retries: { ...AUTH_STORE_LOCK_OPTIONS.retries, retries: 0 },
          });
          await competing.release();
          await new Promise((resolve) => setTimeout(resolve, 10));
        } catch (error) {
          expect(String(error)).toContain("auth store transaction lock timeout");
          firstHeld = true;
        }
      }
      expect(firstHeld).toBe(true);
      expect(entered).toBe(false);
    } finally {
      await secondWriter.release();
      await operation;
    }
    expect(entered).toBe(true);
  });

  // mai, 2026-09-03: `[auth-profiles] locked boot migration failed: auth store
  // transaction lock timeout for /home/operator/.openclaw/agents/agent-test-1
  // /agent/auth-profiles.json`. The instance carries both config-home spellings
  // (`~/.openclaw` is a symlink onto `~/.easy`), the per-agent store is absent
  // because single-store keeps no copy, and discovery reports both spellings.
  it("collapses two spellings of a MISSING store behind a directory symlink to one identity", () => {
    const root = createTempDir();
    const realAgentDir = path.join(root, "real", "agents", "agent-test-1", "agent");
    fs.mkdirSync(realAgentDir, { recursive: true });
    fs.symlinkSync(path.join(root, "real"), path.join(root, "alias"));
    const realSpelling = path.join(realAgentDir, "auth-profiles.json");
    const aliasSpelling = path.join(root, "alias", "agents", "agent-test-1", "agent", "auth-profiles.json");
    expect(fs.existsSync(realSpelling)).toBe(false);

    const plan = __testing.buildAuthProfileStoreLockPlan([aliasSpelling, realSpelling]);

    expect(plan).toEqual([path.join(fs.realpathSync(realAgentDir), "auth-profiles.json")]);
  });

  // The control for the case above: a genuinely different missing store keeps
  // its own identity, so the collapse is alias resolution and not a blanket
  // deduplication that would drop a store from the lock plan.
  it("keeps distinct missing stores distinct", () => {
    const root = createTempDir();
    const first = path.join(root, "real", "agents", "one", "agent");
    const second = path.join(root, "real", "agents", "two", "agent");
    fs.mkdirSync(first, { recursive: true });
    fs.mkdirSync(second, { recursive: true });

    const plan = __testing.buildAuthProfileStoreLockPlan([
      path.join(second, "auth-profiles.json"),
      path.join(first, "auth-profiles.json"),
    ]);

    expect(plan).toHaveLength(2);
  });

  it("does not deadlock against itself when both spellings of a missing store are locked", async () => {
    const root = createTempDir();
    const realAgentDir = path.join(root, "real", "agents", "agent-test-1", "agent");
    fs.mkdirSync(realAgentDir, { recursive: true });
    fs.symlinkSync(path.join(root, "real"), path.join(root, "alias"));

    let entered = false;
    await withAuthProfileStorePathLocks({
      authPaths: [
        path.join(root, "alias", "agents", "agent-test-1", "agent", "auth-profiles.json"),
        path.join(realAgentDir, "auth-profiles.json"),
      ],
      task: async () => {
        entered = true;
      },
    });

    expect(entered).toBe(true);
  });

  it("rejects a relative path instead of locking a different working-directory identity", async () => {
    await expect(
      withAuthProfileStorePathLocks({ authPaths: ["auth-profiles.json"], task: async () => true }),
    ).rejects.toThrow("must be absolute");
  });
});
