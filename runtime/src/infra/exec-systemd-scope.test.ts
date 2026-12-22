import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildExecSystemdScopeLaunch,
  DEFAULT_EXEC_SCOPE_CPU_WEIGHT,
  DEFAULT_EXEC_SCOPE_MEMORY_HIGH,
  DEFAULT_EXEC_SCOPE_MEMORY_MAX,
  DEFAULT_EXEC_SCOPE_SLICE_MEMORY_HIGH,
  DEFAULT_EXEC_SCOPE_SLICE_MEMORY_MAX,
  EXEC_SCOPE_DESCRIPTION,
  EXEC_SYSTEMD_SLICE,
  isSystemdRunSpawnError,
  isValidExecScopeUnitName,
  markExecScopeFallbackCooldown,
  parseSystemdAbsoluteMemoryBytes,
  probeExecSystemdScopeAvailability,
  resetExecScopeProbeCacheForTests,
  resolveDefaultExecScopePolicy,
  looksLikeExecScopeLaunchFailure,
  resolveExecScopeCaps,
  resolveExecScopePolicy,
  stopExecSystemdScope,
} from "./exec-systemd-scope.js";
import { resolveExecScopeAdmissionEnvelope } from "./resource-exec-budget.js";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

describe("exec-systemd-scope", () => {
  beforeEach(() => {
    resetExecScopeProbeCacheForTests();
  });

  describe("parseSystemdAbsoluteMemoryBytes", () => {
    it("accepts IEC binary sizes and rejects percentages or invalid strings", () => {
      expect(parseSystemdAbsoluteMemoryBytes("512M")).toBe(512 * MiB);
      expect(parseSystemdAbsoluteMemoryBytes("2G")).toBe(2 * GiB);
      expect(parseSystemdAbsoluteMemoryBytes("1024K")).toBe(1024 * 1024);
      expect(parseSystemdAbsoluteMemoryBytes("1T")).toBe(1024 ** 4);
      expect(parseSystemdAbsoluteMemoryBytes("50%")).toBeNull();
      expect(parseSystemdAbsoluteMemoryBytes("0G")).toBeNull();
      expect(parseSystemdAbsoluteMemoryBytes("-1G")).toBeNull();
      expect(parseSystemdAbsoluteMemoryBytes("2GB")).toBeNull();
      expect(parseSystemdAbsoluteMemoryBytes("")).toBeNull();
    });
  });

  describe("resolveDefaultExecScopePolicy and host clamping", () => {
    it("keeps full defaults on a 32 GiB host", () => {
      const policy = resolveDefaultExecScopePolicy(32 * GiB);
      expect(policy.enabled).toBe(true);
      expect(policy.memoryHigh).toBe(DEFAULT_EXEC_SCOPE_MEMORY_HIGH);
      expect(policy.memoryMax).toBe(DEFAULT_EXEC_SCOPE_MEMORY_MAX);
      expect(policy.sliceMemoryHigh).toBe(DEFAULT_EXEC_SCOPE_SLICE_MEMORY_HIGH);
      expect(policy.sliceMemoryMax).toBe(DEFAULT_EXEC_SCOPE_SLICE_MEMORY_MAX);
      expect(policy.cpuWeight).toBe(DEFAULT_EXEC_SCOPE_CPU_WEIGHT);
    });

    it("clamps defaults on an 8 GiB host", () => {
      const policy = resolveDefaultExecScopePolicy(8 * GiB);
      expect(policy.memoryHigh).toBe("1G");
      expect(policy.memoryMax).toBe("2G");
      expect(policy.sliceMemoryHigh).toBe("2G");
      // 35% of 8 GiB = 2867.2 MiB -> 2867M
      expect(policy.sliceMemoryMax).toBe("2867M");
    });

    it("clamps defaults on a 4 GiB host while preserving high <= max and cmd <= slice", () => {
      const policy = resolveDefaultExecScopePolicy(4 * GiB);
      expect(policy.memoryHigh).toBe("819M");
      expect(policy.memoryMax).toBe("1228M");
      expect(policy.sliceMemoryHigh).toBe("1G");
      expect(policy.sliceMemoryMax).toBe("1433M");
    });

    it("never clamps explicitly configured operator sizes", () => {
      const policy = resolveExecScopePolicy(
        {
          resources: {
            exec: {
              scope: {
                enabled: true,
                memoryHigh: "3G",
                memoryMax: "4G",
                sliceMemoryHigh: "5G",
                sliceMemoryMax: "6G",
                cpuWeight: 40,
              },
            },
          },
        } as never,
        4 * GiB,
      );
      expect(policy.memoryHigh).toBe("3G");
      expect(policy.memoryMax).toBe("4G");
      expect(policy.sliceMemoryHigh).toBe("5G");
      expect(policy.sliceMemoryMax).toBe("6G");
      expect(policy.cpuWeight).toBe(40);
      expect(policy.memoryHighExplicit).toBe(true);
      expect(policy.memoryMaxExplicit).toBe(true);
    });

    it("honors resources.exec.scope.enabled = false", () => {
      const policy = resolveExecScopePolicy({ resources: { exec: { scope: { enabled: false } } } } as never, 32 * GiB);
      expect(policy.enabled).toBe(false);
    });
  });

  describe("resolveExecScopeCaps", () => {
    it("lifts a budgeted command's default caps above its admitted share with headroom", () => {
      const policy = resolveDefaultExecScopePolicy(32 * GiB);
      // mai standard 1024 MiB admission -> high lifts to 1280M (1024 + 256), max stays 2G (>= 1536M)
      const maiCaps = resolveExecScopeCaps({
        policy,
        hasBudget: true,
        memoryBudgetBytes: 1024 * MiB,
        totalMemoryBytes: 32 * GiB,
      });
      expect(maiCaps.memoryHigh).toBe("1280M");
      expect(maiCaps.memoryMax).toBe("2G");

      // 2560 MiB admission -> high lifts to 2816M, max lifts to 3G (3072M)
      const bigCaps = resolveExecScopeCaps({
        policy,
        hasBudget: true,
        memoryBudgetBytes: 2560 * MiB,
        totalMemoryBytes: 32 * GiB,
      });
      expect(bigCaps.memoryHigh).toBe("2816M");
      expect(bigCaps.memoryMax).toBe("3G");
    });

    it("keeps full default headroom for lightweight 128 MiB commands", () => {
      const policy = resolveDefaultExecScopePolicy(32 * GiB);
      const caps = resolveExecScopeCaps({
        policy,
        hasBudget: true,
        memoryBudgetBytes: 128 * MiB,
        totalMemoryBytes: 32 * GiB,
      });
      expect(caps.memoryHigh).toBe("1G");
      expect(caps.memoryMax).toBe("2G");
    });

    it("respects explicitly configured operator caps without overriding", () => {
      const policy = resolveExecScopePolicy(
        {
          resources: {
            exec: {
              scope: { memoryHigh: "1536M", memoryMax: "2G", sliceMemoryHigh: "2G", sliceMemoryMax: "3G" },
            },
          },
        } as never,
        32 * GiB,
      );
      const caps = resolveExecScopeCaps({
        policy,
        envelope: { aggregatePoolBytes: 4 * GiB, perCommandLimitBytes: 2 * GiB },
        hasBudget: true,
        memoryBudgetBytes: 2048 * MiB,
        totalMemoryBytes: 32 * GiB,
      });
      expect(caps).toEqual({ memoryHigh: "1536M", memoryMax: "2G", sliceMemoryHigh: "2G", sliceMemoryMax: "3G" });
    });

    // mai: an 8 GiB gateway unit, exec.maxMemoryMiB 1024, so admission's pool is
    // 4 GiB. At 5c7c258156 the slice stayed 2G/3G (and host fractions would clamp
    // it to 2.8G on an 8 GiB host), so the kernel killed under Arc's own guard.
    it("puts the slice above mai's admitted pool, through the host clamp, on an 8 GiB host", () => {
      const host = 8 * GiB;
      const cfg = { resources: { exec: { maxMemoryMiB: 1024 } } } as never;
      const envelope = resolveExecScopeAdmissionEnvelope({ cfg, limitBytes: 8 * GiB, totalMemoryBytes: host });
      expect(envelope).toEqual({ aggregatePoolBytes: 4 * GiB, perCommandLimitBytes: 1 * GiB });
      const policy = resolveExecScopePolicy(cfg, host);
      // The default policy alone is host-fraction clamped well under the pool.
      expect(parseSystemdAbsoluteMemoryBytes(policy.sliceMemoryMax)).toBeLessThan(4 * GiB);

      const caps = resolveExecScopeCaps({
        policy,
        envelope,
        hasBudget: true,
        memoryBudgetBytes: 1 * GiB,
        totalMemoryBytes: host,
      });
      expect(parseSystemdAbsoluteMemoryBytes(caps.sliceMemoryHigh)).toBeGreaterThanOrEqual(4 * GiB + 256 * MiB);
      expect(parseSystemdAbsoluteMemoryBytes(caps.sliceMemoryMax)).toBeGreaterThanOrEqual(4 * GiB + 512 * MiB);
      expect(parseSystemdAbsoluteMemoryBytes(caps.memoryMax)).toBeGreaterThanOrEqual(1 * GiB + 512 * MiB);
      expect(parseSystemdAbsoluteMemoryBytes(caps.memoryHigh)).toBeGreaterThanOrEqual(1 * GiB + 256 * MiB);
    });

    it("gives a run with no admitted budget the slice's caps on an 8 GiB host", () => {
      const host = 8 * GiB;
      const cfg = { resources: { exec: { maxMemoryMiB: 1024 } } } as never;
      const envelope = resolveExecScopeAdmissionEnvelope({ cfg, limitBytes: 8 * GiB, totalMemoryBytes: host });
      const policy = resolveExecScopePolicy(cfg, host);
      const caps = resolveExecScopeCaps({ policy, envelope, hasBudget: false, totalMemoryBytes: host });
      expect(caps.memoryMax).toBe(caps.sliceMemoryMax);
      expect(caps.memoryHigh).toBe(caps.sliceMemoryHigh);
      expect(parseSystemdAbsoluteMemoryBytes(caps.memoryMax)).toBeGreaterThan(2 * GiB);
    });

    it("never lifts past host RAM, and keeps high at or under max", () => {
      const host = 2 * GiB;
      const policy = resolveDefaultExecScopePolicy(host);
      const caps = resolveExecScopeCaps({
        policy,
        envelope: { aggregatePoolBytes: 1.6 * GiB, perCommandLimitBytes: 1.6 * GiB },
        hasBudget: true,
        memoryBudgetBytes: 1.6 * GiB,
        totalMemoryBytes: host,
      });
      for (const value of Object.values(caps)) {
        expect(parseSystemdAbsoluteMemoryBytes(value)).toBeLessThanOrEqual(host);
      }
      expect(parseSystemdAbsoluteMemoryBytes(caps.memoryHigh)).toBeLessThanOrEqual(
        parseSystemdAbsoluteMemoryBytes(caps.memoryMax) ?? 0,
      );
      expect(parseSystemdAbsoluteMemoryBytes(caps.sliceMemoryHigh)).toBeLessThanOrEqual(
        parseSystemdAbsoluteMemoryBytes(caps.sliceMemoryMax) ?? 0,
      );
    });
  });

  describe("probeExecSystemdScopeAvailability", () => {
    const linuxBusEnv = {
      XDG_RUNTIME_DIR: "/run/user/1000",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    };

    it("skips silently on non-linux, disabled policy, non-systemd, or missing user bus", () => {
      expect(probeExecSystemdScopeAvailability({ platform: "darwin", env: linuxBusEnv })).toEqual({
        available: false,
        reason: "non-linux",
        warnOnSkip: false,
      });
      expect(probeExecSystemdScopeAvailability({ platform: "win32", env: linuxBusEnv })).toEqual({
        available: false,
        reason: "non-linux",
        warnOnSkip: false,
      });
      expect(
        probeExecSystemdScopeAvailability({
          platform: "linux",
          env: linuxBusEnv,
          policy: { ...resolveDefaultExecScopePolicy(32 * GiB), enabled: false },
        }),
      ).toEqual({
        available: false,
        reason: "disabled",
        warnOnSkip: false,
      });
      expect(
        probeExecSystemdScopeAvailability({
          platform: "linux",
          env: linuxBusEnv,
          deps: { pathExists: () => false },
        }),
      ).toEqual({
        available: false,
        reason: "no-systemd",
        warnOnSkip: false,
      });
      expect(
        probeExecSystemdScopeAvailability({
          platform: "linux",
          env: {},
          deps: { pathExists: (p) => p === "/run/systemd/system" },
        }),
      ).toEqual({
        available: false,
        reason: "no-user-bus",
        warnOnSkip: false,
      });
    });

    it("probes and applies slice properties once, caching across subsequent calls", () => {
      const runScopeProbe = vi.fn(() => ({ ok: true as const }));
      const applySliceProperties = vi.fn(() => ({ ok: true as const }));
      const deps = {
        pathExists: () => true,
        runScopeProbe,
        applySliceProperties,
      };
      const policy = resolveDefaultExecScopePolicy(32 * GiB);

      const first = probeExecSystemdScopeAvailability({ platform: "linux", env: linuxBusEnv, policy, deps });
      const second = probeExecSystemdScopeAvailability({ platform: "linux", env: linuxBusEnv, policy, deps });

      expect(first).toEqual({ available: true, sliceConfigured: true, cpuWeightSupported: true });
      expect(second).toEqual(first);
      expect(runScopeProbe).toHaveBeenCalledTimes(1);
      expect(applySliceProperties).toHaveBeenCalledTimes(1);
    });

    it("degrades to memory-only slice properties when cpu delegation is unavailable", () => {
      const runScopeProbe = vi.fn(() => ({ ok: true as const }));
      const applySliceProperties = vi.fn((_env, _policy, opts?: { includeCpuWeight?: boolean }) =>
        opts?.includeCpuWeight ? { ok: false as const, detail: "CPUWeight unsupported" } : { ok: true as const },
      );
      const res = probeExecSystemdScopeAvailability({
        platform: "linux",
        env: linuxBusEnv,
        policy: resolveDefaultExecScopePolicy(32 * GiB),
        deps: { pathExists: () => true, runScopeProbe, applySliceProperties },
      });

      expect(res).toEqual({
        available: true,
        sliceConfigured: true,
        cpuWeightSupported: false,
        degradedReason: "CPUWeight unsupported",
      });
    });

    it("warns once on first probe failure and suppresses subsequent warnings", () => {
      const runScopeProbe = vi.fn(() => ({ ok: false as const, detail: "Failed to connect to bus" }));
      const deps = { pathExists: () => true, runScopeProbe };
      const policy = resolveDefaultExecScopePolicy(32 * GiB);

      const first = probeExecSystemdScopeAvailability({ platform: "linux", env: linuxBusEnv, policy, deps });
      const second = probeExecSystemdScopeAvailability({ platform: "linux", env: linuxBusEnv, policy, deps });

      expect(first).toEqual({ available: false, reason: "Failed to connect to bus", warnOnSkip: true });
      expect(second).toEqual({ available: false, reason: "Failed to connect to bus", warnOnSkip: false });
      expect(runScopeProbe).toHaveBeenCalledTimes(1);
    });

    it("respects fallback cooldown window", () => {
      let nowMs = 1_000_000;
      markExecScopeFallbackCooldown(nowMs);
      const runScopeProbe = vi.fn(() => ({ ok: true as const }));
      const applySliceProperties = vi.fn(() => ({ ok: true as const }));
      const deps = { pathExists: () => true, runScopeProbe, applySliceProperties, now: () => nowMs };

      expect(probeExecSystemdScopeAvailability({ platform: "linux", env: linuxBusEnv, deps })).toEqual({
        available: false,
        reason: "fallback-cooldown",
        warnOnSkip: false,
      });
      expect(runScopeProbe).not.toHaveBeenCalled();

      nowMs += 31_000;
      expect(probeExecSystemdScopeAvailability({ platform: "linux", env: linuxBusEnv, deps })).toMatchObject({
        available: true,
      });
      expect(runScopeProbe).toHaveBeenCalledTimes(1);
    });
  });

  describe("buildExecSystemdScopeLaunch", () => {
    const policy = resolveDefaultExecScopePolicy(32 * GiB);

    it("builds scope argv with constant journal description, slice, TimeoutStopSec, and zero command leakage", () => {
      const launch = buildExecSystemdScopeLaunch({
        sessionId: "bright-otter",
        shortId: "a1b2c3d4",
        targetArgv: ["/bin/bash", "-c", "echo SUPER_SECRET_QUERY"],
        childEnv: {
          PATH: "/usr/bin",
          XDG_RUNTIME_DIR: "/run/user/1000",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
          PLAYER_ONE_VAULT_TOKEN: "cap-xyz",
        },
        hostEnv: {
          XDG_RUNTIME_DIR: "/run/user/1000",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        },
        policy,
        memoryBudgetBytes: 1024 * MiB,
        probeResult: { available: true, sliceConfigured: true, cpuWeightSupported: true },
      });

      expect(launch.scopeUnit).toBe("player-one-exec-bright-otter-a1b2c3d4.scope");
      expect(isValidExecScopeUnitName(launch.scopeUnit)).toBe(true);
      expect(launch.sliceUnit).toBe(EXEC_SYSTEMD_SLICE);
      expect(launch.argv).toEqual([
        "systemd-run",
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        `--description=${EXEC_SCOPE_DESCRIPTION}`,
        `--slice=${EXEC_SYSTEMD_SLICE}`,
        "--unit=player-one-exec-bright-otter-a1b2c3d4.scope",
        "-p",
        "MemoryHigh=1280M",
        "-p",
        "MemoryMax=2G",
        "-p",
        "OOMPolicy=kill",
        "-p",
        "TimeoutStopSec=3s",
        "--",
        "/bin/bash",
        "-c",
        "echo SUPER_SECRET_QUERY",
      ]);
      // Vault env stays in environ, never copied into systemd-run flags.
      expect(launch.env.PLAYER_ONE_VAULT_TOKEN).toBe("cap-xyz");
      expect(launch.argv.slice(0, launch.argv.indexOf("--")).join(" ")).not.toContain("SUPER_SECRET_QUERY");
      expect(launch.argv.slice(0, launch.argv.indexOf("--")).join(" ")).not.toContain("cap-xyz");
    });

    it("shields systemd-run from caller bus env overrides and restores them inside the child", () => {
      const launch = buildExecSystemdScopeLaunch({
        sessionId: "s1",
        shortId: "deadbeef",
        targetArgv: ["/bin/bash", "-c", "env"],
        childEnv: {
          PATH: "/usr/bin",
          XDG_RUNTIME_DIR: "/run/user/1000",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/fake-bus",
        },
        hostEnv: {
          XDG_RUNTIME_DIR: "/run/user/1000",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        },
        policy,
        probeResult: { available: true, sliceConfigured: true, cpuWeightSupported: true },
      });

      expect(launch.env.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
      const sep = launch.argv.indexOf("--");
      expect(launch.argv.slice(sep + 1)).toEqual([
        "env",
        "DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/fake-bus",
        "/bin/bash",
        "-c",
        "env",
      ]);
    });

    it("attaches per-scope CPUWeight when slice set-property was unavailable", () => {
      const launch = buildExecSystemdScopeLaunch({
        sessionId: "s1",
        shortId: "1234abcd",
        targetArgv: ["/bin/bash", "-c", "true"],
        childEnv: {},
        hostEnv: {},
        policy,
        probeResult: { available: true, sliceConfigured: false, cpuWeightSupported: true },
      });
      expect(launch.argv).toContain("CPUWeight=20");
    });
  });

  describe("isSystemdRunSpawnError (the only unscoped retry)", () => {
    it("is true only when systemd-run itself never ran", () => {
      expect(isSystemdRunSpawnError(Object.assign(new Error("spawn systemd-run ENOENT"), { code: "ENOENT" }))).toBe(
        true,
      );
      expect(isSystemdRunSpawnError(Object.assign(new Error("x"), { code: "EACCES", path: "systemd-run" }))).toBe(true);
      expect(isSystemdRunSpawnError(new Error("posix_spawnp failed."))).toBe(true);
    });

    it("is false for a bad working directory, other binaries and non-errors", () => {
      expect(
        isSystemdRunSpawnError(
          Object.assign(new Error("spawn systemd-run ENOENT"), { code: "ENOENT", syscall: "uv_chdir" }),
        ),
      ).toBe(false);
      expect(isSystemdRunSpawnError(Object.assign(new Error("spawn /bin/bash ENOENT"), { code: "ENOENT" }))).toBe(
        false,
      );
      expect(isSystemdRunSpawnError(new Error("PTY support is unavailable"))).toBe(false);
      expect(isSystemdRunSpawnError(null)).toBe(false);
    });
  });

  describe("looksLikeExecScopeLaunchFailure (cooldown and note only, never a re-run)", () => {
    const base = { exitCode: 1, exitSignal: null, stdoutBytes: 0 } as const;
    it("matches exit 1 + no stdout + systemd-run-shaped text", () => {
      expect(
        looksLikeExecScopeLaunchFailure({ ...base, stderrTail: "Failed to connect to bus: No medium found\n" }),
      ).toBe(true);
      expect(
        looksLikeExecScopeLaunchFailure({
          ...base,
          stderrTail: "Failed to start transient scope unit: Connection timed out",
        }),
      ).toBe(true);
    });

    it("does not match silent exits, stdout, other codes, signals or ordinary errors", () => {
      const bus = "Failed to connect to bus: No medium found";
      expect(looksLikeExecScopeLaunchFailure({ ...base, stderrTail: "" })).toBe(false);
      expect(looksLikeExecScopeLaunchFailure({ ...base, stdoutBytes: 12, stderrTail: bus })).toBe(false);
      expect(looksLikeExecScopeLaunchFailure({ ...base, exitCode: 2, stderrTail: bus })).toBe(false);
      expect(looksLikeExecScopeLaunchFailure({ ...base, exitSignal: "SIGTERM", stderrTail: bus })).toBe(false);
      expect(
        looksLikeExecScopeLaunchFailure({ ...base, stderrTail: "grep: /nonexistent: No such file or directory" }),
      ).toBe(false);
    });
  });

  describe("stopExecSystemdScope", () => {
    it("rejects invalid unit names and non-linux platforms without invoking systemctl", async () => {
      const execStop = vi.fn(async () => true);
      expect(await stopExecSystemdScope("ops-build-123.scope", { platform: "linux", execStop })).toBe(false);
      expect(await stopExecSystemdScope("player-one-gateway.service", { platform: "linux", execStop })).toBe(false);
      expect(await stopExecSystemdScope("player-one-exec-abc.scope", { platform: "darwin", execStop })).toBe(false);
      expect(execStop).not.toHaveBeenCalled();

      expect(await stopExecSystemdScope("player-one-exec-abc-1234.scope", { platform: "linux", execStop })).toBe(true);
      expect(execStop).toHaveBeenCalledWith("player-one-exec-abc-1234.scope");
    });
  });
});
