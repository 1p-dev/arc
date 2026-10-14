import { afterEach, describe, expect, it, vi } from "vitest";
import { captureFullEnv } from "../test-utils/env.js";
import { SUPERVISOR_HINT_ENV_VARS } from "./supervisor-markers.js";

const spawnMock = vi.hoisted(() => vi.fn());
const triggerPlayerOneRestartMock = vi.hoisted(() => vi.fn());
const scheduleDetachedLaunchdRestartHandoffMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));
vi.mock("./restart.js", () => ({
  triggerPlayerOneRestart: (...args: unknown[]) => triggerPlayerOneRestartMock(...args),
}));
vi.mock("../daemon/launchd-restart-handoff.js", () => ({
  scheduleDetachedLaunchdRestartHandoff: (...args: unknown[]) => scheduleDetachedLaunchdRestartHandoffMock(...args),
}));

import {
  canRestartWithFreshProcess,
  clearFreshProcessRequirementForTests,
  requireFreshProcessOnRestart,
  restartGatewayProcessWithFreshPid,
} from "./process-respawn.js";

const originalArgv = [...process.argv];
const originalExecArgv = [...process.execArgv];
const envSnapshot = captureFullEnv();
const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");

function setPlatform(platform: string) {
  if (!originalPlatformDescriptor) {
    return;
  }
  Object.defineProperty(process, "platform", {
    ...originalPlatformDescriptor,
    value: platform,
  });
}

afterEach(() => {
  envSnapshot.restore();
  process.argv = [...originalArgv];
  process.execArgv = [...originalExecArgv];
  spawnMock.mockClear();
  triggerPlayerOneRestartMock.mockClear();
  scheduleDetachedLaunchdRestartHandoffMock.mockReset();
  scheduleDetachedLaunchdRestartHandoffMock.mockReturnValue({ ok: true, pid: 8123 });
  if (originalPlatformDescriptor) {
    Object.defineProperty(process, "platform", originalPlatformDescriptor);
  }
});

function clearSupervisorHints() {
  for (const key of SUPERVISOR_HINT_ENV_VARS) {
    delete process.env[key];
  }
}

function expectLaunchdSupervisedWithoutKickstart(params?: { launchJobLabel?: string; detailContains?: string }) {
  setPlatform("darwin");
  if (params?.launchJobLabel) {
    process.env.LAUNCH_JOB_LABEL = params.launchJobLabel;
  }
  process.env.PLAYER_ONE_LAUNCHD_LABEL = "ai.player-one.gateway";
  const result = restartGatewayProcessWithFreshPid();
  expect(result.mode).toBe("supervised");
  if (params?.detailContains) {
    expect(result.detail).toContain(params.detailContains);
  }
  expect(scheduleDetachedLaunchdRestartHandoffMock).toHaveBeenCalledWith({
    env: process.env,
    mode: "start-after-exit",
    waitForPid: process.pid,
  });
  expect(triggerPlayerOneRestartMock).not.toHaveBeenCalled();
  expect(spawnMock).not.toHaveBeenCalled();
}

describe("restartGatewayProcessWithFreshPid", () => {
  it("returns disabled when PLAYER_ONE_NO_RESPAWN is set", () => {
    process.env.PLAYER_ONE_NO_RESPAWN = "1";
    const result = restartGatewayProcessWithFreshPid();
    expect(result.mode).toBe("disabled");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("returns supervised when launchd hints are present on macOS (no kickstart)", () => {
    clearSupervisorHints();
    expectLaunchdSupervisedWithoutKickstart({
      launchJobLabel: "ai.player-one.gateway",
      detailContains: "launchd restart handoff",
    });
  });

  it("returns supervised on macOS when launchd label is set (no kickstart)", () => {
    expectLaunchdSupervisedWithoutKickstart({ launchJobLabel: "ai.player-one.gateway" });
  });

  it("launchd supervisor never returns failed regardless of triggerPlayerOneRestart outcome", () => {
    clearSupervisorHints();
    setPlatform("darwin");
    process.env.PLAYER_ONE_LAUNCHD_LABEL = "ai.player-one.gateway";
    // Even if triggerPlayerOneRestart *would* fail, launchd path must not call it.
    triggerPlayerOneRestartMock.mockReturnValue({
      ok: false,
      method: "launchctl",
      detail: "Bootstrap failed: 5: Input/output error",
    });
    const result = restartGatewayProcessWithFreshPid();
    expect(result.mode).toBe("supervised");
    expect(result.mode).not.toBe("failed");
    expect(triggerPlayerOneRestartMock).not.toHaveBeenCalled();
  });

  it("falls back to plain supervised exit when launchd handoff scheduling fails", () => {
    clearSupervisorHints();
    setPlatform("darwin");
    process.env.XPC_SERVICE_NAME = "ai.player-one.gateway";
    scheduleDetachedLaunchdRestartHandoffMock.mockReturnValue({
      ok: false,
      detail: "spawn failed",
    });

    const result = restartGatewayProcessWithFreshPid();

    expect(result).toEqual({
      mode: "supervised",
      detail: "launchd exit fallback (spawn failed)",
    });
    expect(triggerPlayerOneRestartMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("does not schedule kickstart on non-darwin platforms", () => {
    setPlatform("linux");
    process.env.INVOCATION_ID = "abc123";
    process.env.PLAYER_ONE_LAUNCHD_LABEL = "ai.player-one.gateway";

    const result = restartGatewayProcessWithFreshPid();

    expect(result.mode).toBe("supervised");
    expect(triggerPlayerOneRestartMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("returns supervised when XPC_SERVICE_NAME is set by launchd", () => {
    clearSupervisorHints();
    setPlatform("darwin");
    process.env.XPC_SERVICE_NAME = "ai.player-one.gateway";
    const result = restartGatewayProcessWithFreshPid();
    expect(result.mode).toBe("supervised");
    expect(triggerPlayerOneRestartMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("spawns detached child with current exec argv", () => {
    delete process.env.PLAYER_ONE_NO_RESPAWN;
    clearSupervisorHints();
    setPlatform("linux");
    process.execArgv = ["--import", "tsx"];
    process.argv = ["/usr/local/bin/node", "/repo/dist/index.js", "gateway", "run"];
    spawnMock.mockReturnValue({ pid: 4242, unref: vi.fn() });

    const result = restartGatewayProcessWithFreshPid();

    expect(result).toEqual({ mode: "spawned", pid: 4242 });
    expect(spawnMock).toHaveBeenCalledWith(
      process.execPath,
      ["--import", "tsx", "/repo/dist/index.js", "gateway", "run"],
      expect.objectContaining({
        detached: true,
        stdio: "inherit",
      }),
    );
  });

  it("returns supervised when PLAYER_ONE_LAUNCHD_LABEL is set (stock launchd plist)", () => {
    clearSupervisorHints();
    expectLaunchdSupervisedWithoutKickstart();
  });

  it("returns supervised when PLAYER_ONE_SYSTEMD_UNIT is set", () => {
    clearSupervisorHints();
    setPlatform("linux");
    process.env.PLAYER_ONE_SYSTEMD_UNIT = "player-one-gateway.service";
    const result = restartGatewayProcessWithFreshPid();
    expect(result.mode).toBe("supervised");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("returns supervised when Player One runtime task markers are set on Windows", () => {
    clearSupervisorHints();
    setPlatform("win32");
    process.env.PLAYER_ONE_SERVICE_MARKER = "player-one";
    process.env.PLAYER_ONE_SERVICE_KIND = "gateway";
    triggerPlayerOneRestartMock.mockReturnValue({ ok: true, method: "schtasks" });
    const result = restartGatewayProcessWithFreshPid();
    expect(result.mode).toBe("supervised");
    expect(triggerPlayerOneRestartMock).toHaveBeenCalledOnce();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("keeps generic service markers out of non-Windows supervisor detection", () => {
    clearSupervisorHints();
    setPlatform("linux");
    process.env.PLAYER_ONE_SERVICE_MARKER = "player-one";
    process.env.PLAYER_ONE_SERVICE_KIND = "gateway";
    spawnMock.mockReturnValue({ pid: 4242, unref: vi.fn() });

    const result = restartGatewayProcessWithFreshPid();

    expect(result).toEqual({ mode: "spawned", pid: 4242 });
    expect(triggerPlayerOneRestartMock).not.toHaveBeenCalled();
  });

  it("returns disabled on Windows without Scheduled Task markers", () => {
    clearSupervisorHints();
    setPlatform("win32");

    const result = restartGatewayProcessWithFreshPid();

    expect(result.mode).toBe("disabled");
    expect(result.detail).toContain("Scheduled Task");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("ignores node task script hints for gateway restart detection on Windows", () => {
    clearSupervisorHints();
    setPlatform("win32");
    process.env.PLAYER_ONE_TASK_SCRIPT = "C:\\player-one\\node.cmd";
    process.env.PLAYER_ONE_TASK_SCRIPT_NAME = "node.cmd";
    process.env.PLAYER_ONE_SERVICE_MARKER = "player-one";
    process.env.PLAYER_ONE_SERVICE_KIND = "node";

    const result = restartGatewayProcessWithFreshPid();

    expect(result.mode).toBe("disabled");
    expect(triggerPlayerOneRestartMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("returns failed when spawn throws", () => {
    delete process.env.PLAYER_ONE_NO_RESPAWN;
    clearSupervisorHints();
    setPlatform("linux");

    spawnMock.mockImplementation(() => {
      throw new Error("spawn failed");
    });
    const result = restartGatewayProcessWithFreshPid();
    expect(result.mode).toBe("failed");
    expect(result.detail).toContain("spawn failed");
  });
});

describe("a restart that must be a fresh process (a full backup restore)", () => {
  afterEach(() => {
    clearFreshProcessRequirementForTests();
  });

  it("ends the process in a supervised container, where the container restart brings the fresh one", () => {
    clearSupervisorHints();
    setPlatform("linux");
    process.env.PLAYER_ONE_NO_RESPAWN = "1";
    process.env.KUBERNETES_SERVICE_HOST = "10.0.0.1";
    // Control: without the requirement a container restart stays in-process.
    expect(restartGatewayProcessWithFreshPid().mode).toBe("disabled");

    requireFreshProcessOnRestart("backup restore imp1");
    const result = restartGatewayProcessWithFreshPid();
    expect(result.mode).toBe("supervised");
    expect(result.detail).toContain("backup restore imp1");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("honours the tenant wrapper's PLAYER_ONE_SUPERVISED the same way", () => {
    clearSupervisorHints();
    setPlatform("linux");
    process.env.PLAYER_ONE_NO_RESPAWN = "1";
    delete process.env.KUBERNETES_SERVICE_HOST;
    process.env.PLAYER_ONE_SUPERVISED = "1";
    requireFreshProcessOnRestart("backup restore imp1");
    expect(restartGatewayProcessWithFreshPid().mode).toBe("supervised");
  });

  it("cannot get a fresh process for an unsupervised run with respawn disabled, and says so", () => {
    clearSupervisorHints();
    setPlatform("linux");
    process.env.PLAYER_ONE_NO_RESPAWN = "1";
    delete process.env.KUBERNETES_SERVICE_HOST;
    delete process.env.PLAYER_ONE_SUPERVISED;
    requireFreshProcessOnRestart("backup restore imp1");
    expect(restartGatewayProcessWithFreshPid().mode).toBe("disabled");
    expect(canRestartWithFreshProcess()).toBe(false);
  });

  it("can when respawn is allowed or a container supervises the process", () => {
    clearSupervisorHints();
    setPlatform("linux");
    delete process.env.PLAYER_ONE_NO_RESPAWN;
    expect(canRestartWithFreshProcess()).toBe(true);
    process.env.PLAYER_ONE_NO_RESPAWN = "1";
    process.env.KUBERNETES_SERVICE_HOST = "10.0.0.1";
    expect(canRestartWithFreshProcess()).toBe(true);
  });
});
