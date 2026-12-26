import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureRemoteAgentHome,
  REMOTE_AGENT_HOME_SCRIPT,
  resetRemoteAgentHomeInFlightForTests,
} from "./remote-home.js";
import type { AcpLaunch, AcpTransport } from "./transport.js";

/** A computer that answers the folder's process with `answer` and `code`, and records what it was asked to run. */
function computer(answer: string, code: number | null = 0) {
  const launches: AcpLaunch[] = [];
  const transport: AcpTransport = {
    open: async (launch) => {
      launches.push(launch);
      return {
        stdin: new WritableStream<Uint8Array>(),
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(answer));
            controller.close();
          },
        }),
        stop: async () => {},
        exited: Promise.resolve(code),
      };
    },
  };
  return { transport, launches };
}

describe("a harness agent's own folder on a paired computer", () => {
  it("makes it under the account's home and answers its absolute path", async () => {
    const { transport, launches } = computer("/home/sam/.player-one/agents/robin");
    expect(await ensureRemoteAgentHome({ transport, agentId: "robin" })).toBe("/home/sam/.player-one/agents/robin");
    // A fixed script and the id: no secret, no model or person's text, no shell, and no environment of this one.
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ command: "node", cwd: "/", env: {} });
    expect(launches[0]?.args).toHaveLength(3);
    expect(launches[0]?.args.slice(0, 1)).toEqual(["-e"]);
    expect(launches[0]?.args[2]).toBe("robin");
  });

  it("refuses an id that could name a path before anything starts there", async () => {
    for (const agentId of ["../robin", "a/b", "robin\\..", ".hidden", "", "Robin Smith", "x".repeat(65)]) {
      const { transport, launches } = computer("/home/sam/.player-one/agents/x");
      await expect(ensureRemoteAgentHome({ transport, agentId })).rejects.toThrow(/not an agent id/u);
      expect(launches).toEqual([]);
    }
  });

  afterEach(() => {
    resetRemoteAgentHomeInFlightForTests();
  });

  it("refuses an answer that is not the agent's folder, or a process that failed", async () => {
    for (const [answer, code] of [
      ["/etc", 0],
      ["relative/.player-one/agents/robin", 0],
      ["/home/sam/.player-one/agents/robin-evil", 0],
      ["/home/sam/.player-one/agents/robin", 1],
    ] as const) {
      await expect(
        ensureRemoteAgentHome({ transport: computer(answer, code).transport, agentId: "robin" }),
      ).rejects.toThrow(/could not be made/u);
    }
  });

  it("deduplicates concurrent in-flight calls per (node, agent) into one process launch", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const launches: AcpLaunch[] = [];
    const transport: AcpTransport = {
      open: async (launch) => {
        launches.push(launch);
        await gate;
        const agentId = launch.args[2];
        return {
          stdin: new WritableStream<Uint8Array>(),
          stdout: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(`/home/sam/.player-one/agents/${agentId}`));
              controller.close();
            },
          }),
          stop: async () => {},
          exited: Promise.resolve(0),
        };
      },
    };

    const sameA = ensureRemoteAgentHome({ transport, nodeId: "node-1", agentId: "robin" });
    const sameB = ensureRemoteAgentHome({ transport, nodeId: "node-1", agentId: "robin" });
    const otherNode = ensureRemoteAgentHome({ transport, nodeId: "node-2", agentId: "robin" });
    const otherAgent = ensureRemoteAgentHome({ transport, nodeId: "node-1", agentId: "sam" });
    release();

    await expect(Promise.all([sameA, sameB, otherNode, otherAgent])).resolves.toEqual([
      "/home/sam/.player-one/agents/robin",
      "/home/sam/.player-one/agents/robin",
      "/home/sam/.player-one/agents/robin",
      "/home/sam/.player-one/agents/sam",
    ]);
    // Two concurrent calls for (node-1, robin) shared one launch; otherNode and otherAgent ran separately.
    expect(launches).toHaveLength(3);
  });

  it("propagates a shared in-flight failure to every waiter and does not cache the failure for the next call", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const transport: AcpTransport = {
      open: async () => {
        calls += 1;
        if (calls === 1) {
          await gate;
          throw new Error("stream cap hit");
        }
        return {
          stdin: new WritableStream<Uint8Array>(),
          stdout: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("/home/sam/.player-one/agents/robin"));
              controller.close();
            },
          }),
          stop: async () => {},
          exited: Promise.resolve(0),
        };
      },
    };

    const first = ensureRemoteAgentHome({ transport, nodeId: "node-1", agentId: "robin" });
    const second = ensureRemoteAgentHome({ transport, nodeId: "node-1", agentId: "robin" });
    release();

    const [r1, r2] = await Promise.allSettled([first, second]);
    expect(r1.status).toBe("rejected");
    expect(r2.status).toBe("rejected");
    expect((r1 as PromiseRejectedResult).reason).toBe((r2 as PromiseRejectedResult).reason);
    expect(calls).toBe(1);

    // Next call starts fresh and succeeds (failure was not cached).
    expect(await ensureRemoteAgentHome({ transport, nodeId: "node-1", agentId: "robin" })).toBe(
      "/home/sam/.player-one/agents/robin",
    );
    expect(calls).toBe(2);
  });
});

describe.skipIf(process.platform === "win32")("the script that makes the folder", () => {
  /** Runs the real script in a scratch account, as `platform` when one is given. */
  function run(options: { platform?: string; before?: (home: string) => void }) {
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "remote-home-")));
    try {
      const home = path.join(scratch, "home");
      const local = path.join(home, "AppData", "Local");
      fs.mkdirSync(local, { recursive: true });
      options.before?.(home);
      const as = options.platform
        ? `Object.defineProperty(process, "platform", { value: ${JSON.stringify(options.platform)} });`
        : "";
      const answer = execFileSync(process.execPath, ["-e", `${as}${REMOTE_AGENT_HOME_SCRIPT}`, "robin"], {
        encoding: "utf8",
        env: { HOME: home, LOCALAPPDATA: local },
      });
      expect(fs.statSync(answer).isDirectory()).toBe(true);
      return path.relative(home, answer);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  it("makes it in the account's home, whatever LOCALAPPDATA says there", () => {
    expect(run({})).toBe(path.join(".player-one", "agents", "robin"));
  });

  it("makes it under LOCALAPPDATA on Windows", () => {
    expect(run({ platform: "win32" })).toBe(path.join("AppData", "Local", ".player-one", "agents", "robin"));
  });

  it("keeps a Windows agent in the folder it already has in the home when no LOCALAPPDATA folder exists", () => {
    const kept = path.join(".player-one", "agents", "robin");
    const before = (home: string) => {
      fs.mkdirSync(path.join(home, kept), { recursive: true });
    };
    expect(run({ platform: "win32", before })).toBe(kept);
  });

  it("prefers an existing LOCALAPPDATA folder on Windows even when a home folder also exists", () => {
    const inHome = path.join(".player-one", "agents", "robin");
    const inLocal = path.join("AppData", "Local", ".player-one", "agents", "robin");
    const before = (home: string) => {
      fs.mkdirSync(path.join(home, inHome), { recursive: true });
      fs.mkdirSync(path.join(home, inLocal), { recursive: true });
    };
    expect(run({ platform: "win32", before })).toBe(inLocal);
  });
});
