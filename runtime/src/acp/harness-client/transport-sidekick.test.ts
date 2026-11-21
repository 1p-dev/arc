import { afterEach, describe, expect, it } from "vitest";
import { deliverNodeProcessStreamEvent, resetNodeProcessStreamsForTests } from "../../infra/node-process-streams.js";
import {
  SIDEKICK_PROCESS_STREAM_CAP,
  SIDEKICK_PROCESS_STREAM_EXIT_EVENT,
  SIDEKICK_PROCESS_STREAM_VERBS,
} from "../../infra/sidekick-process-stream.js";
import { SidekickTransport, type SidekickTransportDeps, type SidekickTransportNode } from "./transport-sidekick.js";

const launch = { command: "npx", args: ["adapter"], env: { KEY: "harness-model-key-ENVVALUE" }, cwd: "/home/sam" };

function deps(node: SidekickTransportNode | undefined, connected = true) {
  const invoked: string[] = [];
  const value: SidekickTransportDeps = {
    node: () => node,
    connected: () => connected,
    renewMs: 60_000,
    invoke: async ({ command, params }) => {
      invoked.push(command);
      const streamId = (params as { streamId: string }).streamId;
      if (command === "process.stream.kill") {
        // As the companion does: the process ends, and its exit follows.
        void deliverNodeProcessStreamEvent("n", SIDEKICK_PROCESS_STREAM_EXIT_EVENT, {
          streamId,
          seq: 1,
          exitCode: null,
          reason: "killed",
        });
      }
      return { ok: true, payload: { streamId, pid: 1, ended: true, offset: 0 } };
    },
  };
  return { value, invoked };
}

const fullAccess: SidekickTransportNode = {
  displayName: "Sam's Mac",
  caps: ["sidekick.mode:full-access", SIDEKICK_PROCESS_STREAM_CAP],
  commands: ["shell.run", ...SIDEKICK_PROCESS_STREAM_VERBS],
};

afterEach(() => {
  resetNodeProcessStreamsForTests();
});

describe("SidekickTransport", () => {
  it("refuses plainly, before sending anything, a computer that is not connected", async () => {
    const { value, invoked } = deps(fullAccess, false);
    await expect(new SidekickTransport("n", value).open(launch)).rejects.toMatchObject({ code: "NOT_CONNECTED" });
    const missing = deps(undefined);
    await expect(new SidekickTransport("n", missing.value).open(launch)).rejects.toMatchObject({
      code: "NOT_CONNECTED",
    });
    expect([...invoked, ...missing.invoked]).toEqual([]);
  });

  it("refuses a Sidekick older than process streams, by its cap and its commands", async () => {
    for (const node of [
      { ...fullAccess, caps: ["sidekick.mode:full-access"] },
      { ...fullAccess, commands: ["shell.run", "shell.close"] },
    ]) {
      const { value, invoked } = deps(node);
      const refused = new SidekickTransport("n", value).open(launch);
      await expect(refused).rejects.toMatchObject({ code: "NO_PROCESS_STREAMS" });
      await expect(refused).rejects.toThrow(/Sam's Mac is too old/);
      expect(invoked).toEqual([]);
    }
  });

  it("refuses a computer that is not in Full access, Change things with every box ticked included", async () => {
    for (const mode of ["off", "observe", "control"]) {
      const caps = [`sidekick.mode:${mode}`, "sidekick.tool:shell", "sidekick.tool:files", SIDEKICK_PROCESS_STREAM_CAP];
      const { value, invoked } = deps({ ...fullAccess, caps });
      await expect(new SidekickTransport("n", value).open(launch)).rejects.toMatchObject({ code: "NOT_FULL_ACCESS" });
      expect(invoked).toEqual([]);
    }
  });

  it("refuses, before sending anything, a computer the node command policy keeps a stream verb from", async () => {
    const { value, invoked } = deps(fullAccess);
    value.allowed = (_node, command) =>
      command === "process.stream.key.put" ? { ok: false, reason: "command not allowlisted" } : { ok: true };
    const refused = new SidekickTransport("n", value).open(launch);
    await expect(refused).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(invoked).toEqual([]);
  });

  it("opens a process stream on a computer in Full access that carries them", async () => {
    const { value, invoked } = deps(fullAccess);
    const opened = await new SidekickTransport("n", value).open(launch);
    expect(invoked).toEqual(["process.stream.open"]);
    expect(opened.stdin).toBeInstanceOf(WritableStream);
    expect(opened.stdout).toBeInstanceOf(ReadableStream);
    await opened.stop();
    expect(invoked.at(-1)).toBe("process.stream.kill");
  });
});
