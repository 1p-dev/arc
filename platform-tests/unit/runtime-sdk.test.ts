/**
 * Unit tests — FlowdownRuntime v4 SDK additions.
 *
 * Verifies that:
 *   - the v4 verbs (askAgent/askHuman/askFlow/notifyHuman/asksList/
 *     awaitMatch/touch/extend, state.*, contacts.*) call the right
 *     runtime methods with the right params;
 *   - the snake_case aliases (ask_human, ask_agent, ask_flow,
 *     notify_human, asks_list, await) delegate to their canonical
 *     camelCase counterparts;
 *   - state.get / set / delete accept both positional ("key") and
 *     object ({ key, value }) argument shapes;
 *   - rt.reason / rt.resumeEvent read from env vars correctly.
 *
 * Uses a stub transport that records every (method, params) so the
 * assertion is "did the SDK shape the call I expected?" rather than
 * "did the runtime answer correctly?".
 */

import { describe, it, expect, afterEach } from "vitest";
import { FlowdownRuntime } from "../../runtime/assets/flowdown/runtime/js/flowdown-runtime.mjs";

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  // Restore IN PLACE. Assigning a fresh object to process.env replaces Node's
  // magic env proxy with a plain object for the REST OF THE SHARED FORK: later
  // files' env writes then never reach getenv(), so os.homedir() and every
  // native env reader ignore their planted HOME. That poisoned whole-lane runs
  // (player-one-models-auth-state read the dev box's real auth store and flaked by
  // execution-order lottery).
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  Object.assign(process.env, ORIGINAL_ENV);
});

function makeTransport() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  return {
    calls,
    async request(method: string, params: Record<string, unknown>) {
      calls.push({ method, params });
      return { ok: true, payload: { method, params } };
    },
  };
}

function rt(opts: Record<string, unknown> = {}): { runtime: any; transport: ReturnType<typeof makeTransport> } {
  const transport = makeTransport();
  const runtime: any = new FlowdownRuntime({
    runId: "run_test",
    runToken: "token_test",
    workspaceId: "ws_test",
    transport,
    ...opts,
  });
  return { runtime, transport };
}

describe("FlowdownRuntime v4 — state.* with both arg shapes", () => {
  it("state.get accepts a positional string", async () => {
    const { runtime, transport } = rt();
    await runtime.state.get("foo");
    expect(transport.calls[0]).toMatchObject({
      method: "flow.runtime.state.get",
      params: { key: "foo", runId: "run_test" },
    });
  });

  it("state.get accepts an object {key}", async () => {
    const { runtime, transport } = rt();
    await runtime.state.get({ key: "foo" });
    expect(transport.calls[0]).toMatchObject({ method: "flow.runtime.state.get", params: { key: "foo" } });
  });

  it("state.set accepts positional (key, value)", async () => {
    const { runtime, transport } = rt();
    await runtime.state.set("foo", { bar: 1 });
    expect(transport.calls[0]).toMatchObject({
      method: "flow.runtime.state.set",
      params: { key: "foo", value: { bar: 1 } },
    });
  });

  it("state.set accepts an object {key, value}", async () => {
    const { runtime, transport } = rt();
    await runtime.state.set({ key: "foo", value: 42 });
    expect(transport.calls[0]).toMatchObject({
      method: "flow.runtime.state.set",
      params: { key: "foo", value: 42 },
    });
  });

  it("state.delete accepts both shapes", async () => {
    const { runtime, transport } = rt();
    await runtime.state.delete("k1");
    await runtime.state.delete({ key: "k2" });
    expect(transport.calls.map((c) => c.params)).toMatchObject([
      { key: "k1" },
      { key: "k2" },
    ]);
  });
});

describe("FlowdownRuntime v4 — askAgent / askHuman / askFlow / notifyHuman", () => {
  it("askAgent calls flow.runtime.askAgent with prompt + schema + run identity", async () => {
    const { runtime, transport } = rt();
    await runtime.askAgent({
      prompt: "Classify this",
      schema: { type: "object" },
      agent: "passthrough",
      hardTimeoutMs: 60_000,
      metadata: { source: "test" },
      idempotencyKey: "idem-1",
    });
    expect(transport.calls[0]).toMatchObject({
      method: "flow.runtime.askAgent",
      params: {
        runId: "run_test",
        runToken: "token_test",
        agent: "passthrough",
        prompt: "Classify this",
        schema: { type: "object" },
        hardTimeoutMs: 60_000,
        metadata: { source: "test" },
        idempotencyKey: "idem-1",
      },
    });
  });

  it("askHuman forwards target + goal + schema + idleTimeout + hardTimeout + urgency", async () => {
    const { runtime, transport } = rt();
    await runtime.askHuman({
      target: { kind: "operator" },
      goal: "Approve refund?",
      schema: { type: "object" },
      ownerStep: "approve-refund",
      idleTimeoutMs: 5 * 60_000,
      hardTimeoutMs: 24 * 3600_000,
      urgency: "urgent",
      reason: "Customer escalation awaiting refund decision.",
      metadata: { customerId: "c_1" },
      greeting: "Hey, quick approval needed",
    });
    expect(transport.calls[0]).toMatchObject({
      method: "flow.runtime.askHuman",
      params: {
        runId: "run_test",
        target: { kind: "operator" },
        goal: "Approve refund?",
        schema: { type: "object" },
        ownerStep: "approve-refund",
        idleTimeoutMs: 5 * 60_000,
        hardTimeoutMs: 24 * 3600_000,
        urgency: "urgent",
        reason: "Customer escalation awaiting refund decision.",
        metadata: { customerId: "c_1" },
        greeting: "Hey, quick approval needed",
      },
    });
  });

  it("askHuman throws when target is missing", async () => {
    const { runtime } = rt();
    await expect(runtime.askHuman({ goal: "X", schema: {} })).rejects.toThrow(/target is required/);
  });

  it("askFlow forwards flowName + input + schema", async () => {
    const { runtime, transport } = rt();
    await runtime.askFlow({
      flowName: "sub-flow",
      input: { x: 1 },
      schema: { type: "object" },
      hardTimeoutMs: 60_000,
    });
    expect(transport.calls[0]).toMatchObject({
      method: "flow.runtime.askFlow",
      params: {
        flowName: "sub-flow",
        input: { x: 1 },
        schema: { type: "object" },
        hardTimeoutMs: 60_000,
      },
    });
  });

  it("notifyHuman forwards target + message + urgency", async () => {
    const { runtime, transport } = rt();
    await runtime.notifyHuman({
      target: { kind: "channel", channel: "telegram", to: "1234" },
      message: "Heads up",
      urgency: "fyi",
    });
    expect(transport.calls[0]).toMatchObject({
      method: "flow.runtime.notifyHuman",
      params: {
        target: { kind: "channel", channel: "telegram", to: "1234" },
        message: "Heads up",
        urgency: "fyi",
      },
    });
  });

  it("notifyHuman throws when target is missing", async () => {
    const { runtime } = rt();
    await expect(runtime.notifyHuman({ message: "X" })).rejects.toThrow(/target is required/);
  });
});

describe("FlowdownRuntime v4 — asksList / awaitMatch / touch / extend", () => {
  it("asksList passes optional filter fields", async () => {
    const { runtime, transport } = rt();
    await runtime.asksList({ status: "open", limit: 50 });
    expect(transport.calls[0]).toMatchObject({
      method: "flow.runtime.asks.list",
      params: { status: "open", limit: 50 },
    });
  });

  it("awaitMatch passes match + timeoutMs", async () => {
    const { runtime, transport } = rt();
    await runtime.awaitMatch({ match: { kind: "correlation", id: "cor_a" }, timeoutMs: 10_000 });
    expect(transport.calls[0]).toMatchObject({
      method: "flow.runtime.awaitRegister",
      params: { match: { kind: "correlation", id: "cor_a" }, timeoutMs: 10_000 },
    });
  });

  it("awaitMatch throws on missing match", async () => {
    const { runtime } = rt();
    await expect(runtime.awaitMatch({})).rejects.toThrow(/match is required/);
  });

  it("touch / extend call the right gateway methods", async () => {
    const { runtime, transport } = rt();
    await runtime.touch("cor_a");
    await runtime.extend("cor_a", 60_000);
    expect(transport.calls[0]).toMatchObject({ method: "flow.runtime.touch", params: { correlationId: "cor_a" } });
    expect(transport.calls[1]).toMatchObject({
      method: "flow.runtime.extend",
      params: { correlationId: "cor_a", addMs: 60_000 },
    });
  });

  it("extend coerces stringy addMs to number", async () => {
    const { runtime, transport } = rt();
    await runtime.extend("cor_a", "30000" as unknown as number);
    expect(transport.calls[0].params).toMatchObject({ correlationId: "cor_a", addMs: 30_000 });
  });
});

describe("FlowdownRuntime v4 — contacts.*", () => {
  it("find defaults workspaceId from runtime.workspaceId", async () => {
    const { runtime, transport } = rt(); // workspaceId: "ws_test"
    await runtime.contacts.find({ kind: "operator", query: "frank" });
    expect(transport.calls[0]).toMatchObject({
      method: "flow.runtime.contacts.find",
      params: { workspaceId: "ws_test", kind: "operator", query: "frank" },
    });
  });

  it("find supports compact + limit", async () => {
    const { runtime, transport } = rt();
    await runtime.contacts.find({ compact: true, limit: 10 });
    expect(transport.calls[0].params).toMatchObject({ compact: true, limit: 10 });
  });

  it("get(id)", async () => {
    const { runtime, transport } = rt();
    await runtime.contacts.get("contact_1");
    expect(transport.calls[0]).toMatchObject({
      method: "flow.runtime.contacts.get",
      params: { id: "contact_1" },
    });
  });

  it("primary({kind}) defaults workspaceId", async () => {
    const { runtime, transport } = rt();
    await runtime.contacts.primary({ kind: "operator" });
    expect(transport.calls[0]).toMatchObject({
      method: "flow.runtime.contacts.primary",
      params: { workspaceId: "ws_test", kind: "operator" },
    });
  });

  it("findByAddress forwards channel+address+account", async () => {
    const { runtime, transport } = rt();
    await runtime.contacts.findByAddress({ channel: "email", address: "a@b.c", account: "us" });
    expect(transport.calls[0]).toMatchObject({
      method: "flow.runtime.contacts.findByAddress",
      params: { channel: "email", address: "a@b.c", account: "us" },
    });
  });

  it("falls back to 'default' workspaceId when runtime has none", async () => {
    const transport = makeTransport();
    const runtime: any = new FlowdownRuntime({ runId: "run_test", transport });
    await runtime.contacts.find({});
    expect(transport.calls[0].params.workspaceId).toBe("default");
  });
});

describe("FlowdownRuntime v4 — snake_case aliases", () => {
  it("ask_human delegates to askHuman", async () => {
    const { runtime, transport } = rt();
    await runtime.ask_human({
      target: { kind: "operator" },
      goal: "Approve",
      schema: { type: "object" },
    });
    expect(transport.calls[0].method).toBe("flow.runtime.askHuman");
  });

  it("ask_agent delegates to askAgent", async () => {
    const { runtime, transport } = rt();
    await runtime.ask_agent({ prompt: "x" });
    expect(transport.calls[0].method).toBe("flow.runtime.askAgent");
  });

  it("ask_flow delegates to askFlow", async () => {
    const { runtime, transport } = rt();
    await runtime.ask_flow({ flowName: "f" });
    expect(transport.calls[0].method).toBe("flow.runtime.askFlow");
  });

  it("notify_human delegates to notifyHuman", async () => {
    const { runtime, transport } = rt();
    await runtime.notify_human({ target: { kind: "channel", channel: "tg", to: "1" }, message: "m" });
    expect(transport.calls[0].method).toBe("flow.runtime.notifyHuman");
  });

  it("asks_list delegates to asksList", async () => {
    const { runtime, transport } = rt();
    await runtime.asks_list({ status: "open" });
    expect(transport.calls[0].method).toBe("flow.runtime.asks.list");
  });

  it("await delegates to awaitMatch", async () => {
    const { runtime, transport } = rt();
    await runtime.await({ match: { kind: "correlation", id: "cor_a" } });
    expect(transport.calls[0].method).toBe("flow.runtime.awaitRegister");
  });
});

describe("FlowdownRuntime v4 — env-derived getters", () => {
  it("rt.reason defaults to 'trigger' when PLAYER_ONE_INVOCATION_REASON unset", () => {
    delete process.env.PLAYER_ONE_INVOCATION_REASON;
    const { runtime } = rt();
    expect(runtime.reason).toBe("trigger");
  });

  it("rt.reason reflects PLAYER_ONE_INVOCATION_REASON when set", () => {
    process.env.PLAYER_ONE_INVOCATION_REASON = "resume";
    const { runtime } = rt();
    expect(runtime.reason).toBe("resume");
  });

  it("rt.resumeEvent parses PLAYER_ONE_RESUME_EVENT_JSON", () => {
    process.env.PLAYER_ONE_RESUME_EVENT_JSON = JSON.stringify({
      matchedAwait: { kind: "correlation", id: "cor_x" },
      event: {
        id: "evt_1",
        type: "ask.completed",
        source: "internal:mediator",
        correlationId: "cor_x",
        payload: { outcome: "approved" },
        when: "2026-05-14T00:00:00.000Z",
      },
    });
    const { runtime } = rt();
    expect(runtime.resumeEvent.matchedAwait.kind).toBe("correlation");
    expect(runtime.resumeEvent.event.correlationId).toBe("cor_x");
  });

  it("rt.resumeEvent returns null when env var is unset or malformed", () => {
    delete process.env.PLAYER_ONE_RESUME_EVENT_JSON;
    expect(rt().runtime.resumeEvent).toBeNull();
    process.env.PLAYER_ONE_RESUME_EVENT_JSON = "{ malformed";
    expect(rt().runtime.resumeEvent).toBeNull();
  });
});
