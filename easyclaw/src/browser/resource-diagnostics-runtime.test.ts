import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR } from "../utils.js";
import {
  __testing as agentActivityTesting,
  markBrowserAgentConnectionAttached,
  withAgentBrowserExecution,
  withBrowserAgentCall,
} from "./agent-activity.js";
import {
  __testing as runtimeTesting,
  mergeBrowserRuntimeProfileStatuses,
  readBrowserResourceDiagnosticsWithRuntime,
} from "./resource-diagnostics-runtime.js";
import { __testing as browserResourceTesting } from "./resource-diagnostics.js";
import type { BrowserResourceDiagnostics } from "./resource-diagnostics.js";
import type { ProfileStatus } from "./server-context.js";

function profileStatus(overrides: Partial<ProfileStatus> = {}): ProfileStatus {
  return {
    name: "easy",
    transport: "cdp",
    cdpPort: 18800,
    cdpUrl: "http://127.0.0.1:18800",
    color: "#ff4500",
    driver: "openclaw",
    running: true,
    tabCount: 3,
    isDefault: true,
    isRemote: false,
    ...overrides,
  };
}

function diagnostics(
  profiles: BrowserResourceDiagnostics["payload"]["profiles"] = [],
): BrowserResourceDiagnostics {
  return {
    processNotes: new Map(),
    hasInactiveOwnedSession: false,
    payload: {
      sessions: [],
      recentReleases: [],
      processes: { available: true, count: 0, privateBytes: 0, measuredCount: 0 },
      profiles,
    },
  };
}

afterEach(() => {
  agentActivityTesting.reset();
  runtimeTesting.setProfileStatusReaderForTest(null);
  browserResourceTesting.setDepsForTest(null);
});

describe("browser resource runtime profile enrichment", () => {
  it("merges aliases by physical CDP endpoint without adding duplicate profile rows", () => {
    const base = diagnostics([
      {
        profile: "easy",
        transport: "cdp",
        processCount: 12,
        state: "starting",
        connectionCount: 1,
        activeCalls: 1,
        idleMs: 4_000,
        tabCount: null,
      },
      {
        profile: "openclaw",
        transport: "chrome-mcp",
        processCount: 12,
        state: "running",
        connectionCount: 2,
        activeCalls: 3,
        idleMs: 2_000,
        tabCount: null,
      },
    ]);

    const merged = mergeBrowserRuntimeProfileStatuses(base, [
      profileStatus({ name: "openclaw", isDefault: false, tabCount: 99 }),
      profileStatus({ name: "easy", tabCount: 3 }),
      profileStatus({ name: "remote", cdpPort: 18801, isRemote: true, tabCount: 5 }),
      profileStatus({
        name: "external",
        transport: "chrome-mcp",
        cdpPort: null,
        cdpUrl: null,
        driver: "existing-session",
        isDefault: false,
        tabCount: null,
      }),
    ]);

    expect(merged.payload.profiles).toEqual([
      expect.objectContaining({
        profile: "easy",
        transport: "cdp",
        processCount: 12,
        state: "running",
        connectionCount: 3,
        activeCalls: 4,
        idleMs: 2_000,
        tabCount: 3,
      }),
    ]);
    expect(merged.payload.processes).toEqual(base.payload.processes);
  });

  it("renames a legacy-only profile row to the configured default without losing evidence", () => {
    const base = diagnostics([
      {
        profile: "openclaw",
        transport: "chrome-mcp",
        processCount: 12,
        state: "starting",
        connectionCount: 2,
        activeCalls: 1,
        idleMs: 2_000,
        tabCount: null,
      },
    ]);

    const merged = mergeBrowserRuntimeProfileStatuses(base, [
      profileStatus({ name: "openclaw", isDefault: false, tabCount: 99 }),
      profileStatus({ name: "easy", tabCount: 3 }),
    ]);

    expect(merged.payload.profiles).toEqual([
      {
        profile: "easy",
        transport: "cdp",
        processCount: 12,
        state: "running",
        connectionCount: 2,
        activeCalls: 1,
        idleMs: 2_000,
        tabCount: 3,
      },
    ]);
    expect(merged.payload.processes).toEqual(base.payload.processes);
  });

  it("applies canonical activity once after renaming a legacy-only row", async () => {
    await withAgentBrowserExecution("agent:main:session", async () => {
      await withBrowserAgentCall("easy", "http://127.0.0.1:18800", async () => {
        markBrowserAgentConnectionAttached("easy", "http://127.0.0.1:18800");
      });
    });
    const base = diagnostics([
      {
        profile: "openclaw",
        transport: "cdp",
        processCount: 12,
        state: "running",
        connectionCount: 0,
        activeCalls: 0,
        idleMs: null,
        tabCount: null,
      },
    ]);

    const merged = mergeBrowserRuntimeProfileStatuses(base, [
      profileStatus({ name: "openclaw", isDefault: false }),
      profileStatus({ name: "easy" }),
    ]);

    expect(merged.payload.profiles).toEqual([
      expect.objectContaining({ profile: "easy", connectionCount: 1, activeCalls: 0 }),
    ]);
  });

  it("reports a known running local profile while marking unmeasured totals unknown", () => {
    const merged = mergeBrowserRuntimeProfileStatuses(diagnostics(), [
      profileStatus({ tabCount: null }),
      profileStatus({ name: "stopped", cdpPort: 18802, running: false, tabCount: null }),
    ]);

    expect(merged.payload.profiles).toEqual([
      {
        profile: "easy",
        transport: "cdp",
        processCount: null,
        state: "running",
        connectionCount: 0,
        activeCalls: 0,
        idleMs: null,
        tabCount: null,
      },
    ]);
    expect(merged.payload.processes).toEqual({
      available: true,
      count: null,
      privateBytes: null,
      measuredCount: 0,
    });
    expect(JSON.stringify(merged.payload)).not.toContain("127.0.0.1");
    expect(JSON.stringify(merged.payload)).not.toContain("18800");
  });

  it("adds direct-CDP agent activity to a runtime-only local profile", async () => {
    await withAgentBrowserExecution("agent:main:session", async () => {
      await withBrowserAgentCall("easy", "http://127.0.0.1:18800", async () => {
        markBrowserAgentConnectionAttached("easy", "http://127.0.0.1:18800");
      });
    });

    const merged = mergeBrowserRuntimeProfileStatuses(diagnostics(), [profileStatus()]);

    expect(merged.payload.profiles).toEqual([
      expect.objectContaining({ profile: "easy", connectionCount: 1, activeCalls: 0 }),
    ]);
  });

  it("merges activity once for overlapping visual and configured evidence without stale caches", async () => {
    const userDataDir = path.join(CONFIG_DIR, "browser", "easy", "user-data");
    browserResourceTesting.setDepsForTest({
      listChromeMcpSessions: (() => []) as never,
      listRecentBrowserSessionReleases: (() => []) as never,
      loadConfig: (() => ({
        browser: {
          defaultProfile: "easy",
          profiles: { easy: { cdpPort: 18800, color: "#ff4500" } },
        },
      })) as never,
      listVisualBrowserProcessOwners: (() => [
        {
          profile: "easy",
          owner: { rootPid: 600, rootStartTimeTicks: "1000", userDataDir },
        },
      ]) as never,
      readBrowserProcessSnapshot: (() => ({
        available: true,
        processes: [
          { pid: 600, parentPid: 1, startTimeTicks: "1000", cmdline: ["/usr/bin/tini"] },
          { pid: 601, parentPid: 600, cmdline: ["chrome", "--type=renderer"] },
        ],
      })) as never,
    });
    runtimeTesting.setProfileStatusReaderForTest(async () => [profileStatus({ tabCount: 4 })]);

    expect(
      (await readBrowserResourceDiagnosticsWithRuntime(10_000)).payload.profiles[0]
        ?.connectionCount,
    ).toBe(0);

    await withAgentBrowserExecution("agent:main:session", async () => {
      await withBrowserAgentCall("easy", "http://127.0.0.1:18800", async () => {
        markBrowserAgentConnectionAttached("easy", "http://127.0.0.1:18800");
        expect((await readBrowserResourceDiagnosticsWithRuntime(10_001)).payload.profiles).toEqual([
          expect.objectContaining({
            profile: "easy",
            connectionCount: 1,
            activeCalls: 1,
            tabCount: 4,
          }),
        ]);
      });
    });

    expect((await readBrowserResourceDiagnosticsWithRuntime(10_002)).payload.profiles).toEqual([
      expect.objectContaining({ profile: "easy", connectionCount: 1, activeCalls: 0 }),
    ]);
  });

  it("deduplicates simultaneous polls and lets a fresh agent read bypass the cache", async () => {
    browserResourceTesting.setDepsForTest({
      listChromeMcpSessions: (() => []) as never,
      listRecentBrowserSessionReleases: (() => []) as never,
      loadConfig: (() => ({ browser: {} })) as never,
      readBrowserProcessTable: (() => []) as never,
    });
    let release: (() => void) | undefined;
    const firstRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reader = vi
      .fn<() => Promise<ProfileStatus[]>>()
      .mockImplementationOnce(async () => {
        await firstRead;
        return [profileStatus()];
      })
      .mockResolvedValue([profileStatus({ tabCount: 4 })]);
    runtimeTesting.setProfileStatusReaderForTest(reader);

    const first = readBrowserResourceDiagnosticsWithRuntime(1_000);
    const second = readBrowserResourceDiagnosticsWithRuntime(1_000);
    expect(reader).toHaveBeenCalledTimes(1);
    release?.();
    await Promise.all([first, second]);

    await readBrowserResourceDiagnosticsWithRuntime(1_001);
    expect(reader).toHaveBeenCalledTimes(1);
    const fresh = await readBrowserResourceDiagnosticsWithRuntime(1_002, { fresh: true });
    expect(reader).toHaveBeenCalledTimes(2);
    expect(fresh.payload.profiles[0]?.tabCount).toBe(4);
  });
});
