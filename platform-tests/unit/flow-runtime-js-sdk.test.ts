import { describe, it, expect, afterEach } from "vitest";
import {
  FlowdownRuntime,
  FlowdownVaultClient,
  FlowStopRequestedError,
  CliGatewayTransport,
} from "../../runtime/assets/flowdown/runtime/js/flowdown-runtime.mjs";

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
  it("uses the runtime bridge without exposing delegated authority to JavaScript", async () => {
    process.env.API_KEY = "gateway-secret-must-not-leak";
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const client = new FlowdownVaultClient({
      bindings: {
        billing: {
          expiresAt: Date.now() + 60_000,
        },
      },
      async call(method: string, params: Record<string, unknown>) {
        calls.push({ method, params });
        return method === "flow.runtime.credentials.release"
          ? { ok: true, binding: "billing", released: true }
          : { statusCode: 201, text: '{"created":true}' };
      },
    });

    const response = await client.use("billing", {
      method: "POST",
      url: "https://billing.example.test/v1/invoices",
      body: { total: 42 },
    });

    expect(response).toMatchObject({ statusCode: 201, text: '{"created":true}' });
    expect(calls[0]).toEqual({
      method: "flow.runtime.credentials.use",
      params: {
        binding: "billing",
        request: {
          method: "POST",
          url: "https://billing.example.test/v1/invoices",
          body: { total: 42 },
        },
      },
    });
    expect(JSON.stringify(calls)).not.toContain("gateway-secret-must-not-leak");
    expect(JSON.stringify(calls)).not.toMatch(/capability|sessionId|helperPath|dataSocket/iu);

    await expect(client.release("billing")).resolves.toMatchObject({ ok: true, released: true });
    await expect(
      client.request("billing", {
        url: "https://billing.example.test/v1/invoices",
      }),
    ).rejects.toThrow(/released/iu);
    expect(calls[1]).toEqual({
      method: "flow.runtime.credentials.release",
      params: { binding: "billing" },
    });
  });

  it("rejects credential headers because the broker owns injection", async () => {
    const client = new FlowdownVaultClient({
      bindings: {
        billing: {
          expiresAt: Date.now() + 60_000,
        },
      },
    });
    await expect(
      client.request("billing", {
        url: "https://billing.example.test/v1/invoices",
        headers: { Authorization: "Bearer forbidden" },
      }),
    ).rejects.toThrow(/broker-owned/iu);
  });

  it("rejects authoritative vault metadata from the child environment", () => {
    process.env.FLOWDOWN_VAULT_BINDINGS_JSON = JSON.stringify({
      billing: { expiresAt: Date.now() + 60_000, capabilityPath: "/run/secret" },
    });
    expect(() => FlowdownVaultClient.fromEnv()).toThrow(/must not contain authority/iu);
  });

  it("wraps runtime calls with run identity", async () => {
    const transport = makeTransport();
    const flow = new FlowdownRuntime({
      runId: "run_1",
      runToken: "token_1",
      transport,
    });

    expect(flow.credentials).toBe(flow.vault);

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
    process.env.PLAYER_ONE_RUN_ID = "run_env";
    process.env.PLAYER_ONE_RUN_TOKEN = "token_env";
    process.env.PLAYER_ONE_WORKSPACE_ID = "ws_env";
    process.env.PLAYER_ONE_FLOW_INPUT_JSON = JSON.stringify({ inbox: "support" });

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

  it("widens the CLI transport timeout for callAgent and propagates it to the child", async () => {
    // Regression: config.agentTimeoutMs must govern agent calls end to end.
    // A tool-using agent can run far longer than the 30s base transport timeout;
    // the transport timer must track the per-call timeoutMs and the spawned CLI
    // child must inherit it via FLOWDOWN_RUNTIME_TIMEOUT_MS, or the child is
    // killed before the runtime can answer ("flowdown CLI timed out").
    const spawned: Array<{ args: string[]; env: Record<string, string | undefined> }> = [];
    const spawnImpl = ((
      _cmd: string,
      args: string[],
      opts: { env: Record<string, string | undefined> },
    ) => {
      spawned.push({ args, env: opts.env });
      const out: Array<(c: Buffer) => void> = [];
      const closes: Array<(code: number) => void> = [];
      return {
        stdout: {
          on: (e: string, cb: (c: Buffer) => void) => {
            if (e === "data") out.push(cb);
          },
        },
        stderr: { on: () => {} },
        on: (e: string, cb: (code: number) => void) => {
          if (e === "close") closes.push(cb);
        },
        kill: () => {},
        stdin: {
          end: () => {
            setImmediate(() => {
              for (const cb of out)
                cb(
                  Buffer.from(
                    JSON.stringify({
                      ok: true,
                      payload: { status: "completed", data: { ok: true } },
                    }),
                  ),
                );
              for (const cb of closes) cb(0);
            });
          },
        },
      };
    }) as unknown as undefined;

    const transport = new CliGatewayTransport({ command: "node", timeoutMs: 30_000, spawnImpl });
    const flow = new FlowdownRuntime({ runId: "run_1", transport });

    await flow.callAgent({ prompt: "do long tool-using work", timeoutMs: 180_000 });

    expect(spawned[0].args).toContain("flow.runtime.callAgent");
    // 180000 (per-call) + 30000 (margin) = 210000
    expect(spawned[0].env.FLOWDOWN_RUNTIME_TIMEOUT_MS).toBe("210000");
  });

  it("leaves the CLI transport timeout at the base for non-callAgent RPCs", async () => {
    const spawned: Array<{ env: Record<string, string | undefined> }> = [];
    const spawnImpl = ((
      _cmd: string,
      _args: string[],
      opts: { env: Record<string, string | undefined> },
    ) => {
      spawned.push({ env: opts.env });
      const out: Array<(c: Buffer) => void> = [];
      const closes: Array<(code: number) => void> = [];
      return {
        stdout: {
          on: (e: string, cb: (c: Buffer) => void) => {
            if (e === "data") out.push(cb);
          },
        },
        stderr: { on: () => {} },
        on: (e: string, cb: (code: number) => void) => {
          if (e === "close") closes.push(cb);
        },
        kill: () => {},
        stdin: {
          end: () => {
            setImmediate(() => {
              for (const cb of out) cb(Buffer.from(JSON.stringify({ ok: true, payload: {} })));
              for (const cb of closes) cb(0);
            });
          },
        },
      };
    }) as unknown as undefined;

    const transport = new CliGatewayTransport({ command: "node", timeoutMs: 30_000, spawnImpl });
    const flow = new FlowdownRuntime({ runId: "run_1", transport });

    await flow.log("info", "hello");

    expect(spawned[0].env.FLOWDOWN_RUNTIME_TIMEOUT_MS).toBe("30000");
  });
});
