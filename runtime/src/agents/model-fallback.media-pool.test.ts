// A media call made in a chat's turn pays from that chat's account pool: its key pick (`resolveApiKeyForProvider`)
// reads the turn's pool and refuses a provider the pool holds no account of. The media walk orders, counts and reports
// against the same pool, so that refusal never benches another pool's account the call never used. The store, the
// reporter and the pool store are the real ones; only the disk under the account store is doubled (the harness of
// model-fallback.media-account-cooldown.test.ts).

import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import type { AuthProfileStore } from "./auth-profiles.js";
import { FailoverError } from "./failover-error.js";

const harness = vi.hoisted(() => ({ disk: null as unknown }));

vi.mock("./auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles.js")>();
  return { ...actual, ensureAuthProfileStore: vi.fn(() => harness.disk) };
});

vi.mock("./auth-profiles/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles/store.js")>();
  return {
    ...actual,
    updateAuthProfileStoreWithLock: async (params: {
      updater: (store: AuthProfileStore) => boolean | Promise<boolean>;
    }) => {
      const disk = harness.disk as AuthProfileStore | null;
      if (!disk) {
        return null;
      }
      return (await params.updater(disk)) ? disk : null;
    },
  };
});

const { runWithImageModelFallback } = await import("./model-fallback.js");
const { makeModelFallbackCfg, resetModelFallbackFixture } =
  await import("./test-helpers/model-fallback-config-fixture.js");
const poolsStore = await import("./routing/pools-store.js");
const { setRoutingDbPathForTests } = await import("./routing/store.js");
const poolFenceSeen = await import("./routing/pool-fence-seen.js");
const { sandboxedAccountRef } = await import("./tools/sandboxed-profile-ids.js");
const { accountRefForReader, runInTurnUseScope } = await import("./turn-use-scope.js");

const KIND = "image-description";
const ANTHROPIC_DEFAULT = "anthropic:default";
const GOOGLE_G1 = "google:g1";
const INSIDE = { outside: false, unattended: false };

function makeDisk(): AuthProfileStore {
  const disk: AuthProfileStore = {
    version: 1,
    profiles: {
      [ANTHROPIC_DEFAULT]: { provider: "anthropic", type: "api_key", key: "test-anthropic" },
      [GOOGLE_G1]: { provider: "google", type: "api_key", key: "test-google" },
    } as AuthProfileStore["profiles"],
    usageStats: {
      [ANTHROPIC_DEFAULT]: { errorCount: 0 },
      [GOOGLE_G1]: { errorCount: 0 },
    } as AuthProfileStore["usageStats"],
  };
  harness.disk = disk;
  return disk;
}

function writePool(id: string, name: string, accountOrder: string[]) {
  poolsStore.writeAccountPool({
    id,
    name,
    isDefault: id === poolsStore.DEFAULT_ACCOUNT_POOL_ID,
    accountOrder,
    strategy: { kind: "inherit" },
  } as Parameters<typeof poolsStore.writeAccountPool>[0]);
}

function mediaCfg(): PlayerOneConfig {
  return makeModelFallbackCfg({
    agents: {
      defaults: { imageModel: { primary: "anthropic/claude-opus-5-5", fallbacks: ["google/gemini-2.5-flash"] } },
    },
  } as unknown as Partial<PlayerOneConfig>);
}

/** Anthropic answers as the key door does for a pool that holds none of its accounts, or with a real 401. */
function mediaRun(anthropicError: Error) {
  return vi.fn(async (provider: string, model: string) => {
    if (provider === "anthropic") {
      throw anthropicError;
    }
    return `${provider}/${model} described it`;
  });
}

describe("the media walk follows the turn's account pool", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "media-pool-"));
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    writePool("default", "Default Pool", [ANTHROPIC_DEFAULT]);
    writePool("g1", "G1", [GOOGLE_G1]);
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    rmSync(dir, { recursive: true, force: true });
    resetModelFallbackFixture();
    harness.disk = null;
    vi.clearAllMocks();
  });

  it("in a G1 turn, the pool refusal for a provider G1 does not hold benches no Default account", async () => {
    const disk = makeDisk();
    const refusal = new FailoverError("Anthropic isn't in this chat's account pool, G1.", {
      reason: "auth",
      provider: "anthropic",
    });
    const run = mediaRun(refusal);
    const result = await runInTurnUseScope({ ...INSIDE, poolId: "g1" }, () =>
      runWithImageModelFallback({ cfg: mediaCfg(), agentDir: "/agent", kind: KIND, run }),
    );
    expect(result.provider).toBe("google");
    expect(disk.usageStats?.[ANTHROPIC_DEFAULT]).toEqual({ errorCount: 0 });
  });

  it("in a Default turn, a real refusal from Default's own account is still recorded against it", async () => {
    const disk = makeDisk();
    const run = mediaRun(
      new FailoverError("401 invalid x-api-key", { reason: "auth", provider: "anthropic", status: 401 }),
    );
    const result = await runInTurnUseScope({ ...INSIDE, poolId: "default" }, () =>
      runWithImageModelFallback({ cfg: mediaCfg(), agentDir: "/agent", kind: KIND, run }),
    );
    expect(run.mock.calls.map(([provider]) => provider)).toEqual(["anthropic", "google"]);
    expect(result.provider).toBe("google");
    expect(disk.usageStats?.[ANTHROPIC_DEFAULT]?.errorCount ?? 0).toBeGreaterThan(0);
  });
});

describe("the media walk's errors read by a sandboxed session", () => {
  afterEach(() => {
    resetModelFallbackFixture();
    harness.disk = null;
    vi.clearAllMocks();
  });

  it.each([true, false])("show an account id as its stand-in only there (sandboxed: %s)", async (sandboxed) => {
    makeDisk();
    const run = vi.fn(async () => {
      throw new Error("The router account anthropic:sam@example.com isn't available right now.");
    });
    const failure = await runInTurnUseScope(INSIDE, () =>
      runWithImageModelFallback({
        cfg: mediaCfg(),
        agentDir: "/agent",
        kind: KIND,
        run,
        ...(sandboxed ? { sandboxed: true } : {}),
      }),
    ).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    const said = `${failure?.message} ${(failure?.cause as Error | undefined)?.message}`;
    if (sandboxed) {
      expect(said).toMatch(/anthropic:acct-[0-9a-f]{10}/);
      expect(said).not.toContain("sam@example.com");
    } else {
      expect(said).toContain("anthropic:sam@example.com");
    }
  });

  it("word an account by the stand-in the session's tools take", async () => {
    makeDisk();
    const shown: string[] = [];
    await runInTurnUseScope(INSIDE, () =>
      runWithImageModelFallback({
        cfg: mediaCfg(),
        agentDir: "/agent",
        kind: KIND,
        run: async () => {
          shown.push(accountRefForReader("anthropic:sam@example.com"));
          return "served";
        },
        sandboxed: true,
      }),
    );
    expect(shown).toEqual([sandboxedAccountRef("anthropic:sam@example.com")]);
  });
});
