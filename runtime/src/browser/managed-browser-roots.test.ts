/**
 * The default browser profile's idle Chromium on a k8s tenant.
 *
 * On a pod the state dir (`PLAYER_ONE_STATE_DIR=/data/state`) and the config
 * home (`/home/node/.1p`) are different directories. The default profile's data
 * is minted under the config home, every other managed profile's under the
 * state dir. The ownership checks used to join "browser" onto `CONFIG_DIR`
 * (the state dir on a pod), so the default profile's browser was never proved
 * ours there and the idle sweeper never released it. Bare metal, where the two
 * roots coincide, could not show it.
 *
 * Each case sets its layout's environment BEFORE importing the modules, the way
 * a pod's process starts, so an import-time root such as `CONFIG_DIR` resolves
 * to what it would on that host.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureEnv } from "../test-utils/env.js";
import type { ChromeMcpSweepOperations, NativeBrowserSweepOperations } from "./chrome-mcp-sweeper.js";
import type { NativeBrowserRuntimeInfo } from "./server-context.types.js";

const NOW_MS = 1_800_000_000_000;
const HOUR_MS = 60 * 60 * 1000;

type Layout = { home: string; stateDir: string | undefined };

let fixtureRoot = "";
let env: ReturnType<typeof captureEnv>;

beforeEach(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-browser-roots-"));
  env = captureEnv(["HOME", "USERPROFILE", "PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR"]);
});

afterEach(() => {
  env.restore();
  vi.resetModules();
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

/** A tenant pod: the state dir and the config home are two different mounts. */
function k8sLayout(): Layout {
  return {
    home: path.join(fixtureRoot, "home", "node"),
    stateDir: path.join(fixtureRoot, "data", "state"),
  };
}

/** mai and host.example.com: no state-dir override, so both roots are `~/.1p`. */
function bareMetalLayout(): Layout {
  return { home: path.join(fixtureRoot, "home", "operator"), stateDir: undefined };
}

async function loadUnder(layout: Layout) {
  process.env.HOME = layout.home;
  process.env.USERPROFILE = layout.home;
  delete process.env.PLAYER_ONE_HOME;
  if (layout.stateDir) {
    process.env.PLAYER_ONE_STATE_DIR = layout.stateDir;
  } else {
    delete process.env.PLAYER_ONE_STATE_DIR;
  }
  vi.resetModules();
  const [sweeper, config, chrome] = await Promise.all([
    import("./chrome-mcp-sweeper.js"),
    import("./config.js"),
    import("./chrome.js"),
  ]);
  return { sweeper, config, chrome };
}

function idleRuntime(profile: string, userDataDir: string, pid: number): NativeBrowserRuntimeInfo {
  const idleMs = 2 * HOUR_MS;
  return {
    profile,
    userDataDir,
    pid,
    startedAtMs: NOW_MS - 3 * HOUR_MS,
    lastUsedAtMs: NOW_MS - idleMs,
    ageMs: 3 * HOUR_MS,
    idleMs,
    activeCalls: 0,
    connectionCount: 0,
    visualBackend: false,
  };
}

function quietOperations(): ChromeMcpSweepOperations {
  return {
    closeSession: vi.fn(),
    getGovernorStatus: vi.fn(() => ({ enabled: true, mode: "enforce", posture: "normal", stale: false })),
    listFootprint: vi.fn(() => ({ pids: [], userDataDirs: [] })),
    listSessions: vi.fn(() => []),
    reapOrphans: vi.fn(async () => ({ reaped: [], declined: [], remaining: [] })),
    recordEvent: vi.fn(),
  } as unknown as ChromeMcpSweepOperations;
}

/**
 * Sweep three idle browsers, one hour past the failsafe: the default profile's,
 * a named profile's, and one outside every managed root. Returns the profiles
 * the sweeper stopped.
 */
async function sweepIdleBrowsers(layout: Layout) {
  const { sweeper, config, chrome } = await loadUnder(layout);
  const resolved = config.resolveBrowserConfig({ idleFailsafe: { idleHours: 1 } });
  const defaultProfile = config.resolveProfile(resolved, resolved.defaultProfile);
  if (!defaultProfile) {
    throw new Error("the default browser profile did not resolve");
  }
  const defaultDir = chrome.resolvePlayerOneUserDataDir(defaultProfile.name, defaultProfile.userDataDir);
  const namedDir = chrome.resolvePlayerOneUserDataDir("work");
  const foreignDir = path.join(layout.home, "personal-chrome", "user-data");

  const stopRuntime = vi.fn<NativeBrowserSweepOperations["stopRuntime"]>(async () => ({ stopped: true }));
  const result = await sweeper.runChromeMcpSweep(
    {
      resolved,
      onWarn: () => {},
      nowMs: NOW_MS,
      nativeRuntimes: {
        listRuntimes: () => [
          idleRuntime(defaultProfile.name, defaultDir, 4242),
          idleRuntime("work", namedDir, 4343),
          idleRuntime("personal", foreignDir, 4444),
        ],
        stopRuntime,
      },
    },
    quietOperations(),
  );
  return {
    defaultProfileName: defaultProfile.name,
    defaultDir,
    namedDir,
    stopped: stopRuntime.mock.calls.map(([profile]) => profile).toSorted(),
    released: result.releases.map((release) => release.profile).toSorted(),
  };
}

describe("managed browser roots", () => {
  it("releases the default profile's idle browser on a k8s pod, where the state dir and config home differ", async () => {
    const layout = k8sLayout();
    const sweep = await sweepIdleBrowsers(layout);

    // The fixture is the k8s split: the default profile's data is under the
    // config home and the named profile's under the state dir.
    expect(sweep.defaultDir).toBe(path.join(layout.home, ".1p", "browser", sweep.defaultProfileName, "user-data"));
    expect(sweep.namedDir).toBe(path.join(layout.stateDir ?? "", "browser", "work", "user-data"));

    expect(sweep.stopped).toEqual([sweep.defaultProfileName, "work"].toSorted());
    expect(sweep.released).toEqual([sweep.defaultProfileName, "work"].toSorted());
  });

  it("keeps releasing both on bare metal, where the two roots are one", async () => {
    const layout = bareMetalLayout();
    const sweep = await sweepIdleBrowsers(layout);

    expect(path.dirname(path.dirname(sweep.defaultDir))).toBe(path.dirname(path.dirname(sweep.namedDir)));
    expect(sweep.stopped).toEqual([sweep.defaultProfileName, "work"].toSorted());
  });

  it("names both roots on k8s and one on bare metal", async () => {
    const k8s = k8sLayout();
    await loadUnder(k8s);
    const k8sCanon = await import("../canon/paths.js");
    expect(k8sCanon.resolvePlayerOneManagedBrowserRoots()).toEqual([
      path.join(k8s.home, ".1p", "browser"),
      path.join(k8s.stateDir ?? "", "browser"),
    ]);

    const bareMetal = bareMetalLayout();
    await loadUnder(bareMetal);
    const bareMetalCanon = await import("../canon/paths.js");
    expect(bareMetalCanon.resolvePlayerOneManagedBrowserRoots()).toEqual([path.join(bareMetal.home, ".1p", "browser")]);
  });

  it("proves the default profile's Chromium ours for the orphan reaper and the verified close on k8s", async () => {
    const layout = k8sLayout();
    const { chrome, config } = await loadUnder(layout);
    const canon = await import("../canon/paths.js");
    const orphans = await import("./chrome-mcp-orphans.js");
    const resolved = config.resolveBrowserConfig({});
    const defaultProfile = config.resolveProfile(resolved, resolved.defaultProfile);
    const defaultDir = chrome.resolvePlayerOneUserDataDir(defaultProfile?.name, defaultProfile?.userDataDir);

    const { reap } = orphans.selectOwnedBrowserProcesses({
      processes: [
        { pid: 501, parentPid: 1, cmdline: ["/usr/bin/chromium", `--user-data-dir=${defaultDir}`] },
        { pid: 502, parentPid: 501, cmdline: ["/usr/bin/chromium", "--type=renderer"] },
        {
          pid: 601,
          parentPid: 1,
          cmdline: ["/usr/bin/chromium", `--user-data-dir=${path.join(layout.home, ".1p", "browser-scratch")}`],
        },
      ],
      managedRoots: canon.resolvePlayerOneManagedBrowserRoots(),
      selfPid: 1,
    });

    // The default profile's tree is owned; a sibling that merely starts with
    // the root's name is not.
    expect(reap.toSorted((left, right) => left - right)).toEqual([501, 502]);
  });

  it("leaves the browser root to the canon: no module joins it by hand", () => {
    // The defect was a seventh copy of `path.join(CONFIG_DIR, "browser")` that
    // stopped matching the one mint that moved. Every root now comes from
    // `canon/paths.ts`, so a hand-joined one anywhere else is the same bug.
    const srcRoot = path.resolve(import.meta.dirname, "..");
    const forbidden = [
      /(?:join|resolve)\s*\(\s*(?:CONFIG_DIR|resolveConfigDir\s*\([^)]*\)|resolve(?:PlayerOne)?StateDir\s*\([^)]*\)|resolve(?:PlayerOne)?ConfigHome\s*\([^)]*\))\s*,\s*["'`]browser["'`]/,
      /(?:playerOneConfigHomePath|playerOneStatePath)\s*\(\s*["'`]browser["'`]/,
    ];
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules") {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
          const text = fs.readFileSync(full, "utf8");
          if (forbidden.some((pattern) => pattern.test(text))) {
            offenders.push(path.relative(srcRoot, full));
          }
        }
      }
    };
    walk(srcRoot);

    expect(offenders.filter((file) => file !== path.join("canon", "paths.ts"))).toEqual([]);
  });
});
