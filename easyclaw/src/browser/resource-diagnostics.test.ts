import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR } from "../utils.js";
import { __testing, readBrowserResourceDiagnostics } from "./resource-diagnostics.js";

const MIB = 1024 ** 2;

afterEach(() => {
  __testing.setDepsForTest(null);
});

describe("browser resource diagnostics", () => {
  it("aggregates only ownership-proved managed processes without leaking process details", () => {
    const nowMs = 2_000_000;
    const managedRoot = path.join(CONFIG_DIR, "browser");
    const liveDir = path.join(managedRoot, "work", "user-data");
    const externalDir = path.resolve(CONFIG_DIR, "..", "personal-browser", "user-data");
    __testing.setDepsForTest({
      listChromeMcpSessions: (() => [
        {
          profile: "work",
          userDataDir: liveDir,
          transportPid: 101,
          createdAtMs: nowMs - 120_000,
          lastUsedAtMs: nowMs - 60_000,
          ageMs: 120_000,
          idleMs: 60_000,
          ready: true,
          activeCalls: 0,
        },
      ]) as never,
      listRecentBrowserSessionReleases: (() => [
        {
          atMs: nowMs - 5_000,
          profile: "old-work",
          tier: 1,
          note: "browser session for profile old-work released; pages closed, logins kept",
        },
      ]) as never,
      loadConfig: (() => ({ browser: {} })) as never,
      readBrowserProcessSnapshot: (() => ({
        available: true,
        processes: [
          {
            pid: 101,
            cmdline: ["node", "chrome-devtools-mcp", "--userDataDir", liveDir],
            rssAnonBytes: 10 * MIB,
          },
          {
            pid: 102,
            cmdline: ["chromium", `--user-data-dir=${liveDir}`, "--type=renderer"],
            rssAnonBytes: 20 * MIB,
          },
          {
            pid: 103,
            cmdline: ["chromium", `--user-data-dir=${externalDir}`],
            rssAnonBytes: 90 * MIB,
          },
          {
            pid: 104,
            cmdline: ["helper", `--user-data-dir=${liveDir}`],
            rssAnonBytes: 100 * MIB,
          },
        ],
      })) as never,
    });

    const diagnostics = readBrowserResourceDiagnostics(nowMs);

    expect(diagnostics.payload.processes).toEqual({
      available: true,
      count: 2,
      privateBytes: 30 * MIB,
      measuredCount: 2,
    });
    expect(diagnostics.processNotes.get(101)).toContain("profile work");
    expect(diagnostics.processNotes.get(102)).toContain("profile work");
    expect(diagnostics.hasInactiveOwnedSession).toBe(true);
    expect(diagnostics.payload.sessions).toEqual([
      {
        profile: "work",
        transportPid: 101,
        ageMs: 120_000,
        idleMs: 60_000,
        ready: true,
        activeCalls: 0,
        owned: true,
      },
    ]);
    expect(diagnostics.payload.profiles).toEqual([
      {
        profile: "work",
        transport: "chrome-mcp",
        processCount: 2,
        state: "running",
        connectionCount: 1,
        activeCalls: 0,
        idleMs: 60_000,
      },
    ]);
    const wire = JSON.stringify(diagnostics.payload);
    expect(wire).not.toContain("userDataDir");
    expect(wire).not.toContain("cmdline");
    expect(wire).not.toContain(liveDir);
    expect(wire).not.toContain(externalDir);
  });

  it("reports a running native managed profile without a Chrome-MCP session", () => {
    const managedRoot = path.join(CONFIG_DIR, "browser");
    const userDataDir = path.join(managedRoot, "native", "user-data");
    __testing.setDepsForTest({
      listChromeMcpSessions: (() => []) as never,
      listRecentBrowserSessionReleases: (() => []) as never,
      loadConfig: (() => ({
        browser: {
          defaultProfile: "native",
          profiles: {
            native: { cdpPort: 18801, color: "#123456" },
          },
        },
      })) as never,
      readBrowserProcessSnapshot: (() => ({
        available: true,
        processes: [
          {
            pid: 301,
            parentPid: 1,
            cmdline: ["chrome", `--user-data-dir=${userDataDir}`],
            rssAnonBytes: 20 * MIB,
          },
          {
            pid: 302,
            parentPid: 301,
            cmdline: ["chrome", "--type=renderer"],
            rssAnonBytes: 10 * MIB,
          },
        ],
      })) as never,
    });

    const diagnostics = readBrowserResourceDiagnostics();

    expect(diagnostics.payload.sessions).toEqual([]);
    expect(diagnostics.payload.profiles).toEqual([
      {
        profile: "native",
        transport: "cdp",
        processCount: 2,
        state: "running",
        connectionCount: 0,
        activeCalls: 0,
        idleMs: null,
      },
    ]);
    expect(diagnostics.processNotes.get(301)).toBe("managed browser profile native");
    expect(diagnostics.processNotes.get(302)).toBe("managed browser profile native");
    const wire = JSON.stringify(diagnostics.payload);
    expect(wire).not.toContain(userDataDir);
    expect(wire).not.toContain("cmdline");
  });

  it("matches the renamed Easy profile to its legacy OpenClaw user-data directory", () => {
    const legacyDir = path.join(CONFIG_DIR, "browser", "openclaw", "user-data");
    __testing.setDepsForTest({
      listChromeMcpSessions: (() => []) as never,
      listRecentBrowserSessionReleases: (() => []) as never,
      loadConfig: (() => ({
        browser: {
          defaultProfile: "openclaw",
          profiles: { openclaw: { cdpPort: 18800, color: "#123456" } },
        },
      })) as never,
      readBrowserProcessSnapshot: (() => ({
        available: true,
        processes: [
          {
            pid: 311,
            cmdline: ["chrome", `--user-data-dir=${legacyDir}`],
            rssAnonBytes: 20 * MIB,
          },
        ],
      })) as never,
    });

    expect(readBrowserResourceDiagnostics().payload.profiles).toEqual([
      {
        profile: "easy",
        transport: "cdp",
        processCount: 1,
        state: "running",
        connectionCount: 0,
        activeCalls: 0,
        idleMs: null,
      },
    ]);
  });

  it("does not report a partial private-memory sum as the aggregate", () => {
    const managedRoot = path.join(CONFIG_DIR, "browser");
    const userDataDir = path.join(managedRoot, "partial", "user-data");
    __testing.setDepsForTest({
      listChromeMcpSessions: (() => []) as never,
      listRecentBrowserSessionReleases: (() => []) as never,
      loadConfig: (() => ({ browser: {} })) as never,
      readBrowserProcessSnapshot: (() => ({
        available: true,
        processes: [
          {
            pid: 201,
            cmdline: ["chromium", `--user-data-dir=${userDataDir}`],
            rssAnonBytes: 12 * MIB,
          },
          { pid: 202, cmdline: ["chromium", `--user-data-dir=${userDataDir}`] },
        ],
      })) as never,
    });

    expect(readBrowserResourceDiagnostics().payload.processes).toEqual({
      available: true,
      count: 2,
      privateBytes: null,
      measuredCount: 1,
    });
  });

  it("merges native and Chrome-MCP runtime evidence for the same profile directory", () => {
    const managedRoot = path.join(CONFIG_DIR, "browser");
    const userDataDir = path.join(managedRoot, "shared", "user-data");
    __testing.setDepsForTest({
      listChromeMcpSessions: (() => [
        {
          profile: "shared",
          userDataDir,
          transportPid: 401,
          ageMs: 120_000,
          idleMs: 30_000,
          ready: true,
          activeCalls: 1,
        },
      ]) as never,
      listRecentBrowserSessionReleases: (() => []) as never,
      loadConfig: (() => ({
        browser: {
          defaultProfile: "shared",
          profiles: { shared: { cdpPort: 18801, color: "#123456" } },
        },
      })) as never,
      readBrowserProcessSnapshot: (() => ({
        available: true,
        processes: [
          { pid: 401, cmdline: ["chrome", `--user-data-dir=${userDataDir}`] },
          { pid: 402, parentPid: 401, cmdline: ["chrome", "--type=renderer"] },
        ],
      })) as never,
    });

    expect(readBrowserResourceDiagnostics().payload.profiles).toEqual([
      {
        profile: "shared",
        transport: "cdp",
        processCount: 2,
        state: "running",
        connectionCount: 1,
        activeCalls: 1,
        idleMs: 30_000,
      },
    ]);
  });

  it("counts bundled Chrome Headless Shell and includes its RssAnon", () => {
    const managedRoot = path.join(CONFIG_DIR, "browser");
    const ownedDir = path.join(managedRoot, "headless-shell", "user-data");
    const externalDir = path.resolve(CONFIG_DIR, "..", "personal-headless-shell");
    __testing.setDepsForTest({
      listChromeMcpSessions: (() => []) as never,
      listRecentBrowserSessionReleases: (() => []) as never,
      loadConfig: (() => ({ browser: {} })) as never,
      readBrowserProcessSnapshot: (() => ({
        available: true,
        processes: [
          {
            pid: 211,
            cmdline: [
              "/opt/chrome-headless-shell/chrome-headless-shell",
              `--user-data-dir=${ownedDir}`,
            ],
            rssAnonBytes: 37 * MIB,
          },
          {
            pid: 213,
            parentPid: 211,
            cmdline: ["/opt/chrome-headless-shell/chrome-headless-shell", "--type=renderer"],
            rssAnonBytes: 11 * MIB,
          },
          {
            pid: 212,
            cmdline: [
              "/opt/chrome-headless-shell/chrome-headless-shell",
              `--user-data-dir=${externalDir}`,
            ],
            rssAnonBytes: 99 * MIB,
          },
        ],
      })) as never,
    });

    const diagnostics = readBrowserResourceDiagnostics();

    expect(diagnostics.payload.processes).toEqual({
      available: true,
      count: 2,
      privateBytes: 48 * MIB,
      measuredCount: 2,
    });
    expect(diagnostics.processNotes.get(213)).toBe("managed browser process");
    const wire = JSON.stringify(diagnostics.payload);
    expect(wire).not.toContain("chrome-headless-shell");
    expect(wire).not.toContain(ownedDir);
    expect(wire).not.toContain(externalDir);
  });

  it("reports unavailable inspection as unknown rather than zero for a ready connection", () => {
    const userDataDir = path.join(CONFIG_DIR, "browser", "ready", "user-data");
    __testing.setDepsForTest({
      listChromeMcpSessions: (() => [
        {
          profile: "ready",
          userDataDir,
          transportPid: 501,
          ageMs: 120_000,
          idleMs: 15_000,
          ready: true,
          activeCalls: 0,
        },
      ]) as never,
      listRecentBrowserSessionReleases: (() => []) as never,
      loadConfig: (() => ({ browser: {} })) as never,
      readBrowserProcessSnapshot: (() => ({ available: false, processes: [] })) as never,
    });

    expect(readBrowserResourceDiagnostics().payload.processes).toEqual({
      available: false,
      count: null,
      privateBytes: null,
      measuredCount: 0,
    });
    expect(readBrowserResourceDiagnostics().payload.profiles).toEqual([
      {
        profile: "ready",
        transport: "chrome-mcp",
        processCount: null,
        state: "running",
        connectionCount: 1,
        activeCalls: 0,
        idleMs: 15_000,
      },
    ]);
  });

  it("shares a short-lived process inventory across status readers", () => {
    const snapshot = vi.fn(() => ({ available: true, processes: [] }));
    __testing.setDepsForTest({
      listChromeMcpSessions: (() => []) as never,
      listRecentBrowserSessionReleases: (() => []) as never,
      loadConfig: (() => ({ browser: {} })) as never,
      readBrowserProcessSnapshot: snapshot as never,
    });

    readBrowserResourceDiagnostics(1_000_000);
    readBrowserResourceDiagnostics(1_005_000);
    readBrowserResourceDiagnostics(1_010_000);

    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it("bypasses the status cache for an explicit fresh reading", () => {
    const snapshot = vi.fn(() => ({ available: true, processes: [] }));
    __testing.setDepsForTest({
      listChromeMcpSessions: (() => []) as never,
      listRecentBrowserSessionReleases: (() => []) as never,
      loadConfig: (() => ({ browser: {} })) as never,
      readBrowserProcessSnapshot: snapshot as never,
    });

    readBrowserResourceDiagnostics(1_000_000);
    readBrowserResourceDiagnostics(1_001_000, { fresh: true });

    expect(snapshot).toHaveBeenCalledTimes(2);
  });
});
