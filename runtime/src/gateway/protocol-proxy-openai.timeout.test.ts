import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { Writable } from "node:stream";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setGlobalPluginLogger } from "../logging/tagged-log.js";
import {
  ABORT_BACKSTOP_MS,
  NON_STREAMING_TIMEOUT_MS,
  STREAM_IDLE_TIMEOUT_MS,
  STREAM_TOTAL_TIMEOUT_MS,
} from "./protocol-proxy-shared.js";
import {
  RESPONSE_FLUSH_TIMEOUT_MS,
  STREAM_BACKLOG_GRACE_MS,
  STREAM_BURST_CEILING_BYTES,
  STREAM_WRITE_BUFFER_CAP_BYTES,
} from "./protocol-proxy-stream-writer.js";

/**
 * How long the OpenAI-compatible endpoint lets a call run.
 *
 * Time is faked and the provider is a paced stand-in that ends the way a real
 * one does when the abort signal fires, so these cases never wait.
 */

const inference = vi.hoisted(() => ({ list: vi.fn(), resolve: vi.fn(), run: vi.fn() }));
const usage = vi.hoisted(() => ({ record: vi.fn() }));

vi.mock("./protocol-proxy-inference.js", () => ({
  listProtocolProxyModels: inference.list,
  resolveProtocolProxyModel: inference.resolve,
  runProtocolProxyModel: inference.run,
}));
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));
vi.mock("./usage-db/store.js", () => ({ recordUsageEvent: usage.record }));
vi.mock("./client-usage-store.js", () => ({ recordClientUsage: vi.fn() }));

const OLD_CEILING_MS = 120_000;

const model = {
  provider: "test-provider",
  id: "test-model",
  name: "Test Model",
  api: "openai-responses",
  baseUrl: "https://provider.example/v1",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
} as Model<"openai-responses">;

const resolved = { id: "test-provider/test-model", model, apiKey: "k", stream: vi.fn() }; // secret-scan-ok: test fixture

const finalMessage = {
  role: "assistant",
  content: [{ type: "text", text: "done" }],
  api: model.api,
  provider: model.provider,
  model: model.id,
  stopReason: "stop",
  timestamp: 1,
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
} as unknown as AssistantMessage;

type Pace = { gapMs: number; events: number; kind?: "text_delta" | "thinking_delta"; delta?: string };

/** What the provider saw: the signal the endpoint handed it. */
const upstream: { signal?: AbortSignal; pushed: number; stream?: unknown } = { pushed: 0 };

/** The info lines the endpoint logged through the tagged logger. */
const logged: string[] = [];

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

function pacedProvider(pace: Pace): void {
  inference.run.mockImplementation((params: { options: { signal: AbortSignal } }) => {
    const signal = params.options.signal;
    upstream.signal = signal;
    const kind = pace.kind ?? "text_delta";
    const aborted = { type: "error", reason: "aborted", error: { errorMessage: "aborted" } };
    return {
      result: async () => {
        for (let index = 0; index < pace.events; index++) {
          await sleep(pace.gapMs, signal);
          if (signal.aborted) {
            return { ...finalMessage, stopReason: "aborted", errorMessage: "aborted" };
          }
        }
        return finalMessage;
      },
      async *[Symbol.asyncIterator]() {
        for (let index = 0; index < pace.events; index++) {
          await sleep(pace.gapMs, signal);
          if (signal.aborted) {
            yield aborted;
            return;
          }
          yield kind === "text_delta"
            ? { type: "text_delta", contentIndex: 0, delta: pace.delta ?? "x", partial: finalMessage }
            : { type: "thinking_delta", contentIndex: 0, delta: "x", partial: finalMessage };
        }
        yield { type: "done", reason: "stop", message: finalMessage };
      },
    } as unknown as AssistantMessageEventStream;
  });
}

function makeReq(body: unknown): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.headers = { "content-type": "application/json" };
  req.push(JSON.stringify(body));
  req.complete = true;
  req.push(null);
  return req;
}

type TestRes = ServerResponse & { bodyText: () => string; release: () => void; hold: () => void };

type CallerOpts = {
  /** A caller that has stopped reading: it takes writes and never finishes one. */
  stuck?: boolean;
  /** A healthy caller that reads, but only between event-loop turns, so a synchronous burst of writes queues up before it can drain. */
  slow?: boolean;
  /** The key that authorised the call, so the call is recorded. */
  apiKey?: { id: string; name: string };
};

/** A caller's socket. */
function makeRes(opts: CallerOpts = {}): TestRes {
  const chunks: Buffer[] = [];
  const held: Array<() => void> = [];
  let headersSent = false;
  const res = new Writable({
    write(chunk, _encoding, callback) {
      headersSent = true;
      chunks.push(Buffer.from(chunk));
      if (opts.stuck) {
        held.push(callback);
        return;
      }
      if (opts.slow) {
        setImmediate(callback);
        return;
      }
      callback();
    },
  }) as unknown as TestRes;
  res.release = () => {
    opts.stuck = false;
    for (const callback of held.splice(0)) {
      callback();
    }
  };
  res.hold = () => {
    opts.stuck = true;
  };
  res.statusCode = 200;
  res.setHeader = (() => res) as never;
  res.getHeader = () => undefined;
  Object.defineProperty(res, "headersSent", { get: () => headersSent });
  res.flushHeaders = () => {
    headersSent = true;
  };
  res.bodyText = () => Buffer.concat(chunks).toString("utf8");
  return res;
}

type Surface = "chat" | "responses";
const surfaces: Surface[] = ["chat", "responses"];

async function start(surface: Surface, stream: boolean, opts: CallerOpts = {}, bodyOverride?: unknown) {
  const handlers = await import("./protocol-proxy-openai.js");
  const body =
    bodyOverride ??
    (surface === "chat"
      ? { model: resolved.id, stream, messages: [{ role: "user", content: "hi" }] }
      : { model: resolved.id, stream, input: "hi" });
  const req = makeReq(body);
  const res = makeRes(opts);
  const run =
    surface === "chat" ? handlers.handleProtocolProxyChatRequest : handlers.handleProtocolProxyResponsesRequest;
  const pending = run(req, res, { apiKey: opts.apiKey });
  await vi.advanceTimersByTimeAsync(0);
  return { req, res, pending };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.clearAllMocks();
  upstream.signal = undefined;
  upstream.pushed = 0;
  upstream.stream = undefined;
  logged.length = 0;
  setGlobalPluginLogger({ info: (message: string) => logged.push(message), warn: vi.fn(), error: vi.fn() });
  inference.resolve.mockResolvedValue(resolved);
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each(surfaces)("OpenAI endpoint timeouts: %s", (surface) => {
  it("lets a stream that keeps producing output run past the old 120 second ceiling", async () => {
    pacedProvider({ gapMs: 30_000, events: 40 });
    const { pending } = await start(surface, true);

    await vi.advanceTimersByTimeAsync(OLD_CEILING_MS + 1_000);
    expect(upstream.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    await pending;

    expect(upstream.signal?.aborted).toBe(false);
  });

  it("keeps a stream alive through a long thinking phase that streams only reasoning", async () => {
    pacedProvider({ gapMs: 60_000, events: 20, kind: "thinking_delta" });
    const { pending } = await start(surface, true);

    await vi.advanceTimersByTimeAsync(20 * 60_000);
    await pending;

    expect(upstream.signal?.aborted).toBe(false);
  });

  it("ends a stream that has been silent for the idle window and not before", async () => {
    pacedProvider({ gapMs: 60 * 60_000, events: 1 });
    const { pending } = await start(surface, true);

    await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS - 1_000);
    expect(upstream.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;

    expect(upstream.signal?.aborted).toBe(true);
  });

  it("restarts the idle window at every event rather than counting from the first", async () => {
    // Two events a window apart less a second: total time is nearly two windows.
    pacedProvider({ gapMs: STREAM_IDLE_TIMEOUT_MS - 1_000, events: 2 });
    const { pending } = await start(surface, true);

    await vi.advanceTimersByTimeAsync(2 * STREAM_IDLE_TIMEOUT_MS);
    await pending;

    expect(upstream.signal?.aborted).toBe(false);
  });

  it("does not cut a non-streaming call at the old 120 second ceiling", async () => {
    pacedProvider({ gapMs: 60_000, events: 4 });
    const { pending } = await start(surface, false);

    await vi.advanceTimersByTimeAsync(OLD_CEILING_MS + 1_000);

    expect(upstream.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await pending;
  });

  it("bounds a non-streaming call by its own total ceiling", async () => {
    pacedProvider({ gapMs: 60 * 60_000, events: 1 });
    const { pending } = await start(surface, false);

    await vi.advanceTimersByTimeAsync(NON_STREAMING_TIMEOUT_MS - 1_000);
    expect(upstream.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;

    expect(upstream.signal?.aborted).toBe(true);
  });

  it("aborts the upstream call when the caller disconnects mid-stream", async () => {
    pacedProvider({ gapMs: 30_000, events: 40 });
    const { res, pending } = await start(surface, true);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(upstream.signal?.aborted).toBe(false);

    res.emit("close");
    await vi.advanceTimersByTimeAsync(0);
    await pending;

    expect(upstream.signal?.aborted).toBe(true);
  });

  it("aborts the upstream call when the caller disconnects from a non-streaming call", async () => {
    pacedProvider({ gapMs: 30_000, events: 40 });
    const { req, pending } = await start(surface, false);

    req.emit("aborted");
    await vi.advanceTimersByTimeAsync(0);
    await pending;

    expect(upstream.signal?.aborted).toBe(true);
  });
});

/** One thing a pushing provider does: at a time after the call began, emit a text delta of this many characters, finish, or fail. */
type Step = { at: number; delta?: number; tool?: number; done?: true; fail?: string };

/**
 * A provider that PUSHES, as pi-ai's adapters do: its events go into a real
 * `AssistantMessageEventStream` on their own schedule, whether or not anything
 * is consuming, and the queue has no limit. A lazy generator would only wait
 * to be asked, and hide exactly the growth the endpoint has to bound.
 */
function pushingProvider(steps: Step[]): void {
  inference.run.mockImplementation((params: { options: { signal: AbortSignal } }) => {
    const signal = params.options.signal;
    upstream.signal = signal;
    const stream = createAssistantMessageEventStream();
    upstream.stream = stream;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    let ended = false;
    const finish = (event: Parameters<typeof stream.push>[0]) => {
      if (!ended) {
        ended = true;
        stream.push(event);
        stream.end();
      }
    };
    for (const step of steps) {
      timers.push(
        setTimeout(() => {
          if (step.delta !== undefined) {
            upstream.pushed += 1;
            stream.push({ type: "text_delta", contentIndex: 0, delta: "x".repeat(step.delta), partial: finalMessage });
          } else if (step.tool !== undefined) {
            upstream.pushed += 1;
            stream.push({
              type: "toolcall_end",
              contentIndex: 0,
              toolCall: {
                type: "toolCall",
                id: "call_1",
                name: "write_file",
                arguments: { data: "x".repeat(step.tool) },
              },
              partial: finalMessage,
            });
          } else if (step.done) {
            finish({ type: "done", reason: "stop", message: finalMessage });
          } else if (step.fail) {
            finish({
              type: "error",
              reason: "error",
              error: { ...finalMessage, stopReason: "error", errorMessage: step.fail },
            });
          }
        }, step.at),
      );
    }
    signal.addEventListener(
      "abort",
      () => {
        timers.forEach(clearTimeout);
        finish({ type: "error", reason: "aborted", error: { ...finalMessage, stopReason: "aborted" } });
      },
      { once: true },
    );
    return stream as unknown as AssistantMessageEventStream;
  });
}

const FRAME = 100_000;
const every = (gapMs: number, count: number, delta: number): Step[] =>
  Array.from({ length: count }, (_, index) => ({ at: (index + 1) * gapMs, delta }));
/** Lets a slow sink drain: each of its writes completes on a later event-loop turn. */
async function flushTurns(res: TestRes): Promise<void> {
  for (let turn = 0; turn < 200 && !res.writableFinished; turn++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
const stalledLines = () => logged.filter((line) => line.includes("evt=llm-endpoint-stream-stalled"));
const queued = () => (upstream.stream as { queue: unknown[] }).queue.length;

describe.each(surfaces)("OpenAI endpoint stream bounds: %s", (surface) => {
  it("cuts a caller that never reads once it has stayed past the cap for the grace window, aborts the upstream and holds no more", async () => {
    // RED with the drain wait: the handler stopped pulling, but a provider
    // that pushes (as pi-ai's adapters do) kept filling the stream's own
    // unbounded queue behind it, and nothing bounded that.
    pushingProvider(every(1_000, 100, FRAME));
    const { res, pending } = await start(surface, true, { stuck: true });

    await vi.advanceTimersByTimeAsync(60_000);
    await pending;

    expect(upstream.signal?.aborted).toBe(true);
    expect(res.destroyed).toBe(true);
    expect(stalledLines()).toHaveLength(1);
    expect(upstream.pushed).toBeLessThan(20);
    expect(res.writableLength).toBeLessThanOrEqual(STREAM_WRITE_BUFFER_CAP_BYTES + 8 * FRAME);
    // Everything pushed was consumed as it arrived: nothing waits in the
    // stream but the abort's own closing event.
    expect(queued()).toBeLessThanOrEqual(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not let a caller that is past the socket's buffer and reads nothing keep the call alive on the model's events", async () => {
    // One 70 KB frame puts the caller past Node's own 64 KiB mark; after that,
    // a small event every 100 seconds earns no more time. A reader keeping up
    // is not affected (the idle tests above).
    pushingProvider([{ at: 100_000, delta: 70_000 }, ...every(100_000, 10, 1_000).slice(1)]);
    const { res, pending } = await start(surface, true, { stuck: true });

    await vi.advanceTimersByTimeAsync(100_000 + STREAM_IDLE_TIMEOUT_MS - 1_000);
    expect(upstream.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;

    expect(upstream.signal?.aborted).toBe(true);
    expect(res.destroyed).toBe(true);
    expect(stalledLines()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops a finished response that has not flushed within the flush window, and not before", async () => {
    // RED before: res.end() was called with no deadline, and the server sets none.
    pushingProvider([
      { at: 1_000, delta: 10 },
      { at: 2_000, done: true },
    ]);
    const { res, pending } = await start(surface, true, { stuck: true });

    await vi.advanceTimersByTimeAsync(2_000);
    await pending;
    expect(res.writableEnded).toBe(true);
    await vi.advanceTimersByTimeAsync(RESPONSE_FLUSH_TIMEOUT_MS - 1_000);
    expect(res.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(res.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("holds no flush timer once a response that is read has finished", async () => {
    pushingProvider([
      { at: 1_000, delta: 10 },
      { at: 2_000, done: true },
    ]);
    const { res, pending } = await start(surface, true);

    await vi.advanceTimersByTimeAsync(2_000);
    await pending;
    await vi.advanceTimersByTimeAsync(0);

    expect(res.writableFinished).toBe(true);
    expect(res.bodyText()).toContain("[DONE]");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([[600_000], [STREAM_WRITE_BUFFER_CAP_BYTES + 1]])(
    "writes the error tail for a caller %i characters behind and lets the flush deadline decide",
    async (behind) => {
      // The tail is a few hundred bytes. It is written, not withheld, and what
      // ends a caller that still does not read is the flush deadline.
      pushingProvider([
        { at: 1_000, delta: behind },
        { at: 2_000, fail: "provider failed" },
      ]);
      const { res, pending } = await start(surface, true, { stuck: true });

      await vi.advanceTimersByTimeAsync(1_500);
      const heldAfterTheFrame = res.writableLength;
      await vi.advanceTimersByTimeAsync(3_500);
      await pending;
      expect(res.writableEnded).toBe(true);
      expect(res.writableLength).toBeGreaterThan(heldAfterTheFrame);
      expect(res.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(RESPONSE_FLUSH_TIMEOUT_MS + 1_000);

      expect(res.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("gives a Responses stream whose closing frames repeat the text a caller that never reads the same flush deadline", async () => {
    // 300 KB of text goes out as deltas, and the closing frames carry it three
    // more times. The caller is not judged inside that burst: the tail is
    // written whole, and the flush deadline decides.
    if (surface !== "responses") {
      return;
    }
    pushingProvider([
      { at: 1_000, delta: 300_000 },
      { at: 2_000, done: true },
    ]);
    const { res, pending } = await start(surface, true, { stuck: true });

    await vi.advanceTimersByTimeAsync(5_000);
    await pending;
    expect(res.writableEnded).toBe(true);
    expect(res.writableLength).toBeGreaterThan(1_200_000);
    expect(stalledLines()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(RESPONSE_FLUSH_TIMEOUT_MS + 1_000);

    expect(res.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("completes a 600 KB text reply for a healthy reader that can only drain between event-loop turns", async () => {
    // RED with the cap checked before every frame: the Responses tail writes
    // the text four times in one synchronous pass (2.4 MB the socket cannot
    // take mid-burst), and the next frame threw as if the caller had stalled.
    pushingProvider([
      { at: 1_000, delta: 600_000 },
      { at: 2_000, done: true },
    ]);
    const { res, pending } = await start(surface, true, { slow: true });

    await vi.advanceTimersByTimeAsync(5_000);
    await pending;
    await flushTurns(res);

    expect(stalledLines()).toHaveLength(0);
    expect(res.writableFinished).toBe(true);
    expect(res.bodyText()).toContain(surface === "chat" ? "[DONE]" : "response.completed");
    expect(res.bodyText()).toContain("[DONE]");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("completes a reply that is a tool call with 600 KB of arguments for a healthy reader", async () => {
    // A Responses tool call writes its arguments three times, and the final
    // response carries them a fourth: a large file written through a tool.
    pushingProvider([
      { at: 1_000, tool: 600_000 },
      { at: 2_000, done: true },
    ]);
    const { res, pending } = await start(surface, true, { slow: true });

    await vi.advanceTimersByTimeAsync(5_000);
    await pending;
    await flushTurns(res);

    expect(stalledLines()).toHaveLength(0);
    expect(res.writableFinished).toBe(true);
    expect(res.bodyText()).toContain(surface === "chat" ? "tool_calls" : "response.completed");
    expect(res.bodyText()).toContain("[DONE]");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still cuts a caller that reads nothing of a 5 MB reply, whose closing frames pass the burst ceiling", async () => {
    // The ceiling is the absolute bound on what one response may hold, inside
    // a burst as well. 5 MB of text written four times is 20 MB.
    if (surface !== "responses") {
      return;
    }
    pushingProvider([
      { at: 1_000, delta: 5_000_000 },
      { at: 2_000, done: true },
    ]);
    const { res, pending } = await start(surface, true, { stuck: true });

    await vi.advanceTimersByTimeAsync(5_000);
    await pending;

    expect(res.destroyed).toBe(true);
    expect(stalledLines()).toHaveLength(1);
    expect(res.writableLength).toBeLessThanOrEqual(STREAM_BURST_CEILING_BYTES + 5_000_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("records a call once, as ok, when the model completed the reply and the caller never took it", async () => {
    // The ceiling trips inside the closing frames, after the call was recorded
    // ok. The provider answered and billed, so ok is the outcome; the stall must
    // not record the same call a second time as an error.
    if (surface !== "responses") {
      return;
    }
    pushingProvider([
      { at: 1_000, delta: 5_000_000 },
      { at: 2_000, done: true },
    ]);
    const { pending } = await start(surface, true, { stuck: true, apiKey: { id: "key-a", name: "Key A" } });

    await vi.advanceTimersByTimeAsync(5_000);
    await pending;

    expect(stalledLines()).toHaveLength(1);
    expect(usage.record).toHaveBeenCalledTimes(1);
    expect(usage.record.mock.calls[0]?.[0]).toMatchObject({ outcome: "ok", subjectId: "key-a" });
  });

  it("records a call once, as aborted, when the caller stalls before the model finished", async () => {
    pushingProvider(every(1_000, 100, FRAME));
    const { pending } = await start(surface, true, { stuck: true, apiKey: { id: "key-a", name: "Key A" } });

    await vi.advanceTimersByTimeAsync(60_000);
    await pending;

    expect(usage.record).toHaveBeenCalledTimes(1);
    expect(usage.record.mock.calls[0]?.[0]).toMatchObject({ outcome: "aborted", subjectId: "key-a" });
  });

  it("aborts the upstream call on a failure that is not a stall, and records it as an error", async () => {
    pushingProvider([
      { at: 1_000, delta: 10 },
      { at: 2_000, fail: "provider failed" },
    ]);
    const { pending } = await start(surface, true, { apiKey: { id: "key-a", name: "Key A" } });

    await vi.advanceTimersByTimeAsync(5_000);
    await pending;

    expect(upstream.signal?.aborted).toBe(true);
    expect(usage.record).toHaveBeenCalledTimes(1);
    expect(usage.record.mock.calls[0]?.[0]).toMatchObject({ outcome: "error" });
  });

  it("drops a non-streaming reply that is never read once the flush window has passed, and not before", async () => {
    // RED before: the whole body was handed to res.end() with no deadline.
    pushingProvider([{ at: 1_000, done: true }]);
    const { res, pending } = await start(surface, false, { stuck: true });

    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(res.writableEnded).toBe(true);
    await vi.advanceTimersByTimeAsync(RESPONSE_FLUSH_TIMEOUT_MS - 1_000);
    expect(res.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(res.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("holds no flush timer for a non-streaming reply that is read", async () => {
    pushingProvider([{ at: 1_000, done: true }]);
    const { res, pending } = await start(surface, false, { slow: true });

    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    await flushTurns(res);

    expect(res.writableFinished).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("holds no flush timer once a response whose caller leaves before it flushed has closed", async () => {
    pushingProvider([
      { at: 1_000, delta: 10 },
      { at: 2_000, done: true },
    ]);
    const { res, pending } = await start(surface, true, { stuck: true });

    await vi.advanceTimersByTimeAsync(2_000);
    await pending;
    expect(res.writableEnded).toBe(true);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    res.emit("close");

    expect(vi.getTimerCount()).toBe(0);
  });

  it("logs a second stall by the same key on another model, because the model is part of what makes two lines the same", async () => {
    const key = { id: "key-a", name: "Key A" };
    for (const id of ["test-provider/test-model", "test-provider/other-model"]) {
      inference.resolve.mockResolvedValue({ ...resolved, id });
      pushingProvider(every(1_000, 100, FRAME));
      const { pending } = await start(surface, true, { stuck: true, apiKey: key });
      await vi.advanceTimersByTimeAsync(60_000);
      await pending;
    }

    expect(stalledLines()).toHaveLength(2);
    expect(stalledLines().join("\n")).toContain("model=test-provider/other-model");
  });

  it("logs a repeated stall once, not once per request", async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      pushingProvider(every(1_000, 100, FRAME));
      const { pending } = await start(surface, true, { stuck: true });
      await vi.advanceTimersByTimeAsync(60_000);
      await pending;
    }

    expect(upstream.signal?.aborted).toBe(true);
    expect(stalledLines()).toHaveLength(1);
  });

  it("ends a stream that emits an event just inside every idle window at the total ceiling", async () => {
    // RED before the ceiling: each event restarts the idle window, so this
    // stream would run for as long as the provider kept it up.
    pacedProvider({ gapMs: STREAM_IDLE_TIMEOUT_MS - 1_000, events: 1_000 });
    const { pending } = await start(surface, true);

    await vi.advanceTimersByTimeAsync(STREAM_TOTAL_TIMEOUT_MS - 1_000);
    expect(upstream.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;

    expect(upstream.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer pending after a stream completes", async () => {
    pacedProvider({ gapMs: 1_000, events: 3 });
    const { pending } = await start(surface, true);

    await vi.advanceTimersByTimeAsync(10_000);
    await pending;
    await vi.advanceTimersByTimeAsync(0);

    expect(upstream.signal?.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not put the total ceiling on a call that does not stream", async () => {
    pacedProvider({ gapMs: 20 * 60_000, events: 1 });
    const { pending } = await start(surface, false);

    await vi.advanceTimersByTimeAsync(NON_STREAMING_TIMEOUT_MS - 1_000);
    expect(upstream.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;

    expect(upstream.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

/**
 * A provider that ignores the abort signal: its stream never produces an event
 * and never ends, whatever the endpoint does to the call.
 */
function deafProvider(): void {
  inference.run.mockImplementation((params: { options: { signal: AbortSignal } }) => {
    upstream.signal = params.options.signal;
    const never = new Promise<never>(() => undefined);
    return {
      result: () => never,
      [Symbol.asyncIterator]: () => ({ next: () => never }),
    } as unknown as AssistantMessageEventStream;
  });
}

describe.each(surfaces)("OpenAI endpoint abort backstop: %s", (surface) => {
  it("destroys the response of a streaming call whose provider ignores the idle abort, a few seconds after it", async () => {
    // RED without the backstop: the timer only aborts the signal, the handler
    // waits on a stream that never ends, and the connection stays open.
    deafProvider();
    const { res } = await start(surface, true);

    await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS - 1_000);
    expect(upstream.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(upstream.signal?.aborted).toBe(true);
    expect(res.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(ABORT_BACKSTOP_MS - 1);
    expect(res.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(res.destroyed).toBe(true);
  });

  it("destroys the response of a non-streaming call whose provider ignores the ceiling's abort, a few seconds after it", async () => {
    deafProvider();
    const { res } = await start(surface, false);

    await vi.advanceTimersByTimeAsync(NON_STREAMING_TIMEOUT_MS);
    expect(upstream.signal?.aborted).toBe(true);
    expect(res.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(ABORT_BACKSTOP_MS - 1);
    expect(res.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(res.destroyed).toBe(true);
  });

  it("holds no backstop once a handler that does end its stream on the abort has finished", async () => {
    pacedProvider({ gapMs: 60 * 60_000, events: 1 });
    const { pending } = await start(surface, true);

    await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS);
    await pending;
    expect(upstream.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe.each(surfaces)("OpenAI endpoint grace clock and error replies: %s", (surface) => {
  const OVER = STREAM_WRITE_BUFFER_CAP_BYTES + 1_000;

  it("starts the grace clock again each time the caller drops back under the cap", async () => {
    // RED without `overSince = undefined`: the first time over the cap is
    // never forgotten, so the second visit at 6 000 ms is judged as 5 000 ms
    // over and the caller is cut for time it spent reading.
    pushingProvider([
      { at: 1_000, delta: OVER },
      { at: 4_000, delta: 10 },
      { at: 5_000, delta: 10 },
      { at: 6_000, delta: OVER },
      { at: 9_000, delta: 10 },
      { at: 10_999, delta: 10 },
      { at: 11_000, delta: 10 },
    ]);
    const { res } = await start(surface, true, { stuck: true });

    await vi.advanceTimersByTimeAsync(4_500);
    expect(upstream.signal?.aborted).toBe(false);
    res.release();
    await vi.advanceTimersByTimeAsync(500);
    expect(res.writableLength).toBeLessThanOrEqual(STREAM_WRITE_BUFFER_CAP_BYTES);
    res.hold();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(res.writableLength).toBeGreaterThan(STREAM_WRITE_BUFFER_CAP_BYTES);
    expect(upstream.signal?.aborted).toBe(false);
    expect(stalledLines()).toHaveLength(0);
    // The clock runs from the second visit, at 6 000 ms, not from the first.
    await vi.advanceTimersByTimeAsync(1_999);
    expect(upstream.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(upstream.signal?.aborted).toBe(true);
    expect(res.destroyed).toBe(true);
    expect(stalledLines()).toHaveLength(1);
  });

  it("cuts a caller that stays past the cap once the grace window has run, and not a millisecond before", async () => {
    pushingProvider([
      { at: 1_000, delta: OVER },
      { at: 1_000 + STREAM_BACKLOG_GRACE_MS - 1, delta: 10 },
      { at: 1_000 + STREAM_BACKLOG_GRACE_MS, delta: 10 },
    ]);
    const { res } = await start(surface, true, { stuck: true });

    await vi.advanceTimersByTimeAsync(1_000 + STREAM_BACKLOG_GRACE_MS - 1);
    expect(res.writableLength).toBeGreaterThan(STREAM_WRITE_BUFFER_CAP_BYTES);
    expect(upstream.signal?.aborted).toBe(false);
    expect(stalledLines()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);

    expect(upstream.signal?.aborted).toBe(true);
    expect(res.destroyed).toBe(true);
    expect(stalledLines()).toHaveLength(1);
  });

  it.each([
    ["a 400 the handler raised", 400, 0, { model: resolved.id }, undefined],
    ["a 502 for a provider that failed", 502, 1_000, undefined, [{ at: 1_000, fail: "provider failed" }]],
  ] as const)(
    "drops %s once the flush window has passed when the caller never reads it, and not before",
    async (_name, status, repliedAt, body, steps) => {
      // RED if the error reply goes back to a plain sendJson: it hands the
      // body to res.end() with no deadline, and the server sets none.
      if (steps) {
        pushingProvider([...steps]);
      }
      const { res, pending } = await start(surface, false, { stuck: true }, body);

      // The window runs from the reply, which a refused request sends at once.
      await vi.advanceTimersByTimeAsync(repliedAt);
      await pending;
      expect(res.statusCode).toBe(status);
      expect(res.writableEnded).toBe(true);
      await vi.advanceTimersByTimeAsync(RESPONSE_FLUSH_TIMEOUT_MS - 1_000);
      expect(res.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);

      expect(res.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
