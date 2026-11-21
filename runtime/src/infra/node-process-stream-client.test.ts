import { afterEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock("../logging/subsystem.js", () => {
  const record = (...args: unknown[]) => {
    logged.lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  };
  const logger = { info: record, warn: record, error: record, debug: record, trace: record, child: () => logger };
  return { createSubsystemLogger: () => logger };
});

import {
  openNodeProcessStream,
  processStreamLogTag,
  type NodeProcessStreamDeps,
} from "./node-process-stream-client.js";
import {
  deliverNodeProcessStreamEvent,
  nodeProcessStreamCount,
  resetNodeProcessStreamsForTests,
} from "./node-process-streams.js";
import { SIDEKICK_PROCESS_STREAM_EXIT_EVENT, SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT } from "./sidekick-process-stream.js";

const NODE = "node-a";
const KEY = "harness-model-key-ENVVALUE-c0ffee";

type Call = { command: string; params: Record<string, unknown> };

/**
 * A computer: it answers the four verbs as the companion does, keeps what was
 * written to the process's input, and emits output through the registry.
 */
function fakeComputer(opts: { writeLimit?: number } = {}) {
  const calls: Call[] = [];
  const keys = new Map<string, string>();
  const input: Buffer[] = [];
  let written = 0;
  let seq = 0;
  let streamId = "";
  const state = { connected: true, failNext: 0, lostAnswers: 0, forgetInput: false };
  const emit = async (data: string) => {
    seq += 1;
    return deliverNodeProcessStreamEvent(NODE, SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT, {
      streamId,
      seq,
      stream: "stdout",
      data: Buffer.from(data).toString("base64"),
    });
  };
  const exit = async (exitCode: number | null, reason = "exited") => {
    seq += 1;
    return deliverNodeProcessStreamEvent(NODE, SIDEKICK_PROCESS_STREAM_EXIT_EVENT, {
      streamId,
      seq,
      exitCode,
      signal: null,
      reason,
    });
  };
  const deps: NodeProcessStreamDeps = {
    connected: () => state.connected,
    reconnectWindowMs: 2_000,
    renewMs: 100,
    invoke: async ({ command, params }) => {
      const p = params as Record<string, unknown>;
      calls.push({ command, params: p });
      if (state.failNext > 0) {
        state.failNext -= 1;
        return { ok: false, error: { code: "UNAVAILABLE", message: "node disconnected" } };
      }
      if (command === "process.stream.open") {
        streamId = p.streamId as string;
        // Output before the answer: the id was registered, so it lands.
        await emit("ready\n");
        return { ok: true, payload: { streamId, pid: 4242 } };
      }
      if (command === "process.stream.write") {
        const data = Buffer.from(p.data as string, "base64");
        const offset = p.offset as number;
        if (state.forgetInput) {
          written = 0;
          input.length = 0;
          state.forgetInput = false;
        }
        if (offset > written) {
          return {
            ok: false,
            error: { code: "SIDEKICK_STREAM_OFFSET", message: "gap" },
            payload: { error: { code: "SIDEKICK_STREAM_OFFSET", details: { expected: written } } },
          };
        }
        const fresh = data.subarray(written - offset).subarray(0, opts.writeLimit ?? data.length);
        input.push(fresh);
        written += fresh.length;
        if (state.lostAnswers > 0) {
          state.lostAnswers -= 1;
          return { ok: false, error: { code: "TIMEOUT", message: "node invoke timed out" } };
        }
        return { ok: true, payload: { streamId, offset: written } };
      }
      if (command === "process.stream.key.put") {
        keys.set(p.name as string, Buffer.from(p.data as string, "base64").toString());
        return { ok: true, payload: { streamId, path: `/keys/${streamId}/${p.name as string}` } };
      }
      if (command === "process.stream.key.remove") {
        return { ok: true, payload: { streamId, removed: keys.delete(p.name as string) } };
      }
      if (command === "process.stream.kill") {
        void exit(null, "killed");
        return { ok: true, payload: { streamId, ended: true } };
      }
      return { ok: true, payload: { streamId } };
    },
  };
  return { deps, calls, keys, input: () => Buffer.concat(input).toString(), state, emit, exit, id: () => streamId };
}

const launch = { command: "npx", args: ["adapter", "--flag"], env: { ANTHROPIC_API_KEY: KEY }, cwd: "/home/sam/agent" };

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) {
    parts.push(Buffer.from(chunk));
  }
  return Buffer.concat(parts).toString();
}

afterEach(() => {
  resetNodeProcessStreamsForTests();
  logged.lines.length = 0;
});

describe("openNodeProcessStream", () => {
  it("names the stream, registers it before the open, and carries both ways", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    const open = computer.calls[0];
    expect(open.command).toBe("process.stream.open");
    expect(open.params).toMatchObject({ streamId: stream.streamId, command: "npx", cwd: "/home/sam/agent" });
    expect(open.params.env).toEqual({ ANTHROPIC_API_KEY: KEY });
    const writer = stream.stdin.getWriter();
    await writer.write(Buffer.from("hello\n"));
    await writer.write(Buffer.from("again\n"));
    await vi.waitFor(() => expect(computer.input()).toBe("hello\nagain\n"));
    await computer.emit("pong\n");
    await computer.exit(0);
    expect(await readAll(stream.stdout)).toBe("ready\npong\n");
    expect(await stream.exited).toBe(0);
    expect(stream.endReason()).toBe("exited");
    expect(nodeProcessStreamCount()).toBe(0);
  });

  it("never logs the environment, the arguments or what the stream carries", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    const writer = stream.stdin.getWriter();
    await writer.write(Buffer.from("SECRET-PROMPT-BODY"));
    await vi.waitFor(() => expect(computer.input()).toBe("SECRET-PROMPT-BODY"));
    await stream.stop();
    const all = logged.lines.join("\n");
    expect(all).toContain(processStreamLogTag(stream.streamId));
    for (const secret of [KEY, "--flag", "SECRET-PROMPT-BODY", "ready", "/home/sam/agent", stream.streamId]) {
      expect(all).not.toContain(secret);
    }
  });

  it("sends the rest after a short answer, and a resend after a lost answer lands once", async () => {
    const computer = fakeComputer({ writeLimit: 3 });
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    const writer = stream.stdin.getWriter();
    await writer.write(Buffer.from("abcdefgh"));
    await vi.waitFor(() => expect(computer.input()).toBe("abcdefgh"));
    const offsets = computer.calls
      .filter((c) => c.command === "process.stream.write" && c.params.data !== "")
      .map((c) => c.params.offset);
    expect(offsets.slice(0, 3)).toEqual([0, 3, 6]);
    // The write lands and its answer is lost: the resend from the old offset
    // is skipped on the computer, so nothing is written twice.
    computer.state.lostAnswers = 1;
    await writer.write(Buffer.from("XY"));
    await vi.waitFor(() => expect(computer.input()).toBe("abcdefghXY"));
    await stream.stop();
  });

  it("ends the stream when the computer's input is behind what it acknowledged", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    const writer = stream.stdin.getWriter();
    await writer.write(Buffer.from("once"));
    await vi.waitFor(() => expect(computer.input()).toBe("once"));
    // The computer now says its input is at 0 although 4 bytes were
    // acknowledged: bytes are missing, so the stream cannot go on.
    computer.state.forgetInput = true;
    await writer.write(Buffer.from("more")).catch(() => {});
    await vi.waitFor(() => expect(stream.endReason()).toBe("refused"));
    expect(await stream.exited).toBeNull();
  });

  it("waits out a short drop and goes on from where the input was", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    computer.state.connected = false;
    computer.state.failNext = 2;
    const writer = stream.stdin.getWriter();
    const writing = writer.write(Buffer.from("through the drop"));
    setTimeout(() => {
      computer.state.connected = true;
    }, 600);
    await writing;
    await vi.waitFor(() => expect(computer.input()).toBe("through the drop"), { timeout: 4_000 });
    expect(stream.endReason()).toBeUndefined();
    await stream.stop();
  });

  it("gives the stream up when the computer does not come back in the window", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    computer.state.connected = false;
    computer.state.failNext = 1_000;
    expect(await stream.exited).toBeNull();
    expect(stream.endReason()).toBe("lost");
    await expect(readAll(stream.stdout)).rejects.toThrow();
    expect(nodeProcessStreamCount()).toBe(0);
  }, 10_000);

  it("renews the lease with empty writes while the input is idle", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    await new Promise((resolve) => setTimeout(resolve, 450));
    const renewals = computer.calls.filter((c) => c.command === "process.stream.write" && c.params.data === "");
    expect(renewals.length).toBeGreaterThanOrEqual(3);
    expect(renewals.every((c) => c.params.offset === 0)).toBe(true);
    await stream.stop();
  });

  it("closes the input once everything written has gone", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    const writer = stream.stdin.getWriter();
    await writer.write(Buffer.from("last words"));
    await writer.close();
    await vi.waitFor(() => expect(computer.calls.some((c) => c.command === "process.stream.close")).toBe(true));
    expect(computer.input()).toBe("last words");
    await stream.stop();
  });

  it("stops by asking the computer, and reports how it ended", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    await stream.stop();
    expect(computer.calls.at(-1)).toMatchObject({ command: "process.stream.kill", params: { graceMs: 2_000 } });
    expect(await stream.exited).toBeNull();
    expect(stream.endReason()).toBe("killed");
    await expect(stream.stdin.getWriter().write(Buffer.from("after"))).rejects.toThrow();
  });

  it("hands the process a key as a file, answers its path, and takes it away again", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    const key = "vault-key-material-1f2e";
    const path = await stream.putKey("model.key", Buffer.from(key));
    expect(path).toBe(`/keys/${stream.streamId}/model.key`);
    expect(computer.keys.get("model.key")).toBe(key);
    expect(await stream.removeKey("model.key")).toBe(true);
    expect(await stream.removeKey("model.key")).toBe(false);
    await stream.stop();
    expect(logged.lines.join("\n")).not.toContain(key);
    expect(logged.lines.join("\n")).not.toContain("model.key");
  });

  it("refuses a key name that is a path, and an oversized key, before sending anything", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    const sent = computer.calls.length;
    for (const bad of [
      "../escape",
      "/etc/passwd",
      "a/b",
      ".hidden",
      "",
      "x".repeat(65),
      "Model.key",
      "con",
      "nul.key",
      "trailing.",
    ]) {
      await expect(stream.putKey(bad, Buffer.from("s")), bad).rejects.toMatchObject({
        code: "SIDEKICK_INVALID_PARAMS",
      });
      await expect(stream.removeKey(bad), bad).rejects.toMatchObject({ code: "SIDEKICK_INVALID_PARAMS" });
    }
    await expect(stream.putKey("k", new Uint8Array(64 * 1024 + 1))).rejects.toMatchObject({
      code: "SIDEKICK_INVALID_PARAMS",
    });
    expect(computer.calls.slice(sent).filter((call) => call.command.startsWith("process.stream.key"))).toEqual([]);
    await stream.stop();
  });

  it("never puts the stream's id in a log line, only a tag that cannot drive it", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    await stream.stop();
    const all = logged.lines.join("\n");
    expect(all).not.toContain(stream.streamId);
    expect(all).toContain(processStreamLogTag(stream.streamId));
  });

  it("ends the stream and tells the computer when one sends more than the gateway holds", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    // Nobody reads stdout, and a computer that does not wait for its answers
    // keeps sending: each held event is answered only when there is room.
    const chunk = "x".repeat(60 * 1024);
    for (let n = 0; n < 100 && stream.endReason() === undefined; n += 1) {
      void computer.emit(chunk);
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await vi.waitFor(() => expect(stream.endReason()).toBe("broken"));
    await vi.waitFor(() => expect(computer.calls.some((c) => c.command === "process.stream.kill")).toBe(true));
  });

  it("asks the computer to end the process when the reader cancels", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    await stream.stdout.cancel();
    expect(computer.calls.some((c) => c.command === "process.stream.kill")).toBe(true);
    expect(stream.endReason()).toBe("killed");
  });

  it("asks the computer to end the process when the stream breaks on the gateway's side", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    // A gap in the series breaks it here; the computer is told, not left running.
    await deliverNodeProcessStreamEvent(NODE, SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT, {
      streamId: stream.streamId,
      seq: 99,
      stream: "stdout",
      data: "",
    });
    expect(stream.endReason()).toBe("broken");
    await vi.waitFor(() => expect(computer.calls.some((c) => c.command === "process.stream.kill")).toBe(true));
  });

  it("refuses a call the node command policy denies, mid-stream too, and ends the stream", async () => {
    const computer = fakeComputer();
    let denied = "";
    computer.deps.allowed = (_node, command) => (command === denied ? { ok: false, reason: "denied" } : { ok: true });
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    denied = "process.stream.write";
    await stream.stdin
      .getWriter()
      .write(Buffer.from("anything"))
      .catch(() => {});
    await vi.waitFor(() => expect(stream.endReason()).toBe("refused"));
    expect(computer.calls.filter((c) => c.command === "process.stream.write")).toEqual([]);
  });

  it("takes the launch's env values out of what it keeps of stderr", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    await deliverNodeProcessStreamEvent(NODE, SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT, {
      streamId: stream.streamId,
      seq: 2,
      stream: "stderr",
      data: Buffer.from(`auth failed with key ${KEY}\n`).toString("base64"),
    });
    expect(stream.stderrTail()).toContain("auth failed with key");
    expect(stream.stderrTail()).not.toContain(KEY);
    await stream.stop();
  });

  it("throws the computer's refusal of the open and leaves nothing registered", async () => {
    const computer = fakeComputer();
    computer.deps.invoke = async () => ({
      ok: false,
      error: { code: "SIDEKICK_MODE_REFUSED", message: "Sidekick on Sam's Mac is in Change things" },
    });
    await expect(openNodeProcessStream(computer.deps, NODE, launch)).rejects.toMatchObject({
      code: "SIDEKICK_MODE_REFUSED",
    });
    expect(nodeProcessStreamCount()).toBe(0);
  });
});
