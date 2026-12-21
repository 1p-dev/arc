import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlayerOneSchema } from "../config/zod-schema.js";
import {
  buildBrowserSystemdScopeLaunch,
  DEFAULT_BROWSER_SCOPE_MEMORY_HIGH,
  DEFAULT_BROWSER_SCOPE_MEMORY_MAX,
  DEFAULT_BROWSER_SCOPE_POLICY,
  isBrowserScopeLaunchFailure,
  isValidBrowserScopeUnitName,
  parseSystemdAbsoluteMemoryBytes,
  probeBrowserSystemdScopeAvailability,
  readProcessBrowserScopeUnit,
  resetBrowserScopeProbeCacheForTests,
  sanitizeBrowserScopeProfileName,
  stopBrowserSystemdScope,
  verifyProcessInBrowserScope,
} from "./chrome-scope.js";
import { resolveBrowserConfig, resolveBrowserScopePolicy } from "./config.js";

beforeEach(() => {
  resetBrowserScopeProbeCacheForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("browser systemd scope argv builder", () => {
  it("wraps Chromium in systemd-run --user --scope with absolute caps and strips DBUS_SESSION_BUS_ADDRESS", () => {
    const built = buildBrowserSystemdScopeLaunch({
      profileName: "player-one",
      executablePath: "/usr/bin/chromium",
      chromeArgs: ["--remote-debugging-port=18800", "--user-data-dir=/tmp/profile"],
      policy: DEFAULT_BROWSER_SCOPE_POLICY,
      shortId: "a1b2c3d4",
    });

    expect(built.scopeUnit).toBe("player-one-browser-player-one-a1b2c3d4.scope");
    expect(built.command).toBe("systemd-run");
    expect(built.args).toEqual([
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      "--unit=player-one-browser-player-one-a1b2c3d4.scope",
      "-p",
      `MemoryHigh=${DEFAULT_BROWSER_SCOPE_MEMORY_HIGH}`,
      "-p",
      `MemoryMax=${DEFAULT_BROWSER_SCOPE_MEMORY_MAX}`,
      "-p",
      "OOMPolicy=kill",
      "--",
      "env",
      "-u",
      "DBUS_SESSION_BUS_ADDRESS",
      "/usr/bin/chromium",
      "--remote-debugging-port=18800",
      "--user-data-dir=/tmp/profile",
    ]);
  });

  it("uses custom absolute memory limits from policy", () => {
    const built = buildBrowserSystemdScopeLaunch({
      profileName: "Work_Profile 1!",
      executablePath: "/opt/chrome/chrome",
      chromeArgs: ["--headless=new"],
      policy: { enabled: true, memoryHigh: "1536M", memoryMax: "2G" },
      shortId: "deadbeef",
    });

    expect(built.scopeUnit).toBe("player-one-browser-work-profile-1-deadbeef.scope");
    expect(built.args).toContain("MemoryHigh=1536M");
    expect(built.args).toContain("MemoryMax=2G");
    const envSeparator = built.args.indexOf("--");
    expect(built.args.slice(envSeparator)).toEqual([
      "--",
      "env",
      "-u",
      "DBUS_SESSION_BUS_ADDRESS",
      "/opt/chrome/chrome",
      "--headless=new",
    ]);
  });

  it("sanitizes profile names and validates scope unit names fail-closed", () => {
    expect(sanitizeBrowserScopeProfileName("My.Profile/Name")).toBe("my-profile-name");
    expect(sanitizeBrowserScopeProfileName("___")).toBe("default");
    expect(sanitizeBrowserScopeProfileName("a".repeat(80)).length).toBeLessThanOrEqual(48);

    expect(isValidBrowserScopeUnitName("player-one-browser-player-one-a1b2c3d4.scope")).toBe(true);
    expect(isValidBrowserScopeUnitName("player-one-gateway.service")).toBe(false);
    expect(isValidBrowserScopeUnitName("app-org.chromium.Chromium-123.scope")).toBe(false);
    expect(isValidBrowserScopeUnitName("player-one-browser-foo;rm.scope")).toBe(false);
  });
});

describe("browser systemd scope platform and environment gating", () => {
  it("skips scope wrapping on Windows and macOS without touching the filesystem or systemd-run", () => {
    const pathExists = vi.fn(() => true);
    const runProbe = vi.fn(() => ({ ok: true as const }));

    for (const platform of ["win32", "darwin"] as const) {
      const result = probeBrowserSystemdScopeAvailability({
        platform,
        env: { XDG_RUNTIME_DIR: "/run/user/1000" },
        policy: DEFAULT_BROWSER_SCOPE_POLICY,
        deps: { pathExists, runProbe },
      });
      expect(result).toEqual({ available: false, reason: "non-linux", warnOnSkip: false });
    }

    expect(pathExists).not.toHaveBeenCalled();
    expect(runProbe).not.toHaveBeenCalled();
  });

  it("skips cleanly when disabled by config", () => {
    const runProbe = vi.fn(() => ({ ok: true as const }));
    const result = probeBrowserSystemdScopeAvailability({
      platform: "linux",
      env: { XDG_RUNTIME_DIR: "/run/user/1000" },
      policy: { ...DEFAULT_BROWSER_SCOPE_POLICY, enabled: false },
      deps: { pathExists: () => true, runProbe },
    });

    expect(result).toEqual({ available: false, reason: "disabled", warnOnSkip: false });
    expect(runProbe).not.toHaveBeenCalled();
  });

  it("skips cleanly without warning on Docker and non-systemd Linux hosts", () => {
    const runProbe = vi.fn(() => ({ ok: true as const }));
    const result = probeBrowserSystemdScopeAvailability({
      platform: "linux",
      env: { XDG_RUNTIME_DIR: "/run/user/1000" },
      policy: DEFAULT_BROWSER_SCOPE_POLICY,
      deps: {
        pathExists: (p) => p !== "/run/systemd/system",
        runProbe,
      },
    });

    expect(result).toEqual({ available: false, reason: "no-systemd", warnOnSkip: false });
    expect(runProbe).not.toHaveBeenCalled();
  });

  it("skips cleanly without warning when no systemd user bus or XDG_RUNTIME_DIR is present", () => {
    const runProbe = vi.fn(() => ({ ok: true as const }));
    const noEnvResult = probeBrowserSystemdScopeAvailability({
      platform: "linux",
      env: {},
      policy: DEFAULT_BROWSER_SCOPE_POLICY,
      deps: { pathExists: (p) => p === "/run/systemd/system", runProbe },
    });
    expect(noEnvResult).toEqual({ available: false, reason: "no-user-bus", warnOnSkip: false });

    const missingBusResult = probeBrowserSystemdScopeAvailability({
      platform: "linux",
      env: { XDG_RUNTIME_DIR: "/run/user/1000" },
      policy: DEFAULT_BROWSER_SCOPE_POLICY,
      deps: { pathExists: (p) => p === "/run/systemd/system", runProbe },
    });
    expect(missingBusResult).toEqual({ available: false, reason: "no-user-bus", warnOnSkip: false });
    expect(runProbe).not.toHaveBeenCalled();
  });

  it("probes systemd-run once on systemd Linux hosts and caches the result", () => {
    const runProbe = vi.fn(() => ({ ok: true as const }));
    const deps = {
      pathExists: (p: string) => p === "/run/systemd/system" || p === "/run/user/1000/bus",
      runProbe,
    };
    const env = { XDG_RUNTIME_DIR: "/run/user/1000" };

    const first = probeBrowserSystemdScopeAvailability({
      platform: "linux",
      env,
      policy: DEFAULT_BROWSER_SCOPE_POLICY,
      deps,
    });
    const second = probeBrowserSystemdScopeAvailability({
      platform: "linux",
      env,
      policy: DEFAULT_BROWSER_SCOPE_POLICY,
      deps,
    });

    expect(first).toEqual({ available: true });
    expect(second).toEqual({ available: true });
    expect(runProbe).toHaveBeenCalledTimes(1);
  });

  it("marks probe failure on a systemd host as warn-worthy once and suppresses repeat warnings from cache", () => {
    const runProbe = vi.fn(() => ({ ok: false as const, detail: "ENOENT systemd-run" }));
    const deps = {
      pathExists: (p: string) => p === "/run/systemd/system" || p === "/run/user/1000/bus",
      runProbe,
    };
    const env = { XDG_RUNTIME_DIR: "/run/user/1000" };
    const first = probeBrowserSystemdScopeAvailability({
      platform: "linux",
      env,
      policy: DEFAULT_BROWSER_SCOPE_POLICY,
      deps,
    });
    const second = probeBrowserSystemdScopeAvailability({
      platform: "linux",
      env,
      policy: DEFAULT_BROWSER_SCOPE_POLICY,
      deps,
    });

    expect(first).toEqual({
      available: false,
      reason: "ENOENT systemd-run",
      warnOnSkip: true,
    });
    expect(second).toEqual({
      available: false,
      reason: "ENOENT systemd-run",
      warnOnSkip: false,
    });
    expect(runProbe).toHaveBeenCalledTimes(1);
    expect(runProbe).toHaveBeenCalledWith(env, DEFAULT_BROWSER_SCOPE_POLICY);
  });

  it("distinguishes systemd-run scope failures from genuine Chromium startup crashes", () => {
    expect(
      isBrowserScopeLaunchFailure({
        spawnError: Object.assign(new Error("spawn systemd-run ENOENT"), { code: "ENOENT" }),
        exitCode: null,
        stderrTail: "",
      }),
    ).toBe(true);
    expect(
      isBrowserScopeLaunchFailure({
        spawnError: null,
        exitCode: 1,
        stderrTail: "Failed to start transient scope unit: Access denied",
      }),
    ).toBe(true);
    expect(
      isBrowserScopeLaunchFailure({
        spawnError: null,
        exitCode: 1,
        stderrTail: "env: 'chromium': No such file or directory",
      }),
    ).toBe(true);
    expect(
      isBrowserScopeLaunchFailure({
        spawnError: null,
        exitCode: 1,
        stderrTail: "ERROR:zygote_host_impl_linux.cc] Running as root without --no-sandbox is not supported.",
      }),
    ).toBe(false);
    expect(
      isBrowserScopeLaunchFailure({
        spawnError: null,
        exitCode: 0,
        stderrTail: "",
      }),
    ).toBe(false);
  });
});

describe("browser scope config and schema", () => {
  const GiB = 1024 ** 3;

  it("keeps 3G MemoryHigh and 4G MemoryMax defaults on a 31 GB host", () => {
    expect(resolveBrowserScopePolicy(undefined, { totalMemoryBytes: 31 * GiB })).toEqual({
      enabled: true,
      memoryHigh: "3G",
      memoryMax: "4G",
    });
    expect(resolveBrowserConfig(undefined).scope).toEqual(resolveBrowserScopePolicy(undefined));
  });

  it("clamps default caps on a small host (8 GB -> 2G / 2457M) while never clamping explicit sizes", () => {
    expect(resolveBrowserScopePolicy(undefined, { totalMemoryBytes: 8 * GiB })).toEqual({
      enabled: true,
      memoryHigh: "2G",
      memoryMax: "2457M",
    });
    expect(
      resolveBrowserScopePolicy({ scope: { memoryHigh: "3G", memoryMax: "4G" } }, { totalMemoryBytes: 8 * GiB }),
    ).toEqual({
      enabled: true,
      memoryHigh: "3G",
      memoryMax: "4G",
    });
    expect(resolveBrowserScopePolicy({ scope: { memoryHigh: "3G" } }, { totalMemoryBytes: 8 * GiB })).toEqual({
      enabled: true,
      memoryHigh: "3G",
      memoryMax: "4G",
    });
    expect(resolveBrowserScopePolicy({ scope: { memoryMax: "5G" } }, { totalMemoryBytes: 8 * GiB })).toEqual({
      enabled: true,
      memoryHigh: "2G",
      memoryMax: "5G",
    });
  });

  it("accepts absolute overrides and clamps default memoryHigh when only a smaller memoryMax is set", () => {
    expect(
      resolveBrowserScopePolicy({ scope: { memoryHigh: "2G", memoryMax: "3G" } }, { totalMemoryBytes: 31 * GiB }),
    ).toEqual({
      enabled: true,
      memoryHigh: "2G",
      memoryMax: "3G",
    });
    expect(resolveBrowserScopePolicy({ scope: { memoryMax: "2G" } }, { totalMemoryBytes: 31 * GiB })).toEqual({
      enabled: true,
      memoryHigh: "1536M",
      memoryMax: "2G",
    });
    expect(resolveBrowserScopePolicy({ scope: { enabled: false } }, { totalMemoryBytes: 31 * GiB }).enabled).toBe(
      false,
    );
  });

  it("rejects percentage-of-RAM values, invalid sizes, inverted bounds, and unknown keys", () => {
    expect(parseSystemdAbsoluteMemoryBytes("35%")).toBeNull();
    expect(parseSystemdAbsoluteMemoryBytes("3G")).toBe(3 * 1024 * 1024 * 1024);

    expect(
      PlayerOneSchema.safeParse({
        browser: { scope: { enabled: true, memoryHigh: "3G", memoryMax: "4G" } },
      }).success,
    ).toBe(true);
    expect(PlayerOneSchema.safeParse({ browser: { scope: { memoryHigh: "35%" } } }).success).toBe(false);
    expect(PlayerOneSchema.safeParse({ browser: { scope: { memoryMax: "40%" } } }).success).toBe(false);
    expect(PlayerOneSchema.safeParse({ browser: { scope: { memoryHigh: "5G", memoryMax: "4G" } } }).success).toBe(
      false,
    );
    expect(PlayerOneSchema.safeParse({ browser: { scope: { memoryHigh: "5G" } } }).success).toBe(false);
    expect(PlayerOneSchema.safeParse({ browser: { scope: { memoryMax: "2G" } } }).success).toBe(true);
    expect(PlayerOneSchema.safeParse({ browser: { scope: { unknownKey: true } } }).success).toBe(false);
  });
});

describe("browser scope cgroup inspection and stop helper", () => {
  it("extracts player-one-browser scope unit from /proc/<pid>/cgroup and ignores other units", () => {
    expect(
      readProcessBrowserScopeUnit(1234, {
        platform: "linux",
        readCgroupFile: () =>
          // pii-ok: systemd user manager cgroup unit name
          "0::/user.slice/user-1000.slice/user@1000.service/app.slice/player-one-browser-player-one-12ab34cd.scope\n", // pii-ok
      }),
    ).toBe("player-one-browser-player-one-12ab34cd.scope");

    expect(
      readProcessBrowserScopeUnit(1234, {
        platform: "linux",
        readCgroupFile: () =>
          "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.chromium.Chromium-1234.scope\n", // pii-ok
      }),
    ).toBeUndefined();

    expect(
      readProcessBrowserScopeUnit(1234, {
        platform: "linux",
        readCgroupFile: () => "0::/user.slice/user-1000.slice/user@1000.service/player-one-gateway.service\n", // pii-ok
      }),
    ).toBeUndefined();

    expect(
      readProcessBrowserScopeUnit(1234, {
        platform: "darwin",
        readCgroupFile: () => "0::/player-one-browser-player-one-12ab34cd.scope\n",
      }),
    ).toBeUndefined();
  });

  it("verifies post-launch cgroup placement and detects scope escapes", () => {
    const expected = "player-one-browser-player-one-12ab34cd.scope";

    expect(
      verifyProcessInBrowserScope(1234, expected, {
        platform: "linux",
        readCgroupFile: () => `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${expected}\n`, // pii-ok
      }),
    ).toEqual({ verified: true, observedScope: expected });

    expect(
      verifyProcessInBrowserScope(1234, expected, {
        platform: "linux",
        readCgroupFile: () =>
          "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.chromium.Chromium-1234.scope\n", // pii-ok
      }),
    ).toEqual({
      verified: false,
      reason: "escaped",
      observedCgroup: "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.chromium.Chromium-1234.scope", // pii-ok
    });

    expect(
      verifyProcessInBrowserScope(1234, expected, {
        platform: "linux",
        readCgroupFile: () => null,
      }),
    ).toEqual({ verified: false, reason: "unreadable" });
  });

  it("stops only validated player-one-browser scopes via systemctl --user stop", async () => {
    const execStop = vi.fn(async () => true);

    await expect(
      stopBrowserSystemdScope("player-one-browser-player-one-a1b2c3d4.scope", {
        platform: "linux",
        execStop,
      }),
    ).resolves.toBe(true);
    expect(execStop).toHaveBeenCalledWith("player-one-browser-player-one-a1b2c3d4.scope");

    execStop.mockClear();
    await expect(
      stopBrowserSystemdScope("player-one-gateway.service", {
        platform: "linux",
        execStop,
      }),
    ).resolves.toBe(false);
    expect(execStop).not.toHaveBeenCalled();
  });
});
