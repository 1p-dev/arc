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
  isExecScopeLaunchFailure,
  isValidExecScopeUnitName,
  markExecScopeFallbackCooldown,
  parseSystemdAbsoluteMemoryBytes,
  probeExecSystemdScopeAvailability,
  resetExecScopeProbeCacheForTests,
  resolveDefaultExecScopePolicy,
  resolveEffectiveExecCommandScopeCaps,
  resolveExecScopePolicy,
  stopExecSystemdScope,
} from "./exec-systemd-scope.js";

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

  describe("resolveEffectiveExecCommandScopeCaps", () => {
    it("lifts unconfigured default caps above an admitted memoryBudget with headroom", () => {
      const policy = resolveDefaultExecScopePolicy(32 * GiB);
      // mai standard 1024 MiB admission -> high lifts to 1280M (1024 + 256), max stays 2G (>= 1536M)
      const maiCaps = resolveEffectiveExecCommandScopeCaps({ policy, memoryBudgetBytes: 1024 * MiB });
      expect(maiCaps.memoryHigh).toBe("1280M");
      expect(maiCaps.memoryMax).toBe("2G");

      // 2560 MiB admission -> high lifts to 2816M, max lifts to 3G (3072M)
      const bigCaps = resolveEffectiveExecCommandScopeCaps({ policy, memoryBudgetBytes: 2560 * MiB });
      expect(bigCaps.memoryHigh).toBe("2816M");
      expect(bigCaps.memoryMax).toBe("3G");
    });

    it("keeps full default headroom for lightweight 128 MiB commands", () => {
      const policy = resolveDefaultExecScopePolicy(32 * GiB);
      const caps = resolveEffectiveExecCommandScopeCaps({ policy, memoryBudgetBytes: 128 * MiB });
      expect(caps.memoryHigh).toBe("1G");
      expect(caps.memoryMax).toBe("2G");
    });

    it("respects explicitly configured operator caps without overriding", () => {
      const policy = resolveExecScopePolicy(
        {
          resources: {
            exec: {
              scope: { memoryHigh: "1536M", memoryMax: "2G" },
            },
          },
        } as never,
        32 * GiB,
      );
      const caps = resolveEffectiveExecCommandScopeCaps({ policy, memoryBudgetBytes: 2048 * MiB });
      expect(caps.memoryHigh).toBe("1536M");
      expect(caps.memoryMax).toBe("2G");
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

  describe("isExecScopeLaunchFailure (non-idempotent-safe fallback)", () => {
    it("returns true on spawn error (ENOENT)", () => {
      expect(
        isExecScopeLaunchFailure({
          spawnError: Object.assign(new Error("spawn systemd-run ENOENT"), { code: "ENOENT" }),
          exitCode: null,
          exitSignal: null,
          stdoutBytes: 0,
          stderrTail: "",
        }),
      ).toBe(true);
    });

    it("NEVER retries a silent exit-1 command (protects non-idempotent commands)", () => {
      expect(
        isExecScopeLaunchFailure({
          spawnError: null,
          exitCode: 1,
          exitSignal: null,
          stdoutBytes: 0,
          stderrTail: "",
        }),
      ).toBe(false);
    });

    it("NEVER retries when stdout bytes were already emitted", () => {
      expect(
        isExecScopeLaunchFailure({
          spawnError: null,
          exitCode: 1,
          exitSignal: null,
          stdoutBytes: 12,
          stderrTail: "Failed to connect to bus: No medium found",
        }),
      ).toBe(false);
    });

    it("NEVER retries non-1 exit codes or signal deaths", () => {
      expect(
        isExecScopeLaunchFailure({
          spawnError: null,
          exitCode: 2,
          exitSignal: null,
          stdoutBytes: 0,
          stderrTail: "Failed to connect to bus: No medium found",
        }),
      ).toBe(false);
      expect(
        isExecScopeLaunchFailure({
          spawnError: null,
          exitCode: 1,
          exitSignal: "SIGTERM",
          stdoutBytes: 0,
          stderrTail: "Failed to connect to bus: No medium found",
        }),
      ).toBe(false);
    });

    it("retries ONLY on exit 1 + zero stdout + strict systemd-run stderr", () => {
      expect(
        isExecScopeLaunchFailure({
          spawnError: null,
          exitCode: 1,
          exitSignal: null,
          stdoutBytes: 0,
          stderrTail: "Failed to connect to bus: No medium found\n",
        }),
      ).toBe(true);
      expect(
        isExecScopeLaunchFailure({
          spawnError: null,
          exitCode: 1,
          exitSignal: null,
          stdoutBytes: 0,
          stderrTail: "Failed to start transient scope unit: Connection timed out",
        }),
      ).toBe(true);
      expect(
        isExecScopeLaunchFailure({
          spawnError: null,
          exitCode: 1,
          exitSignal: null,
          stdoutBytes: 0,
          stderrTail: "grep: /nonexistent: No such file or directory",
        }),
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
