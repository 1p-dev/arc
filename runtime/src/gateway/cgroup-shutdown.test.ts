import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveOwnSystemdServiceCgroupProcsPath, terminateSystemdCgroupChildren } from "./cgroup-shutdown.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createFakeCgroupEnv(params: {
  procSelfCgroupContent?: string;
  serviceCgroupRelPath?: string;
  procsContent?: string;
  siblingCgroupRelPath?: string;
  siblingProcsContent?: string;
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p1-cgroup-shutdown-"));
  tempDirs.push(root);
  const procSelfCgroupPath = path.join(root, "proc-self-cgroup");
  const cgroupRoot = path.join(root, "sys-fs-cgroup");
  if (params.procSelfCgroupContent !== undefined) {
    fs.writeFileSync(procSelfCgroupPath, params.procSelfCgroupContent, "utf8");
  }
  let procsPath: string | null = null;
  if (params.serviceCgroupRelPath && params.procsContent !== undefined) {
    const dir = path.join(cgroupRoot, params.serviceCgroupRelPath);
    fs.mkdirSync(dir, { recursive: true });
    procsPath = path.join(dir, "cgroup.procs");
    fs.writeFileSync(procsPath, params.procsContent, "utf8");
  }
  if (params.siblingCgroupRelPath && params.siblingProcsContent !== undefined) {
    const dir = path.join(cgroupRoot, params.siblingCgroupRelPath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "cgroup.procs"), params.siblingProcsContent, "utf8");
  }
  return { root, procSelfCgroupPath, cgroupRoot, procsPath };
}

describe("terminateSystemdCgroupChildren", () => {
  // pii-ok: systemd user cgroup path, not an email
  const serviceRel = "/user.slice/user-1000.slice/user@1000.service/app.slice/player-one-gateway.service"; // pii-ok

  it("SIGTERMs every pid in our own service cgroup.procs except self, parent, and pid 1, and exits early once they vanish", async () => {
    const env = createFakeCgroupEnv({
      procSelfCgroupContent: `0::${serviceRel}\n`,
      serviceCgroupRelPath: serviceRel,
      procsContent: "1\n100\n101\n200\n201\n",
      siblingCgroupRelPath: "/user.slice/user-1000.slice/user@1000.service/app.slice/other.service", // pii-ok
      siblingProcsContent: "999\n",
    });

    const alive = new Set([100, 101, 200, 201, 999]);
    const termSignals: number[] = [];
    let clock = 1_000;
    const sleeps: number[] = [];

    const result = await terminateSystemdCgroupChildren({
      platform: "linux",
      procSelfCgroupPath: env.procSelfCgroupPath,
      cgroupRoot: env.cgroupRoot,
      selfPid: 101,
      parentPid: 100,
      waitMs: 2_000,
      pollMs: 50,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
        // Simulate 200 and 201 exiting after the first poll tick.
        alive.delete(200);
        alive.delete(201);
        fs.writeFileSync(env.procsPath!, "100\n101\n", "utf8");
      },
      killProcess: (pid, signal) => {
        if (signal === "SIGTERM") {
          termSignals.push(pid);
          return;
        }
        if (!alive.has(pid)) {
          const err = new Error("ESRCH") as NodeJS.ErrnoException;
          err.code = "ESRCH";
          throw err;
        }
      },
    });

    expect(result.cgroupProcsPath).toBe(env.procsPath);
    expect(termSignals).toEqual([200, 201]);
    expect(termSignals).not.toContain(1);
    expect(termSignals).not.toContain(100);
    expect(termSignals).not.toContain(101);
    expect(termSignals).not.toContain(999);
    expect(result.signaledPids).toEqual([200, 201]);
    expect(result.remainingPids).toEqual([]);
    expect(sleeps).toEqual([50]);
  });

  it("caps waiting at waitMs when a stubborn child stays in cgroup.procs", async () => {
    const env = createFakeCgroupEnv({
      procSelfCgroupContent: `0::${serviceRel}\n`,
      serviceCgroupRelPath: serviceRel,
      procsContent: "100\n101\n305\n",
    });

    let clock = 0;
    let sleepTotal = 0;
    const termSignals: number[] = [];

    const result = await terminateSystemdCgroupChildren({
      platform: "linux",
      procSelfCgroupPath: env.procSelfCgroupPath,
      cgroupRoot: env.cgroupRoot,
      selfPid: 101,
      parentPid: 100,
      waitMs: 2_000,
      pollMs: 500,
      now: () => clock,
      sleep: async (ms) => {
        sleepTotal += ms;
        clock += ms;
      },
      killProcess: (pid, signal) => {
        if (signal === "SIGTERM") {
          termSignals.push(pid);
        }
      },
    });

    expect(termSignals).toEqual([305]);
    expect(result.remainingPids).toEqual([305]);
    expect(sleepTotal).toBe(2_000);
  });

  it("is a complete no-op off Linux, off systemd, in root cgroup, in a user .scope, or when cgroup.procs is missing", async () => {
    const killSpy = vi.fn();

    // Non-Linux
    const envMac = createFakeCgroupEnv({
      procSelfCgroupContent: `0::${serviceRel}\n`,
      serviceCgroupRelPath: serviceRel,
      procsContent: "100\n101\n200\n",
    });
    expect(
      await terminateSystemdCgroupChildren({
        platform: "darwin",
        procSelfCgroupPath: envMac.procSelfCgroupPath,
        cgroupRoot: envMac.cgroupRoot,
        killProcess: killSpy,
      }),
    ).toEqual({ cgroupProcsPath: null, signaledPids: [], remainingPids: [] });

    // Missing /proc/self/cgroup
    const envMissing = createFakeCgroupEnv({});
    expect(
      await terminateSystemdCgroupChildren({
        platform: "linux",
        procSelfCgroupPath: envMissing.procSelfCgroupPath,
        cgroupRoot: envMissing.cgroupRoot,
        killProcess: killSpy,
      }),
    ).toEqual({ cgroupProcsPath: null, signaledPids: [], remainingPids: [] });

    // Root cgroup `/` (Docker / Kubernetes)
    const envContainer = createFakeCgroupEnv({
      procSelfCgroupContent: "0::/\n",
      serviceCgroupRelPath: "/",
      procsContent: "1\n42\n",
    });
    expect(
      resolveOwnSystemdServiceCgroupProcsPath({
        platform: "linux",
        procSelfCgroupPath: envContainer.procSelfCgroupPath,
        cgroupRoot: envContainer.cgroupRoot,
      }),
    ).toBeNull();

    // Interactive login `.scope` (must never touch operator's shell)
    const envScope = createFakeCgroupEnv({
      procSelfCgroupContent: "0::/user.slice/user-1000.slice/session-2.scope\n",
      serviceCgroupRelPath: "/user.slice/user-1000.slice/session-2.scope",
      procsContent: "100\n101\n200\n",
    });
    expect(
      resolveOwnSystemdServiceCgroupProcsPath({
        platform: "linux",
        procSelfCgroupPath: envScope.procSelfCgroupPath,
        cgroupRoot: envScope.cgroupRoot,
      }),
    ).toBeNull();

    // Traversal path rejected
    const envTraversal = createFakeCgroupEnv({
      procSelfCgroupContent: "0::/user.slice/../other.service\n",
      serviceCgroupRelPath: "/other.service",
      procsContent: "200\n",
    });
    expect(
      resolveOwnSystemdServiceCgroupProcsPath({
        platform: "linux",
        procSelfCgroupPath: envTraversal.procSelfCgroupPath,
        cgroupRoot: envTraversal.cgroupRoot,
      }),
    ).toBeNull();

    // Service path exists in /proc/self/cgroup but cgroup.procs file does not exist
    const envNoProcs = createFakeCgroupEnv({
      procSelfCgroupContent: `0::${serviceRel}\n`,
    });
    expect(
      await terminateSystemdCgroupChildren({
        platform: "linux",
        procSelfCgroupPath: envNoProcs.procSelfCgroupPath,
        cgroupRoot: envNoProcs.cgroupRoot,
        killProcess: killSpy,
      }),
    ).toEqual({ cgroupProcsPath: null, signaledPids: [], remainingPids: [] });

    expect(killSpy).not.toHaveBeenCalled();
  });

  it("skips live host cgroup sweeps under test runners (VITEST / NODE_ENV=test)", async () => {
    const killSpy = vi.fn();
    expect(resolveOwnSystemdServiceCgroupProcsPath({ platform: "linux", env: { VITEST: "true" } })).toBeNull();
    expect(resolveOwnSystemdServiceCgroupProcsPath({ platform: "linux", env: { NODE_ENV: "test" } })).toBeNull();
    expect(
      await terminateSystemdCgroupChildren({
        platform: "linux",
        env: { VITEST: "true" },
        killProcess: killSpy,
      }),
    ).toEqual({ cgroupProcsPath: null, signaledPids: [], remainingPids: [] });
    expect(killSpy).not.toHaveBeenCalled();
  });

  it("refuses to sweep a foreign systemd .service cgroup when ancestors above parent live in it (e.g. CI runner)", async () => {
    const runnerRel = "/system.slice/actions.runner.service";
    const env = createFakeCgroupEnv({
      procSelfCgroupContent: `0::${runnerRel}\n`,
      serviceCgroupRelPath: runnerRel,
      // Runner.Listener (500) -> Runner.Worker (600) -> bash (700) -> vitest (800) -> worker (801)
      procsContent: "500\n600\n700\n800\n801\n802\n",
    });
    const parents = new Map<number, number>([
      [801, 800],
      [800, 700],
      [700, 600],
      [600, 500],
      [500, 1],
    ]);
    const killSpy = vi.fn();

    const result = await terminateSystemdCgroupChildren({
      platform: "linux",
      procSelfCgroupPath: env.procSelfCgroupPath,
      cgroupRoot: env.cgroupRoot,
      selfPid: 801,
      parentPid: 800,
      readParentPid: (pid) => parents.get(pid) ?? null,
      killProcess: killSpy,
    });

    expect(result).toEqual({ cgroupProcsPath: null, signaledPids: [], remainingPids: [] });
    expect(killSpy).not.toHaveBeenCalled();
  });

  it("enforces PLAYER_ONE_SYSTEMD_UNIT when set and still sweeps a 1-hop wrapper gateway service", async () => {
    const runnerRel = "/system.slice/actions.runner.service";
    const runnerEnv = createFakeCgroupEnv({
      procSelfCgroupContent: `0::${runnerRel}\n`,
      serviceCgroupRelPath: runnerRel,
      procsContent: "100\n101\n200\n",
    });
    expect(
      resolveOwnSystemdServiceCgroupProcsPath({
        platform: "linux",
        procSelfCgroupPath: runnerEnv.procSelfCgroupPath,
        cgroupRoot: runnerEnv.cgroupRoot,
        env: { PLAYER_ONE_SYSTEMD_UNIT: "player-one-gateway.service" },
      }),
    ).toBeNull();

    // Real gateway under a 1-hop wrapper: systemd (50, outside cgroup) -> wrapper (100) -> gateway (101) -> child (200).
    const gwEnv = createFakeCgroupEnv({
      procSelfCgroupContent: `0::${serviceRel}\n`,
      serviceCgroupRelPath: serviceRel,
      procsContent: "100\n101\n200\n",
    });
    const parents = new Map<number, number>([
      [101, 100],
      [100, 50],
      [50, 1],
    ]);
    const signaled: number[] = [];
    const result = await terminateSystemdCgroupChildren({
      platform: "linux",
      procSelfCgroupPath: gwEnv.procSelfCgroupPath,
      cgroupRoot: gwEnv.cgroupRoot,
      env: { PLAYER_ONE_SYSTEMD_UNIT: "player-one-gateway.service" },
      selfPid: 101,
      parentPid: 100,
      waitMs: 50,
      pollMs: 10,
      readParentPid: (pid) => parents.get(pid) ?? null,
      killProcess: (pid, signal) => {
        if (signal === "SIGTERM") {
          signaled.push(pid);
          fs.writeFileSync(gwEnv.procsPath!, "100\n101\n", "utf8");
        }
      },
    });
    expect(result.cgroupProcsPath).toBe(gwEnv.procsPath);
    expect(signaled).toEqual([200]);
    expect(result.remainingPids).toEqual([]);
  });

  it("delivers a real SIGTERM to a child listed in fake cgroup.procs so it can clean up its lock file before exit", async () => {
    if (process.platform !== "linux") {
      return;
    }
    const env = createFakeCgroupEnv({
      procSelfCgroupContent: `0::${serviceRel}\n`,
      serviceCgroupRelPath: serviceRel,
      procsContent: "",
    });
    const lockFile = path.join(env.root, "index.lock");
    const childCode = `
      const fs = require("node:fs");
      fs.writeFileSync(${JSON.stringify(lockFile)}, "locked");
      process.on("SIGTERM", () => {
        try { fs.unlinkSync(${JSON.stringify(lockFile)}); } catch {}
        process.exit(0);
      });
      console.log("READY");
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ["-e", childCode], { stdio: ["ignore", "pipe", "pipe"] });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("child did not become ready")), 4_000);
        child.stdout.once("data", () => {
          clearTimeout(timer);
          resolve();
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`child exited early with code ${String(code)}`));
        });
      });
      expect(fs.existsSync(lockFile)).toBe(true);
      fs.writeFileSync(env.procsPath!, `${process.ppid}\n${process.pid}\n${child.pid}\n`, "utf8");

      const result = await terminateSystemdCgroupChildren({
        platform: "linux",
        procSelfCgroupPath: env.procSelfCgroupPath,
        cgroupRoot: env.cgroupRoot,
        waitMs: 2_000,
        pollMs: 25,
      });

      expect(result.signaledPids).toEqual([child.pid]);
      expect(result.remainingPids).toEqual([]);
      expect(fs.existsSync(lockFile)).toBe(false);
    } finally {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
  });
});
