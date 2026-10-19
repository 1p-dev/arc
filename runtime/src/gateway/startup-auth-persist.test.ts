import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigWriteConflictError, readConfigFileSnapshotForWrite } from "../config/config.js";
import {
  clearConfigCache,
  clearConfigSnapshotCache,
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshotRefreshHandler,
} from "../config/io.js";
import { mutateConfigFile, SKIP_WRITE } from "../config/mutate.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { resetFileLockStateForTest } from "../plugin-sdk/file-lock.js";
import { createBootJobs } from "./boot-jobs.js";
import {
  applyGatewayAuthPersistIntent,
  type GatewayAuthPersistIntent,
  type GatewayAuthPersistRetryDeps,
  resetGatewayAuthPersistRetryForTests,
  retryGatewayAuthPersist,
  scheduleGatewayAuthPersistRetry,
  setGatewayAuthPersistRetryDepsForTests,
  whenGatewayAuthPersistRetryIdleForTests,
} from "./startup-auth-persist.js";
import { ensureGatewayStartupAuth } from "./startup-auth.js";

/**
 * The retry that keeps a boot alive when the startup-auth persist loses its
 * compare-and-swap race (#698). Two halves are pinned here: the delta, which
 * must carry exactly what the boot changed and nothing else, and the retry
 * loop, which must re-read before every write, stop after its last rung, and
 * say so.
 */

/** Only the parts of a config document these cases read or write. */
type ConfigDocument = {
  gateway?: {
    port?: number;
    auth?: { mode?: unknown; token?: unknown; password?: unknown };
    tailscale?: { mode?: unknown; resetOnExit?: unknown };
  };
  commands?: { ownerDisplay?: string };
  plugins?: unknown;
};

const TOKEN_INTENT: GatewayAuthPersistIntent = {
  token: "aaaabbbbccccdddd",
  clearPassword: false,
  disableTailscaleFunnel: false,
};

function conflict(): ConfigWriteConflictError {
  return new ConfigWriteConflictError("Config changed during write acquisition; reload the config and retry.");
}

describe("applyGatewayAuthPersistIntent", () => {
  it("writes the generated token into a config that has moved on, leaving the rest alone", () => {
    const config: ConfigDocument = {
      gateway: { port: 18789, auth: { mode: "token" } },
      // The concurrent writer's change: the retry must preserve it.
      plugins: { installs: { matrix: { version: "1.2.3", source: "npm" } } },
    };

    expect(applyGatewayAuthPersistIntent(config, TOKEN_INTENT)).toBe(true);

    expect(config.gateway?.auth).toEqual({ mode: "token", token: "aaaabbbbccccdddd" });
    expect(config.gateway?.port).toBe(18789);
    expect(config.plugins).toEqual({ installs: { matrix: { version: "1.2.3", source: "npm" } } });
  });

  it("sets token mode on a config that had no gateway auth at all", () => {
    const config: ConfigDocument = {};
    expect(applyGatewayAuthPersistIntent(config, TOKEN_INTENT)).toBe(true);
    expect(config.gateway?.auth).toEqual({ mode: "token", token: "aaaabbbbccccdddd" });
  });

  it("drops the unresolvable ref and its password when the boot replaced them", () => {
    const config: ConfigDocument = {
      gateway: {
        auth: {
          mode: "password",
          token: { source: "env", provider: "default", id: "MISSING_GW_TOKEN" },
          password: { source: "env", provider: "default", id: "MISSING_GW_PASSWORD" },
        },
        tailscale: { mode: "funnel", resetOnExit: true },
      },
    };

    expect(
      applyGatewayAuthPersistIntent(config, {
        token: null,
        clearPassword: true,
        disableTailscaleFunnel: true,
      }),
    ).toBe(true);

    expect(config.gateway?.auth).toEqual({ mode: "token" });
    expect(config.gateway?.tailscale).toEqual({ mode: "off", resetOnExit: true });
  });

  it("leaves Tailscale alone when the recovery did not disable the funnel", () => {
    const config: ConfigDocument = {
      gateway: { auth: { mode: "token" }, tailscale: { mode: "funnel" } },
    };
    applyGatewayAuthPersistIntent(config, TOKEN_INTENT);
    expect(config.gateway?.tailscale).toEqual({ mode: "funnel" });
  });

  it("reports no change when the config already carries the intent", () => {
    const config: ConfigDocument = {
      gateway: { auth: { mode: "token", token: "aaaabbbbccccdddd" } },
    };
    expect(applyGatewayAuthPersistIntent(config, TOKEN_INTENT)).toBe(false);

    // The control: the same predicate on the same config says true the moment
    // there is something to do, so the false above is a reading and not a
    // function that answers false for everything.
    expect(applyGatewayAuthPersistIntent(config, { ...TOKEN_INTENT, token: "eeeeffff00001111" })).toBe(true);
  });
});

describe("retryGatewayAuthPersist", () => {
  function fastDeps(overrides: Partial<GatewayAuthPersistRetryDeps> = {}): {
    deps: Partial<GatewayAuthPersistRetryDeps>;
    slept: number[];
    warnings: string[];
  } {
    const slept: number[] = [];
    const warnings: string[] = [];
    return {
      slept,
      warnings,
      deps: {
        sleep: async (ms: number) => {
          slept.push(ms);
        },
        warn: (message: string) => {
          warnings.push(message);
        },
        delaysMs: [10, 20, 30],
        ...overrides,
      },
    };
  }

  it("waits before its first attempt so the write lands off the boot path", async () => {
    const { deps, slept } = fastDeps();
    const mutate = vi.fn(async () => "persisted");

    const outcome = await retryGatewayAuthPersist(TOKEN_INTENT, {
      ...deps,
      mutate: mutate as unknown as typeof mutateConfigFile,
    });

    expect(outcome).toBe("persisted");
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(slept).toEqual([10]);
  });

  it("re-reads and writes again after a conflict, and stops once it lands", async () => {
    const { deps, slept, warnings } = fastDeps();
    const mutate = vi
      .fn()
      .mockRejectedValueOnce(conflict())
      .mockRejectedValueOnce(conflict())
      .mockResolvedValueOnce("persisted");

    const outcome = await retryGatewayAuthPersist(TOKEN_INTENT, {
      ...deps,
      mutate: mutate as unknown as typeof mutateConfigFile,
    });

    expect(outcome).toBe("persisted");
    expect(mutate).toHaveBeenCalledTimes(3);
    expect(slept).toEqual([10, 20, 30]);
    expect(warnings).toEqual([]);
  });

  it("gives up after its last rung and names what is not in the config", async () => {
    const { deps, slept, warnings } = fastDeps();
    const mutate = vi.fn().mockRejectedValue(conflict());

    const outcome = await retryGatewayAuthPersist(TOKEN_INTENT, {
      ...deps,
      mutate: mutate as unknown as typeof mutateConfigFile,
    });

    expect(outcome).toBe("failed");
    expect(mutate).toHaveBeenCalledTimes(3);
    expect(slept).toEqual([10, 20, 30]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("gateway-auth startup persist was not saved after 3 attempts");
    expect(warnings[0]).toContain("Config changed during write acquisition");
  });

  it("reports a config that already carries the token without writing again", async () => {
    const { deps } = fastDeps();
    const mutate = vi.fn(async () => SKIP_WRITE);

    const outcome = await retryGatewayAuthPersist(TOKEN_INTENT, {
      ...deps,
      mutate: mutate as unknown as typeof mutateConfigFile,
    });

    expect(outcome).toBe("already-current");
  });

  it("runs as one of the gateway's boot jobs when handed its owner, so close ends a wait and nothing is written", async () => {
    const silent = { info: () => {}, warn: () => {}, error: () => {} };
    const bootJobs = createBootJobs({ log: createTaggedLogger(silent, "boot-jobs") });
    const mutate = vi.fn(async () => "persisted");

    // The real wait before the first attempt, a minute long: close ends it.
    scheduleGatewayAuthPersistRetry(
      TOKEN_INTENT,
      { mutate: mutate as unknown as typeof mutateConfigFile, delaysMs: [60_000] },
      bootJobs,
    );

    await expect(bootJobs.stop({ timeoutMs: 5_000 })).resolves.toEqual({ timedOut: false, running: [] });
    expect(mutate).not.toHaveBeenCalled();
  });

  it("swallows every retry failure when scheduled fire-and-forget", async () => {
    const { deps, warnings } = fastDeps();
    scheduleGatewayAuthPersistRetry(TOKEN_INTENT, {
      ...deps,
      mutate: (async () => {
        throw new Error("synthetic write failure");
      }) as unknown as typeof mutateConfigFile,
    });

    await expect(whenGatewayAuthPersistRetryIdleForTests()).resolves.toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("synthetic write failure");
    resetGatewayAuthPersistRetryForTests();
  });
});

describe("retryGatewayAuthPersist through the real config transaction", () => {
  let dir: string;
  const savedEnv: Record<string, string | undefined> = {};

  function configPath(): string {
    return path.join(dir, "1p.json");
  }

  function readConfig(): ConfigDocument {
    return JSON.parse(fs.readFileSync(configPath(), "utf-8")) as ConfigDocument;
  }

  function resetConfigRuntime(): void {
    setRuntimeConfigSnapshotRefreshHandler(null);
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    clearConfigSnapshotCache();
  }

  beforeEach(() => {
    resetConfigRuntime();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "startup-auth-persist-"));
    for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) {
      savedEnv[key] = process.env[key];
    }
    process.env.PLAYER_ONE_STATE_DIR = dir;
    delete process.env.PLAYER_ONE_CONFIG_PATH;
    fs.writeFileSync(configPath(), `${JSON.stringify({ gateway: { port: 18789 } }, null, 2)}\n`, "utf-8");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetGatewayAuthPersistRetryForTests();
    await resetFileLockStateForTest();
    resetConfigRuntime();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("lands the token in the real config file, keeping what a concurrent writer put there", async () => {
    // The writer that won the race during boot.
    await mutateConfigFile((config) => {
      config.commands = { ownerDisplay: "hash" };
      return "written";
    });

    const outcome = await retryGatewayAuthPersist(TOKEN_INTENT, {
      sleep: async () => {},
      delaysMs: [0],
    });

    expect(outcome).toBe("persisted");
    const persisted = readConfig();
    expect(persisted.gateway?.auth).toEqual({ mode: "token", token: "aaaabbbbccccdddd" });
    expect(persisted.gateway?.port).toBe(18789);
    expect(persisted.commands).toEqual({ ownerDisplay: "hash" });
  });

  /**
   * The boot's own pairing, as `server.impl.ts` ships it: a for-write read
   * taken after every earlier boot writer (`startupAuthConfigRead`), handed to
   * `ensureGatewayStartupAuth` as the CAS baseline. Anything that writes
   * between the two invalidates it. Before #698 the resulting
   * `ConfigWriteConflictError` travelled out of `prepareGatewayStartupConfig`
   * (server.impl.ts:360) and `startOwnedGatewayServer` (:801) -- neither
   * catches -- and the gateway did not start.
   */
  it("boots on the generated token when a writer takes the config mid-persist, and saves it after", async () => {
    const startupAuthRead = await readConfigFileSnapshotForWrite({ writerLabel: "gateway-startup-auth" });

    // The writer that lands between the boot read and the boot write.
    await mutateConfigFile((config) => {
      config.commands = { ownerDisplay: "hash" };
      return "written";
    });

    setGatewayAuthPersistRetryDepsForTests({ sleep: async () => {}, delaysMs: [0] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await ensureGatewayStartupAuth({
      cfg: startupAuthRead.snapshot.config,
      env: {} as NodeJS.ProcessEnv,
      writeOptions: startupAuthRead.writeOptions,
      persist: true,
    });

    // The boot survives, holding a live token.
    expect(result.generatedToken).toMatch(/^[0-9a-f]{48}$/);
    expect(result.auth.mode).toBe("token");
    expect(result.auth.token).toBe(result.generatedToken);
    expect(result.persistedGeneratedToken).toBe(false);
    expect(result.deferredAuthPersist).toBe(true);
    const recovery = warn.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith("[gateway] gateway-auth startup persist failed"));
    expect(recovery).toHaveLength(1);
    expect(recovery[0]).toContain("Config changed");

    // And the persist lands once the other writer is idle, on the config as it
    // now stands rather than on the document the boot could not write.
    await whenGatewayAuthPersistRetryIdleForTests();
    const persisted = readConfig();
    expect(persisted.gateway?.auth).toEqual({ mode: "token", token: result.generatedToken });
    expect(persisted.commands).toEqual({ ownerDisplay: "hash" });
    expect(persisted.gateway?.port).toBe(18789);
  });

  it("persists on the first write and schedules nothing when no writer intervenes", async () => {
    // The control for the case above: same pairing, no concurrent writer, so
    // the boot path is exactly what it always was.
    const startupAuthRead = await readConfigFileSnapshotForWrite({ writerLabel: "gateway-startup-auth" });
    setGatewayAuthPersistRetryDepsForTests({ sleep: async () => {}, delaysMs: [0] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await ensureGatewayStartupAuth({
      cfg: startupAuthRead.snapshot.config,
      env: {} as NodeJS.ProcessEnv,
      writeOptions: startupAuthRead.writeOptions,
      persist: true,
    });

    expect(result.persistedGeneratedToken).toBe(true);
    expect(result.deferredAuthPersist).toBe(false);
    expect(readConfig().gateway?.auth?.token).toBe(result.generatedToken);
    expect(warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("startup persist"))).toEqual(
      [],
    );
  });

  it("writes nothing when the config already carries the token", async () => {
    await retryGatewayAuthPersist(TOKEN_INTENT, { sleep: async () => {}, delaysMs: [0] });
    const afterFirst = fs.readFileSync(configPath(), "utf-8");

    const outcome = await retryGatewayAuthPersist(TOKEN_INTENT, { sleep: async () => {}, delaysMs: [0] });

    expect(outcome).toBe("already-current");
    expect(fs.readFileSync(configPath(), "utf-8")).toBe(afterFirst);

    // The control for that byte comparison: this fixture is writable, so the
    // unchanged bytes above are the skip and not an unwritable file.
    const changed = await retryGatewayAuthPersist(
      { ...TOKEN_INTENT, token: "eeeeffff00001111" },
      { sleep: async () => {}, delaysMs: [0] },
    );
    expect(changed).toBe("persisted");
    expect(fs.readFileSync(configPath(), "utf-8")).not.toBe(afterFirst);
    expect(readConfig().gateway?.auth?.token).toBe("eeeeffff00001111");
  });
});
