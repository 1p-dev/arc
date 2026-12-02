// buildAgentRuntimeBaseEnv forwards the whole environment minus platform
// credentials under the legacy-compatible profile (the deliberate compatibility
// runtime for pre-vault installs). The clean-environment test below asserts the
// strict allowlist, so the profile must be pinned: getVaultInstallationProfile
// reads the process env when no marker file exists. Same pattern as
// runtime/src/agents/mcp-stdio.test.ts.
process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE = "vault-native";

import { EventEmitter } from "node:events";
import * as fsSync from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isHostAppProcessAlive, readProcessStartTime } from "../../runtime/src/agents/tools/host-app/process-alive.js";
import { markHostAppsGatewayShuttingDown } from "../../runtime/src/agents/tools/host-app/shutdown-state.js";
import {
  __resetSupervisorForTests,
  appLogs,
  appRuntime,
  defaultSpawn,
  launchApp,
  restartApp,
  signalAllHostAppsForGatewayShutdownSync,
  stopAllHostAppsForGatewayShutdown,
  stopApp,
  type AppMountView,
  type SpawnedChild,
  type SupervisorDeps,
} from "../../runtime/src/agents/tools/host-app/supervisor.js";
import type { AppState } from "../../runtime/src/agents/tools/host-app/types.js";

/** A controllable fake child: emit "exit" by hand, or via kill(). */
class FakeChild extends EventEmitter {
  pid = 4321;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  kill(signal?: NodeJS.Signals): void {
    this.killed = true;
    this.emit("exit", null, signal ?? "SIGTERM");
  }
}

function appMount(overrides: Partial<AppMountView> = {}): AppMountView {
  return {
    id: "site1",
    name: "Demo",
    app: {
      argv: ["node", "server.js"],
      port: 5173,
      autostart: true,
      respawn: { maxRetries: 3, windowMs: 600_000 },
    },
    ...overrides,
  };
}

interface Harness {
  deps: SupervisorDeps;
  children: FakeChild[];
  states: AppState[];
  notifies: string[];
  spawnCount(): number;
}

function harness(children: FakeChild[]): Harness {
  const states: AppState[] = [];
  const notifies: string[] = [];
  let spawned = 0;
  const deps: SupervisorDeps = {
    spawn: () => {
      const c = children[spawned] ?? new FakeChild();
      spawned++;
      return c as unknown as SpawnedChild;
    },
    resolveCwd: async () => "/tmp/app",
    persistAppState: async (_id, s) => {
      states.push(s);
    },
    notifyOwner: async (_m, msg) => {
      notifies.push(msg);
    },
    now: () => 1_000, // constant -> every exit is a rapid crash
    random: () => 0.5, // no jitter
    log: () => undefined,
  };
  return { deps, children, states, notifies, spawnCount: () => spawned };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  __resetSupervisorForTests();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("host-app supervisor", () => {
  it("launches an app and reports it running", async () => {
    const h = harness([new FakeChild()]);
    const res = await launchApp(appMount(), h.deps);
    expect(res).toEqual({ pid: 4321 });
    expect(h.spawnCount()).toBe(1);
    expect(appRuntime("site1").running).toBe(true);
    expect(h.states.at(-1)?.status).toBe("running");
  });

  it("launches the exact argv as the gateway user with a clean environment", async () => {
    vi.stubEnv("PLAYER_ONE_GATEWAY_TOKEN", "broad-gateway-secret");
    vi.stubEnv("OPENAI_API_KEY", "provider-secret");
    const child = new FakeChild();
    const h = harness([child]);
    const spawn = vi.fn(
      (_argv: string[], _opts: { cwd?: string; env?: Record<string, string> }) => child as unknown as SpawnedChild,
    );
    const prepareLaunch = vi.fn(async (input: Parameters<NonNullable<SupervisorDeps["prepareLaunch"]>>[0]) => ({
      command: input.argv[0]!,
      args: input.argv.slice(1),
      cwd: input.cwd,
      env: { ...input.env, PREPARED: "1" },
      runtimeIdentity: "uid:1000",
      runtimeUid: 1000,
    }));
    h.deps.spawn = spawn;
    h.deps.prepareLaunch = prepareLaunch;
    h.deps.resolveWorkspaceRoot = async () => "/workspaces/alpha";

    const mount = appMount({
      ownerAgentId: "alpha",
      app: {
        argv: ["node", "server.js", "--port", "5173"],
        env: { APP_MODE: "production" },
        port: 5173,
        autostart: true,
        respawn: { maxRetries: 3, windowMs: 600_000 },
      },
    });
    await launchApp(mount, h.deps);

    expect(prepareLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        argv: ["node", "server.js", "--port", "5173"],
        cwd: "/tmp/app",
      }),
    );
    const preparedEnv = prepareLaunch.mock.calls[0]?.[0].env;
    expect(preparedEnv.APP_MODE).toBe("production");
    expect(preparedEnv.PLAYER_ONE_GATEWAY_TOKEN).toBeUndefined();
    expect(preparedEnv.OPENAI_API_KEY).toBeUndefined();
    expect(spawn).toHaveBeenCalledWith(
      ["node", "server.js", "--port", "5173"],
      expect.objectContaining({
        cwd: "/tmp/app",
        env: expect.objectContaining({
          APP_MODE: "production",
          PREPARED: "1",
        }),
      }),
    );
    const spawnedEnv = spawn.mock.calls[0]?.[1].env;
    expect(spawnedEnv?.PLAYER_ONE_GATEWAY_TOKEN).toBeUndefined();
    expect(spawnedEnv?.OPENAI_API_KEY).toBeUndefined();
  });

  it("fails closed when an app requests a credential", async () => {
    const h = harness([new FakeChild()]);
    const mount = appMount({
      app: {
        argv: ["node", "server.js"],
        env: { PLAYER_ONE_GATEWAY_TOKEN: "requested-secret" },
        port: 5173,
        autostart: true,
        respawn: { maxRetries: 3, windowMs: 600_000 },
      },
    });

    await expect(launchApp(mount, h.deps)).resolves.toEqual({
      error: expect.stringContaining("PLAYER_ONE_GATEWAY_TOKEN"),
    });
    expect(h.spawnCount()).toBe(0);
    expect(h.states.at(-1)?.status).toBe("failed");
  });

  it("is idempotent while already running", async () => {
    const h = harness([new FakeChild(), new FakeChild()]);
    await launchApp(appMount(), h.deps);
    await launchApp(appMount(), h.deps);
    expect(h.spawnCount()).toBe(1);
  });

  it("respawns on crash up to the cap, then gives up and notifies the owner", async () => {
    const children = [new FakeChild(), new FakeChild(), new FakeChild(), new FakeChild()];
    const h = harness(children);
    const mount = appMount();

    await launchApp(mount, h.deps);
    expect(h.spawnCount()).toBe(1);

    // 3 rapid crashes -> 3 respawns (maxRetries = 3).
    for (let i = 0; i < 3; i++) {
      children[i].emit("exit", 1, null);
      await vi.runAllTimersAsync();
    }
    expect(h.spawnCount()).toBe(4);

    // 4th rapid crash exceeds the cap -> give up.
    children[3].emit("exit", 1, null);
    await vi.runAllTimersAsync();

    expect(h.spawnCount()).toBe(4); // no further respawn
    expect(h.notifies).toHaveLength(1);
    expect(h.notifies[0]).toContain("site"); // a ported app is described as a site
    expect(h.states.at(-1)?.status).toBe("failed");
    expect(appRuntime("site1").running).toBe(false);
  });

  it("supervises a portless background service and describes it as one when giving up", async () => {
    const children = [new FakeChild(), new FakeChild(), new FakeChild(), new FakeChild()];
    const h = harness(children);
    // No port: a daemon like tailscaled. Same supervision contract as a server.
    const mount = appMount({
      id: "svc1",
      name: "tailscaled",
      app: {
        argv: ["tailscaled", "--tun=userspace-networking"],
        autostart: true,
        respawn: { maxRetries: 3, windowMs: 600_000 },
      },
    });

    const res = await launchApp(mount, h.deps);
    expect(res).toEqual({ pid: 4321 });
    expect(appRuntime("svc1").running).toBe(true);
    expect(h.states.at(-1)?.status).toBe("running");

    for (let i = 0; i < 3; i++) {
      children[i].emit("exit", 1, null);
      await vi.runAllTimersAsync();
    }
    children[3].emit("exit", 1, null);
    await vi.runAllTimersAsync();

    expect(h.states.at(-1)?.status).toBe("failed");
    expect(h.notifies).toHaveLength(1);
    expect(h.notifies[0]).toContain("background service");
    expect(h.notifies[0]).not.toContain("site");
  });

  it("does not respawn after an intentional stop", async () => {
    const child = new FakeChild();
    const h = harness([child]);
    await launchApp(appMount(), h.deps);

    await stopApp("site1", h.deps);
    await vi.runAllTimersAsync();

    expect(child.killed).toBe(true);
    expect(h.spawnCount()).toBe(1);
    expect(h.states.at(-1)?.status).toBe("stopped");
    expect(appRuntime("site1").running).toBe(false);
  });

  it("restart clears state and relaunches", async () => {
    const h = harness([new FakeChild(), new FakeChild()]);
    const mount = appMount();
    await launchApp(mount, h.deps);
    const res = await restartApp(mount, h.deps);
    await vi.runAllTimersAsync();
    expect(res).toHaveProperty("pid");
    expect(h.spawnCount()).toBe(2);
    expect(appRuntime("site1").running).toBe(true);
  });

  it("captures child output into a tailable log buffer", async () => {
    const child = new FakeChild();
    const h = harness([child]);
    await launchApp(appMount(), h.deps);
    child.stdout.emit("data", "listening on :5173\nready\n");
    child.stderr.emit("data", "a warning\n");
    expect(appLogs("site1")).toEqual(["listening on :5173", "ready", "a warning"]);
  });

  it("counts a non-duplicate short exit 0 (e.g. unreachable token store) under the cap instead of writing stopped", async () => {
    const children = [new FakeChild(), new FakeChild(), new FakeChild(), new FakeChild()];
    const h = harness(children);
    let nowMs = 1_000;
    h.deps.now = () => nowMs;
    const mount = appMount({
      id: "router1",
      name: "cliproxyapi-local",
      app: {
        argv: ["/opt/bin/cli-proxy-api", "-config", "config.yaml"],
        autostart: true,
        respawn: { maxRetries: 2, windowMs: 600_000 },
      },
    });

    await launchApp(mount, h.deps);
    // Simulate CLIProxyAPI exiting 0 after 2s because its token store is unreachable.
    for (let i = 0; i < 3; i++) {
      nowMs += 2_000;
      children[i]!.stderr.emit("data", "failed to build proxy service: token store unreachable\n");
      children[i]!.emit("exit", 0, null);
      await vi.runAllTimersAsync();
    }

    expect(h.spawnCount()).toBe(3); // initial + 2 retries, then give-up
    expect(h.states.some((s) => s.status === "stopped")).toBe(false);
    expect(h.states.at(-1)?.status).toBe("failed");
    expect(h.notifies).toHaveLength(1);
  });

  it("treats a duplicate launch exiting with address-in-use as non-crash and keeps registry running", async () => {
    const child = new FakeChild();
    child.pid = 7002;
    const h = harness([child]);
    const mount = appMount({
      id: "router-dup",
      name: "cliproxyapi-local",
      app: {
        argv: ["/opt/bin/cli-proxy-api", "-config", "config.yaml"],
        autostart: true,
        respawn: { maxRetries: 3, windowMs: 600_000 },
      },
      appState: { status: "running", pid: 7001, pidStartTime: "12345678" },
    });

    await launchApp(mount, h.deps);
    child.stderr.emit("data", "listen tcp 127.0.0.1:8317: bind: address already in use\n");
    child.emit("exit", 1, null);
    await vi.runAllTimersAsync();

    expect(h.spawnCount()).toBe(1);
    expect(h.notifies).toHaveLength(0);
    expect(h.states.some((s) => s.status === "failed")).toBe(false);
    expect(h.states.at(-1)?.status).toBe("running");
    expect(h.states.at(-1)?.pidStartTime).toBe("12345678");
  });

  it("waits for an async-exiting child to exit before restartApp spawns the replacement", async () => {
    class AsyncFakeChild extends EventEmitter {
      pid: number;
      stdout = new EventEmitter();
      stderr = new EventEmitter();
      signals: Array<NodeJS.Signals | undefined> = [];
      constructor(pid: number) {
        super();
        this.pid = pid;
      }
      kill(signal?: NodeJS.Signals): void {
        this.signals.push(signal);
        if (signal === "SIGTERM") {
          setTimeout(() => {
            this.emit("exit", null, "SIGTERM");
          }, 50);
        }
      }
    }

    const first = new AsyncFakeChild(1001);
    const second = new AsyncFakeChild(1002);
    const events: string[] = [];
    first.on("exit", () => events.push("first-exited"));

    const h = harness([first as unknown as FakeChild, second as unknown as FakeChild]);
    const origSpawn = h.deps.spawn;
    h.deps.spawn = (argv, opts) => {
      events.push(`spawn-${h.spawnCount() + 1}`);
      return origSpawn(argv, opts);
    };

    const mount = appMount({ id: "async-restart" });
    await launchApp(mount, h.deps);
    expect(appRuntime("async-restart")).toMatchObject({ running: true, pid: 1001 });

    const restartPromise = restartApp(mount, h.deps);
    await vi.advanceTimersByTimeAsync(100);
    const res = await restartPromise;

    expect(res).toEqual({ pid: 1002 });
    expect(events).toEqual(["spawn-1", "first-exited", "spawn-2"]);
    expect(appRuntime("async-restart")).toMatchObject({ running: true, pid: 1002 });
    expect(h.states.at(-1)?.status).toBe("running");
  });

  it("escalates to SIGKILL when an app ignores SIGTERM during restartApp", async () => {
    class StubbornFakeChild extends EventEmitter {
      pid: number;
      stdout = new EventEmitter();
      stderr = new EventEmitter();
      signals: Array<NodeJS.Signals | undefined> = [];
      constructor(pid: number) {
        super();
        this.pid = pid;
      }
      kill(signal?: NodeJS.Signals): void {
        this.signals.push(signal);
        if (signal === "SIGKILL") {
          setTimeout(() => {
            this.emit("exit", null, "SIGKILL");
          }, 10);
        }
      }
    }

    const first = new StubbornFakeChild(2001);
    const second = new StubbornFakeChild(2002);
    const h = harness([first as unknown as FakeChild, second as unknown as FakeChild]);
    const mount = appMount({ id: "stubborn-restart" });

    await launchApp(mount, h.deps);
    const restartPromise = restartApp(mount, h.deps);
    await vi.advanceTimersByTimeAsync(10_000);
    const res = await restartPromise;

    expect(first.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(res).toEqual({ pid: 2002 });
    expect(appRuntime("stubborn-restart")).toMatchObject({ running: true, pid: 2002 });
    expect(h.states.at(-1)?.status).toBe("running");
  });

  it("fails closed without spawning a duplicate if the old process ignores both SIGTERM and SIGKILL", async () => {
    class UnkillableFakeChild extends EventEmitter {
      pid = 3001;
      stdout = new EventEmitter();
      stderr = new EventEmitter();
      signals: Array<NodeJS.Signals | undefined> = [];
      kill(signal?: NodeJS.Signals): void {
        this.signals.push(signal);
      }
    }

    const first = new UnkillableFakeChild();
    const second = new FakeChild();
    const h = harness([first as unknown as FakeChild, second]);
    h.deps.stopGraceMs = 200;
    h.deps.killGraceMs = 100;
    const mount = appMount({ id: "unkillable-restart" });

    await launchApp(mount, h.deps);
    const restartPromise = restartApp(mount, h.deps);
    await vi.advanceTimersByTimeAsync(500);
    const res = await restartPromise;

    expect(first.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(res).toHaveProperty("error");
    expect(h.spawnCount()).toBe(1);
  });

  it("single-flights concurrent launchApp calls for the same app id", async () => {
    const child = new FakeChild();
    child.pid = 5001;
    const h = harness([child, new FakeChild()]);
    let releaseCwd!: () => void;
    h.deps.resolveCwd = () =>
      new Promise<string>((resolve) => {
        releaseCwd = () => resolve("/tmp/app");
      });

    const mount = appMount({ id: "single-flight-app" });
    const p1 = launchApp(mount, h.deps);
    const p2 = launchApp(mount, h.deps);
    releaseCwd();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(h.spawnCount()).toBe(1);
    expect(r1).toEqual({ pid: 5001 });
    expect(r2).toEqual({ pid: 5001 });
  });

  it("reuses a verified live original pid instead of spawning a duplicate", async () => {
    const h = harness([new FakeChild()]);
    h.deps.isProcessAlive = (pid) => pid === 8317;
    const mount = appMount({
      id: "already-live",
      appState: { status: "failed", pid: 8317, lastError: "stale" },
    });

    const res = await launchApp(mount, h.deps);
    expect(res).toEqual({ pid: 8317 });
    expect(h.spawnCount()).toBe(0);
    expect(h.states.at(-1)?.status).toBe("running");
  });

  it("does not let a stale child's late exit clobber a newer live child or registry", async () => {
    const first = new FakeChild();
    first.pid = 6001;
    const second = new FakeChild();
    second.pid = 6002;
    const h = harness([first, second]);
    const mount = appMount({ id: "stale-exit" });

    // Simulate first launched, then replaced by second (e.g. kill without immediate exit).
    first.kill = () => {
      // ignore kill; emit exit late after second is running
    };
    await launchApp(mount, h.deps);
    // Replace entry directly via restart with zero grace so second wouldn't normally spawn;
    // instead simulate stale exit by launching first, then emitting a delayed exit on a superseded child.
    __resetSupervisorForTests();
    await launchApp(mount, h.deps);
    expect(appRuntime("stale-exit")).toMatchObject({ running: true, pid: 6002 });

    const statesBefore = h.states.length;
    first.emit("exit", 1, null);
    await vi.runAllTimersAsync();

    expect(appRuntime("stale-exit")).toMatchObject({ running: true, pid: 6002 });
    expect(h.states.length).toBe(statesBefore);
  });

  it("treats gateway shutdown signals as non-crash without writing stopped so next boot autostarts", async () => {
    const child = new FakeChild();
    const h = harness([child]);
    let triggerShutdown: (() => void) | undefined;
    const origSpawn = h.deps.spawn;
    h.deps.spawn = (argv, opts) => {
      triggerShutdown = opts.onShutdownSignal;
      return origSpawn(argv, opts);
    };

    await launchApp(appMount({ id: "shutdown-app" }), h.deps);
    expect(h.states.at(-1)?.status).toBe("running");

    triggerShutdown?.();
    child.emit("exit", null, "SIGTERM");
    await vi.runAllTimersAsync();

    expect(h.spawnCount()).toBe(1);
    expect(appRuntime("shutdown-app").running).toBe(false);
    // Durable status stays "running" (never "stopped", "crashed", or "failed")
    // so a container or systemd restart brings the app right back on boot.
    expect(h.states.at(-1)?.status).toBe("running");
    expect(h.states.at(-1)?.restartsInWindow ?? 0).toBe(0);
  });

  it("never hits the crash cap across six rapid gateway stops under a minute apart", async () => {
    const children = Array.from({ length: 7 }, () => new FakeChild());
    const h = harness(children);
    let nowMs = 1_000;
    h.deps.now = () => nowMs;
    let triggerShutdown: (() => void) | undefined;
    const origSpawn = h.deps.spawn;
    h.deps.spawn = (argv, opts) => {
      triggerShutdown = opts.onShutdownSignal;
      return origSpawn(argv, opts);
    };

    const mount = appMount({
      id: "rapid-rolls-router",
      app: {
        argv: ["/opt/bin/cli-proxy-api", "-config", "config.yaml"],
        autostart: true,
        respawn: { maxRetries: 5, windowMs: 600_000 },
      },
    });

    // Simulate 6 rapid gateway stops 5s apart (< 60s FAST_EXIT_RESET_MS, > maxRetries=5),
    // alternating SIGTERM signal exits and clean code=0 exits (as cli-proxy-api does on SIGTERM).
    for (let i = 0; i < 6; i++) {
      await launchApp(mount, h.deps);
      nowMs += 5_000;
      triggerShutdown?.();
      if (i % 2 === 0) {
        children[i]!.emit("exit", 0, null);
      } else {
        children[i]!.emit("exit", null, "SIGTERM");
      }
      await vi.runAllTimersAsync();

      const last = h.states.at(-1);
      expect(last?.status).toBe("running");
      expect(last?.restartsInWindow ?? 0).toBe(0);
      // Carry forward persisted state to the next boot just as site-mounts.json does.
      mount.appState = last ? { ...last } : undefined;
      __resetSupervisorForTests();
    }

    // 7th boot still comes back cleanly with zero recorded crashes.
    const seventh = await launchApp(mount, h.deps);
    expect(seventh).not.toHaveProperty("error");
    expect(h.states.at(-1)?.status).toBe("running");
    expect(h.states.at(-1)?.restartsInWindow ?? 0).toBe(0);
    expect(h.notifies).toHaveLength(0);
  });

  it("refuses to claim stopped or spawn a colliding copy for an adopted unsupervised pid", async () => {
    const h = harness([new FakeChild()]);
    h.deps.isProcessAlive = (pid) => pid === 8317;
    const mount = appMount({
      id: "adopted-router",
      app: {
        argv: ["/opt/bin/cli-proxy-api", "-config", "config.yaml"],
        autostart: true,
        respawn: { maxRetries: 5, windowMs: 600_000 },
      },
      appState: { status: "running", pid: 8317 },
    });
    h.deps.resolveMount = (id) => (id === mount.id ? mount : undefined);

    const stopRes = await stopApp(mount.id, h.deps);
    expect(stopRes).toMatchObject({ error: expect.stringContaining("unsupervised as pid 8317") });
    expect(h.states.some((s) => s.status === "stopped")).toBe(false);

    const restartRes = await restartApp(mount, h.deps);
    expect(restartRes).toMatchObject({ error: expect.stringContaining("unsupervised as pid 8317") });
    expect(h.spawnCount()).toBe(0);
  });

  it("respawns an app killed by SIGHUP when gateway is not shutting down, and preserves running on run-loop stop", async () => {
    const first = new FakeChild();
    const second = new FakeChild();
    const h = harness([first, second]);
    const mount = appMount({ id: "sighup-app" });

    await launchApp(mount, h.deps);
    // SIGHUP does not shut down the gateway -> must respawn.
    first.emit("exit", null, "SIGHUP");
    await vi.runAllTimersAsync();
    expect(h.spawnCount()).toBe(2);
    expect(appRuntime("sighup-app").running).toBe(true);

    // Real gateway stop (run-loop request("stop")) -> preserves durable running with no respawn.
    markHostAppsGatewayShuttingDown();
    second.emit("exit", 0, null);
    await vi.runAllTimersAsync();
    expect(h.spawnCount()).toBe(2);
    expect(h.states.at(-1)?.status).toBe("running");
  });

  it("persists stopped when stopApp lands while handleExit is awaiting a crashed write", async () => {
    const first = new FakeChild();
    const second = new FakeChild();
    const h = harness([first, second]);
    h.deps.isPortOccupied = async () => false;
    let crashedWriteStartedResolve!: () => void;
    const crashedWriteStarted = new Promise<void>((resolve) => {
      crashedWriteStartedResolve = resolve;
    });
    let releaseCrashedWrite!: () => void;
    const origPersist = h.deps.persistAppState;
    h.deps.persistAppState = async (id, state) => {
      if (state.status === "crashed") {
        crashedWriteStartedResolve();
        await new Promise<void>((resolve) => {
          releaseCrashedWrite = resolve;
        });
      }
      await origPersist(id, state);
    };

    const mount = appMount({ id: "race-stop" });
    await launchApp(mount, h.deps);
    first.emit("exit", 1, null);
    await crashedWriteStarted;

    const stopPromise = stopApp("race-stop", h.deps);
    releaseCrashedWrite();
    await stopPromise;

    expect(h.states.at(-1)?.status).toBe("stopped");
  });

  it("rejects mismatched start time and loose substring matches in isHostAppProcessAlive", () => {
    if (process.platform !== "linux") {
      return;
    }
    const startTime = readProcessStartTime(process.pid);
    expect(startTime).toBeDefined();
    const cmdFirst = fsSync.readFileSync(`/proc/${process.pid}/cmdline`, "utf-8").split("\0")[0] ?? "";
    const cmdBase = path.basename(cmdFirst);
    expect(cmdBase.length).toBeGreaterThan(2);
    // Mismatched start time (e.g. recycled PID from a previous container) must fail immediately.
    expect(isHostAppProcessAlive(process.pid, [cmdBase], "0")).toBe(false);
    // Loose substring must not match (exact basename only).
    expect(isHostAppProcessAlive(process.pid, [cmdBase.slice(1)], startTime)).toBe(false);
    // Exact command match with valid start time succeeds.
    expect(isHostAppProcessAlive(process.pid, [cmdBase], startTime)).toBe(true);
  });

  it("keeps a defaultSpawn child alive across SIGTERM until post-drain gateway shutdown runs", async () => {
    vi.useRealTimers();
    const mount = appMount({
      id: "drain-router",
      name: "cliproxyapi-local",
      app: {
        argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        autostart: true,
        respawn: { maxRetries: 5, windowMs: 600_000 },
      },
    });
    const states: AppState[] = [];
    const deps: SupervisorDeps = {
      spawn: defaultSpawn,
      resolveCwd: async () => process.cwd(),
      prepareLaunch: async ({ argv, cwd, env }) => ({ command: argv[0]!, args: argv.slice(1), cwd, env }),
      persistAppState: async (_id, state) => {
        states.push({ ...state });
      },
      notifyOwner: async () => {},
      now: () => Date.now(),
      random: () => 0.5,
    };

    const launched = await launchApp(mount, deps);
    expect("pid" in launched && typeof launched.pid === "number").toBe(true);
    const pid = "pid" in launched ? launched.pid! : -1;

    try {
      // Simulate gateway receiving SIGTERM at t = 0 ms while STOP_DRAIN_MS is active.
      // Attach a no-op listener so emitting SIGTERM in-process does not kill vitest.
      const noop = () => {};
      process.on("SIGTERM", noop);
      try {
        process.emit("SIGTERM", "SIGTERM");
      } finally {
        process.off("SIGTERM", noop);
      }

      // Give the child a moment to react if anything forwarded SIGTERM at t = 0 ms.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(appRuntime(mount.id).running).toBe(true);
      expect(() => process.kill(pid, 0)).not.toThrow();

      // Post-drain teardown from server-close.ts stops the child cleanly without writing "stopped".
      await stopAllHostAppsForGatewayShutdown({ graceMs: 1_500, killGraceMs: 500 });
      expect(appRuntime(mount.id).running).toBe(false);
      expect(states.at(-1)?.status).toBe("running");
      expect(states.some((s) => s.status === "stopped")).toBe(false);
    } finally {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  });

  it("cancels pending respawn timers and blocks late launches once gateway shutdown starts", async () => {
    const first = new FakeChild();
    const second = new FakeChild();
    const h = harness([first, second]);
    h.deps.isPortOccupied = async () => false;
    const mount = appMount({ id: "respawn-cancel" });

    await launchApp(mount, h.deps);
    first.emit("exit", 1, null);
    for (let i = 0; i < 10 && !appRuntime(mount.id).awaitingRespawn; i += 1) {
      await Promise.resolve();
    }
    expect(appRuntime(mount.id).awaitingRespawn).toBe(true);

    await stopAllHostAppsForGatewayShutdown({ graceMs: 200, killGraceMs: 100 });
    await vi.runAllTimersAsync();
    expect(h.spawnCount()).toBe(1);
    expect(appRuntime(mount.id).awaitingRespawn).toBe(false);

    const late = await launchApp(mount, h.deps);
    expect("error" in late).toBe(true);
    expect(h.spawnCount()).toBe(1);
  });

  it("signals live children synchronously on force-exit without writing stopped", async () => {
    const child = new FakeChild();
    const killSpy = vi.spyOn(child, "kill");
    const h = harness([child]);
    const mount = appMount({ id: "force-exit-router" });

    await launchApp(mount, h.deps);
    signalAllHostAppsForGatewayShutdownSync();
    await vi.runAllTimersAsync();

    expect(killSpy).toHaveBeenCalledWith("SIGTERM");
    expect(h.states.at(-1)?.status).toBe("running");
    expect(h.states.some((s) => s.status === "stopped")).toBe(false);
  });
});
