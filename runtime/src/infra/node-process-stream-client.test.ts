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
  isSidekickStreamLimitError,
  nodeProcessStreamCaller,
  NodeProcessStreamError,
} from "./node-process-stream-call.js";
import {
  openNodeProcessStream,
  processStreamLogTag,
  readOpenKeyPaths,
  readRelayPath,
  type NodeProcessStreamDeps,
} from "./node-process-stream-client.js";
import {
  deliverNodeProcessStreamEvent,
  endAllNodeProcessStreams,
  nodeProcessStreamCount,
  nodeProcessStreamCountForNode,
  resetNodeProcessStreamsForTests,
} from "./node-process-streams.js";
import {
  SIDEKICK_PROCESS_STREAM_EXIT_EVENT,
  SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT,
  SIDEKICK_STREAM_KEY_FAILED,
  SIDEKICK_STREAM_LIMIT,
  SIDEKICK_STREAM_SPAWN_FAILED,
  SIDEKICK_STREAM_UNKNOWN,
} from "./sidekick-process-stream.js";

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

  // The gateway's own policy check answers "node not connected" while the node is away
  // (`gateway/sidekick-transport-deps.ts`): the fakes above leave it out, production does not.
  const withProductionPolicy = (computer: ReturnType<typeof fakeComputer>) => {
    computer.deps.allowed = () =>
      computer.state.connected ? { ok: true } : { ok: false, reason: "node not connected" };
    return computer;
  };

  it("waits out a short drop with the production policy check wired in, and goes on", async () => {
    const computer = withProductionPolicy(fakeComputer());
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    computer.state.connected = false;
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

  it("keeps an idle stream through a drop that spans a lease renewal", async () => {
    const computer = withProductionPolicy(fakeComputer());
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    computer.state.connected = false;
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(stream.endReason()).toBeUndefined();
    computer.state.connected = true;
    await vi.waitFor(() =>
      expect(computer.calls.filter((c) => c.command === "process.stream.write").length).toBeGreaterThan(0),
    );
    expect(stream.endReason()).toBeUndefined();
    await stream.stop();
  });

  it("gives the stream up as lost when the computer stays away past the window, with the policy wired in", async () => {
    const computer = withProductionPolicy(fakeComputer());
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    computer.state.connected = false;
    const startedAt = Date.now();
    expect(await stream.exited).toBeNull();
    expect(stream.endReason()).toBe("lost");
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(nodeProcessStreamCount()).toBe(0);
  }, 10_000);

  it("stops at once while the computer is away: nothing waits for it to come back", async () => {
    const computer = withProductionPolicy(fakeComputer());
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    computer.state.connected = false;
    const writing = stream.stdin
      .getWriter()
      .write(Buffer.from("held by the drop"))
      .catch(() => {});
    const callsBefore = computer.calls.length;
    const startedAt = Date.now();
    await stream.stop();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(stream.endReason()).toBe("killed");
    // The write held by the drop lets go with the stream, not at the end of the window.
    await writing;
    expect(Date.now() - startedAt).toBeLessThan(1_500);
    expect(computer.calls.length).toBe(callsBefore);
  });

  it("lets a call waiting for the computer go as soon as its stream ends, and never sends it", async () => {
    let ended = false;
    const invoke = vi.fn(async () => ({ ok: true }));
    const call = nodeProcessStreamCaller({
      invoke,
      connected: () => false,
      allowed: () => ({ ok: false, reason: "node not connected" }),
      nodeId: NODE,
      reconnectWindowMs: 60_000,
      ended: () => ended,
    });
    const startedAt = Date.now();
    const answer = call("process.stream.write", { streamId: "s1", offset: 0, data: "" }, 1_000);
    setTimeout(() => {
      ended = true;
    }, 100);
    expect(await answer).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(Date.now() - startedAt).toBeLessThan(1_500);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("never sends a waiting call whose stream ended in the same tick the computer came back", async () => {
    let ended = false;
    let connected = false;
    const invoke = vi.fn(async () => ({ ok: true }));
    const call = nodeProcessStreamCaller({
      invoke,
      connected: () => connected,
      allowed: () => (connected ? { ok: true } : { ok: false, reason: "node not connected" }),
      nodeId: NODE,
      reconnectWindowMs: 60_000,
      ended: () => ended,
    });
    const answer = call("process.stream.write", { streamId: "s1", offset: 0, data: "" }, 1_000);
    setTimeout(() => {
      ended = true;
      connected = true;
    }, 100);
    expect(await answer).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("never retries a call whose stream ended while it waited for a lost answer", async () => {
    let ended = false;
    let connected = true;
    const invoke = vi.fn(async () => {
      connected = false;
      setTimeout(() => {
        ended = true;
        connected = true;
      }, 100);
      return { ok: false, error: { code: "UNAVAILABLE", message: "node disconnected" } };
    });
    const call = nodeProcessStreamCaller({
      invoke,
      connected: () => connected,
      nodeId: NODE,
      reconnectWindowMs: 60_000,
      ended: () => ended,
    });
    expect(await call("process.stream.write", { streamId: "s1", offset: 0, data: "eA==" }, 1_000)).toMatchObject({
      ok: false,
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("never delivers a write held by a drop to a process stopped meanwhile, when the computer comes back", async () => {
    const computer = withProductionPolicy(fakeComputer());
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    computer.state.connected = false;
    const writing = stream.stdin
      .getWriter()
      .write(Buffer.from("held by the drop"))
      .catch(() => {});
    await stream.stop();
    expect(stream.endReason()).toBe("killed");
    setTimeout(() => {
      computer.state.connected = true;
    }, 100);
    await writing;
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(computer.input()).not.toContain("held by the drop");
    expect(
      computer.calls.filter(
        (c) => c.command === "process.stream.write" && typeof c.params.data === "string" && c.params.data !== "",
      ),
    ).toEqual([]);
  });

  it("still refuses an open at once when the computer is not connected", async () => {
    const computer = withProductionPolicy(fakeComputer());
    computer.state.connected = false;
    const startedAt = Date.now();
    await expect(openNodeProcessStream(computer.deps, NODE, launch)).rejects.toThrow(/not connected/);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(computer.calls).toEqual([]);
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

  it("is killed by the gateway's close while the computer is connected, and leaves no stop behind once ended", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, launch);
    expect(await endAllNodeProcessStreams({ budgetMs: 1_000 })).toBe(1);
    expect(computer.calls.at(-1)).toMatchObject({
      command: "process.stream.kill",
      params: { streamId: computer.id(), graceMs: 2_000 },
    });
    expect(stream.endReason()).toBe("killed");
    expect(nodeProcessStreamCount()).toBe(0);

    // One that ends by itself goes from the registry with its stop: close finds nothing to ask.
    const other = fakeComputer();
    const ended = await openNodeProcessStream(other.deps, NODE, launch);
    await other.exit(0);
    await vi.waitFor(() => expect(ended.endReason()).toBe("exited"));
    const callsBefore = other.calls.length;
    expect(await endAllNodeProcessStreams({ budgetMs: 1_000 })).toBe(0);
    expect(other.calls.length).toBe(callsBefore);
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

  // T-e55a19c7a89a: after a roll, resuming sessions can transiently hit Sidekick's 16-stream cap while old streams
  // drain or short-lived setup streams exit. Wait on `SIDEKICK_STREAM_LIMIT` during open only, wake early when a
  // stream on the same node ends, give up if the computer disconnects or the wait expires, and keep other codes final.
  describe("waiting for a slot on SIDEKICK_STREAM_LIMIT", () => {
    it("waits on SIDEKICK_STREAM_LIMIT during open and succeeds once a slot frees, logging once", async () => {
      const computer = fakeComputer();
      let limitHits = 2;
      const baseInvoke = computer.deps.invoke;
      computer.deps.streamLimitWaitMs = 2_000;
      computer.deps.streamLimitPollMs = 15;
      computer.deps.invoke = async (req) => {
        if (req.command === "process.stream.open" && limitHits > 0) {
          limitHits -= 1;
          return {
            ok: false,
            error: {
              code: SIDEKICK_STREAM_LIMIT,
              message: "this connection already has 16 process streams, the most it may",
            },
          };
        }
        return await baseInvoke(req);
      };

      const stream = await openNodeProcessStream(computer.deps, NODE, launch);
      expect(limitHits).toBe(0);
      expect(computer.calls.filter((c) => c.command === "process.stream.open")).toHaveLength(1);
      const waitLogs = logged.lines.filter((line) => line.includes("evt=process-stream-wait-slot"));
      expect(waitLogs).toHaveLength(1);
      expect(waitLogs[0]).toContain(processStreamLogTag(stream.streamId));
      expect(waitLogs[0]).not.toContain(stream.streamId);
      await stream.stop();
    });

    it("wakes early without waiting out the poll interval when another stream on the same node ends", async () => {
      let openCount = 0;
      let firstStreamId = "";
      let active = 0;
      const deps: NodeProcessStreamDeps = {
        connected: () => true,
        reconnectWindowMs: 2_000,
        renewMs: 60_000,
        streamLimitWaitMs: 5_000,
        // Very long poll interval: if early wake did not fire, this test would stall for seconds.
        streamLimitPollMs: 10_000,
        invoke: async ({ command, params }) => {
          const p = params as Record<string, unknown>;
          if (command === "process.stream.open") {
            openCount += 1;
            if (active >= 1) {
              return {
                ok: false,
                error: {
                  code: SIDEKICK_STREAM_LIMIT,
                  message: "this connection already has 16 process streams, the most it may",
                },
              };
            }
            active += 1;
            const streamId = p.streamId as string;
            if (!firstStreamId) {
              firstStreamId = streamId;
            }
            return { ok: true, payload: { streamId, pid: 100 + openCount } };
          }
          if (command === "process.stream.kill") {
            active = Math.max(0, active - 1);
            void deliverNodeProcessStreamEvent(NODE, SIDEKICK_PROCESS_STREAM_EXIT_EVENT, {
              streamId: p.streamId as string,
              seq: 1,
              exitCode: 0,
              signal: null,
              reason: "exited",
            });
            return { ok: true, payload: { streamId: p.streamId, ended: true } };
          }
          return { ok: true, payload: { streamId: p.streamId } };
        },
      };

      const first = await openNodeProcessStream(deps, NODE, launch);
      const startedAt = Date.now();
      const secondPromise = openNodeProcessStream(deps, NODE, launch);
      // Let the second open hit SIDEKICK_STREAM_LIMIT and register its slot waiter.
      await vi.waitFor(() => expect(openCount).toBe(2));
      // Ending the first stream frees the slot and wakes the waiter immediately.
      active = 0;
      await deliverNodeProcessStreamEvent(NODE, SIDEKICK_PROCESS_STREAM_EXIT_EVENT, {
        streamId: firstStreamId,
        seq: 1,
        exitCode: 0,
        signal: null,
        reason: "exited",
      });
      await first.exited;

      const second = await secondPromise;
      expect(Date.now() - startedAt).toBeLessThan(1_500);
      expect(openCount).toBe(3);
      await second.stop();
      expect(nodeProcessStreamCount()).toBe(0);
    });

    it("gives up promptly if the computer disconnects while waiting for a slot", async () => {
      let connected = true;
      let attempts = 0;
      const deps: NodeProcessStreamDeps = {
        connected: () => connected,
        reconnectWindowMs: 2_000,
        streamLimitWaitMs: 10_000,
        streamLimitPollMs: 25,
        invoke: async () => {
          attempts += 1;
          connected = false;
          return {
            ok: false,
            error: {
              code: SIDEKICK_STREAM_LIMIT,
              message: "this connection already has 16 process streams, the most it may",
            },
          };
        },
      };

      const startedAt = Date.now();
      await expect(openNodeProcessStream(deps, NODE, launch)).rejects.toMatchObject({
        code: SIDEKICK_STREAM_LIMIT,
      });
      expect(attempts).toBe(1);
      expect(Date.now() - startedAt).toBeLessThan(500);
      expect(nodeProcessStreamCount()).toBe(0);
    });

    it("gives up with SIDEKICK_STREAM_LIMIT once the bounded wait expires and leaves nothing registered", async () => {
      let attempts = 0;
      const deps: NodeProcessStreamDeps = {
        connected: () => true,
        reconnectWindowMs: 2_000,
        streamLimitWaitMs: 60,
        streamLimitPollMs: 15,
        invoke: async () => {
          attempts += 1;
          return {
            ok: false,
            error: {
              code: SIDEKICK_STREAM_LIMIT,
              message: "this connection already has 16 process streams, the most it may",
            },
          };
        },
      };

      await expect(openNodeProcessStream(deps, NODE, launch)).rejects.toMatchObject({
        code: SIDEKICK_STREAM_LIMIT,
      });
      expect(attempts).toBeGreaterThanOrEqual(2);
      expect(nodeProcessStreamCount()).toBe(0);
    });

    it("does not retry other SIDEKICK_* codes on open or SIDEKICK_STREAM_LIMIT on write", async () => {
      let openAttempts = 0;
      const spawnFailDeps: NodeProcessStreamDeps = {
        connected: () => true,
        streamLimitWaitMs: 1_000,
        streamLimitPollMs: 10,
        invoke: async () => {
          openAttempts += 1;
          return { ok: false, error: { code: SIDEKICK_STREAM_SPAWN_FAILED, message: "ENOENT" } };
        },
      };
      await expect(openNodeProcessStream(spawnFailDeps, NODE, launch)).rejects.toMatchObject({
        code: SIDEKICK_STREAM_SPAWN_FAILED,
      });
      expect(openAttempts).toBe(1);

      const computer = fakeComputer();
      let writeAttempts = 0;
      const baseInvoke = computer.deps.invoke;
      computer.deps.invoke = async (req) => {
        if (req.command === "process.stream.write") {
          writeAttempts += 1;
          return { ok: false, error: { code: SIDEKICK_STREAM_LIMIT, message: "unexpected on write" } };
        }
        return await baseInvoke(req);
      };
      const stream = await openNodeProcessStream(computer.deps, NODE, launch);
      await stream.stdin
        .getWriter()
        .write(Buffer.from("x"))
        .catch(() => {});
      await vi.waitFor(() => expect(stream.endReason()).toBe("refused"));
      expect(writeAttempts).toBe(1);
    });

    it("matches SIDEKICK_STREAM_LIMIT strictly by code across cause chains, never by wording", () => {
      const root = new NodeProcessStreamError(SIDEKICK_STREAM_LIMIT, "this connection already has 16 process streams");
      const wrapped = new Error("This chat's own harness session could not be resumed", {
        cause: new Error("init failed", { cause: root }),
      });
      expect(isSidekickStreamLimitError(root)).toBe(true);
      expect(isSidekickStreamLimitError(wrapped)).toBe(true);
      expect(
        isSidekickStreamLimitError(new Error("this connection already has 16 process streams, the most it may")),
      ).toBe(false);
      expect(isSidekickStreamLimitError(new NodeProcessStreamError(SIDEKICK_STREAM_SPAWN_FAILED, "limit"))).toBe(false);
    });

    it("wakes a stream-limit waiter when a stream exits before its process.stream.open answer arrives (missed slot notification)", async () => {
      const liveStreams = new Set<string>();
      let firstStreamId = "";
      let releaseFirstOpenAnswer: () => void = () => {};
      const firstOpenAnswered = new Promise<void>((resolve) => {
        releaseFirstOpenAnswer = resolve;
      });
      let openCount = 0;

      const deps: NodeProcessStreamDeps = {
        connected: () => true,
        streamLimitWaitMs: 5_000,
        streamLimitPollMs: 5_000,
        invoke: async ({ command, params }) => {
          const p = params as Record<string, unknown>;
          if (command === "process.stream.open") {
            openCount += 1;
            const id = p.streamId as string;
            if (openCount === 1) {
              firstStreamId = id;
              liveStreams.add(id);
              // Process exits immediately on Sidekick BEFORE the open response returns to the gateway.
              liveStreams.delete(id);
              await deliverNodeProcessStreamEvent(NODE, SIDEKICK_PROCESS_STREAM_EXIT_EVENT, {
                streamId: id,
                seq: 1,
                exitCode: 0,
                signal: null,
                reason: "exited",
              });
              await firstOpenAnswered;
              return { ok: true, payload: { streamId: id, pid: 101 } };
            }
            if (openCount === 2) {
              return {
                ok: false,
                error: {
                  code: SIDEKICK_STREAM_LIMIT,
                  message: "this connection already has 16 process streams, the most it may",
                },
              };
            }
            liveStreams.add(id);
            return { ok: true, payload: { streamId: id, pid: 102 } };
          }
          if (command === "process.stream.kill") {
            const id = p.streamId as string;
            liveStreams.delete(id);
            void deliverNodeProcessStreamEvent(NODE, SIDEKICK_PROCESS_STREAM_EXIT_EVENT, {
              streamId: id,
              seq: 1,
              exitCode: null,
              signal: null,
              reason: "killed",
            });
            return { ok: true, payload: { streamId: id, ended: true } };
          }
          return { ok: true, payload: { streamId: p.streamId, offset: 0 } };
        },
      };

      const firstPromise = openNodeProcessStream(deps, NODE, launch);
      await vi.waitFor(() => expect(firstStreamId).not.toBe(""));

      const startedAt = Date.now();
      const secondPromise = openNodeProcessStream(deps, NODE, launch);
      await vi.waitFor(() => expect(openCount).toBe(2));
      // Now the first open resolves after its exit already fired; waiter should wake immediately, not wait 5 s.
      releaseFirstOpenAnswer();
      const [first, second] = await Promise.all([firstPromise, secondPromise]);
      expect(Date.now() - startedAt).toBeLessThan(1_500);
      expect(first.endReason()).toBe("exited");
      await second.stop();
    });

    it("preserves the genuine 16-stream per-connection cap and logs bounded gatewayTrackedStreams diagnostics without secrets", async () => {
      const CAP = 16;
      const active = new Set<string>();
      const deps: NodeProcessStreamDeps = {
        connected: () => true,
        streamLimitWaitMs: 60,
        streamLimitPollMs: 15,
        invoke: async ({ command, params }) => {
          const p = params as Record<string, unknown>;
          const id = p.streamId as string;
          if (command === "process.stream.open") {
            if (active.size >= CAP) {
              return {
                ok: false,
                error: {
                  code: SIDEKICK_STREAM_LIMIT,
                  message: `this connection already has ${active.size} process streams, the most it may`,
                },
              };
            }
            active.add(id);
            return { ok: true, payload: { streamId: id, pid: 1000 + active.size } };
          }
          if (command === "process.stream.kill") {
            active.delete(id);
            void deliverNodeProcessStreamEvent(NODE, SIDEKICK_PROCESS_STREAM_EXIT_EVENT, {
              streamId: id,
              seq: 1,
              exitCode: null,
              signal: null,
              reason: "killed",
            });
            return { ok: true, payload: { streamId: id, ended: true } };
          }
          return { ok: true, payload: { streamId: id, offset: 0 } };
        },
      };

      const opened = [];
      for (let i = 0; i < CAP; i += 1) {
        opened.push(await openNodeProcessStream(deps, NODE, launch));
      }
      expect(nodeProcessStreamCountForNode(NODE)).toBe(CAP);

      logged.lines.length = 0;
      await expect(openNodeProcessStream(deps, NODE, launch)).rejects.toMatchObject({
        code: SIDEKICK_STREAM_LIMIT,
      });

      const waitLines = logged.lines.filter((line) => line.includes("evt=process-stream-wait-slot"));
      const refuseLines = logged.lines.filter((line) => line.includes("evt=process-stream-limit-refused"));
      expect(waitLines).toHaveLength(1);
      expect(waitLines[0]).toContain("gatewayTrackedStreams=16");
      expect(refuseLines).toHaveLength(1);
      expect(refuseLines[0]).toContain("gatewayTrackedStreams=16");
      expect(logged.lines.join("\n")).not.toContain(KEY);
      expect(nodeProcessStreamCountForNode(NODE)).toBe(CAP);

      // Releasing one genuine stream frees one slot so the next open succeeds.
      await opened[0].stop();
      expect(nodeProcessStreamCountForNode(NODE)).toBe(CAP - 1);
      const replacement = await openNodeProcessStream(deps, NODE, launch);
      expect(nodeProcessStreamCountForNode(NODE)).toBe(CAP);

      await replacement.stop();
      for (const stream of opened.slice(1)) {
        await stream.stop();
      }
      expect(nodeProcessStreamCountForNode(NODE)).toBe(0);
    });
  });

  it("omits cwd from process.stream.open when none is given", async () => {
    const computer = fakeComputer();
    const { cwd: _cwd, ...withoutCwd } = launch;
    const stream = await openNodeProcessStream(computer.deps, NODE, withoutCwd);
    expect(computer.calls[0]?.params).not.toHaveProperty("cwd");
    await stream.stop();
  });

  it("accepts a Windows named-pipe relay path only for pipe relays and kills the stream on a hostile one", async () => {
    const validPipe = "\\\\.\\pipe\\sidekick-relay-0123456789abcdef0123456789abcdef";
    const pipeRelay = {
      env: "PLAYER_ONE_MCP_RELAY",
      greeting: Buffer.from("{}\n"),
      sameSession: false,
      serve: () => ({ onData: () => {}, onClosed: () => {} }),
      kind: "pipe" as const,
    };
    const computerWithRelay = (relayPath: string) => {
      const computer = fakeComputer();
      const baseInvoke = computer.deps.invoke;
      computer.deps.invoke = async (call) => {
        const answer = await baseInvoke(call);
        if (call.command === "process.stream.open" && answer.ok) {
          return { ok: true, payload: { ...(answer.payload as Record<string, unknown>), relayPath } };
        }
        return answer;
      };
      return computer;
    };

    const okComputer = computerWithRelay(validPipe);
    const stream = await openNodeProcessStream(okComputer.deps, NODE, { ...launch, relay: pipeRelay });
    expect(stream.relayPath).toBe(validPipe);
    await stream.stop();

    // A POSIX relay must reject a Windows pipe path and end the process on the computer.
    const posixComputer = computerWithRelay(validPipe);
    await expect(
      openNodeProcessStream(posixComputer.deps, NODE, { ...launch, relay: { ...pipeRelay, kind: "unix" } }),
    ).rejects.toMatchObject({ code: "SIDEKICK_STREAM_RELAY_FAILED" });
    await vi.waitFor(() => expect(posixComputer.calls.some((c) => c.command === "process.stream.kill")).toBe(true));

    // A Windows pipe relay must reject a POSIX path or a remote pipe and end the process on the computer.
    for (const bad of [
      "/tmp/sidekick-relay/s",
      "\\\\evil-host\\pipe\\sidekick-relay-0123456789abcdef0123456789abcdef",
    ]) {
      const badComputer = computerWithRelay(bad);
      await expect(
        openNodeProcessStream(badComputer.deps, NODE, { ...launch, relay: pipeRelay }),
      ).rejects.toMatchObject({ code: "SIDEKICK_STREAM_RELAY_FAILED" });
      await vi.waitFor(() => expect(badComputer.calls.some((c) => c.command === "process.stream.kill")).toBe(true));
    }
  });

  it("logs reason=stream-unknown and code=SIDEKICK_STREAM_UNKNOWN (never bare reason=refused) when lease renewal fails on an unknown stream", async () => {
    const computer = fakeComputer();
    const baseInvoke = computer.deps.invoke;
    computer.deps.invoke = async (call) => {
      if (call.command === "process.stream.write") {
        return {
          ok: false,
          error: { code: SIDEKICK_STREAM_UNKNOWN, message: "unknown stream" },
        };
      }
      return baseInvoke(call);
    };
    const stream = await openNodeProcessStream({ ...computer.deps, renewMs: 25 }, NODE, launch);
    await expect(stream.exited).resolves.toBeNull();
    expect(stream.endReason()).toBe("stream-unknown");
    const endLog = logged.lines.find((line) => line.includes("process stream ended"));
    expect(endLog).toBeDefined();
    expect(endLog).toContain("reason=stream-unknown");
    expect(endLog).toContain(`code=${SIDEKICK_STREAM_UNKNOWN}`);
    expect(endLog).not.toContain("reason=refused");
  });

  it("sends pre-spawn base64 keys on open, returns openKeyPaths, never logs secrets, and zeroes source buffers", async () => {
    const sentOpenKeys: Array<Array<{ name: string; env: string; data: string }>> = [];
    const computer = fakeComputer();
    const baseInvoke = computer.deps.invoke;
    computer.deps.invoke = async (call) => {
      if (call.command === "process.stream.open") {
        const p = call.params as { streamId: string; keys?: Array<{ name: string; env: string; data: string }> };
        // Snapshot before openNodeProcessStream's finally clears openParams.keys.
        sentOpenKeys.push((p.keys ?? []).map((k) => ({ ...k })));
        return {
          ok: true,
          payload: {
            streamId: p.streamId,
            pid: 9001,
            keyPaths: Object.fromEntries((p.keys ?? []).map((k) => [k.name, `/var/lib/sidekick/keys/tok/${k.name}`])),
          },
        };
      }
      return baseInvoke(call);
    };
    const secretA = "pre-spawn-secret-alpha-012345"; // secret-scan-ok: test fixture
    const secretB = "pre-spawn-secret-beta-678901"; // secret-scan-ok: test fixture
    const bufA = Buffer.from(secretA, "utf8");
    const bufB = Buffer.from(secretB, "utf8");
    const stream = await openNodeProcessStream(computer.deps, NODE, {
      ...launch,
      keys: [
        { name: "aaaa1111bbbb.p1_key_file_a", env: "P1_KEY_FILE_A", data: bufA },
        { name: "aaaa1111bbbb.p1_key_file_b", env: "P1_KEY_FILE_B", data: bufB },
      ],
    });
    expect(sentOpenKeys).toEqual([
      [
        { name: "aaaa1111bbbb.p1_key_file_a", env: "P1_KEY_FILE_A", data: Buffer.from(secretA).toString("base64") },
        { name: "aaaa1111bbbb.p1_key_file_b", env: "P1_KEY_FILE_B", data: Buffer.from(secretB).toString("base64") },
      ],
    ]);
    expect(stream.openKeyPaths).toEqual({
      "aaaa1111bbbb.p1_key_file_a": "/var/lib/sidekick/keys/tok/aaaa1111bbbb.p1_key_file_a",
      "aaaa1111bbbb.p1_key_file_b": "/var/lib/sidekick/keys/tok/aaaa1111bbbb.p1_key_file_b",
    });
    // Source buffers zeroed in finally, and openParams.keys cleared after open.
    expect(bufA.every((byte) => byte === 0)).toBe(true);
    expect(bufB.every((byte) => byte === 0)).toBe(true);
    expect(computer.calls[0]?.params.keys).toBeUndefined();
    const allLogs = logged.lines.join("\n");
    expect(allLogs).not.toContain(secretA);
    expect(allLogs).not.toContain(secretB);
    await stream.stop();
  });

  it("keeps pre-spawn keys intact across SIDEKICK_STREAM_LIMIT retries and zeroes buffers in finally", async () => {
    const attempts: Array<Array<{ name: string; env: string; data: string }>> = [];
    const computer = fakeComputer();
    const baseInvoke = computer.deps.invoke;
    let first = true;
    computer.deps.invoke = async (call) => {
      if (call.command === "process.stream.open") {
        const p = call.params as { streamId: string; keys?: Array<{ name: string; env: string; data: string }> };
        attempts.push((p.keys ?? []).map((k) => ({ ...k })));
        if (first) {
          first = false;
          return { ok: false, error: { code: SIDEKICK_STREAM_LIMIT, message: "cap reached" } };
        }
        return {
          ok: true,
          payload: {
            streamId: p.streamId,
            pid: 9002,
            keyPaths: { "aaaa1111bbbb.p1_key_file_retry": "/keys/tok/aaaa1111bbbb.p1_key_file_retry" },
          },
        };
      }
      return baseInvoke(call);
    };
    const secret = "retry-secret-value-998877"; // secret-scan-ok: test fixture
    const buf = Buffer.from(secret, "utf8");
    const stream = await openNodeProcessStream(
      { ...computer.deps, streamLimitWaitMs: 500, streamLimitPollMs: 10 },
      NODE,
      {
        ...launch,
        keys: [{ name: "aaaa1111bbbb.p1_key_file_retry", env: "P1_KEY_FILE_RETRY", data: buf }],
      },
    );
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.[0]?.data).toBe(Buffer.from(secret).toString("base64"));
    expect(attempts[1]?.[0]?.data).toBe(Buffer.from(secret).toString("base64"));
    expect(stream.openKeyPaths).toEqual({
      "aaaa1111bbbb.p1_key_file_retry": "/keys/tok/aaaa1111bbbb.p1_key_file_retry",
    });
    expect(buf.every((byte) => byte === 0)).toBe(true);
    await stream.stop();
  });

  it("zeroes source buffers on open refusal and on local validation refusals without leaking values", async () => {
    const computer = fakeComputer();
    const baseInvoke = computer.deps.invoke;
    computer.deps.invoke = async (call) => {
      if (call.command === "process.stream.open") {
        return { ok: false, error: { code: SIDEKICK_STREAM_KEY_FAILED, message: "no key root" } };
      }
      return baseInvoke(call);
    };
    const secret = "refused-secret-value-554433"; // secret-scan-ok: test fixture
    const refusedBuf = Buffer.from(secret, "utf8");
    await expect(
      openNodeProcessStream(computer.deps, NODE, {
        ...launch,
        keys: [{ name: "aaaa1111bbbb.p1_key_file_tok", env: "P1_KEY_FILE_TOK", data: refusedBuf }],
      }),
    ).rejects.toMatchObject({ code: SIDEKICK_STREAM_KEY_FAILED });
    expect(refusedBuf.every((byte) => byte === 0)).toBe(true);

    // Local validation refusals: env collision (case-insensitive) with launch.env, duplicate env, bad name.
    const collideBuf = Buffer.from(secret, "utf8");
    const collideErr = await openNodeProcessStream(computer.deps, NODE, {
      ...launch,
      keys: [{ name: "aaaa1111bbbb.k1", env: "anthropic_api_key", data: collideBuf }],
    }).catch((error: unknown) => error);
    expect(collideErr).toMatchObject({ code: "SIDEKICK_INVALID_PARAMS" });
    expect(String(collideErr)).not.toContain(secret);
    expect(String(collideErr)).not.toContain("anthropic_api_key");
    expect(collideBuf.every((byte) => byte === 0)).toBe(true);
  });

  it("fails closed and kills the stream when keyPaths is missing a requested key or contains NUL/newline", async () => {
    for (const badKeyPaths of [
      undefined,
      {},
      { "aaaa1111bbbb.k1": "" },
      { "aaaa1111bbbb.k1": "/keys/tok/k1\n/etc/passwd" },
      { "aaaa1111bbbb.k1": "/keys/tok/k1\u0000" },
    ]) {
      const computer = fakeComputer();
      const baseInvoke = computer.deps.invoke;
      computer.deps.invoke = async (call) => {
        if (call.command === "process.stream.open") {
          const p = call.params as { streamId: string };
          return {
            ok: true,
            payload: {
              streamId: p.streamId,
              pid: 9003,
              ...(badKeyPaths !== undefined ? { keyPaths: badKeyPaths } : {}),
            },
          };
        }
        return baseInvoke(call);
      };
      const buf = Buffer.from("secret-kill-check", "utf8");
      await expect(
        openNodeProcessStream(computer.deps, NODE, {
          ...launch,
          keys: [{ name: "aaaa1111bbbb.k1", env: "P1_KEY_FILE_K1", data: buf }],
        }),
      ).rejects.toMatchObject({ code: SIDEKICK_STREAM_KEY_FAILED });
      expect(buf.every((byte) => byte === 0)).toBe(true);
      await vi.waitFor(() => expect(computer.calls.some((c) => c.command === "process.stream.kill")).toBe(true));
    }
    expect(readOpenKeyPaths({ a: "/k/a" }, ["a"])).toEqual({ a: "/k/a" });
    expect(readOpenKeyPaths({ a: "/k/a" }, ["a", "b"])).toBeUndefined();
  });

  it("aborts an in-flight open cleanly and kills the opened stream so no slot leaks", async () => {
    const computer = fakeComputer();
    const baseInvoke = computer.deps.invoke;
    let releaseOpen: (() => void) | undefined;
    const openStarted = new Promise<void>((resolve) => {
      computer.deps.invoke = async (call) => {
        if (call.command === "process.stream.open") {
          resolve();
          await new Promise<void>((done) => {
            releaseOpen = done;
          });
        }
        return baseInvoke(call);
      };
    });

    const ac = new AbortController();
    const opening = openNodeProcessStream(computer.deps, NODE, { ...launch, signal: ac.signal });
    await openStarted;
    ac.abort(new Error("caller aborted open"));
    releaseOpen?.();

    await expect(opening).rejects.toMatchObject({ code: "ABORTED", message: /process stream open aborted/i });
    await vi.waitFor(() => expect(computer.calls.some((c) => c.command === "process.stream.kill")).toBe(true));
    expect(nodeProcessStreamCount()).toBe(0);
    expect(nodeProcessStreamCountForNode(NODE)).toBe(0);
  });

  it("aborts immediately during a SIDEKICK_STREAM_LIMIT slot wait when launch.signal fires", async () => {
    const computer = fakeComputer();
    computer.deps.streamLimitWaitMs = 10_000;
    computer.deps.streamLimitPollMs = 5_000;
    let openCalls = 0;
    computer.deps.invoke = async (call) => {
      if (call.command === "process.stream.open") {
        openCalls += 1;
        return {
          ok: false,
          error: {
            code: SIDEKICK_STREAM_LIMIT,
            message: "this connection already has 16 process streams, the most it may",
          },
        };
      }
      return { ok: true, payload: {} };
    };

    const ac = new AbortController();
    const opening = openNodeProcessStream(computer.deps, NODE, { ...launch, signal: ac.signal });
    await vi.waitFor(() => expect(openCalls).toBe(1));
    ac.abort(new Error("wait cancelled"));
    await expect(opening).rejects.toMatchObject({ code: "ABORTED", message: /process stream open aborted/i });
    expect(nodeProcessStreamCount()).toBe(0);
  });
});

describe("readRelayPath", () => {
  it("accepts POSIX absolute paths for unix and Sidekick S1 named pipes for pipe only", () => {
    const unix = "/tmp/sidekick-relay-abc/s";
    const pipe = "\\\\.\\pipe\\sidekick-relay-0123456789abcdef0123456789abcdef";
    expect(readRelayPath(unix, "unix")).toBe(unix);
    expect(readRelayPath(unix, "pipe")).toBeUndefined();
    expect(readRelayPath(pipe, "pipe")).toBe(pipe);
    expect(readRelayPath(pipe, "unix")).toBeUndefined();
  });

  it.each([
    ["non-string (unix)", 42, "unix" as const],
    ["empty (unix)", "", "unix" as const],
    ["relative POSIX path", "tmp/s", "unix" as const],
    ["POSIX path over 104 bytes", `/${"a".repeat(104)}`, "unix" as const],
    ["POSIX path with newline", "/tmp/s\n/tmp/x", "unix" as const],
    ["POSIX path with NUL", "/tmp/s\u0000", "unix" as const],
    ["Windows drive path (pipe)", "C:\\Users\\sam\\s", "pipe" as const],
    ["remote pipe host", "\\\\other-host\\pipe\\sidekick-relay-0123456789abcdef0123456789abcdef", "pipe" as const],
    ["localhost pipe form", "\\\\localhost\\pipe\\sidekick-relay-0123456789abcdef0123456789abcdef", "pipe" as const],
    ["pipe traversal", "\\\\.\\pipe\\..\\sidekick-relay-0123456789abcdef0123456789abcdef", "pipe" as const],
    ["wrong pipe prefix", "\\\\.\\pipe\\other-0123456789abcdef0123456789abcdef", "pipe" as const],
    ["uppercase hex in pipe", "\\\\.\\pipe\\sidekick-relay-0123456789ABCDEF0123456789abcdef", "pipe" as const],
    ["31-digit hex in pipe", "\\\\.\\pipe\\sidekick-relay-0123456789abcdef0123456789abcde", "pipe" as const],
    ["33-digit hex in pipe", "\\\\.\\pipe\\sidekick-relay-0123456789abcdef0123456789abcdef0", "pipe" as const],
    ["trailing slash in pipe", "\\\\.\\pipe\\sidekick-relay-0123456789abcdef0123456789abcdef\\x", "pipe" as const],
    ["newline in pipe", "\\\\.\\pipe\\sidekick-relay-0123456789abcdef0123456789abcdef\n", "pipe" as const],
    ["NUL in pipe", "\\\\.\\pipe\\sidekick-relay-0123456789abcdef0123456789abcdef\u0000", "pipe" as const],
  ])("refuses %s", (_label, candidate, kind) => {
    expect(readRelayPath(candidate, kind)).toBeUndefined();
  });
});
