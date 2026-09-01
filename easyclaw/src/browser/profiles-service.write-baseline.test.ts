// The browser profiles service must be able to write on a booted gateway (#664).
//
// Third member of the class, and the reason it is here at all: the #664 census
// found it structurally identical to `agents.create` -- a candidate spread out
// of `loadConfig()`, handed to `writeConfigFile` with no baseline -- but nobody
// had measured it. `profiles-service.test.ts` cannot see the defect because it
// replaces `writeConfigFile` with a spy, so the writer's compare-and-swap never
// runs.
//
// The browser control server runs INSIDE the gateway process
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
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserRouteContext, BrowserServerState } from "./server-context.js";

/**
 * Fires immediately after the service reads its write baseline. Used only by
 * the genuine-conflict case, which needs the baseline to go stale AFTER it is
 * taken; a hook on `loadConfig` would clobber the file first and the write
 * would then succeed against the clobbered state.
 */
const baselineReadHook = vi.hoisted(() => ({
  afterRead: undefined as (() => void) | undefined,
  calls: 0,
  writeOptions: [] as Array<Record<string, unknown> | undefined>,
}));

// Wrapped rather than replaced: the real config I/O runs against a real file
// and these two spies only record what passed through. This is the whole
// difference from `profiles-service.test.ts`, which stubs the write out.
vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    readConfigFileSnapshotForWrite: async (
      ...args: Parameters<typeof actual.readConfigFileSnapshotForWrite>
    ) => {
      const result = await actual.readConfigFileSnapshotForWrite(...args);
      baselineReadHook.calls += 1;
      baselineReadHook.afterRead?.();
      return result;
    },
    writeConfigFile: async (...args: Parameters<typeof actual.writeConfigFile>) => {
      baselineReadHook.writeOptions.push(args[1] as Record<string, unknown> | undefined);
      return await actual.writeConfigFile(...args);
    },
  };
});

// What happens to the user's Chrome directory after the config transaction is
// `profiles-service.test.ts`'s subject; this file is about whether the
// transaction can commit at all.
vi.mock("./trash.js", () => ({ movePathToTrash: vi.fn(async (target: string) => target) }));
vi.mock("./chrome.js", () => ({
  resolveOpenClawUserDataDir: vi.fn(() => "/tmp/openclaw-write-baseline/openclaw/user-data"),
}));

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

function readProfiles(configPath: string): Record<string, Record<string, unknown>> {
  const doc = JSON.parse(fsSync.readFileSync(configPath, "utf-8")) as {
    browser?: { profiles?: Record<string, Record<string, unknown>> };
  };
  return doc.browser?.profiles ?? {};
}

beforeEach(() => {
  baselineReadHook.afterRead = undefined;
  baselineReadHook.calls = 0;
  baselineReadHook.writeOptions = [];
  setRuntimeConfigSnapshotRefreshHandler(null);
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

  it("still refuses when the baseline is genuinely overtaken", async () => {
    // The compare-and-swap must survive the fix. A caller that really is
    // overtaken still loses, and the route still turns that into a failure --
    // what changes is only that a caller who was NOT overtaken stops losing.
    await withBootedGateway(
      async ({ configPath }) => {
        const { service } = createService({ profiles: {} });
        baselineReadHook.afterRead = () => {
          fsSync.writeFileSync(
            configPath,
            `${JSON.stringify({ logging: { level: "debug-overtaken" } }, null, 2)}\n`,
            "utf-8",
          );
        };

        await expect(service.createProfile({ name: "work" })).rejects.toMatchObject({
          code: "CONFIG_WRITE_CONFLICT",
        });

        // The control on the control: the hook has to have fired, so a build
        // that reads no baseline cannot pass this by refusing for the original
        // reason. And the positive control for "nothing was written" is the
        // first case, which writes the same key on the same fixture.
        expect(baselineReadHook.calls).toBeGreaterThanOrEqual(1);
        expect(readProfiles(configPath).work).toBeUndefined();
      },
      { rootDocument: { browser: { profiles: {} } } },
    );
  });
});
