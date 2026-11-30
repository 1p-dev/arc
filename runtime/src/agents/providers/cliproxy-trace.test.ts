import type { StreamFn } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import {
  createCliProxyTraceCaptureWrapper,
  isCliProxyRouterTrace,
  parseCliProxyTraceId,
  readCliProxyTraceFromHeaders,
} from "./cliproxy-trace.js";

// Router plan B-5c: which account behind a CLIProxyAPI router served a turn.
// CLIProxyAPI v8.0.52 writes `<yyyyMMddHHmmss>-<auth_index>-<request id>`
// (internal/logging/cpa_trace.go); the auth index is 16 lowercase hex and the
// request id a UUIDv7.

const AUTH_INDEX = "3f9a0c4e5b7d1e2a";
const REQUEST_ID = "019c2a7e-4b1d-7f3a-9e2c-5d8b6a4f1e0c";
const GOOD = `20261130215959-${AUTH_INDEX}-${REQUEST_ID}`;

describe("parseCliProxyTraceId", () => {
  it("reads the auth index and the request id from a good trace id", () => {
    expect(parseCliProxyTraceId(GOOD)).toEqual({ authIndex: AUTH_INDEX, requestId: REQUEST_ID });
    expect(parseCliProxyTraceId(`  ${GOOD}  `)).toEqual({ authIndex: AUTH_INDEX, requestId: REQUEST_ID });
  });

  it("keeps the dashes of the request id, splitting only on the two before it", () => {
    expect(parseCliProxyTraceId(`20261130215959-ab12-a-b-c`)).toEqual({ authIndex: "ab12", requestId: "a-b-c" });
  });

  it("keeps nothing of the selection time", () => {
    const trace = parseCliProxyTraceId(GOOD);
    expect(Object.keys(trace ?? {}).toSorted()).toEqual(["authIndex", "requestId"]);
    expect(JSON.stringify(trace)).not.toContain("20261130215959");
  });

  it("refuses an empty or missing value", () => {
    expect(parseCliProxyTraceId("")).toBeUndefined();
    expect(parseCliProxyTraceId("   ")).toBeUndefined();
    expect(parseCliProxyTraceId(undefined)).toBeUndefined();
    expect(parseCliProxyTraceId(null)).toBeUndefined();
    expect(parseCliProxyTraceId(42)).toBeUndefined();
  });

  it.each([
    ["no parts", "junk"],
    ["no request id", `20261130215959-${AUTH_INDEX}`],
    ["an empty request id", `20261130215959-${AUTH_INDEX}-`],
    ["an empty auth index", `20261130215959--${REQUEST_ID}`],
    ["a short time", `2026113021595-${AUTH_INDEX}-${REQUEST_ID}`],
    ["a time with letters", `2026113021595x-${AUTH_INDEX}-${REQUEST_ID}`],
    ["upper-case hex", `20261130215959-${AUTH_INDEX.toUpperCase()}-${REQUEST_ID}`],
    ["a non-hex auth index", `20261130215959-acct_1-${REQUEST_ID}`],
    ["an auth index past 64 characters", `20261130215959-${"a".repeat(65)}-${REQUEST_ID}`],
    ["markup in the request id", `20261130215959-${AUTH_INDEX}-<script>`],
    ["spaces in the request id", `20261130215959-${AUTH_INDEX}-abc def`],
    ["a request id starting with a dash", `20261130215959-${AUTH_INDEX}--abc`],
    ["a request id past 128 characters", `20261130215959-${AUTH_INDEX}-${"a".repeat(129)}`],
    ["a header past 256 characters", `20261130215959-${AUTH_INDEX}-${"a".repeat(240)}`],
    ["a second header value joined in", `${GOOD}, ${GOOD}`],
    ["a newline", `${GOOD}\nx-other: 1`],
  ])("refuses %s", (_label, value) => {
    expect(parseCliProxyTraceId(value)).toBeUndefined();
  });
});

describe("isCliProxyRouterTrace", () => {
  it("accepts only the two string fields in their shapes", () => {
    expect(isCliProxyRouterTrace({ authIndex: AUTH_INDEX, requestId: REQUEST_ID })).toBe(true);
    expect(isCliProxyRouterTrace({ authIndex: AUTH_INDEX })).toBe(false);
    expect(isCliProxyRouterTrace({ authIndex: 1, requestId: REQUEST_ID })).toBe(false);
    expect(isCliProxyRouterTrace({ authIndex: "zz", requestId: REQUEST_ID })).toBe(false);
    expect(isCliProxyRouterTrace({ authIndex: AUTH_INDEX, requestId: "a b" })).toBe(false);
    expect(isCliProxyRouterTrace([AUTH_INDEX, REQUEST_ID])).toBe(false);
    expect(isCliProxyRouterTrace(GOOD)).toBe(false);
    expect(isCliProxyRouterTrace(null)).toBe(false);
  });
});

describe("readCliProxyTraceFromHeaders", () => {
  it("finds the header in any case", () => {
    expect(readCliProxyTraceFromHeaders({ "x-cpa-trace-id": GOOD })).toEqual({
      authIndex: AUTH_INDEX,
      requestId: REQUEST_ID,
    });
    expect(readCliProxyTraceFromHeaders({ "X-CPA-TRACE-ID": GOOD })?.authIndex).toBe(AUTH_INDEX);
  });

  it("reads nothing else from the response", () => {
    expect(readCliProxyTraceFromHeaders({ "x-request-id": GOOD, "content-type": "text/event-stream" })).toBeUndefined();
    expect(readCliProxyTraceFromHeaders(undefined)).toBeUndefined();
    expect(readCliProxyTraceFromHeaders("x-cpa-trace-id: " + GOOD)).toBeUndefined();
  });
});

type FakeEvent = { type: string; message?: Record<string, unknown>; error?: Record<string, unknown> };

/** A stand-in for pi-ai's stream: it answers each response in turn, then ends with one message. */
function fakeBase(opts: {
  responses: Array<Record<string, string>>;
  final?: Record<string, unknown>;
  endWith?: "done" | "error";
  seen?: { onResponse?: unknown };
}): { streamFn: StreamFn; final: Record<string, unknown> } {
  const final = opts.final ?? { role: "assistant", content: [], usage: { input: 1, output: 1 } };
  const streamFn: StreamFn = (model, _context, options) => {
    if (opts.seen) {
      opts.seen.onResponse = options?.onResponse;
    }
    const sent = (async () => {
      for (const headers of opts.responses) {
        await options?.onResponse?.({ status: 200, headers }, model);
      }
    })();
    const events: FakeEvent[] = [
      { type: "start" },
      opts.endWith === "error" ? { type: "error", error: final } : { type: "done", message: final },
    ];
    const stream = {
      async result() {
        await sent;
        return final;
      },
      [Symbol.asyncIterator]() {
        let index = 0;
        return {
          async next() {
            await sent;
            if (index < events.length) {
              return { done: false as const, value: events[index++] };
            }
            return { done: true as const, value: undefined };
          },
        };
      },
    };
    return stream as unknown as ReturnType<StreamFn>;
  };
  return { streamFn, final };
}

const model = { id: "claude-opus-5-5", api: "anthropic-messages", provider: "cliproxy" } as Parameters<StreamFn>[0];
const context = { messages: [] } as Parameters<StreamFn>[1];

async function drain(stream: unknown): Promise<FakeEvent[]> {
  const events: FakeEvent[] = [];
  for await (const event of stream as AsyncIterable<FakeEvent>) {
    events.push(event);
  }
  return events;
}

describe("createCliProxyTraceCaptureWrapper", () => {
  it("puts the trace on the finished message, in the done event and from result()", async () => {
    const { streamFn, final } = fakeBase({ responses: [{ "x-cpa-trace-id": GOOD, "content-type": "text/event-stream" }] });
    const stream = await createCliProxyTraceCaptureWrapper(streamFn)(model, context, {});
    const events = await drain(stream);
    const done = events.find((event) => event.type === "done");
    expect(done?.message?.routerTrace).toEqual({ authIndex: AUTH_INDEX, requestId: REQUEST_ID });
    const message = (await (stream as { result: () => Promise<Record<string, unknown>> }).result()) as Record<
      string,
      unknown
    >;
    expect(message).toBe(final);
    expect(message.routerTrace).toEqual({ authIndex: AUTH_INDEX, requestId: REQUEST_ID });
    expect(JSON.stringify(message)).not.toContain("20261130215959");
  });

  it("puts the trace on an errored message too, so a failed turn still names its account", async () => {
    const { streamFn, final } = fakeBase({ responses: [{ "x-cpa-trace-id": GOOD }], endWith: "error" });
    const stream = await createCliProxyTraceCaptureWrapper(streamFn)(model, context, {});
    const events = await drain(stream);
    expect(events.find((event) => event.type === "error")?.error?.routerTrace).toEqual({
      authIndex: AUTH_INDEX,
      requestId: REQUEST_ID,
    });
    expect(final.routerTrace).toBeDefined();
  });

  it("leaves the message alone when the router sent no trace or a bad one", async () => {
    for (const headers of [{}, { "x-cpa-trace-id": "junk" }]) {
      const { streamFn } = fakeBase({ responses: [headers] });
      const stream = await createCliProxyTraceCaptureWrapper(streamFn)(model, context, {});
      await drain(stream);
      const message = await (stream as { result: () => Promise<Record<string, unknown>> }).result();
      expect(message).not.toHaveProperty("routerTrace");
    }
  });

  it("takes the last response of the call, and a last one without a trace clears it", async () => {
    const other = `20261130220000-00aa11bb22cc33dd-${REQUEST_ID}`;
    const later = fakeBase({ responses: [{ "x-cpa-trace-id": GOOD }, { "x-cpa-trace-id": other }] });
    const laterStream = await createCliProxyTraceCaptureWrapper(later.streamFn)(model, context, {});
    expect(
      ((await (laterStream as { result: () => Promise<Record<string, unknown>> }).result()) as Record<string, unknown>)
        .routerTrace,
    ).toEqual({ authIndex: "00aa11bb22cc33dd", requestId: REQUEST_ID });

    const cleared = fakeBase({ responses: [{ "x-cpa-trace-id": GOOD }, {}] });
    const clearedStream = await createCliProxyTraceCaptureWrapper(cleared.streamFn)(model, context, {});
    expect(await (clearedStream as { result: () => Promise<Record<string, unknown>> }).result()).not.toHaveProperty(
      "routerTrace",
    );
  });

  it("keeps every call's trace to itself", async () => {
    const first = fakeBase({ responses: [{ "x-cpa-trace-id": GOOD }] });
    const second = fakeBase({ responses: [{}] });
    let call = 0;
    const base: StreamFn = (m, c, o) => (call++ === 0 ? first.streamFn(m, c, o) : second.streamFn(m, c, o));
    const wrapped = createCliProxyTraceCaptureWrapper(base);
    const a = await wrapped(model, context, {});
    const b = await wrapped(model, context, {});
    expect(((await (a as { result: () => Promise<unknown> }).result()) as Record<string, unknown>).routerTrace).toBeDefined();
    expect(await (b as { result: () => Promise<unknown> }).result()).not.toHaveProperty("routerTrace");
  });

  it("still runs an outer onResponse first, with the response unchanged", async () => {
    const seenOuter: Array<Record<string, string>> = [];
    const { streamFn } = fakeBase({ responses: [{ "x-cpa-trace-id": GOOD }] });
    const stream = await createCliProxyTraceCaptureWrapper(streamFn)(model, context, {
      onResponse: (response) => {
        seenOuter.push(response.headers);
      },
    });
    const message = await (stream as { result: () => Promise<Record<string, unknown>> }).result();
    expect(seenOuter).toEqual([{ "x-cpa-trace-id": GOOD }]);
    expect(message.routerTrace).toEqual({ authIndex: AUTH_INDEX, requestId: REQUEST_ID });
  });

  it("does not touch a message that is not an assistant's", async () => {
    const { streamFn, final } = fakeBase({ responses: [{ "x-cpa-trace-id": GOOD }], final: { role: "user" } });
    const stream = await createCliProxyTraceCaptureWrapper(streamFn)(model, context, {});
    await (stream as { result: () => Promise<unknown> }).result();
    expect(final).not.toHaveProperty("routerTrace");
  });

  it("passes a thin stream double through untouched", () => {
    const base: StreamFn = () => ({}) as ReturnType<StreamFn>;
    expect(createCliProxyTraceCaptureWrapper(base)(model, context, {})).toEqual({});
  });
});
