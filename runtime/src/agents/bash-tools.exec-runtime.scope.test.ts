import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, type PlayerOneConfig } from "../config/config.js";
import {
  EXEC_SCOPE_DESCRIPTION,
  EXEC_SYSTEMD_SLICE,
  resetExecScopeProbeCacheForTests,
  resolveDefaultExecScopePolicy,
  type ExecScopeProbeDeps,
} from "../infra/exec-systemd-scope.js";
import type { ManagedRun, RunExit, SpawnInput } from "../process/supervisor/types.js";

const { spawnMock, loadConfigMock, logWarnMock, realLoadConfigRef } = vi.hoisted(() => ({
  spawnMock: vi.fn<(input: SpawnInput) => Promise<ManagedRun>>(),
  loadConfigMock: vi.fn<() => PlayerOneConfig>(() => ({})),
  logWarnMock: vi.fn(),
  realLoadConfigRef: { current: null as null | (() => PlayerOneConfig) },
}));

vi.mock("../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({
    spawn: (input: SpawnInput) => spawnMock(input),
    cancel: vi.fn(),
    cancelScope: vi.fn(),
    cancelAll: vi.fn(),
    stopScopedRuns: vi.fn(async () => []),
    reconcileOrphans: vi.fn(async () => undefined),
    getRecord: vi.fn(),
    listRecords: vi.fn(() => []),
  }),
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  realLoadConfigRef.current = actual.loadConfig;
  return {
    ...actual,
    loadConfig: () => loadConfigMock(),
  };
});

vi.mock("../logger.js", () => ({
  logWarn: (...args: unknown[]) => logWarnMock(...args),
}));

vi.mock("./shell-utils.js", () => ({
  getShellConfig: () => ({ shell: "/bin/bash", args: ["-c"] }),
  sanitizeBinaryOutput: (value: string) => value,
}));

import { resetProcessRegistryForTests } from "./bash-process-registry.js";
import { runExecProcess } from "./bash-tools.exec-runtime.js";

function makeManagedRun(exit: Partial<RunExit>, onWait?: () => void): ManagedRun {
  return {
    runId: "run-1",
    pid: 4242,
    startedAtMs: Date.now(),
    wait: async () => {
      onWait?.();
      return {
        reason: "exit",
        exitCode: 0,
        exitSignal: null,
        durationMs: 10,
        stdout: "",
        stderr: "",
        timedOut: false,
        noOutputTimedOut: false,
        ...exit,
      };
    },
    cancel: vi.fn(),
  };
}

const availableProbeDeps: ExecScopeProbeDeps = {
  pathExists: () => true,
  runScopeProbe: () => ({ ok: true }),
  applySliceProperties: () => ({ ok: true }),
};

describe("runExecProcess systemd scope integration", () => {
  const originalXdg = process.env.XDG_RUNTIME_DIR;
  const originalDbus = process.env.DBUS_SESSION_BUS_ADDRESS;

  beforeEach(() => {
    resetExecScopeProbeCacheForTests();
    resetProcessRegistryForTests();
    spawnMock.mockReset();
    loadConfigMock.mockReset().mockReturnValue({});
    logWarnMock.mockReset();
    process.env.XDG_RUNTIME_DIR = "/run/user/1000";
    process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/1000/bus";
  });

  afterEach(() => {
    resetExecScopeProbeCacheForTests();
    resetProcessRegistryForTests();
    if (originalXdg === undefined) {
      delete process.env.XDG_RUNTIME_DIR;
    } else {
      process.env.XDG_RUNTIME_DIR = originalXdg;
    }
    if (originalDbus === undefined) {
      delete process.env.DBUS_SESSION_BUS_ADDRESS;
    } else {
      process.env.DBUS_SESSION_BUS_ADDRESS = originalDbus;
    }
  });

  const isLinux = process.platform === "linux";

  it.skipIf(!isLinux)(
    "wraps local child exec in systemd-run user scope with constant journal description",
    async () => {
      spawnMock.mockImplementationOnce(async (input) => {
        input.onStdout?.("ok\n");
        return makeManagedRun({ exitCode: 0 });
      });

      const handle = await runExecProcess({
        command: "echo SECRET_CMD_TEXT",
        workdir: process.cwd(),
        env: {
          PATH: "/usr/bin",
          XDG_RUNTIME_DIR: "/run/user/1000",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        },
        usePty: false,
        warnings: [],
        maxOutput: 10_000,
        pendingMaxOutput: 10_000,
        notifyOnExit: false,
        timeoutSec: 30,
        scopeProbeDeps: availableProbeDeps,
      });
      const outcome = await handle.promise;

      expect(outcome.status).toBe("completed");
      expect(spawnMock).toHaveBeenCalledTimes(1);
      const call = spawnMock.mock.calls[0]?.[0];
      expect(call?.mode).toBe("child");
      if (call?.mode === "child") {
        expect(call.argv[0]).toBe("systemd-run");
        expect(call.argv).toContain(`--description=${EXEC_SCOPE_DESCRIPTION}`);
        expect(call.argv).toContain(`--slice=${EXEC_SYSTEMD_SLICE}`);
        expect(call.systemdScopeUnit).toMatch(/^player-one-exec-[a-z0-9-]+\.scope$/);
        const sep = call.argv.indexOf("--");
        expect(call.argv.slice(0, sep).join(" ")).not.toContain("SECRET_CMD_TEXT");
        expect(call.argv.slice(sep + 1)).toEqual(["/bin/bash", "-c", "echo SECRET_CMD_TEXT"]);
      }
    },
  );

  it.skipIf(!isLinux)("wraps local PTY exec via ptyArgv and keeps scope on generic PTY fallback", async () => {
    spawnMock
      .mockRejectedValueOnce(new Error("PTY support is unavailable (node-pty spawn not found)."))
      .mockImplementationOnce(async (input) => {
        input.onStdout?.("fallback-ok\n");
        return makeManagedRun({ exitCode: 0 });
      });

    const warnings: string[] = [];
    const handle = await runExecProcess({
      command: "echo hi",
      workdir: process.cwd(),
      env: { PATH: "/usr/bin" },
      usePty: true,
      warnings,
      maxOutput: 10_000,
      pendingMaxOutput: 10_000,
      notifyOnExit: false,
      timeoutSec: 30,
      scopeProbeDeps: availableProbeDeps,
    });
    const outcome = await handle.promise;

    expect(outcome.status).toBe("completed");
    expect(spawnMock).toHaveBeenCalledTimes(2);
    const ptyCall = spawnMock.mock.calls[0]?.[0];
    expect(ptyCall?.mode).toBe("pty");
    if (ptyCall?.mode === "pty") {
      expect(ptyCall.ptyArgv?.[0]).toBe("systemd-run");
      expect(ptyCall.systemdScopeUnit).toMatch(/^player-one-exec-[a-z0-9-]+\.scope$/);
    }
    const childCall = spawnMock.mock.calls[1]?.[0];
    expect(childCall?.mode).toBe("child");
    if (childCall?.mode === "child") {
      expect(childCall.argv[0]).toBe("systemd-run");
      expect(childCall.systemdScopeUnit).toMatch(/^player-one-exec-[a-z0-9-]+\.scope$/);
    }
  });

  it.skipIf(!isLinux)("honors hot-reload resources.exec.scope.enabled kill switch with no restart", async () => {
    spawnMock.mockImplementation(async () => makeManagedRun({ exitCode: 0 }));

    // First call: enabled (default) -> scoped
    loadConfigMock.mockReturnValue({});
    const first = await runExecProcess({
      command: "echo one",
      workdir: process.cwd(),
      env: { PATH: "/usr/bin" },
      usePty: false,
      warnings: [],
      maxOutput: 10_000,
      pendingMaxOutput: 10_000,
      notifyOnExit: false,
      timeoutSec: 30,
      scopeProbeDeps: availableProbeDeps,
    });
    await first.promise;

    // Flip live config off -> next call runs unscoped immediately
    loadConfigMock.mockReturnValue({ resources: { exec: { scope: { enabled: false } } } } as PlayerOneConfig);
    const second = await runExecProcess({
      command: "echo two",
      workdir: process.cwd(),
      env: { PATH: "/usr/bin" },
      usePty: false,
      warnings: [],
      maxOutput: 10_000,
      pendingMaxOutput: 10_000,
      notifyOnExit: false,
      timeoutSec: 30,
      scopeProbeDeps: availableProbeDeps,
    });
    await second.promise;

    const firstCall = spawnMock.mock.calls[0]?.[0];
    const secondCall = spawnMock.mock.calls[1]?.[0];
    expect(firstCall?.mode === "child" ? firstCall.argv[0] : null).toBe("systemd-run");
    expect(secondCall?.mode === "child" ? secondCall.argv : null).toEqual(["/bin/bash", "-c", "echo two"]);
    expect(secondCall?.systemdScopeUnit).toBeUndefined();
  });

  it.skipIf(!isLinux)("NEVER retries a non-idempotent command that exits 1 with empty stderr", async () => {
    spawnMock.mockImplementationOnce(async () => makeManagedRun({ exitCode: 1 }));

    const handle = await runExecProcess({
      command: "rm foo && false",
      workdir: process.cwd(),
      env: { PATH: "/usr/bin" },
      usePty: false,
      warnings: [],
      maxOutput: 10_000,
      pendingMaxOutput: 10_000,
      notifyOnExit: false,
      timeoutSec: 30,
      scopeProbeDeps: availableProbeDeps,
    });
    const outcome = await handle.promise;

    expect(outcome.status).toBe("completed");
    expect(outcome.exitCode).toBe(1);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it.skipIf(!isLinux)(
    "retries unwrapped ONCE when systemd-run fails pre-exec (exit 1, 0 stdout, bus stderr)",
    async () => {
      spawnMock
        .mockImplementationOnce(async (input) => {
          input.onStderr?.("Failed to connect to bus: No medium found\n");
          return makeManagedRun({ exitCode: 1 });
        })
        .mockImplementationOnce(async (input) => {
          input.onStdout?.("real-output\n");
          return makeManagedRun({ exitCode: 0 });
        });

      const handle = await runExecProcess({
        command: "echo real-output",
        workdir: process.cwd(),
        env: { PATH: "/usr/bin" },
        usePty: false,
        warnings: [],
        maxOutput: 10_000,
        pendingMaxOutput: 10_000,
        notifyOnExit: false,
        timeoutSec: 30,
        scopeProbeDeps: availableProbeDeps,
      });
      const outcome = await handle.promise;

      expect(outcome.status).toBe("completed");
      expect(outcome.exitCode).toBe(0);
      expect(outcome.aggregated).toBe("real-output");
      expect(outcome.aggregated).not.toContain("Failed to connect to bus");
      expect(spawnMock).toHaveBeenCalledTimes(2);
      const secondCall = spawnMock.mock.calls[1]?.[0];
      expect(secondCall?.mode === "child" ? secondCall.argv : null).toEqual(["/bin/bash", "-c", "echo real-output"]);
      expect(secondCall?.systemdScopeUnit).toBeUndefined();
      expect(logWarnMock).toHaveBeenCalledWith(expect.stringContaining("evt=exec.scope.fallback"));
    },
  );

  it.skipIf(!isLinux)("retries unwrapped ONCE on ENOENT spawn error", async () => {
    spawnMock
      .mockRejectedValueOnce(Object.assign(new Error("spawn systemd-run ENOENT"), { code: "ENOENT" }))
      .mockImplementationOnce(async (input) => {
        input.onStdout?.("plain-ok\n");
        return makeManagedRun({ exitCode: 0 });
      });

    const handle = await runExecProcess({
      command: "echo plain-ok",
      workdir: process.cwd(),
      env: { PATH: "/usr/bin" },
      usePty: false,
      warnings: [],
      maxOutput: 10_000,
      pendingMaxOutput: 10_000,
      notifyOnExit: false,
      timeoutSec: 30,
      scopePolicy: resolveDefaultExecScopePolicy(32 * 1024 ** 3),
      scopeProbeDeps: availableProbeDeps,
    });
    const outcome = await handle.promise;

    expect(outcome.status).toBe("completed");
    expect(outcome.aggregated).toBe("plain-ok");
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it.skipIf(!isLinux)("does NOT wrap sandboxed (Docker/SSH) exec commands", async () => {
    spawnMock.mockImplementationOnce(async () => makeManagedRun({ exitCode: 0 }));

    const handle = await runExecProcess({
      command: "echo in-docker",
      workdir: process.cwd(),
      env: { PATH: "/usr/bin" },
      sandbox: {
        containerName: "sandbox-1",
        workspaceDir: process.cwd(),
        containerWorkdir: "/workspace",
      },
      usePty: false,
      warnings: [],
      maxOutput: 10_000,
      pendingMaxOutput: 10_000,
      notifyOnExit: false,
      timeoutSec: 30,
      scopeProbeDeps: availableProbeDeps,
    });
    await handle.promise;

    const call = spawnMock.mock.calls[0]?.[0];
    expect(call?.mode === "child" ? call.argv[0] : null).toBe("docker");
    expect(call?.systemdScopeUnit).toBeUndefined();
  });

  it.skipIf(!isLinux)(
    "runs scoped on a fresh config with no resources.exec block and leaves 1p.json unchanged (rollback safety)",
    async () => {
      spawnMock.mockImplementationOnce(async () => makeManagedRun({ exitCode: 0 }));

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "exec-scope-rollback-"));
      const cfgPath = path.join(tmpDir, "1p.json");
      const initialJson = `${JSON.stringify({ gateway: { port: 18789 } }, null, 2)}\n`;
      fs.writeFileSync(cfgPath, initialJson, "utf8");

      const origCfgPath = process.env.PLAYER_ONE_CONFIG_PATH;
      process.env.PLAYER_ONE_CONFIG_PATH = cfgPath;
      clearConfigCache();
      loadConfigMock.mockImplementation(() => {
        if (!realLoadConfigRef.current) {
          throw new Error("real loadConfig not captured");
        }
        return realLoadConfigRef.current();
      });

      try {
        const loaded = loadConfigMock();
        expect((loaded as { resources?: { exec?: { scope?: unknown } } }).resources?.exec?.scope).toBeUndefined();

        const handle = await runExecProcess({
          command: "echo fresh-boot",
          workdir: tmpDir,
          env: {
            PATH: "/usr/bin",
            XDG_RUNTIME_DIR: "/run/user/1000",
            DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
          },
          usePty: false,
          warnings: [],
          maxOutput: 10_000,
          pendingMaxOutput: 10_000,
          notifyOnExit: false,
          timeoutSec: 30,
          scopeProbeDeps: availableProbeDeps,
        });
        await handle.promise;

        const call = spawnMock.mock.calls[0]?.[0];
        expect(call?.mode === "child" ? call.argv[0] : null).toBe("systemd-run");
        expect(call?.systemdScopeUnit).toMatch(/^player-one-exec-[a-z0-9-]+\.scope$/);
        expect(fs.readFileSync(cfgPath, "utf8")).toBe(initialJson);
      } finally {
        if (origCfgPath === undefined) {
          delete process.env.PLAYER_ONE_CONFIG_PATH;
        } else {
          process.env.PLAYER_ONE_CONFIG_PATH = origCfgPath;
        }
        clearConfigCache();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );
});
