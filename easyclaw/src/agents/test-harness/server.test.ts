import * as http from "node:http";
import type { Model } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { wrapStreamFnRepairMalformedToolCallArguments } from "../pi-embedded-runner/run/attempt.js";
import { TEST_HARNESS_MODELS, TEST_HARNESS_PROVIDER_ID, testHarnessBaseUrl } from "./catalog.js";
import { buildTestHarnessProviderConfig } from "./registry.js";
import { TestHarnessState, parseTestHarnessScenario, type TestHarnessStep } from "./scenario.js";
import {
  createTestHarnessServer,
  parseTestHarnessCommand,
  type TestHarnessServerHandle,
} from "./server.js";
import { createTestHarnessContextWrapper } from "./stream-wrapper.js";

describe("test harness scenario controls", () => {
  it("accepts turns as an alias and claims the ordered steps once", () => {
    const scenario = parseTestHarnessScenario({
      turns: [
        { type: "text", text: "first" },
        { type: "fail", status: 429 },
      ],
    });
    const state = new TestHarnessState();
    state.setScenario("session:test", scenario);

    expect(state.claimStep(["session:test"])?.step).toEqual({ type: "text", text: "first" });
    expect(state.claimStep(["session:test"])?.step).toEqual({ type: "fail", status: 429 });
    expect(state.claimStep(["session:test"])).toBeUndefined();
    expect(state.getScenario("session:test")?.remaining).toBe(0);
  });

  it("rejects invalid scenario shapes before storing them", () => {
    expect(() => parseTestHarnessScenario({ steps: [] })).toThrow("between 1 and 100");
    expect(() => parseTestHarnessScenario({ steps: [{ type: "fail", status: 200 }] })).toThrow(
      "between 400 and 599",
    );
    expect(() =>
      parseTestHarnessScenario({ steps: [{ type: "tool_call", name: "read", arguments: [] }] }),
    ).toThrow("object or string");
    expect(() => parseTestHarnessScenario({ steps: [{ type: "cooldown", minutes: 0 }] })).toThrow(
      "positive number",
    );
  });

  it("expires cooldowns against an injected clock", () => {
    const state = new TestHarnessState();
    expect(state.startCooldown("session:test", 2, 1_000)).toEqual({
      id: "session:test",
      until: 121_000,
      retryAfterSeconds: 120,
    });
    expect(state.getActiveCooldown(["session:test"], 61_001)?.retryAfterSeconds).toBe(60);
    expect(state.getActiveCooldown(["session:test"], 121_000)).toBeUndefined();
  });
});

describe("test harness command shorthand", () => {
  it.each([
    ["FAIL 401", { type: "fail", status: 401 }],
    ["fail rate-limit", { type: "fail", mode: "rate-limit" }],
    ["COOLDOWN 5", { type: "cooldown", minutes: 5 }],
    ["STALL 350", { type: "stall", durationMs: 350 }],
    ["DISCONNECT", { type: "disconnect", afterChunks: 1 }],
    ["REFUSAL no", { type: "refusal", stop: "refusal", explanation: "no" }],
    ["SENSITIVE", { type: "refusal", stop: "sensitive", explanation: undefined }],
    [
      'TOOL read {"path":"README.md"}',
      { type: "tool_call", name: "read", arguments: { path: "README.md" } },
    ],
    [
      "MALFORMED_TOOL read {broken",
      { type: "malformed_tool_call", name: "read", arguments: "{broken" },
    ],
  ])("parses %s", (command, expected) => {
    expect(parseTestHarnessCommand(command)).toEqual(expected);
  });

  it("leaves normal user text alone", () => {
    expect(parseTestHarnessCommand("Please explain HTTP 401 errors")).toBeUndefined();
    expect(parseTestHarnessCommand("COOLDOWN 0")).toBeUndefined();
  });
});

describe("test harness catalogue and request context", () => {
  it("registers four sized models, one tool-less and one vision model per wire API", () => {
    const config = buildTestHarnessProviderConfig(23456);
    expect(config.models).toHaveLength(18);
    expect(new Set(config.models?.map((model) => model.api))).toEqual(
      new Set(["openai-completions", "openai-responses", "anthropic-messages"]),
    );
    expect(config.models?.find((model) => model.id === "responses-128k")).toMatchObject({
      baseUrl: "http://127.0.0.1:23456/v1",
      compat: { supportsToolSearch: true },
    });
    expect(config.models?.find((model) => model.id === "anthropic-128k")?.baseUrl).toBe(
      "http://127.0.0.1:23456",
    );
  });

  it("registers a tool-less variant per wire API for the fallback tool-support path", () => {
    const config = buildTestHarnessProviderConfig(23456);
    const toolLess = config.models?.filter((model) => model.id.endsWith("-notools")) ?? [];
    expect(toolLess.map((model) => model.id)).toEqual([
      "chat-128k-notools",
      "responses-128k-notools",
      "anthropic-128k-notools",
    ]);
    for (const model of toolLess) {
      // The single property that empties the runner's whole per-turn tool array.
      expect(model.compat).toMatchObject({ supportsTools: false });
    }
    expect(config.models?.find((model) => model.id === "anthropic-128k-notools")?.baseUrl).toBe(
      "http://127.0.0.1:23456",
    );
  });

  it("registers a vision variant per wire API for the multimodal fallback path", () => {
    const config = buildTestHarnessProviderConfig(23456);
    const vision = config.models?.filter((model) => model.id.endsWith("-vision")) ?? [];
    expect(vision.map((model) => model.id)).toEqual([
      "chat-128k-vision",
      "responses-128k-vision",
      "anthropic-128k-vision",
    ]);
    for (const model of vision) {
      expect(model.input).toEqual(["text", "image"]);
    }
    // Every other row stays text-only, which is what gives a chain led by a
    // vision model an image surface to lose (agency-agent#242).
    for (const model of config.models ?? []) {
      if (!model.id.endsWith("-vision")) {
        expect(model.input).toEqual(["text"]);
      }
    }
  });

  it("attaches the real session and run outside the prompt only for the harness provider", () => {
    const underlying = vi.fn(() => ({ result: async () => ({}) })) as any;
    const wrapped = createTestHarnessContextWrapper(underlying, {
      sessionKey: "agent:test:session",
      runId: "run-123",
    });
    wrapped(
      { provider: TEST_HARNESS_PROVIDER_ID } as any,
      {} as any,
      { headers: { existing: "kept" } } as any,
    );
    expect(underlying.mock.calls[0][2].headers).toEqual({
      existing: "kept",
      "x-easy-harness-session": "agent:test:session",
      "x-easy-harness-run": "run-123",
    });

    wrapped({ provider: "anthropic" } as any, {} as any, undefined);
    expect(underlying.mock.calls[1][2]).toBeUndefined();
  });
});

describe("test harness HTTP provider", () => {
  const handles: TestHarnessServerHandle[] = [];

  afterEach(async () => {
    for (const handle of handles.splice(0)) {
      if (!handle.server.listening) continue;
      await new Promise<void>((resolve) => handle.server.close(() => resolve()));
    }
  });

  async function start(): Promise<{
    handle: TestHarnessServerHandle;
    origin: string;
    port: number;
  }> {
    const handle = createTestHarnessServer();
    handles.push(handle);
    await new Promise<void>((resolve) => handle.server.listen(0, "127.0.0.1", resolve));
    const address = handle.server.address();
    if (!address || typeof address === "string") throw new Error("server has no address");
    return { handle, origin: `http://127.0.0.1:${address.port}`, port: address.port };
  }

  async function putScenario(origin: string, id: string, steps: TestHarnessStep[]): Promise<void> {
    const response = await fetch(`${origin}/control/scenarios/${encodeURIComponent(id)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ steps }),
    });
    expect(response.status).toBe(201);
  }

  async function post(url: string, body: unknown, sessionId = "session:test"): Promise<Response> {
    return await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-easy-harness-session": sessionId,
        "x-easy-harness-run": "run-test",
      },
      body: JSON.stringify(body),
    });
  }

  it.each([
    {
      name: "OpenAI Chat Completions",
      path: "/v1/chat/completions",
      body: {
        model: "chat-128k",
        messages: [{ role: "user", content: "chat usage response" }],
      },
      output: "chat usage response",
      readUsage: (body: any) => ({
        input: body.usage.prompt_tokens,
        output: body.usage.completion_tokens,
        total: body.usage.total_tokens,
      }),
    },
    {
      name: "OpenAI Responses",
      path: "/v1/responses",
      body: {
        model: "responses-128k",
        stream: false,
        input: [
          {
            role: "user",
            content: [{ type: "input_text", text: "responses usage response" }],
          },
        ],
      },
      output: "responses usage response",
      readUsage: (body: any) => ({
        input: body.usage.input_tokens,
        output: body.usage.output_tokens,
        total: body.usage.total_tokens,
      }),
    },
    {
      name: "Anthropic Messages",
      path: "/v1/messages",
      body: {
        model: "anthropic-128k",
        stream: false,
        messages: [{ role: "user", content: "anthropic usage response" }],
      },
      output: "anthropic usage response",
      readUsage: (body: any) => ({
        input: body.usage.input_tokens,
        output: body.usage.output_tokens,
        total: body.usage.input_tokens + body.usage.output_tokens,
      }),
    },
  ])(
    "generates exact character-based usage for $name",
    async ({ path, body, output, readUsage }) => {
      const { origin } = await start();
      const response = await post(`${origin}${path}`, body);
      expect(response.status).toBe(200);
      const responseBody = await response.json();
      const input = Math.ceil(JSON.stringify(body).length / 4);
      const outputTokens = Math.ceil(output.length / 4); // secret-scan-ok: simulated usage count
      expect(readUsage(responseBody)).toEqual({
        input,
        output: outputTokens,
        total: input + outputTokens,
      });
    },
  );

  it("scripts OpenAI Responses usage and exposes the exact captured request", async () => {
    const { origin } = await start();
    await putScenario(origin, "session:test", [
      {
        type: "text",
        text: "scripted response",
        usage: { inputTokens: 101, outputTokens: 7, cacheReadTokens: 80, cacheWriteTokens: 11 },
      },
    ]);
    const requestBody = {
      model: "responses-128k",
      stream: true,
      instructions: [{ type: "input_text", text: "system" }],
      input: [{ role: "user", content: [{ type: "input_text", text: "ordinary user text" }] }],
      tools: [{ type: "function", name: "read", defer_loading: true }],
    };
    const response = await post(`${origin}/v1/responses`, requestBody);
    const sse = await response.text();
    expect(sse).toContain("scripted response");
    expect(sse).toContain('"type":"response.output_text.delta"');
    expect(sse).toContain('"input_tokens":101');
    expect(sse).toContain('"cached_tokens":80');
    expect(sse).toContain('"cache_creation_tokens":11');

    const captured = (await (
      await fetch(`${origin}/control/requests/${encodeURIComponent("session:test")}`)
    ).json()) as any;
    expect(captured.requests).toHaveLength(1);
    expect(captured.requests[0]).toMatchObject({
      protocol: "openai-responses",
      sessionId: "session:test",
      runId: "run-test",
      scenarioId: "session:test",
      scenarioStep: 0,
      rawBody: JSON.stringify(requestBody),
      estimatedInputTokens: Math.ceil(JSON.stringify(requestBody).length / 4), // secret-scan-ok -- deterministic token estimate
      contextWindow: 128_000,
      responseStatus: 200,
    });
    expect(captured.requests[0].rawHeaders).toEqual(
      expect.arrayContaining(["x-easy-harness-session", "session:test"]),
    );
    expect(captured.requests[0].body.tools[0]).toEqual({
      type: "function",
      name: "read",
      defer_loading: true,
    });
  });

  it("emits Anthropic tool calls, controlled cache usage, and safety stops", async () => {
    const { origin } = await start();
    await putScenario(origin, "session:test", [
      {
        type: "tool_call",
        name: "read",
        arguments: { path: "README.md" },
        usage: { inputTokens: 50, outputTokens: 4, cacheReadTokens: 30, cacheWriteTokens: 20 },
      },
      { type: "refusal", stop: "refusal", explanation: "Harness refusal." },
    ]);
    const first = await post(`${origin}/v1/messages`, {
      model: "anthropic-128k",
      stream: true,
      system: [{ type: "text", text: "system", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "ordinary user text" }] }],
      tools: [{ name: "read", input_schema: { type: "object" }, defer_loading: true }],
    });
    const toolSse = await first.text();
    expect(toolSse).toContain('"type":"tool_use"');
    expect(toolSse).toContain('"partial_json":"{\\"path\\":\\"README.md\\"}"');
    expect(toolSse).toContain('"cache_read_input_tokens":30');
    expect(toolSse).toContain('"cache_creation_input_tokens":20');

    const second = await post(`${origin}/v1/messages`, {
      model: "anthropic-128k",
      stream: true,
      messages: [{ role: "user", content: "next" }],
    });
    const refusalSse = await second.text();
    expect(refusalSse).toContain('"stop_reason":"refusal"');
    expect(refusalSse).toContain("Harness refusal.");
  });

  it("supports quick FAIL status commands without a posted scenario", async () => {
    const { origin } = await start();
    const response = await post(`${origin}/v1/chat/completions`, {
      model: "chat-128k",
      messages: [{ role: "user", content: "FAIL 401" }],
    });
    expect(response.status).toBe(401);
    const body = (await response.json()) as any;
    expect(body.error).toMatchObject({ type: "authentication_error", code: "invalid_api_key" });
  });

  it("keeps a command cooldown active until its session state is cleared", async () => {
    const { origin } = await start();
    const url = `${origin}/v1/chat/completions`;
    const cooldown = await post(url, {
      model: "chat-128k",
      messages: [{ role: "user", content: "COOLDOWN 1" }],
    });
    expect(cooldown.status).toBe(429);
    expect(cooldown.headers.get("retry-after")).toBe("60");
    expect(cooldown.headers.get("x-easy-harness-cooldown-until")).toBeTruthy();

    const stillCoolingDown = await post(url, {
      model: "chat-128k",
      messages: [{ role: "user", content: "ordinary request" }],
    });
    expect(stillCoolingDown.status).toBe(429);
    expect(Number(stillCoolingDown.headers.get("retry-after"))).toBeGreaterThan(0);

    const cleared = await fetch(`${origin}/control/state/${encodeURIComponent("session:test")}`, {
      method: "DELETE",
    });
    expect(cleared.status).toBe(200);
    const recovered = await post(url, {
      model: "chat-128k",
      messages: [{ role: "user", content: "recovered" }],
    });
    expect(recovered.status).toBe(200);
  });

  it.each([
    {
      path: "/v1/chat/completions",
      body: {
        model: "chat-16k",
        messages: [{ role: "user", content: "padding ".repeat(10_000) }],
      },
      code: "context_window_exceeded",
    },
    {
      path: "/v1/responses",
      body: {
        model: "responses-16k",
        input: [{ role: "user", content: "padding ".repeat(10_000) }],
        stream: false,
      },
      code: "context_window_exceeded",
    },
    {
      path: "/v1/messages",
      body: {
        model: "anthropic-16k",
        messages: [{ role: "user", content: "padding ".repeat(10_000) }],
        stream: false,
      },
    },
  ])("keeps context-window enforcement on $path", async ({ path, body: requestBody, code }) => {
    const { origin } = await start();
    const response = await post(`${origin}${path}`, requestBody);
    expect(response.status).toBe(400);
    const body = (await response.json()) as any;
    expect(body.error.type).toBe("invalid_request_error");
    if (code) expect(body.error.code).toBe(code);
    const captured = (await (
      await fetch(`${origin}/control/requests/${encodeURIComponent("session:test")}`)
    ).json()) as any;
    expect(captured.requests).toHaveLength(1);
    expect(captured.requests[0]).toMatchObject({
      estimatedInputTokens: Math.ceil(JSON.stringify(requestBody).length / 4), // secret-scan-ok -- deterministic token estimate
      contextWindow: 16_000,
      responseStatus: 400,
      responseCode: "context_window_exceeded",
    });
  });

  it("emits Anthropic tool arguments inline when the step asks for it", async () => {
    const { origin } = await start();
    await putScenario(origin, "session:test", [
      {
        type: "tool_call",
        name: "read",
        arguments: { path: "README.md" },
        argumentsDelivery: "inline",
      },
    ]);
    const response = await post(`${origin}/v1/messages`, {
      model: "anthropic-128k",
      stream: true,
      messages: [{ role: "user", content: [{ type: "text", text: "ordinary user text" }] }],
      tools: [{ name: "read", input_schema: { type: "object" } }],
    });
    const sse = await response.text();
    expect(sse).toContain('"input":{"path":"README.md"}');
    expect(sse).not.toContain("input_json_delta");
  });

  it.each([
    ["chat-128k", "openai-completions"],
    ["responses-128k", "openai-responses"],
    ["anthropic-128k", "anthropic-messages"],
  ] as const)("delivers generated usage through pi's %s adapter", async (modelId, api) => {
    const { handle, port } = await start();
    const reply = `adapter-ok-${api}`;
    handle.state.setScenario(
      "pi-session",
      parseTestHarnessScenario({
        steps: [
          {
            type: "text",
            text: reply,
          },
        ],
      }),
    );
    const row = TEST_HARNESS_MODELS.find((entry) => entry.id === modelId)!;
    const model: Model<any> = {
      id: row.id,
      name: row.name,
      api: row.api,
      provider: TEST_HARNESS_PROVIDER_ID,
      baseUrl: testHarnessBaseUrl(row.api, port),
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: row.contextWindow,
      maxTokens: row.maxTokens, // secret-scan-ok: model output limit
      compat: row.compat,
    };
    const result = await streamSimple(
      model,
      { messages: [{ role: "user", content: "normal prompt", timestamp: Date.now() }] },
      {
        apiKey: "test",
        headers: { "x-easy-harness-session": "pi-session" },
      },
    ).result();
    expect(result.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text", text: reply })]),
    );
    const captures = (await (
      await fetch(
        `${testHarnessBaseUrl(row.api, port).replace(/\/v1$/, "")}/control/requests/pi-session`,
      )
    ).json()) as any;
    const requestBody = captures.requests[0].body;
    const input = Math.ceil(JSON.stringify(requestBody).length / 4);
    const output = Math.ceil(reply.length / 4);
    expect(result.usage).toMatchObject({
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
    });
  });

  // Regression: agency-agent#334. pi's anthropic-messages adapter overwrites the
  // tool call's arguments at content_block_stop with whatever the input_json_delta
  // buffer accumulated. A relay that ships the whole input on content_block_start
  // and streams no delta leaves that buffer empty, so every parameterised call
  // reached the gateway as `{}`.
  it.each(["delta" as const, "inline" as const])(
    "preserves Anthropic tool arguments delivered as %s",
    async (delivery) => {
      const { handle, port } = await start();
      handle.state.setScenario(
        "pi-session",
        parseTestHarnessScenario({
          steps: [
            {
              type: "tool_call",
              name: "read",
              arguments: { path: "README.md", limit: 10 },
              argumentsDelivery: delivery,
            },
          ],
        }),
      );
      const row = TEST_HARNESS_MODELS.find((entry) => entry.id === "anthropic-128k")!;
      const model: Model<any> = {
        id: row.id,
        name: row.name,
        api: row.api,
        provider: TEST_HARNESS_PROVIDER_ID,
        baseUrl: testHarnessBaseUrl(row.api, port),
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: row.contextWindow,
        maxTokens: row.maxTokens, // secret-scan-ok: model output limit
        compat: row.compat,
      };
      const result = await streamSimple(
        model,
        { messages: [{ role: "user", content: "normal prompt", timestamp: Date.now() }] },
        { apiKey: "test", headers: { "x-easy-harness-session": "pi-session" } },
      ).result();

      expect(result.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "toolCall",
            name: "read",
            arguments: { path: "README.md", limit: 10 },
          }),
        ]),
      );
    },
  );

  // Regression: agency-agent#418. The kimi repair wrapper cleared finalised
  // arguments whenever a delta carried a closing brace but the buffer needed no
  // repair. A local HTTP response lands in one burst, so the adapter finalises
  // the block before the consumer drains the queued events -- the same ordering
  // as the live kimi serving path. The wrapper must leave the arguments alone.
  it.each(["delta" as const, "inline" as const])(
    "keeps Anthropic tool arguments intact through the kimi repair wrapper (%s delivery)",
    async (delivery) => {
      const { handle, port } = await start();
      handle.state.setScenario(
        "pi-session",
        parseTestHarnessScenario({
          steps: [
            {
              type: "tool_call",
              name: "exec",
              arguments: { command: "echo hello world" },
              argumentsDelivery: delivery,
            },
          ],
        }),
      );
      const row = TEST_HARNESS_MODELS.find((entry) => entry.id === "anthropic-128k")!;
      const model: Model<any> = {
        id: row.id,
        name: row.name,
        api: row.api,
        provider: TEST_HARNESS_PROVIDER_ID,
        baseUrl: testHarnessBaseUrl(row.api, port),
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: row.contextWindow,
        maxTokens: row.maxTokens, // secret-scan-ok: model output limit
        compat: row.compat,
      };
      const wrappedStreamFn = wrapStreamFnRepairMalformedToolCallArguments(
        streamSimple as never,
      ) as typeof streamSimple;
      const stream = wrappedStreamFn(
        model,
        { messages: [{ role: "user", content: "normal prompt", timestamp: Date.now() }] },
        { apiKey: "test", headers: { "x-easy-harness-session": "pi-session" } },
      );
      for await (const _event of stream) {
        // Drain like the embedded runner does; the wrapper acts on these events.
      }
      const result = await stream.result();

      expect(result.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "toolCall",
            name: "exec",
            arguments: { command: "echo hello world" },
          }),
        ]),
      );
    },
  );

  // Complement to the intact-arguments case: trailing junk through the same
  // real-adapter burst ordering. Two facts are pinned. First, pi's lenient
  // partial-json parse already tolerates a short trailing suffix, so the raw
  // adapter yields the parsed arguments on its own -- the wrapper's repair is
  // second-line defense, and a pi upgrade that changes this leniency shows up
  // here first. Second, the wrapped run must end with the same repaired
  // arguments: the wrapper recomputes them from its buffer (it logs a repair,
  // strict JSON.parse rejects the junk) and must never make the block worse.
  it("repairs Kimi trailing junk through the real adapter", async () => {
    const { handle, port } = await start();
    const malformedStep = {
      type: "malformed_tool_call",
      name: "exec",
      arguments: '{"command": "echo hello world"}xx',
    };
    handle.state.setScenario("pi-raw-418", parseTestHarnessScenario({ steps: [malformedStep] }));
    handle.state.setScenario(
      "pi-wrapped-418",
      parseTestHarnessScenario({ steps: [malformedStep] }),
    );
    const row = TEST_HARNESS_MODELS.find((entry) => entry.id === "anthropic-128k")!;
    const model: Model<any> = {
      id: row.id,
      name: row.name,
      api: row.api,
      provider: TEST_HARNESS_PROVIDER_ID,
      baseUrl: testHarnessBaseUrl(row.api, port),
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: row.contextWindow,
      maxTokens: row.maxTokens, // secret-scan-ok: model output limit
      compat: row.compat,
    };

    const rawStream = streamSimple(
      model,
      { messages: [{ role: "user", content: "normal prompt", timestamp: Date.now() }] },
      { apiKey: "test", headers: { "x-easy-harness-session": "pi-raw-418" } },
    );
    for await (const _event of rawStream) {
      // Drain like the embedded runner does.
    }
    const rawResult = await rawStream.result();
    const rawCall = rawResult.content.find(
      (block) => (block as { type?: string }).type === "toolCall",
    ) as { arguments?: unknown } | undefined;
    expect(rawCall).toBeDefined();
    expect(rawCall?.arguments).toEqual({ command: "echo hello world" });

    const wrappedStreamFn = wrapStreamFnRepairMalformedToolCallArguments(
      streamSimple as never,
    ) as typeof streamSimple;
    const stream = wrappedStreamFn(
      model,
      { messages: [{ role: "user", content: "normal prompt", timestamp: Date.now() }] },
      { apiKey: "test", headers: { "x-easy-harness-session": "pi-wrapped-418" } },
    );
    for await (const _event of stream) {
      // Drain like the embedded runner does; the wrapper acts on these events.
    }
    const result = await stream.result();

    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "toolCall",
          name: "exec",
          arguments: { command: "echo hello world" },
        }),
      ]),
    );
  });
});
