import type { Model } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER,
  PLAYER_ONE_COMPACTION_PURPOSE_MARKER,
  PLAYER_ONE_COMPACTION_REQUEST_OPEN_TAG,
  decodePlayerOneCompactionResponse,
  renderProvisionalCompactionEntryMarker,
  validateCheckpointStructure,
} from "../compaction-prompt.js";
import { wrapStreamFnRepairMalformedToolCallArguments } from "../pi-embedded-runner/run/attempt.js";
import { SYSTEM_MESSAGE_MODEL_EXPLANATION, SYSTEM_MESSAGE_MODEL_PREFIX } from "../system-message-context.js";
import { TEST_HARNESS_MODELS, TEST_HARNESS_PROVIDER_ID, testHarnessBaseUrl } from "./catalog.js";
import { buildTestHarnessProviderConfig } from "./registry.js";
import { TestHarnessState, parseTestHarnessScenario, type TestHarnessStep } from "./scenario.js";
import { createTestHarnessServer, parseTestHarnessCommand, type TestHarnessServerHandle } from "./server.js";
import { createTestHarnessContextWrapper, testHarnessContextHeaders } from "./stream-wrapper.js";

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
    expect(() => parseTestHarnessScenario({ steps: [{ type: "fail", status: 200 }] })).toThrow("between 400 and 599");
    expect(() => parseTestHarnessScenario({ steps: [{ type: "tool_call", name: "read", arguments: [] }] })).toThrow(
      "object or string",
    );
    expect(() => parseTestHarnessScenario({ steps: [{ type: "cooldown", minutes: 0 }] })).toThrow("positive number");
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
    ['TOOL read {"path":"README.md"}', { type: "tool_call", name: "read", arguments: { path: "README.md" } }],
    ["MALFORMED_TOOL read {broken", { type: "malformed_tool_call", name: "read", arguments: "{broken" }],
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
    expect(config.models).toHaveLength(60);
    expect(new Set(config.models?.map((model) => model.api))).toEqual(
      new Set([
        "openai-completions",
        "openai-responses",
        "anthropic-messages",
        "openai-codex-responses",
        "google-generative-ai",
        "ollama",
        "bedrock-converse-stream",
        "azure-openai-responses",
        "google-vertex",
        "mistral-conversations",
      ]),
    );
    expect(config.models?.find((model) => model.id === "responses-128k")).toMatchObject({
      baseUrl: "http://127.0.0.1:23456/v1",
      compat: { supportsToolSearch: true },
    });
    // Each adapter appends its own path to these.
    const baseUrl = (id: string) => config.models?.find((model) => model.id === id)?.baseUrl;
    expect(baseUrl("anthropic-128k")).toBe("http://127.0.0.1:23456");
    expect(baseUrl("codex-128k")).toBe("http://127.0.0.1:23456/v1");
    expect(baseUrl("google-128k")).toBe("http://127.0.0.1:23456/v1beta");
    expect(baseUrl("ollama-128k")).toBe("http://127.0.0.1:23456");
    expect(baseUrl("bedrock-128k")).toBe("http://127.0.0.1:23456");
    expect(baseUrl("azure-128k")).toBe("http://127.0.0.1:23456/v1");
    expect(baseUrl("vertex-128k")).toBe("http://127.0.0.1:23456/v1");
    expect(baseUrl("mistral-128k")).toBe("http://127.0.0.1:23456");
  });

  it("registers a tool-less variant per wire API for the fallback tool-support path", () => {
    const config = buildTestHarnessProviderConfig(23456);
    const toolLess = config.models?.filter((model) => model.id.endsWith("-notools")) ?? [];
    expect(toolLess.map((model) => model.id)).toEqual([
      "chat-128k-notools",
      "responses-128k-notools",
      "anthropic-128k-notools",
      "codex-128k-notools",
      "google-128k-notools",
      "ollama-128k-notools",
      "bedrock-128k-notools",
      "azure-128k-notools",
      "vertex-128k-notools",
      "mistral-128k-notools",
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
      "codex-128k-vision",
      "google-128k-vision",
      "ollama-128k-vision",
      "bedrock-128k-vision",
      "azure-128k-vision",
      "vertex-128k-vision",
      "mistral-128k-vision",
    ]);
    for (const model of vision) {
      expect(model.input).toEqual(["text", "image"]);
    }
    // Every other row stays text-only, which is what gives a chain led by a
    // vision model an image surface to lose (old tracker #242).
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
    void wrapped({ provider: TEST_HARNESS_PROVIDER_ID } as any, {} as any, { headers: { existing: "kept" } } as any);
    expect(underlying.mock.calls[0][2].headers).toEqual({
      existing: "kept",
      "x-player-one-harness-session": "agent:test:session",
      "x-player-one-harness-run": "run-123",
    });

    void wrapped({ provider: "anthropic" } as any, {} as any, undefined);
    expect(underlying.mock.calls[1][2]).toBeUndefined();
  });

  // The compactor dispatches outside the agent's stream function, so it takes
  // the bare header set; these are what it merges into its own request.
  it("exposes the correlation headers on their own for paths outside the stream function", () => {
    expect(
      testHarnessContextHeaders(
        { provider: TEST_HARNESS_PROVIDER_ID },
        { sessionKey: "agent:test:session", runId: "run-123" },
      ),
    ).toEqual({ "x-player-one-harness-session": "agent:test:session", "x-player-one-harness-run": "run-123" });
    expect(testHarnessContextHeaders({ provider: TEST_HARNESS_PROVIDER_ID }, { runId: "run-123" })).toEqual({
      "x-player-one-harness-run": "run-123",
    });
    expect(testHarnessContextHeaders({ provider: "anthropic" }, { runId: "run-123" })).toEqual({});
  });
});

describe("test harness HTTP provider", () => {
  const handles: TestHarnessServerHandle[] = [];

  afterEach(async () => {
    for (const handle of handles.splice(0)) {
      if (!handle.server.listening) {
        continue;
      }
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
    if (!address || typeof address === "string") {
      throw new Error("server has no address");
    }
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
        "x-player-one-harness-session": sessionId,
        "x-player-one-harness-run": "run-test",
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
  ])("generates exact character-based usage for $name", async ({ path, body, output, readUsage }) => {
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
  });

  describe("the cue is what a party wrote, not the platform's trailing context", () => {
    // The model-bound tail as a provider receives it: its own user-role block
    // AFTER the person's message, under the adapter's label, the first one of a
    // request carrying the one-time explanation. Built from the owner's
    // constants, so this cannot drift from what the runtime really sends.
    const TAIL = `${SYSTEM_MESSAGE_MODEL_PREFIX}\n${SYSTEM_MESSAGE_MODEL_EXPLANATION}\n\n[Hosted chat: a fixture of the reminder]`;
    const ASKED = "please repeat exactly: before-e4f57197";

    const chat = (messages: unknown[]) => ({ model: "chat-128k", messages });
    const chatText = async (response: Response) => (await response.json()).choices[0].message.content as string;

    it.each([
      {
        name: "OpenAI Chat Completions",
        path: "/v1/chat/completions",
        body: chat([
          { role: "user", content: ASKED },
          { role: "user", content: TAIL },
        ]),
        read: (body: any) => body.choices[0].message.content,
      },
      {
        name: "OpenAI Responses",
        path: "/v1/responses",
        body: {
          model: "responses-128k",
          stream: false,
          input: [
            { role: "user", content: [{ type: "input_text", text: ASKED }] },
            { role: "user", content: [{ type: "input_text", text: TAIL }] },
          ],
        },
        read: (body: any) => body.output[0].content[0].text,
      },
      {
        name: "Anthropic Messages",
        path: "/v1/messages",
        body: {
          model: "anthropic-128k",
          stream: false,
          messages: [
            { role: "user", content: ASKED },
            { role: "user", content: [{ type: "text", text: TAIL }] },
          ],
        },
        read: (body: any) => body.content[0].text,
      },
    ])("echoes the person's message on $name, with the platform's block after it", async ({ path, body, read }) => {
      const { origin } = await start();
      const response = await post(`${origin}${path}`, body);
      expect(response.status).toBe(200);
      const text = read(await response.json()) as string;
      expect(text).toBe(ASKED);
      expect(text).not.toContain(SYSTEM_MESSAGE_MODEL_PREFIX);
    });

    it("keeps its old answer when the platform started the turn: nothing a party wrote is in the newest input", async () => {
      const { origin } = await start();
      const response = await post(
        `${origin}/v1/chat/completions`,
        chat([
          { role: "user", content: "an earlier question" },
          { role: "assistant", content: "an earlier answer" },
          { role: "user", content: TAIL },
        ]),
      );
      expect(await chatText(response)).toBe(TAIL);
    });

    it("still takes a typed command that the platform's block follows", async () => {
      const { origin } = await start();
      const response = await post(
        `${origin}/v1/chat/completions`,
        chat([
          { role: "user", content: "FAIL 503 typed by a person" },
          { role: "user", content: TAIL },
        ]),
      );
      expect(response.status).toBe(503);
    });

    it("does not re-fire a command typed turns ago when a later turn is the platform's own", async () => {
      // Why the walk stops at the newest input. Reaching past the assistant row
      // for "the last thing a party wrote" finds the FAIL again, and every later
      // platform-driven turn of that chat would then fail too.
      const { origin } = await start();
      const response = await post(
        `${origin}/v1/chat/completions`,
        chat([
          { role: "user", content: "FAIL 503 typed by a person" },
          { role: "assistant", content: "that failed" },
          { role: "user", content: TAIL },
        ]),
      );
      expect(response.status).toBe(200);
      expect(await chatText(response)).toBe(TAIL);
    });
  });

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

    const captured = await (await fetch(`${origin}/control/requests/${encodeURIComponent("session:test")}`)).json();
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
      expect.arrayContaining(["x-player-one-harness-session", "session:test"]),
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
    const body = await response.json();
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
    expect(cooldown.headers.get("x-player-one-harness-cooldown-until")).toBeTruthy();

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
    const body = await response.json();
    expect(body.error.type).toBe("invalid_request_error");
    if (code) {
      expect(body.error.code).toBe(code);
    }
    const captured = await (await fetch(`${origin}/control/requests/${encodeURIComponent("session:test")}`)).json();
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
        headers: { "x-player-one-harness-session": "pi-session" },
      },
    ).result();
    expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: "text", text: reply })]));
    const captures = await (
      await fetch(`${testHarnessBaseUrl(row.api, port).replace(/\/v1$/, "")}/control/requests/pi-session`)
    ).json();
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

  // Regression: old tracker #334. pi's anthropic-messages adapter overwrites the
  // tool call's arguments at content_block_stop with whatever the input_json_delta
  // buffer accumulated. A relay that ships the whole input on content_block_start
  // and streams no delta leaves that buffer empty, so every parameterised call
  // reached the runtime as `{}`.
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
        { apiKey: "test", headers: { "x-player-one-harness-session": "pi-session" } },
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

  // Regression: old tracker #418. The kimi repair wrapper cleared finalised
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
        { apiKey: "test", headers: { "x-player-one-harness-session": "pi-session" } },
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
    handle.state.setScenario("pi-wrapped-418", parseTestHarnessScenario({ steps: [malformedStep] }));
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
      { apiKey: "test", headers: { "x-player-one-harness-session": "pi-raw-418" } },
    );
    for await (const _event of rawStream) {
      // Drain like the embedded runner does.
    }
    const rawResult = await rawStream.result();
    const rawCall = rawResult.content.find((block) => (block as { type?: string }).type === "toolCall") as
      | { arguments?: unknown }
      | undefined;
    expect(rawCall).toBeDefined();
    expect(rawCall?.arguments).toEqual({ command: "echo hello world" });

    const wrappedStreamFn = wrapStreamFnRepairMalformedToolCallArguments(streamSimple as never) as typeof streamSimple;
    const stream = wrappedStreamFn(
      model,
      { messages: [{ role: "user", content: "normal prompt", timestamp: Date.now() }] },
      { apiKey: "test", headers: { "x-player-one-harness-session": "pi-wrapped-418" } },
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

  // The output cap. A harness that ignored max_tokens could not exercise the
  // path where a provider cuts a finished reply short -- the path that
  // discarded real compaction work in old tracker #579 while the fixtures
  // stayed green because they never truncated anything.
  describe("output cap", () => {
    const longReply = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");

    it.each([
      {
        name: "OpenAI Chat Completions",
        path: "/v1/chat/completions",
        body: (cap: number) => ({
          model: "chat-128k",
          max_completion_tokens: cap,
          messages: [{ role: "user", content: longReply }],
        }),
        readText: (body: any) => body.choices[0].message.content as string,
        readStop: (body: any) => body.choices[0].finish_reason as string,
        readOutputTokens: (body: any) => body.usage.completion_tokens as number,
        cut: "length",
        whole: "stop",
      },
      {
        name: "OpenAI Responses",
        path: "/v1/responses",
        body: (cap: number) => ({
          model: "responses-128k",
          stream: false,
          max_output_tokens: cap,
          input: [{ role: "user", content: [{ type: "input_text", text: longReply }] }],
        }),
        readText: (body: any) => body.output[0].content[0].text as string,
        readStop: (body: any) =>
          body.status === "incomplete" ? `incomplete:${body.incomplete_details.reason}` : body.status,
        readOutputTokens: (body: any) => body.usage.output_tokens as number,
        cut: "incomplete:max_output_tokens",
        whole: "completed",
      },
      {
        name: "Anthropic Messages",
        path: "/v1/messages",
        body: (cap: number) => ({
          model: "anthropic-128k",
          stream: false,
          max_tokens: cap,
          messages: [{ role: "user", content: longReply }],
        }),
        readText: (body: any) => body.content[0].text as string,
        readStop: (body: any) => body.stop_reason as string,
        readOutputTokens: (body: any) => body.usage.output_tokens as number,
        cut: "max_tokens",
        whole: "end_turn",
      },
    ])(
      "cuts the reply at the cap and says so on $name",
      async ({ path, body, readText, readStop, readOutputTokens, cut, whole }) => {
        const { origin } = await start();
        const cap = 5;
        const cutResponse = await post(`${origin}${path}`, body(cap), "session:cap");
        expect(cutResponse.status).toBe(200);
        const cutBody = await cutResponse.json();
        // The kept text is exactly the first `cap` tokens at the harness's own
        // four-characters-per-token estimate, so a test can predict it.
        expect(readText(cutBody)).toBe(longReply.slice(0, cap * 4));
        expect(readStop(cutBody)).toBe(cut);
        expect(readOutputTokens(cutBody)).toBe(cap);

        const wholeResponse = await post(`${origin}${path}`, body(10_000), "session:cap");
        const wholeBody = await wholeResponse.json();
        expect(readText(wholeBody)).toBe(longReply);
        expect(readStop(wholeBody)).toBe(whole);

        const captures = (await (await fetch(`${origin}/control/requests/session%3Acap`)).json()).requests as any[];
        expect(captures.map((c) => [c.outputCap, c.outputTruncated])).toEqual([
          [cap, true],
          [10_000, false],
        ]);
      },
    );

    it.each([
      ["chat-128k", "openai-completions"],
      ["responses-128k", "openai-responses"],
      ["anthropic-128k", "anthropic-messages"],
    ] as const)("reaches pi as stopReason length through the %s adapter", async (modelId, api) => {
      const { handle, port } = await start();
      handle.state.setScenario("pi-cap", parseTestHarnessScenario({ steps: [{ type: "text", text: longReply }] }));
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
      // Responses refuses caps under 16, and pi raises them there; stay above it.
      const cap = 20;
      const result = await streamSimple(
        model,
        { messages: [{ role: "user", content: "normal prompt", timestamp: Date.now() }] },
        { apiKey: "test", maxTokens: cap, headers: { "x-player-one-harness-session": "pi-cap" } }, // secret-scan-ok: output cap
      ).result();
      expect(result.stopReason).toBe("length");
      expect(result.content).toEqual([expect.objectContaining({ type: "text", text: longReply.slice(0, cap * 4) })]);
      expect(`${api}:${result.usage.output}`).toBe(`${api}:${cap}`);
    });
  });

  // Compaction. The harness answers a Player One compaction request with a
  // checkpoint the runtime's own decoder and validator accept, by default and
  // without a posted scenario, so any harness model is a compaction fixture.
  describe("compaction requests", () => {
    const nonce = "abcd1234";
    const marker = (entryId: string, turnNo: number) =>
      renderProvisionalCompactionEntryMarker({
        entryId,
        turnNo,
        timestamp: "2026-08-22T10:00:00Z",
        nonce,
      });
    // The harness checkpoint's first bullet: it shows a reply came from the
    // checkpoint builder whether or not the headings are there.
    const HARNESS_CHECKPOINT_GOAL = "Prove the Player One-managed compaction path against the test harness provider.";
    const envelope = [
      PLAYER_ONE_COMPACTION_REQUEST_OPEN_TAG,
      "<previous-summary></previous-summary>",
      "<conversation>",
      `${marker("entry-first", 1)} USER: first ask`,
      "AGENT: first answer",
      `${marker("entry-last", 2)} USER: second ask`,
      "</conversation>",
      "<continuity-hints></continuity-hints>",
      "</player-one-compaction-request>",
    ].join("\n");
    const compactionChat = (extra: Record<string, unknown> = {}) => ({
      model: "chat-128k",
      messages: [
        { role: "system", content: `${PLAYER_ONE_COMPACTION_PURPOSE_MARKER}\n\nSummarise.` },
        { role: "user", content: envelope },
      ],
      ...extra,
    });

    it("answers an unscripted compaction request with a checkpoint the gateway accepts", async () => {
      const { origin } = await start();
      const response = await post(`${origin}/v1/chat/completions`, compactionChat(), "session:cp");
      expect(response.status).toBe(200);
      const text = (await response.json()).choices[0].message.content as string;

      const decoded = decodePlayerOneCompactionResponse(text);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) {
        return;
      }
      const structure = validateCheckpointStructure(decoded.text, { expectedNonce: nonce });
      expect(structure.reasons).toEqual([]);
      // Every bullet cites the source's first and last markers, in the exact
      // shape the validator parses; no marker is ever copied into the text.
      expect(text).toContain('{"fromEntryId":"entry-first","toEntryId":"entry-last"}');
      expect(text).not.toContain("<player-one-entry");

      const captures = (await (await fetch(`${origin}/control/requests/session%3Acp`)).json()).requests as any[];
      expect(captures[0].compactionRequest).toBe(true);
    });

    it("answers a compaction call that reuses the turn's request, told by its instruction", async () => {
      const { origin } = await start();
      const response = await post(
        `${origin}/v1/chat/completions`,
        {
          model: "chat-128k",
          messages: [
            { role: "system", content: "You are the agent." },
            { role: "user", content: "first ask" },
            { role: "assistant", content: "first answer" },
            {
              role: "user",
              content: `${PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER}\n\nSummarise the conversation.`,
            },
          ],
        },
        "session:cache-call",
      );
      expect(response.status).toBe(200);
      const text = (await response.json()).choices[0].message.content as string;

      expect(decodePlayerOneCompactionResponse(text).ok).toBe(true);
      expect(text).toContain(HARNESS_CHECKPOINT_GOAL);
      // The history carries no entry markers, so nothing is cited.
      expect(text).not.toContain("fromEntryId");
      const captures = (await (await fetch(`${origin}/control/requests/session%3Acache-call`)).json())
        .requests as Array<{ compactionRequest?: boolean }>;
      expect(captures[0].compactionRequest).toBe(true);
    });

    it("recognises the request on every wire, and only with both halves present", async () => {
      const { origin } = await start();
      const responses = await post(`${origin}/v1/responses`, {
        model: "responses-128k",
        stream: false,
        instructions: `${PLAYER_ONE_COMPACTION_PURPOSE_MARKER}\n\nSummarise.`,
        input: [{ role: "user", content: [{ type: "input_text", text: envelope }] }],
      });
      expect((await responses.json()).output[0].content[0].text).toContain(HARNESS_CHECKPOINT_GOAL);

      const anthropic = await post(`${origin}/v1/messages`, {
        model: "anthropic-128k",
        stream: false,
        system: [{ type: "text", text: `${PLAYER_ONE_COMPACTION_PURPOSE_MARKER}\n\nSummarise.` }],
        messages: [{ role: "user", content: envelope }],
      });
      expect((await anthropic.json()).content[0].text).toContain(HARNESS_CHECKPOINT_GOAL);

      // The envelope quoted in an ORDINARY turn, with no purpose marker in the
      // system instruction, is echoed like any other user text.
      const quoted = await post(`${origin}/v1/chat/completions`, {
        model: "chat-128k",
        messages: [{ role: "user", content: envelope }],
      });
      expect((await quoted.json()).choices[0].message.content).not.toContain(HARNESS_CHECKPOINT_GOAL);
    });

    it("reproduces a finished checkpoint cut by the cap, and the shape the decoder rejects", async () => {
      const { origin } = await start();
      await putScenario(origin, "session:shapes", [
        { type: "checkpoint", padTokens: 4_000 },
        { type: "checkpoint", shape: "headless" },
        { type: "checkpoint", padTokens: 4_000 },
      ]);
      const read = async (extra: Record<string, unknown> = {}) =>
        (await (await post(`${origin}/v1/chat/completions`, compactionChat(extra), "session:shapes")).json())
          .choices[0] as { message: { content: string }; finish_reason: string };

      // old tracker #579: the model finished, the cap cut it, and the end of
      // the checkpoint was in the part that never arrived.
      const cut = await read({ max_tokens: 1_000 });
      expect(cut.finish_reason).toBe("length");
      expect(cut.message.content).toContain("## Goal");
      expect(cut.message.content).not.toContain("## Exact identifiers");
      expect(
        decodePlayerOneCompactionResponse(cut.message.content, { truncated: cut.finish_reason === "length" }),
      ).toEqual({ ok: false, reason: "truncated" });

      const headless = await read();
      expect(headless.finish_reason).toBe("stop");
      expect(headless.message.content).toContain(HARNESS_CHECKPOINT_GOAL);
      expect(decodePlayerOneCompactionResponse(headless.message.content)).toEqual({ ok: false, reason: "no_heading" });

      // The same padded checkpoint under a generous cap arrives whole.
      const whole = await read({ max_tokens: 100_000 });
      expect(whole.finish_reason).toBe("stop");
      expect(decodePlayerOneCompactionResponse(whole.message.content).ok).toBe(true);
      expect(Math.ceil(whole.message.content.length / 4)).toBeGreaterThan(4_000);
    });

    it("claims from the compaction-only scenario key, which ordinary turns never touch", async () => {
      const { origin } = await start();
      // Scripted for the compactor alone. An agent turn on the same session
      // must not consume it, or a test could not script the compaction without
      // knowing exactly which turn triggers it.
      await putScenario(origin, "session:split#compaction", [{ type: "checkpoint", shape: "headless" }]);
      await putScenario(origin, "session:split", [{ type: "text", text: "ordinary turn" }]);

      const ordinary = await post(
        `${origin}/v1/chat/completions`,
        { model: "chat-128k", messages: [{ role: "user", content: "hello" }] },
        "session:split",
      );
      expect((await ordinary.json()).choices[0].message.content).toBe("ordinary turn");

      const compaction = await post(`${origin}/v1/chat/completions`, compactionChat(), "session:split");
      const text = (await compaction.json()).choices[0].message.content as string;
      expect(text).toContain(HARNESS_CHECKPOINT_GOAL);
      expect(text).not.toContain("## Goal");

      // The compaction-only scenario is now spent, so the next compaction
      // request falls through to the built-in default.
      const next = await post(`${origin}/v1/chat/completions`, compactionChat(), "session:split");
      expect((await next.json()).choices[0].message.content).toContain("## Goal");
    });

    it("rejects a checkpoint step with an unknown shape", () => {
      expect(() => parseTestHarnessScenario({ steps: [{ type: "checkpoint", shape: "mangled" }] })).toThrow(
        '"valid" or "headless"',
      );
      expect(parseTestHarnessScenario({ steps: [{ type: "checkpoint", padTokens: 10, delayMs: 5 }] }).steps[0]).toEqual(
        { type: "checkpoint", padTokens: 10, delayMs: 5 },
      );
    });
  });
});
