import { describe, it, expect, afterEach } from "vitest";
import {
  FlowdownRuntime,
  FlowStopRequestedError,
} from "../../flowdown/runtime/js/flowdown-runtime.mjs";

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

function makeTransport(handler?: (method: string, params: Record<string, unknown>) => unknown) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  return {
    calls,
    async request(method: string, params: Record<string, unknown>) {
      calls.push({ method, params });
      return handler ? handler(method, params) : { ok: true, payload: { method, params } };
    },
  };
}

describe("FlowdownRuntime JavaScript SDK", () => {
  it("wraps runtime calls with run identity", async () => {
    const transport = makeTransport();
    const flow = new FlowdownRuntime({
      runId: "run_1",
      runToken: "token_1",
      transport,
    });

    await flow.info("Reading support emails", { folder: "support" });
    await flow.status("Classifying messages");
    await flow.progress(2, { total: 5, label: "emails" });
    await flow.event("email.reviewed", { emailId: "e1" });
    await flow.saveResult({ processed: 2 });

    expect(transport.calls.map((call) => call.method)).toEqual([
      "flow.runtime.log",
      "flow.runtime.updateStatus",
      "flow.runtime.setProgress",
      "flow.runtime.emitEvent",
      "flow.runtime.saveResult",
    ]);
    expect(transport.calls[0].params).toMatchObject({
      runId: "run_1",
      runToken: "token_1",
      level: "info",
      message: "Reading support emails",
      data: { folder: "support" },
    });
    expect(transport.calls[2].params).toMatchObject({
      completed: 2,
      total: 5,
      label: "emails",
    });
  });

  it("builds schema-shaped agent calls", async () => {
    const transport = makeTransport((method) => {
      if (method === "flow.runtime.callAgent") {
        return {
          status: "completed",
          data: { category: "support", shouldReply: true },
          timedOut: false,
        };
      }
      return {};
    });
    const flow = new FlowdownRuntime({
      runId: "run_1",
      agentId: "default-agent",
      transport,
    });

    const response = await flow.callAgentJson({
      agentId: "support-agent",
      prompt: "Classify this email.",
      schemaName: "EmailClassification",
      schema: {
        type: "object",
        required: ["category", "shouldReply"],
        properties: {
          category: { type: "string" },
          shouldReply: { type: "boolean" },
        },
      },
      timeoutMs: 120000,
      metadata: { emailId: "e1" },
    });

    expect(response).toMatchObject({
      status: "completed",
      data: { category: "support", shouldReply: true },
    });
    expect(transport.calls[0]).toMatchObject({
      method: "flow.runtime.callAgent",
      params: {
        runId: "run_1",
        agentId: "support-agent",
        prompt: "Classify this email.",
        timeoutMs: 120000,
        responseFormat: {
          type: "json_schema",
          name: "EmailClassification",
        },
        metadata: { emailId: "e1" },
      },
    });
  });

  it("omits agentId for raw LLM calls so runtime can use passthrough", async () => {
    const transport = makeTransport();
    const flow = new FlowdownRuntime({
      runId: "run_1",
      agentId: "main",
      transport,
    });

    await flow.callAgentText("Summarise this item.");

    expect(transport.calls[0]).toMatchObject({
      method: "flow.runtime.callAgent",
      params: {
        runId: "run_1",
        prompt: "Summarise this item.",
        responseFormat: "text",
      },
    });
    expect(transport.calls[0].params).not.toHaveProperty("agentId");
  });

  it("loads run context and input from environment", () => {
    process.env.EASY_RUN_ID = "run_env";
    process.env.EASY_RUN_TOKEN = "token_env";
    process.env.EASY_WORKSPACE_ID = "ws_env";
    process.env.EASY_FLOW_INPUT_JSON = JSON.stringify({ inbox: "support" });

    const flow = FlowdownRuntime.fromEnv({ transport: makeTransport() });

    expect(flow.runId).toBe("run_env");
    expect(flow.runToken).toBe("token_env");
    expect(flow.workspaceId).toBe("ws_env");
    expect(flow.input).toEqual({ inbox: "support" });
  });

  it("throws a typed error when heartbeat reports stop requested", async () => {
    const transport = makeTransport(() => ({
      stopRequested: true,
      reason: "operator_stop",
    }));
    const flow = new FlowdownRuntime({
      runId: "run_1",
      transport,
    });

    await expect(flow.throwIfStopRequested()).rejects.toBeInstanceOf(FlowStopRequestedError);
    await expect(flow.shouldStop()).resolves.toBe(true);
  });
});
