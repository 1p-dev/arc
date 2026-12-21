import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readDurablePlayerOneChromeOwner, stopDurablePlayerOneChromeOwner } from "./chrome.js";
import { hasLiveChromiumProcessGroupMember } from "./chrome.process-singleton.js";

const HOST = "test-pod";
const OWNER_PID = 4242;

function makeProfileDir(name: string, lockTarget = `${HOST}-${OWNER_PID}`): string {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `player-one-durable-${name}-`));
  fs.symlinkSync(lockTarget, path.join(userDataDir, "SingletonLock"));
  fs.symlinkSync("/tmp/.org.chromium.Chromium.socket", path.join(userDataDir, "SingletonSocket"));
  fs.symlinkSync("1234567890", path.join(userDataDir, "SingletonCookie"));
  return userDataDir;
}

// The singleton files are symlinks to targets that do not exist, so only lstat
// sees them: existsSync() follows the link and reports every one of them absent.
function singletonFileExists(userDataDir: string, name: string): boolean {
  return fs.lstatSync(path.join(userDataDir, name), { throwIfNoEntry: false }) !== undefined;
}

function managedCommandLine(userDataDir: string, cdpPort: number): string {
  return `/usr/bin/chromium --user-data-dir=${userDataDir} --remote-debugging-port=${cdpPort} --headless=new`;
}

afterEach(() => {
  vi.restoreAllMocks();
});

// The state of issue #737: the CDP websocket is down, the broker holds no handle,
// and the only facts left are the profile's lock file and the process table.
describe("durable ownership of a managed Chromium with no working websocket", () => {
  it("proves the live lock owner is ours when its command line names this profile and port", () => {
    const userDataDir = makeProfileDir("owned");

    expect(
      readDurablePlayerOneChromeOwner({
        cdpPort: 18816,
        userDataDir,
        hostname: HOST,
        isProcessAlive: (pid) => pid === OWNER_PID,
        readCommandLine: () => managedCommandLine(userDataDir, 18816),
      }),
    ).toEqual({ pid: OWNER_PID, hostname: HOST, commandLineVerified: true });
  });

  it("still claims the owner where the process table cannot be read", () => {
    const userDataDir = makeProfileDir("no-proc");

    expect(
      readDurablePlayerOneChromeOwner({
        cdpPort: 18816,
        userDataDir,
        hostname: HOST,
        isProcessAlive: () => true,
        readCommandLine: () => null,
      }),
    ).toEqual({ pid: OWNER_PID, hostname: HOST, commandLineVerified: false });
  });

  it("disowns a lock whose pid now runs something else", () => {
    const userDataDir = makeProfileDir("reused-pid");

    expect(
      readDurablePlayerOneChromeOwner({
        cdpPort: 18816,
        userDataDir,
        hostname: HOST,
        isProcessAlive: () => true,
        readCommandLine: () => "/usr/bin/postgres -D /var/lib/postgresql/data",
      }),
    ).toBeNull();
  });

  it("disowns a live browser serving another port from the same directory", () => {
    const userDataDir = makeProfileDir("other-port");

    expect(
      readDurablePlayerOneChromeOwner({
        cdpPort: 18816,
        userDataDir,
        hostname: HOST,
        isProcessAlive: () => true,
        readCommandLine: () => managedCommandLine(userDataDir, 18899),
      }),
    ).toBeNull();
  });

  it("disowns a dead pid and a lock left by another host", () => {
    const deadDir = makeProfileDir("dead");
    const foreignDir = makeProfileDir("foreign", `another-pod-${OWNER_PID}`);
    const readCommandLine = vi.fn(() => managedCommandLine(deadDir, 18816));

    expect(
      readDurablePlayerOneChromeOwner({
        cdpPort: 18816,
        userDataDir: deadDir,
        hostname: HOST,
        isProcessAlive: () => false,
        readCommandLine,
      }),
    ).toBeNull();
    expect(
      readDurablePlayerOneChromeOwner({
        cdpPort: 18816,
        userDataDir: foreignDir,
        hostname: HOST,
        isProcessAlive: () => true,
        readCommandLine,
      }),
    ).toBeNull();
    // Neither case reaches the process table: the lock already settled it.
    expect(readCommandLine).not.toHaveBeenCalled();
  });

  it("returns nothing for a profile that has never been launched", () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-durable-empty-"));

    expect(
      readDurablePlayerOneChromeOwner({
        cdpPort: 18816,
        userDataDir,
        hostname: HOST,
        isProcessAlive: () => true,
        readCommandLine: () => managedCommandLine(userDataDir, 18816),
      }),
    ).toBeNull();
  });

  it("captures the browser systemd scope unit on durable owner inspection when present", () => {
    const userDataDir = makeProfileDir("scoped");

    expect(
      readDurablePlayerOneChromeOwner({
        cdpPort: 18816,
        userDataDir,
        hostname: HOST,
        isProcessAlive: (pid) => pid === OWNER_PID,
        readCommandLine: () => managedCommandLine(userDataDir, 18816),
        readScopeUnit: () => "player-one-browser-player-one-1234abcd.scope",
      }),
    ).toEqual({
      pid: OWNER_PID,
      hostname: HOST,
      commandLineVerified: true,
      scopeUnit: "player-one-browser-player-one-1234abcd.scope",
    });
  });
});

async function withCdpHttpEndpoint(run: (params: { cdpUrl: string; stopServing: () => void }) => Promise<void>) {
  // The reported state exactly: /json/version answers, no websocket ever opens.
  let serving = true;
  const server = createServer((req, res) => {
    if (req.url === "/json/version" && serving) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/wedged" }));
      return;
    }
    res.writeHead(503);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => resolve());
    server.once("error", reject);
  });
  try {
    const { port } = server.address() as AddressInfo;
    await run({
      cdpUrl: `http://127.0.0.1:${port}`,
      stopServing: () => {
        serving = false;
      },
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function spyOnProcessSignals(params: {
  onSignal: (pid: number, signal: NodeJS.Signals) => void;
  isAlive: () => boolean;
}) {
  return vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
    if (signal === 0) {
      if (params.isAlive()) {
        return true;
      }
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    }
    params.onSignal(pid, signal as NodeJS.Signals);
    return true;
  }) as typeof process.kill);
}

describe("stopping a durably owned Chromium without a websocket", () => {
  it("signals only the browser root PID on SIGTERM, clears the singleton files, and confirms the port is free", async () => {
    const userDataDir = makeProfileDir("stop");
    let alive = true;
    expect(singletonFileExists(userDataDir, "SingletonLock")).toBe(true);

    await withCdpHttpEndpoint(async ({ cdpUrl, stopServing }) => {
      const killSpy = spyOnProcessSignals({
        isAlive: () => alive,
        onSignal: (pid, signal) => {
          if (pid === OWNER_PID && signal === "SIGTERM") {
            alive = false;
            stopServing();
          }
        },
      });

      await expect(
        stopDurablePlayerOneChromeOwner({
          owner: { pid: OWNER_PID, hostname: HOST, commandLineVerified: true },
          cdpUrl,
          userDataDir,
          timeoutMs: 500,
        }),
      ).resolves.toBe(true);

      expect(killSpy).toHaveBeenCalledWith(OWNER_PID, "SIGTERM");
      expect(killSpy).not.toHaveBeenCalledWith(-OWNER_PID, "SIGTERM");
      expect(killSpy).not.toHaveBeenCalledWith(-OWNER_PID, "SIGKILL");
    });

    for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
      expect(singletonFileExists(userDataDir, name)).toBe(false);
    }
  });

  it("escalates SIGKILL to the process group and refuses to claim a stop the process survived", async () => {
    const userDataDir = makeProfileDir("stubborn");

    await withCdpHttpEndpoint(async ({ cdpUrl }) => {
      const killSpy = spyOnProcessSignals({ isAlive: () => true, onSignal: () => {} });

      await expect(
        stopDurablePlayerOneChromeOwner({
          owner: { pid: OWNER_PID, hostname: HOST, commandLineVerified: true },
          cdpUrl,
          userDataDir,
          timeoutMs: 60,
        }),
      ).resolves.toBe(false);

      expect(killSpy).toHaveBeenCalledWith(OWNER_PID, "SIGTERM");
      expect(killSpy).not.toHaveBeenCalledWith(-OWNER_PID, "SIGTERM");
      expect(killSpy).toHaveBeenCalledWith(-OWNER_PID, "SIGKILL");
    });

    // A browser still holding the profile keeps its lock: nothing was cleared.
    expect(singletonFileExists(userDataDir, "SingletonLock")).toBe(true);
  });

  it("stops the durable owner's systemd scope only on SIGKILL escalation", async () => {
    const cleanDir = makeProfileDir("scope-clean");
    const escalatedDir = makeProfileDir("scope-escalated");
    const stopScope = vi.fn<(scopeUnit: string) => Promise<boolean>>(async () => true);

    await withCdpHttpEndpoint(async ({ cdpUrl, stopServing }) => {
      let alive = true;
      spyOnProcessSignals({
        isAlive: () => alive,
        onSignal: (pid, signal) => {
          if (pid === OWNER_PID && signal === "SIGTERM") {
            alive = false;
            stopServing();
          }
        },
      });

      await expect(
        stopDurablePlayerOneChromeOwner({
          owner: {
            pid: OWNER_PID,
            hostname: HOST,
            commandLineVerified: true,
            scopeUnit: "player-one-browser-player-one-1111aaaa.scope",
          },
          cdpUrl,
          userDataDir: cleanDir,
          timeoutMs: 200,
          stopScope,
        }),
      ).resolves.toBe(true);
      expect(stopScope).not.toHaveBeenCalled();
    });

    await withCdpHttpEndpoint(async ({ cdpUrl, stopServing }) => {
      let alive = true;
      const events: string[] = [];
      spyOnProcessSignals({
        isAlive: () => alive,
        onSignal: (pid, signal) => {
          events.push(`${pid}:${signal}`);
        },
      });
      stopScope.mockImplementationOnce(async (unit: string) => {
        events.push(`scope-stop:${unit}`);
        alive = false;
        stopServing();
        return true;
      });

      await expect(
        stopDurablePlayerOneChromeOwner({
          owner: {
            pid: OWNER_PID,
            hostname: HOST,
            commandLineVerified: true,
            scopeUnit: "player-one-browser-player-one-2222bbbb.scope",
          },
          cdpUrl,
          userDataDir: escalatedDir,
          timeoutMs: 80,
          stopScope,
        }),
      ).resolves.toBe(true);
      expect(events).toEqual([
        `${OWNER_PID}:SIGTERM`,
        `${-OWNER_PID}:SIGKILL`,
        "scope-stop:player-one-browser-player-one-2222bbbb.scope",
      ]);
    });
  });

  it.runIf(process.platform !== "win32")(
    "escalates SIGKILL to the process group when a detached helper outlives the root on SIGTERM",
    async () => {
      // Real detached process group: root exits on SIGTERM while its child
      // stays alive in the same pgid (mirrors a hung GPU/renderer helper).
      const proc = spawn("sh", ["-c", "sleep 300 & exec sleep 300"], {
        detached: true,
        stdio: "ignore",
      });
      const rootPid = proc.pid;
      if (!rootPid) {
        throw new Error("failed to spawn detached helper group");
      }
      const userDataDir = makeProfileDir("straggler-helper", `${HOST}-${rootPid}`);
      const killSpy = vi.spyOn(process, "kill");
      try {
        // Wait briefly for the background sleep child to fork into the group.
        await new Promise((resolve) => setTimeout(resolve, 100));
        await withCdpHttpEndpoint(async ({ cdpUrl, stopServing }) => {
          proc.once("exit", () => stopServing());
          await expect(
            stopDurablePlayerOneChromeOwner({
              owner: { pid: rootPid, hostname: HOST, commandLineVerified: true },
              cdpUrl,
              userDataDir,
              timeoutMs: 800,
            }),
          ).resolves.toBe(true);
        });

        expect(killSpy).toHaveBeenCalledWith(rootPid, "SIGTERM");
        expect(killSpy).not.toHaveBeenCalledWith(-rootPid, "SIGTERM");
        expect(killSpy).toHaveBeenCalledWith(-rootPid, "SIGKILL");
        expect(hasLiveChromiumProcessGroupMember(rootPid)).not.toBe(true);
        expect(singletonFileExists(userDataDir, "SingletonLock")).toBe(false);
      } finally {
        try {
          process.kill(-rootPid, "SIGKILL");
        } catch {
          // Group already reaped.
        }
        fs.rmSync(userDataDir, { recursive: true, force: true });
      }
    },
  );
});
