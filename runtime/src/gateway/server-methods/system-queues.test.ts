import { beforeEach, describe, expect, it } from "vitest";
import { __testing as reportTesting, recordLoopBlock } from "../../infra/queue-metrics-report.js";
import { __testing as queueTesting, queueEnqueued } from "../../infra/queue-metrics.js";
import { __testing as wsTesting, recordWsHandler } from "../../infra/ws-metrics.js";
import { authorizeOperatorScopesForMethod } from "../method-scopes.js";
import { systemQueuesHandlers } from "./system-queues.js";

function invoke(): Record<string, unknown> | undefined {
  let payload: Record<string, unknown> | undefined;
  const handler = systemQueuesHandlers["system.queues.status"];
  void handler({
    params: {},
    respond: (ok: boolean, body?: unknown) => {
      if (ok) {
        payload = body as Record<string, unknown>;
      }
    },
  } as never as Parameters<typeof handler>[0]);
  return payload;
}

beforeEach(() => {
  queueTesting.reset();
  wsTesting.reset();
  reportTesting.reset();
});

describe("system.queues.status", () => {
  it("returns the current windows, the lane snapshot and the recent blocks", () => {
    queueEnqueued("session-input", 2);
    recordWsHandler("sessions.list", 12, true);
    recordLoopBlock({ endedAtMs: 1, lagMs: 812, suspect: "cpu in that window: 800ms user" });
    const body = invoke();
    expect(body).toMatchObject({ windowMs: 60_000, last: null, lanes: [] });
    const current = body?.current as { queues: Array<{ name: string; depth: number }>; ws: { methods: unknown[] } };
    expect(current.queues).toEqual([expect.objectContaining({ name: "session-input", depth: 2 })]);
    expect(current.ws.methods).toHaveLength(1);
    expect(body?.blocks).toEqual([{ endedAtMs: 1, lagMs: 812, suspect: "cpu in that window: 800ms user" }]);
  });

  it("is read-scoped: a read operator may call it, a pairing-only operator may not", () => {
    expect(authorizeOperatorScopesForMethod("system.queues.status", ["operator.read"]).allowed).toBe(true);
    expect(authorizeOperatorScopesForMethod("system.queues.status", ["operator.pairing"]).allowed).toBe(false);
  });
});
