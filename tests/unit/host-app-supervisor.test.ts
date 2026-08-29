// buildAgentRuntimeBaseEnv forwards the whole environment minus platform
// credentials under the legacy-compatible profile (the deliberate compatibility
// runtime for pre-vault installs). The clean-environment test below asserts the
// strict allowlist, so the profile must be pinned: getVaultInstallationProfile
// reads the process env when no marker file exists. Same pattern as
// easyclaw/src/agents/mcp-stdio.test.ts.
process.env.EASY_VAULT_INSTALLATION_PROFILE = "vault-native";

import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  __resetSupervisorForTests,
  appLogs,
  appRuntime,
  launchApp,
  restartApp,
  stopApp,
  type AppMountView,
  type SpawnedChild,
  type SupervisorDeps,
} from "../../easyclaw/src/agents/tools/host-app/supervisor.js";
import type { AppState } from "../../easyclaw/src/agents/tools/host-app/types.js";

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

  it("uses the owner principal, exact transport argv and a clean environment", async () => {
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "broad-gateway-secret");
    vi.stubEnv("OPENAI_API_KEY", "provider-secret");
    const child = new FakeChild();
    const h = harness([child]);
    const spawn = vi.fn(
      (_argv: string[], _opts: { cwd?: string; env?: Record<string, string> }) =>
        child as unknown as SpawnedChild,
    );
    const prepareLaunch = vi.fn(
      async (input: Parameters<NonNullable<SupervisorDeps["prepareLaunch"]>>[0]) => ({
        mode: "isolated" as const,
        identityStatus: "isolated" as const,
        command: "ssh",
        args: ["easy_alpha@127.0.0.1", "remote-command"],
        cwd: input.cwd,
        env: {
          ...input.env,
          HOME: "/data/agent-runtime/alpha",
          USER: "easy_alpha",
        },
        runtimeIdentity: "runtime:alpha",
        runtimeUid: 23001,
      }),
    );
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
        principalId: "alpha",
        argv: ["node", "server.js", "--port", "5173"],
        cwd: "/tmp/app",
        workspaceRoot: "/workspaces/alpha",
        requireIsolation: true,
      }),
    );
    const preparedEnv = prepareLaunch.mock.calls[0]?.[0].env;
    expect(preparedEnv.APP_MODE).toBe("production");
    expect(preparedEnv.OPENCLAW_GATEWAY_TOKEN).toBeUndefined();
    expect(preparedEnv.OPENAI_API_KEY).toBeUndefined();
    expect(spawn).toHaveBeenCalledWith(
      ["ssh", "easy_alpha@127.0.0.1", "remote-command"],
      expect.objectContaining({
        cwd: "/tmp/app",
        env: expect.objectContaining({
          APP_MODE: "production",
          HOME: "/data/agent-runtime/alpha",
          USER: "easy_alpha",
        }),
      }),
    );
    const spawnedEnv = spawn.mock.calls[0]?.[1].env;
    expect(spawnedEnv?.OPENCLAW_GATEWAY_TOKEN).toBeUndefined();
    expect(spawnedEnv?.OPENAI_API_KEY).toBeUndefined();
  });

  it("fails closed when an app requests a credential", async () => {
    const h = harness([new FakeChild()]);
    const mount = appMount({
      app: {
        argv: ["node", "server.js"],
        env: { OPENCLAW_GATEWAY_TOKEN: "requested-secret" },
        port: 5173,
        autostart: true,
        respawn: { maxRetries: 3, windowMs: 600_000 },
      },
    });

    await expect(launchApp(mount, h.deps)).resolves.toEqual({
      error: expect.stringContaining("OPENCLAW_GATEWAY_TOKEN"),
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
});
