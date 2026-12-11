// Keep temp-dir tests off the developer machine's canonical ~/.1p store.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAuthStorePath } from "./auth-profiles/paths.js";
import { markAuthProfileGood } from "./auth-profiles/profiles.js";
import { ensureAuthProfileStore, saveAuthProfileStore, updateAuthProfileStoreWithLock } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { markAuthProfileUsed } from "./auth-profiles/usage.js";

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createTempAgentDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-auth-async-save-"));
  tempDirs.push(dir);
  return dir;
}

function seedStore(agentDir: string, overrides?: Partial<AuthProfileStore>): AuthProfileStore {
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      "anthropic:default": {
        type: "api_key",
        provider: "anthropic",
        key: "sk-ant-test-1",
      },
      "anthropic:backup": {
        type: "api_key",
        provider: "anthropic",
        key: "sk-ant-test-2",
      },
      "openai:default": {
        type: "api_key",
        provider: "openai",
        key: "sk-openai-test-1",
      },
    },
    ...overrides,
  };
  saveAuthProfileStore(store, agentDir);
  return ensureAuthProfileStore(agentDir);
}

function blockSyncMs(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

function startEventLoopProbe(intervalMs = 10): { stop: () => number } {
  let last = performance.now();
  let maxGapMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    const gap = now - last;
    if (gap > maxGapMs) {
      maxGapMs = gap;
    }
    last = now;
  }, intervalMs);
  return {
    stop: () => {
      clearInterval(timer);
      const finalGap = performance.now() - last;
      return Math.max(maxGapMs, finalGap);
    },
  };
}

function installSlowFsyncSpies(delayMs: number): {
  getSyncFsyncCalls: () => number;
  getAsyncSyncCalls: () => number;
  getAsyncFileSyncCalls: () => number;
} {
  let syncFsyncCalls = 0;
  let asyncSyncCalls = 0;
  let asyncFileSyncCalls = 0;

  const origFsyncSync = fs.fsyncSync.bind(fs);
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
    syncFsyncCalls += 1;
    blockSyncMs(delayMs);
    return origFsyncSync(fd);
  });

  const origOpen = fsPromises.open.bind(fsPromises);
  vi.spyOn(fsPromises, "open").mockImplementation(async (...args: Parameters<typeof fsPromises.open>) => {
    const targetPath = String(args[0]);
    const handle = await origOpen(...args);
    const origSync = handle.sync.bind(handle);
    handle.sync = async () => {
      asyncSyncCalls += 1;
      if (targetPath.includes(".tmp-")) {
        asyncFileSyncCalls += 1;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      await origSync();
    };
    return handle;
  });

  return {
    getSyncFsyncCalls: () => syncFsyncCalls,
    getAsyncSyncCalls: () => asyncSyncCalls,
    getAsyncFileSyncCalls: () => asyncFileSyncCalls,
  };
}

describe("auth-profiles async atomic save and turn-end write folding", () => {
  it("does not block the event loop over 200ms during a slow fsync on markAuthProfileUsed", async () => {
    const agentDir = createTempAgentDir();
    const store = seedStore(agentDir);
    const authPath = resolveAuthStorePath(agentDir);

    const spies = installSlowFsyncSpies(350);
    const probe = startEventLoopProbe(10);
    const startedAt = performance.now();
    let maxGapMs = Number.POSITIVE_INFINITY;
    let wallMs = 0;
    try {
      await markAuthProfileUsed({
        store,
        profileId: "anthropic:default",
        provider: "anthropic",
        agentDir,
      });
    } finally {
      maxGapMs = probe.stop();
      wallMs = performance.now() - startedAt;
    }

    expect(spies.getSyncFsyncCalls()).toBe(0);
    expect(spies.getAsyncFileSyncCalls()).toBe(1);
    expect(spies.getAsyncSyncCalls()).toBeGreaterThanOrEqual(1);
    expect(wallMs).toBeGreaterThanOrEqual(350);
    expect(maxGapMs).toBeLessThan(200);

    const persisted = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(persisted.lastGood?.anthropic).toBe("anthropic:default");
    expect(typeof persisted.usageStats?.["anthropic:default"]?.lastUsed).toBe("number");
    expect(store.lastGood?.anthropic).toBe("anthropic:default");
    expect(typeof store.usageStats?.["anthropic:default"]?.lastUsed).toBe("number");
  });

  it("skips disk write when markAuthProfileGood is already a no-op, and writes when lastGood changes", async () => {
    const agentDir = createTempAgentDir();
    const store = seedStore(agentDir, { lastGood: { anthropic: "anthropic:default" } });
    const authPath = resolveAuthStorePath(agentDir);
    const beforeStat = fs.statSync(authPath);

    const syncRenameSpy = vi.spyOn(fs, "renameSync");
    const asyncRenameSpy = vi.spyOn(fsPromises, "rename");
    const syncFsyncSpy = vi.spyOn(fs, "fsyncSync");

    await markAuthProfileGood({
      store,
      provider: "anthropic",
      profileId: "anthropic:default",
      agentDir,
    });

    expect(syncRenameSpy).not.toHaveBeenCalled();
    expect(asyncRenameSpy).not.toHaveBeenCalled();
    expect(syncFsyncSpy).not.toHaveBeenCalled();
    expect(fs.statSync(authPath).ino).toBe(beforeStat.ino);

    await markAuthProfileGood({
      store,
      provider: "anthropic",
      profileId: "anthropic:backup",
      agentDir,
    });

    expect(syncRenameSpy).not.toHaveBeenCalled();
    expect(asyncRenameSpy).toHaveBeenCalledTimes(1);
    const persisted = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(persisted.lastGood?.anthropic).toBe("anthropic:backup");
    expect(store.lastGood?.anthropic).toBe("anthropic:backup");
  });

  it("folds lastGood and usageStats into one atomic save and ignores a mismatched provider", async () => {
    const agentDir = createTempAgentDir();
    const store = seedStore(agentDir);
    const authPath = resolveAuthStorePath(agentDir);

    const syncRenameSpy = vi.spyOn(fs, "renameSync");
    const asyncRenameSpy = vi.spyOn(fsPromises, "rename");

    await markAuthProfileUsed({
      store,
      profileId: "anthropic:default",
      provider: "anthropic",
      agentDir,
    });

    expect(syncRenameSpy).not.toHaveBeenCalled();
    expect(asyncRenameSpy).toHaveBeenCalledTimes(1);
    const persisted = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(persisted.lastGood?.anthropic).toBe("anthropic:default");
    expect(typeof persisted.usageStats?.["anthropic:default"]?.lastUsed).toBe("number");

    // Provider mismatch leaves lastGood untouched while still recording usageStats.
    await markAuthProfileUsed({
      store,
      profileId: "anthropic:default",
      provider: "openai",
      agentDir,
    });
    const afterMismatch = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(afterMismatch.lastGood?.openai).toBeUndefined();
    expect(afterMismatch.lastGood?.anthropic).toBe("anthropic:default");
  });

  it("serializes concurrent writers under the store lock with no lost updates while fsync is slow", async () => {
    const agentDir = createTempAgentDir();
    seedStore(agentDir);
    const authPath = resolveAuthStorePath(agentDir);

    const events: string[] = [];
    let fileSyncIndex = 0;
    const origOpen = fsPromises.open.bind(fsPromises);
    vi.spyOn(fsPromises, "open").mockImplementation(async (...args: Parameters<typeof fsPromises.open>) => {
      const targetPath = String(args[0]);
      const handle = await origOpen(...args);
      const origSync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (targetPath.includes(".tmp-")) {
          const idx = ++fileSyncIndex;
          await new Promise((resolve) => setTimeout(resolve, idx === 1 ? 250 : 20));
          await origSync();
          events.push(`sync:${idx}`);
          return;
        }
        await origSync();
      };
      return handle;
    });

    const probe = startEventLoopProbe(10);
    let maxGapMs = Number.POSITIVE_INFINITY;
    try {
      const [first, second] = await Promise.all([
        updateAuthProfileStoreWithLock({
          agentDir,
          updater: (fresh) => {
            events.push("w1:enter");
            fresh.lastGood = { ...fresh.lastGood, anthropic: "anthropic:default" };
            return true;
          },
        }),
        updateAuthProfileStoreWithLock({
          agentDir,
          updater: (fresh) => {
            events.push("w2:enter");
            fresh.lastGood = { ...fresh.lastGood, openai: "openai:default" };
            return true;
          },
        }),
      ]);

      expect(first).not.toBeNull();
      expect(second).not.toBeNull();
      expect(events).toEqual(["w1:enter", "sync:1", "w2:enter", "sync:2"]);
    } finally {
      maxGapMs = probe.stop();
    }
    expect(maxGapMs).toBeLessThan(200);

    const persisted = JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;
    expect(persisted.lastGood).toEqual({
      anthropic: "anthropic:default",
      openai: "openai:default",
    });
  });

  it("preserves the prior store file and removes temp files if async fsync fails", async () => {
    const agentDir = createTempAgentDir();
    seedStore(agentDir, { lastGood: { anthropic: "anthropic:default" } });
    const authPath = resolveAuthStorePath(agentDir);
    const originalBytes = fs.readFileSync(authPath, "utf8");

    const origOpen = fsPromises.open.bind(fsPromises);
    vi.spyOn(fsPromises, "open").mockImplementation(async (...args: Parameters<typeof fsPromises.open>) => {
      const targetPath = String(args[0]);
      const handle = await origOpen(...args);
      if (targetPath.includes(".tmp-")) {
        handle.sync = async () => {
          throw new Error("simulated EIO on fsync");
        };
      }
      return handle;
    });

    const result = await updateAuthProfileStoreWithLock({
      agentDir,
      updater: (fresh) => {
        fresh.lastGood = { ...fresh.lastGood, anthropic: "anthropic:backup" };
        return true;
      },
    });

    expect(result).toBeNull();
    expect(fs.readFileSync(authPath, "utf8")).toBe(originalBytes);
    const leftovers = fs.readdirSync(agentDir).filter((name) => name.includes(".tmp-"));
    expect(leftovers).toEqual([]);
  });
});
