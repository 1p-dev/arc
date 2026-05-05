import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setDbPathForTests, closeDb } from "../../plugin/src/db.js";
import {
  createRun,
  getRun,
  listEvents,
} from "../../plugin/src/flowRegistry.js";
import {
  registerFlowRuntimeGateway,
  validateJsonSchema,
} from "../../plugin/src/flowRuntimeGateway.js";
import { createFlowRuntimeGrant } from "../../plugin/src/flowRuntimeGrants.js";

let tmpDb: string;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-runtime-gateway-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function createTestRun() {
  return createRun({
    flowName: "runtime-test",
    flowPath: "/tmp/runtime-test/FLOW.md",
    inputs: {},
    triggeredBy: { kind: "manual", ref: "test" },
    agentId: "main",
    sessionId: `sess_${Math.random().toString(36).slice(2, 10)}`,
    workspaceId: "ws_test",
  });
}

function makeApi(options: { assistantText?: string } = {}) {
  const handlers = new Map<string, any>();
  const subagentRuns: any[] = [];
  const sentMessages: any[] = [];
  const api = {
    registerGatewayMethod(name: string, handler: any) {
      handlers.set(name, handler);
    },
    runtime: {
      channel: {
        telegram: {
          sendMessageTelegram: async (to: string, text: string, opts?: Record<string, unknown>) => {
            sentMessages.push({ channel: "telegram", to, text, opts });
          },
        },
      },
      subagent: {
        run: async (request: any) => {
          subagentRuns.push(request);
          return { runId: `agent_run_${subagentRuns.length}` };
        },
        waitForRun: async () => ({ status: "ok" }),
        getSessionMessages: async () => ({
          messages: options.assistantText
            ? [{ role: "assistant", content: [{ type: "text", text: options.assistantText }] }]
            : [],
        }),
      },
    },
  };
  registerFlowRuntimeGateway(api as any);
  return {
    async call(method: string, params: Record<string, unknown>) {
      const handler = handlers.get(method);
      if (!handler) throw new Error(`missing handler: ${method}`);
      let response: { ok: boolean; payload?: unknown } | null = null;
      await handler({
        params,
        respond(ok: boolean, payload?: unknown) {
          response = { ok, payload };
        },
      });
      if (!response) throw new Error("handler did not respond");
      return response;
    },
    subagentRuns,
    sentMessages,
  };
}

describe("flow runtime gateway", () => {
  it("records logs, status, progress, and latest result", async () => {
    const run = createTestRun();
    const api = makeApi();

    await expect(api.call("flow.runtime.log", {
      runId: run.id,
      level: "info",
      message: "reading inbox",
      data: { inbox: "support" },
    })).resolves.toMatchObject({ ok: true });

    await expect(api.call("flow.runtime.updateStatus", {
      runId: run.id,
      statusText: "Reviewing support emails",
    })).resolves.toMatchObject({ ok: true });

    await expect(api.call("flow.runtime.setProgress", {
      runId: run.id,
      completed: 2,
      total: 5,
      label: "emails",
    })).resolves.toMatchObject({ ok: true });

    await expect(api.call("flow.runtime.saveResult", {
      runId: run.id,
      result: { processed: 5, escalated: 1 },
    })).resolves.toMatchObject({ ok: true });

    const loaded = getRun(run.id);
    expect(loaded?.output).toEqual({ processed: 5, escalated: 1 });

    const events = listEvents({ runId: run.id });
    expect(events.map((e) => e.kind)).toEqual([
      "runtime_log",
      "runtime_status_updated",
      "runtime_progress_updated",
      "result_saved",
    ]);
  });

  it("reports no heartbeat stop request for running runs", async () => {
    const run = createTestRun();
    const api = makeApi();

    const active = await api.call("flow.runtime.heartbeat", { runId: run.id });
    expect(active).toMatchObject({
      ok: true,
      payload: { stopRequested: false, status: "running" },
    });
  });

  it("requests healing analysis when a runtime error log is recorded", async () => {
    const run = createTestRun();
    const api = makeApi();

    await expect(api.call("flow.runtime.log", {
      runId: run.id,
      level: "error",
      message: "agent response failed validation",
      data: { phase: "classify-email" },
    })).resolves.toMatchObject({ ok: true });

    await waitFor(() => api.subagentRuns.length === 1);

    expect(api.subagentRuns[0]).toMatchObject({
      sessionKey: `flow-healing:${run.id}`,
      deliver: true,
    });
    expect(listEvents({ runId: run.id }).map((e) => e.kind)).toEqual([
      "runtime_log",
      "healing_requested",
    ]);
  });

  it("calls an agent and validates a schema-shaped response", async () => {
    const run = createTestRun();
    const api = makeApi({
      assistantText: JSON.stringify({
        category: "support",
        shouldReply: true,
      }),
    });

    const response = await api.call("flow.runtime.callAgent", {
      runId: run.id,
      agentId: "support-agent",
      prompt: "Classify this email.",
      responseFormat: {
        type: "json_schema",
        name: "EmailClassification",
        schema: {
          type: "object",
          required: ["category", "shouldReply"],
          properties: {
            category: { type: "string", enum: ["support", "sales", "spam"] },
            shouldReply: { type: "boolean" },
          },
          additionalProperties: false,
        },
      },
    });

    expect(response).toMatchObject({
      ok: true,
      payload: {
        status: "completed",
        data: {
          category: "support",
          shouldReply: true,
        },
        validation: {
          valid: true,
          attempts: 1,
        },
      },
    });

    expect(listEvents({ runId: run.id }).map((e) => e.kind)).toEqual([
      "agent_call_started",
      "agent_call_completed",
    ]);
  });

  it("defaults omitted agent calls to passthrough", async () => {
    const run = createTestRun();
    const api = makeApi({
      assistantText: "raw LLM answer",
    });

    const response = await api.call("flow.runtime.callAgent", {
      runId: run.id,
      prompt: "Summarise this item.",
      responseFormat: "text",
    });

    expect(response).toMatchObject({
      ok: true,
      payload: {
        status: "completed",
        text: "raw LLM answer",
      },
    });
    expect(api.subagentRuns[0]).toMatchObject({
      agentId: "passthrough",
      deliver: false,
    });
    expect(api.subagentRuns[0].sessionKey).toContain("agent:passthrough:flow-runtime:");

    const events = listEvents({ runId: run.id });
    expect(events.map((e) => e.kind)).toEqual([
      "agent_call_started",
      "agent_call_completed",
    ]);
    expect(events[0].payload).toMatchObject({ agentId: "passthrough" });
  });

  it("allows explicit passthrough calls through the default runtime grant", async () => {
    const run = createTestRun();
    const grant = createFlowRuntimeGrant(run);
    const api = makeApi({
      assistantText: "raw LLM answer",
    });

    const response = await api.call("flow.runtime.callAgent", {
      runId: run.id,
      capabilityGrant: grant.id,
      agentId: "passthrough",
      prompt: "Summarise this item.",
      responseFormat: "text",
    });

    expect(response).toMatchObject({
      ok: true,
      payload: {
        status: "completed",
        text: "raw LLM answer",
      },
    });
    expect(api.subagentRuns[0]).toMatchObject({
      agentId: "passthrough",
    });
    expect(api.subagentRuns[0].sessionKey).toContain("agent:passthrough:flow-runtime:");
  });

  it("sends messages through configured channel runtime tools", async () => {
    const run = createTestRun();
    const api = makeApi();

    const response = await api.call("flow.runtime.tools.call", {
      runId: run.id,
      name: "channel_send",
      input: {
        channel: "telegram",
        to: "555000123",
        text: "SHA-256: abc123",
        accountId: "main",
      },
    });

    expect(response).toMatchObject({
      ok: true,
      payload: {
        tool: "channel_send",
        status: "sent",
        channel: "telegram",
        to: "555000123",
        accountId: "main",
      },
    });
    expect(api.sentMessages).toHaveLength(1);
    expect(api.sentMessages[0]).toMatchObject({
      channel: "telegram",
      to: "555000123",
      text: "SHA-256: abc123",
      opts: {
        accountId: "main",
      },
    });
    expect(typeof api.sentMessages[0].opts.idempotencyKey).toBe("string");
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}

describe("validateJsonSchema", () => {
  const schema = {
    type: "object",
    required: ["category", "shouldReply"],
    properties: {
      category: { type: "string", enum: ["support", "sales", "spam"] },
      shouldReply: { type: "boolean" },
    },
    additionalProperties: false,
  };

  it("accepts values that match the schema", () => {
    expect(validateJsonSchema({
      category: "support",
      shouldReply: true,
    }, schema)).toEqual({ valid: true, errors: [] });
  });

  it("reports missing, enum, and additional property errors", () => {
    const result = validateJsonSchema({
      category: "billing",
      extra: true,
    }, schema);

    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors).toContain("$.shouldReply is required");
      expect(result.errors).toContain('$.category must be one of "support", "sales", "spam"');
      expect(result.errors).toContain("$.extra is not allowed");
    }
  });
});
