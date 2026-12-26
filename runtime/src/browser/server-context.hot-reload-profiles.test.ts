import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserServerState } from "./server-context.types.js";

let cfgProfiles: Record<string, { cdpPort?: number; cdpUrl?: string; color?: string }> = {};

/** The gateway's in-memory config, when a test gives it one; it can be older than the file. */
let runtimeSnapshot: ReturnType<typeof buildConfig> | null = null;
let diskReads = 0;
let diskFails = false;

// Simulate module-level cache behavior
let cachedConfig: ReturnType<typeof buildConfig> | null = null;

function buildConfig() {
  return {
    browser: {
      enabled: true,
      color: "#FF4500",
      headless: true,
      defaultProfile: "player-one",
      profiles: { ...cfgProfiles },
    },
  };
}

vi.mock("../config/config.js", () => ({
  createConfigIO: () => ({
    loadConfig: () => {
      // Always return fresh config for createConfigIO to simulate fresh disk read
      diskReads += 1;
      if (diskFails) {
        throw new Error("the config file cannot be read");
      }
      return buildConfig();
    },
  }),
  getRuntimeConfigSnapshot: () => runtimeSnapshot,
  loadConfig: () => {
    // simulate stale loadConfig that doesn't see updates unless cache cleared
    if (!cachedConfig) {
      cachedConfig = buildConfig();
    }
    return cachedConfig;
  },
  writeConfigFile: vi.fn(async () => {}),
}));

describe("server-context hot-reload profiles", () => {
  let loadConfig: typeof import("../config/config.js").loadConfig;
  let resolveBrowserConfig: typeof import("./config.js").resolveBrowserConfig;
  let resolveProfile: typeof import("./config.js").resolveProfile;
  let refreshResolvedBrowserConfigFromDisk: typeof import("./resolved-config-refresh.js").refreshResolvedBrowserConfigFromDisk;
  let resolveBrowserProfileWithHotReload: typeof import("./resolved-config-refresh.js").resolveBrowserProfileWithHotReload;

  beforeEach(async () => {
    vi.resetModules();
    ({ loadConfig } = await import("../config/config.js"));
    ({ resolveBrowserConfig, resolveProfile } = await import("./config.js"));
    ({ refreshResolvedBrowserConfigFromDisk, resolveBrowserProfileWithHotReload } =
      await import("./resolved-config-refresh.js"));
    vi.clearAllMocks();
    cfgProfiles = {
      "player-one": { cdpPort: 18800, color: "#FF4500" },
    };
    cachedConfig = null; // Clear simulated cache
    runtimeSnapshot = null;
    diskReads = 0;
    diskFails = false;
  });

  describe("with a runtime snapshot older than the file", () => {
    /** A server that knows a profile just created, beside a snapshot from before it. */
    function stateAfterCreate(): BrowserServerState {
      runtimeSnapshot = buildConfig();
      cfgProfiles.work = { cdpPort: 18805, color: "#0066CC" };
      const cfg = buildConfig();
      const resolved = resolveBrowserConfig(cfg.browser as never, cfg as never);
      return { server: null, port: 18791, resolved, profiles: new Map() };
    }

    const lookUp = (state: BrowserServerState, name: string) =>
      resolveBrowserProfileWithHotReload({ current: state, refreshConfigFromDisk: true, name });

    it("finds a profile that was just created", () => {
      expect(lookUp(stateAfterCreate(), "work")?.cdpPort).toBe(18805);
    });

    it("does not mark the new profile's running browser for a relaunch", () => {
      const state = stateAfterCreate();
      const running = { pid: 123 } as never;
      state.profiles.set("work", {
        profile: resolveProfile(state.resolved, "work")!,
        running,
        lastTargetId: "tab-1",
        reconcile: null,
      });
      lookUp(state, "work");
      lookUp(state, "player-one");
      expect(state.profiles.get("work")).toMatchObject({ running, lastTargetId: "tab-1", reconcile: null });
    });

    it("finds a profile this server has not seen, from the file", () => {
      runtimeSnapshot = buildConfig();
      const resolved = resolveBrowserConfig(runtimeSnapshot.browser as never, runtimeSnapshot as never);
      cfgProfiles.work = { cdpPort: 18805, color: "#0066CC" };
      const state: BrowserServerState = { server: null, port: 18791, resolved, profiles: new Map() };
      expect(lookUp(state, "work")?.cdpPort).toBe(18805);
    });

    it("drops a profile the file no longer has, and then reads the file no more", () => {
      const state = stateAfterCreate();
      delete cfgProfiles.work;
      expect(lookUp(state, "player-one")).not.toBeNull();
      expect(state.resolved.profiles.work).toBeUndefined();
      const reads = diskReads;
      lookUp(state, "player-one");
      expect(diskReads).toBe(reads);
    });

    it("answers from the snapshot when the file cannot be read", () => {
      const state = stateAfterCreate();
      diskFails = true;
      expect(lookUp(state, "player-one")?.cdpPort).toBe(18800);
      expect(lookUp(state, "work")).toBeNull();
    });
  });

  it("forProfile hot-reloads newly added profiles from config", async () => {
    // Start with only Player One profile
    // 1. Prime the cache by calling loadConfig() first
    const cfg = loadConfig();
    const resolved = resolveBrowserConfig(cfg.browser, cfg);

    // Verify cache is primed (without desktop)
    expect(cfg.browser?.profiles?.desktop).toBeUndefined();
    const state = {
      server: null,
      port: 18791,
      resolved,
      profiles: new Map(),
    };

    // Initially, "desktop" profile should not exist
    expect(
      resolveBrowserProfileWithHotReload({
        current: state,
        refreshConfigFromDisk: true,
        name: "desktop",
      }),
    ).toBeNull();

    // 2. Simulate adding a new profile to config (like user editing 1p.json)
    cfgProfiles.desktop = { cdpUrl: "http://127.0.0.1:9222", color: "#0066CC" };

    // 3. Verify without clearConfigCache, loadConfig() still returns stale cached value
    const staleCfg = loadConfig();
    expect(staleCfg.browser?.profiles?.desktop).toBeUndefined(); // Cache is stale!

    // 4. Hot-reload should read fresh config for the lookup (createConfigIO().loadConfig()),
    // without flushing the global loadConfig cache.
    const profile = resolveBrowserProfileWithHotReload({
      current: state,
      refreshConfigFromDisk: true,
      name: "desktop",
    });
    expect(profile?.name).toBe("desktop");
    expect(profile?.cdpUrl).toBe("http://127.0.0.1:9222");

    // 5. Verify the new profile was merged into the cached state
    expect(state.resolved.profiles.desktop).toBeDefined();

    // 6. Verify GLOBAL cache was NOT cleared - subsequent simple loadConfig() still sees STALE value
    // This confirms the fix: we read fresh config for the specific profile lookup without flushing the global cache
    const stillStaleCfg = loadConfig();
    expect(stillStaleCfg.browser?.profiles?.desktop).toBeUndefined();
  });

  it("forProfile still throws for profiles that don't exist in fresh config", async () => {
    const cfg = loadConfig();
    const resolved = resolveBrowserConfig(cfg.browser, cfg);
    const state = {
      server: null,
      port: 18791,
      resolved,
      profiles: new Map(),
    };

    // Profile that doesn't exist anywhere should still throw
    expect(
      resolveBrowserProfileWithHotReload({
        current: state,
        refreshConfigFromDisk: true,
        name: "nonexistent",
      }),
    ).toBeNull();
  });

  it("forProfile refreshes existing profile config after loadConfig cache updates", async () => {
    const cfg = loadConfig();
    const resolved = resolveBrowserConfig(cfg.browser, cfg);
    const state = {
      server: null,
      port: 18791,
      resolved,
      profiles: new Map(),
    };

    cfgProfiles["player-one"] = { cdpPort: 19999, color: "#FF4500" };
    cachedConfig = null;

    const after = resolveBrowserProfileWithHotReload({
      current: state,
      refreshConfigFromDisk: true,
      name: "player-one",
    });
    expect(after?.cdpPort).toBe(19999);
    expect(state.resolved.profiles["player-one"]?.cdpPort).toBe(19999);
  });

  it("listProfiles refreshes config before enumerating profiles", async () => {
    const cfg = loadConfig();
    const resolved = resolveBrowserConfig(cfg.browser, cfg);
    const state = {
      server: null,
      port: 18791,
      resolved,
      profiles: new Map(),
    };

    cfgProfiles.desktop = { cdpPort: 19999, color: "#0066CC" };
    cachedConfig = null;

    refreshResolvedBrowserConfigFromDisk({
      current: state,
      refreshConfigFromDisk: true,
      mode: "cached",
    });
    expect(Object.keys(state.resolved.profiles)).toContain("desktop");
  });

  it("marks existing runtime state for reconcile when profile invariants change", async () => {
    const cfg = loadConfig();
    const resolved = resolveBrowserConfig(cfg.browser, cfg);
    const playerOneProfile = resolveProfile(resolved, "player-one");
    expect(playerOneProfile).toBeTruthy();
    const state: BrowserServerState = {
      server: null,
      port: 18791,
      resolved,
      profiles: new Map([
        [
          "player-one",
          {
            profile: playerOneProfile!,
            running: { pid: 123 } as never,
            lastTargetId: "tab-1",
            reconcile: null,
          },
        ],
      ]),
    };

    cfgProfiles["player-one"] = { cdpPort: 19999, color: "#FF4500" };
    cachedConfig = null;

    refreshResolvedBrowserConfigFromDisk({
      current: state,
      refreshConfigFromDisk: true,
      mode: "cached",
    });

    const runtime = state.profiles.get("player-one");
    expect(runtime).toBeTruthy();
    expect(runtime?.profile.cdpPort).toBe(19999);
    expect(runtime?.lastTargetId).toBeNull();
    expect(runtime?.reconcile?.reason).toContain("cdpPort");
  });

  describe("a browser config reload applied in place (#853)", () => {
    let reloadResolvedBrowserConfig: typeof import("./resolved-config-refresh.js").reloadResolvedBrowserConfig;

    beforeEach(async () => {
      ({ reloadResolvedBrowserConfig } = await import("./resolved-config-refresh.js"));
    });

    function stateWithRunningProfile(): BrowserServerState {
      cfgProfiles = {
        "player-one": { cdpPort: 18800, color: "#FF4500" },
        spare: { cdpPort: 18801, color: "#00AA00" },
      };
      const cfg = buildConfig();
      const resolved = resolveBrowserConfig(cfg.browser as never, cfg as never);
      return {
        server: null,
        port: 18791,
        resolved,
        profiles: new Map([
          [
            "player-one",
            {
              profile: resolveProfile(resolved, "player-one")!,
              running: { pid: 123 } as never,
              lastTargetId: "tab-1",
              reconcile: null,
            },
          ],
          [
            "spare",
            { profile: resolveProfile(resolved, "spare")!, running: null, lastTargetId: null, reconcile: null },
          ],
        ]),
      };
    }

    function reloadWith(state: BrowserServerState, browser: Record<string, unknown>) {
      const cfg = buildConfig();
      const next = { ...cfg, browser: { ...cfg.browser, ...browser } };
      reloadResolvedBrowserConfig(state, resolveBrowserConfig(next.browser as never, next as never));
    }

    it("keeps a running browser whose own launch settings did not change", () => {
      const state = stateWithRunningProfile();
      expect(state.resolved.evaluateEnabled).toBe(true);

      reloadWith(state, { evaluateEnabled: false, color: "#123456", idleFailsafe: { idleHours: 2 } });

      const runtime = state.profiles.get("player-one");
      expect(runtime?.running).toEqual({ pid: 123 });
      expect(runtime?.reconcile).toBeNull();
      expect(runtime?.lastTargetId).toBe("tab-1");
      // A reload is the one place the evaluate gate may change.
      expect(state.resolved.evaluateEnabled).toBe(false);
      expect(state.resolved.idleFailsafe.idleMs).toBe(2 * 60 * 60 * 1000);
    });

    it("marks a running browser for relaunch when a launch setting changed, and only a running one", () => {
      const state = stateWithRunningProfile();

      reloadWith(state, { headless: false, extraArgs: ["--lang=de"] });

      expect(state.profiles.get("player-one")?.running).toEqual({ pid: 123 });
      expect(state.profiles.get("player-one")?.reconcile?.reason).toBe(
        "profile invariants changed: headless, extraArgs",
      );
      expect(state.profiles.get("spare")?.reconcile).toBeNull();
    });
  });
});
