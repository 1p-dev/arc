import { describe, expect, it } from "vitest";
import { ensureRemoteAgentHome } from "./remote-home.js";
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
});
