// The browser profiles service must be able to write on a booted runtime (#664).
//
// Third member of the class, and the reason it is here at all: the #664 census
// found it structurally identical to `agents.create` -- a candidate spread out
// of `loadConfig()`, handed to `writeConfigFile` with no baseline -- but nobody
// had measured it. `profiles-service.test.ts` cannot see the defect because it
// replaces `writeConfigFile` with a spy, so the writer's compare-and-swap never
// runs.
//
// The browser control server runs INSIDE the runtime process
// (`startBrowserControlServerIfEnabled`), so `loadConfig()` there is the
// provenance-free runtime snapshot exactly as it is in a server-method handler.
// Both routes reaching this service -- `POST /profiles/create` and
// `DELETE /profiles/:name` -- are therefore in the class.
//
// Unlike `skills.update` this file does NOT change the refusal surface: a
// genuine conflict still throws, which the route turns into a 500. The last
// case pins that, so the fix cannot be mistaken for switching the
// compare-and-swap off.
import fsSync from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserRouteContext, BrowserServerState } from "./server-context.js";

/**
 * Fires immediately after a write baseline is read. The service writes through
 * `mutateConfigFile`, which reads under the config lock, then reads the
 * baseline, then writes: an edit made here comes from outside the lock, the
 * only kind that can still overtake the write.
 */
const baselineReadHook = vi.hoisted(() => ({
  afterRead: undefined as (() => void) | undefined,
  calls: 0,
  writeOptions: [] as Array<Record<string, unknown> | undefined>,
}));

// What happens to the user's Chrome directory after the config transaction is
// `profiles-service.test.ts`'s subject; this file is about whether the
// transaction can commit at all.
vi.mock("./trash.js", () => ({ movePathToTrash: vi.fn(async (target: string) => target) }));
vi.mock("./chrome.js", () => ({
  resolvePlayerOneUserDataDir: vi.fn(() => "/tmp/player-one-write-baseline/player-one/user-data"),
}));

import * as io from "../config/io.js";
import { setRuntimeConfigSnapshotRefreshHandler } from "../config/io.js";
import { withBootedGateway } from "../test-utils/booted-gateway-config.js";
import { resolveBrowserConfig } from "./config.js";
import { createBrowserProfilesService } from "./profiles-service.js";

const EXISTING_PROFILE = { cdpPort: 18801, driver: "existing-session", color: "#4f46e5" } as const;

function createService(browserConfig: Record<string, unknown>) {
  const state: BrowserServerState = {
    server: null as unknown as BrowserServerState["server"],
    port: 0,
    resolved: resolveBrowserConfig(browserConfig),
    profiles: new Map(),
  };
  const ctx = {
    state: () => state,
    listProfiles: vi.fn(async () => []),
    forProfile: vi.fn(() => ({ stopRunningBrowser: vi.fn(async () => ({ stopped: true })) })),
  } as unknown as BrowserRouteContext;
  return { service: createBrowserProfilesService(ctx), state };
}

function readConfigDocument(configPath: string): {
  browser?: { profiles?: Record<string, Record<string, unknown>> };
  logging?: { level?: string };
} {
  return JSON.parse(fsSync.readFileSync(configPath, "utf-8")) as ReturnType<typeof readConfigDocument>;
}

function readProfiles(configPath: string): Record<string, Record<string, unknown>> {
  return readConfigDocument(configPath).browser?.profiles ?? {};
}

beforeEach(() => {
  baselineReadHook.afterRead = undefined;
  baselineReadHook.calls = 0;
  baselineReadHook.writeOptions = [];
  setRuntimeConfigSnapshotRefreshHandler(null);
  const realRead = io.readConfigFileSnapshotForWrite;
  const realWrite = io.writeConfigFile;
  vi.spyOn(io, "readConfigFileSnapshotForWrite").mockImplementation(async (...args) => {
    const result = await realRead(...args);
    baselineReadHook.calls += 1;
    baselineReadHook.afterRead?.();
    return result;
  });
  vi.spyOn(io, "writeConfigFile").mockImplementation(async (...args) => {
    baselineReadHook.writeOptions.push(args[1] as Record<string, unknown> | undefined);
    return await realWrite(...args);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("browser profiles on a booted gateway", () => {
  it("createProfile persists the profile instead of throwing a config-write conflict", async () => {
    await withBootedGateway(
      async ({ configPath }) => {
        const { service, state } = createService({ profiles: {} });

        // Named as a resolution rather than as a property assertion: at the
        // broken head this REJECTS with `ConfigWriteConflictError: Config write
        // candidate has no source baseline`, and the failure should read as the
        // defect.
        const result = await service.createProfile({ name: "work" });

        expect(result).toMatchObject({ ok: true, profile: "work" });
        expect(readProfiles(configPath).work).toBeDefined();
        expect(state.resolved.profiles.work).toBeDefined();
      },
      { rootDocument: { browser: { profiles: {} } } },
    );
  });

  it("deleteProfile removes the profile instead of throwing a config-write conflict", async () => {
    await withBootedGateway(
      async ({ configPath }) => {
        const { service } = createService({ profiles: { work: { ...EXISTING_PROFILE } } });

        const result = await service.deleteProfile("work");

        expect(result).toMatchObject({ ok: true, profile: "work" });
        expect(readProfiles(configPath).work).toBeUndefined();
      },
      { rootDocument: { browser: { profiles: { work: { ...EXISTING_PROFILE } } } } },
    );
  });

  it("names both writers in the write options so the audit line can attribute them", async () => {
    // The `Config overwrite:` journal line carries `writer=`. Every write path
    // outside `agents.*` read `writer=unlabelled`, so an unexpected config
    // change could only be attributed by log adjacency.
    await withBootedGateway(
      async () => {
        const { service } = createService({ profiles: { work: { ...EXISTING_PROFILE } } });

        await service.createProfile({ name: "second" });
        expect(baselineReadHook.writeOptions.at(-1)).toMatchObject({
          writerLabel: "browser/profiles.create",
        });
        expect(baselineReadHook.writeOptions.at(-1)?.expectedConfigSource).toBeTruthy();

        await service.deleteProfile("work");
        expect(baselineReadHook.writeOptions.at(-1)).toMatchObject({
          writerLabel: "browser/profiles.delete",
        });
        expect(baselineReadHook.writeOptions.at(-1)?.expectedConfigSource).toBeTruthy();
      },
      { rootDocument: { browser: { profiles: { work: { ...EXISTING_PROFILE } } } } },
    );
  });

  it("keeps an overtaking writer's change to another key, and makes its own", async () => {
    await withBootedGateway(
      async ({ configPath }) => {
        const { service } = createService({ profiles: {} });
        baselineReadHook.afterRead = () => {
          baselineReadHook.afterRead = undefined;
          fsSync.writeFileSync(
            configPath,
            `${JSON.stringify({ browser: { profiles: {} }, logging: { level: "debug" } }, null, 2)}\n`,
            "utf-8",
          );
        };

        const result = await service.createProfile({ name: "work" });

        expect(result).toMatchObject({ ok: true, profile: "work" });
        expect(baselineReadHook.calls).toBeGreaterThanOrEqual(2);
        expect(readConfigDocument(configPath).logging?.level).toBe("debug");
        expect(readProfiles(configPath).work).toBeDefined();
      },
      { rootDocument: { browser: { profiles: {} } } },
    );
  });

  it("still refuses when the overtaking writer changed the same profile", async () => {
    await withBootedGateway(
      async ({ configPath }) => {
        const { service } = createService({ profiles: {} });
        const theirs = {
          browser: { profiles: { work: { cdpPort: 18899, color: "#112233" } } },
          logging: { level: "info" },
        };
        baselineReadHook.afterRead = () => {
          baselineReadHook.afterRead = undefined;
          fsSync.writeFileSync(configPath, `${JSON.stringify(theirs, null, 2)}\n`, "utf-8");
        };

        await expect(service.createProfile({ name: "work" })).rejects.toMatchObject({
          code: "CONFIG_WRITE_CONFLICT",
        });

        expect(baselineReadHook.calls).toBeGreaterThanOrEqual(1);
        expect(readProfiles(configPath).work).toEqual({ cdpPort: 18899, color: "#112233" });
      },
      { rootDocument: { browser: { profiles: {} } } },
    );
  });
});
