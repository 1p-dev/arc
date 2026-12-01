import { execFileSync } from "node:child_process";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  ensuredAuthProfileStoreLoadCount,
  isAuthProfileStoreReadScopeOpen,
  replaceRuntimeAuthProfileStoreSnapshots,
  saveAuthProfileStore,
  withAuthProfileStoreReadScope,
} from "./store.js";
import type { AuthProfileStore } from "./types.js";

/**
 * A read scope lets one synchronous piece of work (a route resolution, a models list) load the accounts store once,
 * however many times it asks (whole-scan audit, rows 3 and 14). And the live availability state a frozen snapshot is
 * overlaid with is read again only when the file changed.
 */

let dir: string;
let authPath: string;
let previousStateDir: string | undefined;
let previousSingleStore: string | undefined;

function disk(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "openai:default": { type: "api_key", provider: "openai", key: "test-only-key" }, // secret-scan-ok: fixture
    },
    ...extra,
  };
}

beforeEach(() => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "store-read-scope-"));
  process.env.PLAYER_ONE_STATE_DIR = dir;
  authPath = path.join(dir, "agent", "auth-profiles.json");
  fs.mkdirSync(path.dirname(authPath), { recursive: true });
  saveAuthProfileStore(disk(), path.dirname(authPath));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearRuntimeAuthProfileStoreSnapshots();
  for (const [key, value] of [
    ["PLAYER_ONE_STATE_DIR", previousStateDir],
    ["PLAYER_ONE_AUTH_SINGLE_STORE", previousSingleStore],
  ] as const) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const agentDir = () => path.dirname(authPath);
const quiet = { allowKeychainPrompt: false };

describe("a read scope", () => {
  it("hands every reader in it the one store it loaded", () => {
    const before = ensuredAuthProfileStoreLoadCount();
    const [first, second, third] = withAuthProfileStoreReadScope(() => [
      ensureAuthProfileStore(agentDir(), quiet),
      ensureAuthProfileStore(agentDir(), quiet),
      ensureAuthProfileStore(agentDir(), quiet),
    ]);
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(ensuredAuthProfileStoreLoadCount() - before).toBe(1);
  });

  it("loads afresh outside a scope, every time", () => {
    const before = ensuredAuthProfileStoreLoadCount();
    const first = ensureAuthProfileStore(agentDir(), quiet);
    const second = ensureAuthProfileStore(agentDir(), quiet);
    expect(second).not.toBe(first);
    expect(ensuredAuthProfileStoreLoadCount() - before).toBe(2);
  });

  it("shares one store between readers that differ only in the prompt option, which no load reads", () => {
    withAuthProfileStoreReadScope(() => {
      expect(ensureAuthProfileStore(agentDir(), quiet)).toBe(ensureAuthProfileStore(agentDir()));
    });
  });

  it("is closed when it ends, and when its work throws", () => {
    withAuthProfileStoreReadScope(() => expect(isAuthProfileStoreReadScopeOpen()).toBe(true));
    expect(isAuthProfileStoreReadScopeOpen()).toBe(false);
    expect(() =>
      withAuthProfileStoreReadScope(() => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(isAuthProfileStoreReadScopeOpen()).toBe(false);
  });

  it("refuses an async function, and nothing after its first await runs inside a scope", async () => {
    let afterAwait: boolean | undefined;
    let settled: Promise<void> | undefined;
    expect(() =>
      withAuthProfileStoreReadScope(() => {
        settled = (async () => {
          await Promise.resolve();
          afterAwait = isAuthProfileStoreReadScopeOpen();
        })();
        return settled;
      }),
    ).toThrow(/synchronous/);
    expect(isAuthProfileStoreReadScopeOpen()).toBe(false);
    await settled;
    expect(afterAwait).toBe(false);
  });

  it("shares the outer scope's store with a scope opened inside it, and keeps the outer one open after", () => {
    withAuthProfileStoreReadScope(() => {
      const outer = ensureAuthProfileStore(agentDir(), quiet);
      const inner = withAuthProfileStoreReadScope(() => ensureAuthProfileStore(agentDir(), quiet));
      expect(inner).toBe(outer);
      expect(isAuthProfileStoreReadScopeOpen()).toBe(true);
    });
  });

  it("drops what it holds when the store is saved inside it", () => {
    withAuthProfileStoreReadScope(() => {
      const before = ensureAuthProfileStore(agentDir(), quiet);
      saveAuthProfileStore(
        disk({ operatorDisabled: { "openai:default": { setAt: 1 } } } as unknown as Partial<AuthProfileStore>),
        agentDir(),
      );
      const after = ensureAuthProfileStore(agentDir(), quiet);
      expect(after).not.toBe(before);
      expect(after.operatorDisabled).toHaveProperty("openai:default");
    });
  });
});

describe("the live availability overlay over a frozen snapshot", () => {
  beforeEach(() => {
    replaceRuntimeAuthProfileStoreSnapshots([{ agentDir: agentDir(), store: disk() }]);
  });

  function settle(): void {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 5_000);
  }

  function authReads(spy: { mock: { calls: unknown[][] } }): number {
    return spy.mock.calls.filter((call) => String(call[0]) === authPath).length;
  }

  it("parses a settled file once, however many loads overlay it", () => {
    settle();
    const reads = vi.spyOn(fs, "readFileSync");
    for (let index = 0; index < 5; index += 1) {
      ensureAuthProfileStore(agentDir(), quiet);
    }
    expect(authReads(reads)).toBe(1);
  });

  it("reads a file changed in the last second every time", () => {
    const reads = vi.spyOn(fs, "readFileSync");
    for (let index = 0; index < 3; index += 1) {
      ensureAuthProfileStore(agentDir(), quiet);
    }
    expect(authReads(reads)).toBe(3);
  });

  it("sees a change written since its last read", () => {
    settle();
    expect(ensureAuthProfileStore(agentDir(), quiet).usageStats).toBeUndefined();
    vi.useRealTimers();
    saveAuthProfileStore(disk({ usageStats: { "openai:default": { errorCount: 2 } } }), agentDir());
    settle();
    expect(ensureAuthProfileStore(agentDir(), quiet).usageStats?.["openai:default"]?.errorCount).toBe(2);
  });

  // An in-place rewrite of the same size with its modification time put back to the nanosecond keeps the inode, the
  // size and the mtime: only the change time tells the stamp the file moved on (review of #718, P3 #3).
  it.skipIf(process.platform !== "linux")("sees an in-place same-size rewrite whose mtime was put back", () => {
    saveAuthProfileStore(disk({ usageStats: { "openai:default": { errorCount: 1 } } }), agentDir());
    settle();
    expect(ensureAuthProfileStore(agentDir(), quiet).usageStats?.["openai:default"]?.errorCount).toBe(1);
    const before = fs.statSync(authPath, { bigint: true });
    const text = fs.readFileSync(authPath, "utf8");
    const next = text.replace(/("errorCount":\s*)1/, "$12");
    expect(next.length).toBe(text.length);
    fs.writeFileSync(authPath, next);
    const ns = before.mtimeNs;
    execFileSync("touch", [
      "-m",
      "-d",
      `@${ns / 1_000_000_000n}.${String(ns % 1_000_000_000n).padStart(9, "0")}`,
      authPath,
    ]);
    const after = fs.statSync(authPath, { bigint: true });
    expect([after.ino, after.size, after.mtimeNs]).toEqual([before.ino, before.size, before.mtimeNs]);
    expect(after.ctimeNs).not.toBe(before.ctimeNs);
    expect(ensureAuthProfileStore(agentDir(), quiet).usageStats?.["openai:default"]?.errorCount).toBe(2);
  });

  it("hands each load its own copy of the live state", () => {
    saveAuthProfileStore(disk({ usageStats: { "openai:default": { errorCount: 1 } } }), agentDir());
    settle();
    const first = ensureAuthProfileStore(agentDir(), quiet);
    const stats = first.usageStats?.["openai:default"];
    if (stats) {
      stats.errorCount = 99;
    }
    expect(ensureAuthProfileStore(agentDir(), quiet).usageStats?.["openai:default"]?.errorCount).toBe(1);
  });
});
