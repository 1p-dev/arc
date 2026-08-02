import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";

import {
  buildReply,
  createDevFakeServer,
  estimatePromptTokens,
  lastUserText,
  overflowErrorBody,
  parseToolCallCommand,
} from "../../plugin/src/dev-fake-provider/server.js";
import {
  buildProviderModelDefs,
  contextWindowFor,
  DEV_FAKE_MODELS,
  DEV_FAKE_TOOL_MODEL_ID,
  devFakeAgentId,
} from "../../plugin/src/dev-fake-provider/catalog.js";
import { applyDevFakeRoutingMutations } from "../../plugin/src/dev-fake-provider/routing-table.js";

const ISO = "2026-06-02T00:00:00Z";

describe("dev-fake-provider command parsing", () => {
  it("extracts the last user message text (string content)", () => {
    const text = lastUserText([
      { role: "user", content: "first" },
      { role: "assistant", content: "ignored" },
      { role: "user", content: "  Hello There  " },
    ]);
    expect(text).toBe("  Hello There  ");
  });

  it("extracts text from array (multimodal) content", () => {
    const text = lastUserText([
      { role: "user", content: [{ type: "text", text: "part one" }, { type: "text", text: "part two" }] },
    ]);
    expect(text).toBe("part one part two");
  });

  it("answers the `time` command with the injected timestamp", () => {
    expect(buildReply([{ role: "user", content: "time" }], ISO)).toBe(
      `The current server time is ${ISO}`,
    );
  });

  it("treats `time` case-insensitively", () => {
    expect(buildReply([{ role: "user", content: "  TIME " }], ISO)).toBe(
      `The current server time is ${ISO}`,
    );
  });

  it("produces N blank-line-separated lorem paragraphs", () => {
    const reply = buildReply([{ role: "user", content: "lorem 3" }], ISO);
    expect(reply.split("\n\n")).toHaveLength(3);
    expect(reply.startsWith("Lorem ipsum")).toBe(true);
  });

  it("echoes anything else verbatim, preserving casing", () => {
    expect(buildReply([{ role: "user", content: "Echo This BACK" }], ISO)).toBe("Echo This BACK");
  });

  it("parses commands through the real agent-path framing (timestamp + clientId comment)", () => {
    // The shape the UI actually sends: leading "[<date>] " and a trailing
    // "<!-- clientId:<uuid> -->" correlation comment around the message.
    const wrap = (body: string) =>
      `[Tue 2026-06-02 17:27 GMT+2] ${body}\n<!-- clientId:3d7cbef4-e5b1-43a0-aa41-0e72c70747d9 -->`;
    expect(buildReply([{ role: "user", content: wrap("time") }], ISO)).toBe(
      `The current server time is ${ISO}`,
    );
    expect(buildReply([{ role: "user", content: wrap("lorem 3") }], ISO).split("\n\n")).toHaveLength(3);
    // Both the prefix and the comment are stripped from the echo too.
    expect(buildReply([{ role: "user", content: wrap("hello there") }], ISO)).toBe("hello there");
  });

  it("parses a deterministic tool command with canonical JSON arguments", () => {
    expect(parseToolCallCommand('tool exec {"command":"printf ok"}')).toEqual({
      ok: true,
      name: "exec",
      argumentsJson: '{"command":"printf ok"}',
    });
    expect(parseToolCallCommand("tool read")).toEqual({
      ok: true,
      name: "read",
      argumentsJson: "{}",
    });
  });

  it("rejects invalid tool arguments without treating ordinary text as a command", () => {
    expect(parseToolCallCommand("ordinary text")).toBeUndefined();
    expect(parseToolCallCommand("tool exec nope")).toEqual({
      ok: false,
      error: "Tool arguments are not valid JSON.",
    });
    expect(parseToolCallCommand("tool exec []")).toEqual({
      ok: false,
      error: "Tool arguments must be a JSON object.",
    });
  });
});

describe("dev-fake-provider catalogue", () => {
  it("resolves context windows for known ids only", () => {
    expect(contextWindowFor("echo-16k")).toBe(16_000);
    expect(contextWindowFor("echo-128k")).toBe(128_000);
    expect(contextWindowFor(DEV_FAKE_TOOL_MODEL_ID)).toBe(128_000);
    expect(contextWindowFor("gpt-5.5")).toBeUndefined();
  });

  it("provisions a dedicated agent id for the tool-capable model", () => {
    const model = DEV_FAKE_MODELS.find((entry) => entry.id === DEV_FAKE_TOOL_MODEL_ID);
    expect(model).toBeDefined();
    expect(devFakeAgentId(model!)).toBe("dev-fake-tool-128k");
  });

  it("keeps every window at or above openclaw's 16k hard floor", () => {
    for (const m of DEV_FAKE_MODELS) {
      expect(m.contextWindow).toBeGreaterThanOrEqual(16_000);
    }
  });

  it("builds one openai-completions model def per catalogue entry", () => {
    const defs = buildProviderModelDefs();
    expect(defs).toHaveLength(DEV_FAKE_MODELS.length);
    for (const d of defs) {
      expect(d.api).toBe("openai-completions");
      expect(d.input).toEqual(["text"]);
      expect(d.contextWindow).toBeGreaterThan(0);
    }
  });

  it("estimates ~4 chars per token over the serialised messages", () => {
    const messages = [{ role: "user", content: "x".repeat(400) }];
    const est = estimatePromptTokens(messages);
    expect(est).toBe(Math.ceil(JSON.stringify(messages).length / 4));
  });

  it("overflow error body carries the context_window_exceeded marker", () => {
    const body = overflowErrorBody(50_000, 4_000, "echo-tiny");
    expect(body.error.code).toBe("context_window_exceeded");
    expect(body.error.message).toContain("context_window_exceeded");
  });
});

describe("dev-fake-provider model routes", () => {
  const unrelatedRule = {
    id: "voice",
    when: [{ provider: "surface", value: "voice" }],
    use: { models: ["anthropic/claude-opus-4-8"] },
  };

  it("pins every fake agent ahead of unrelated routes", () => {
    const result = applyDevFakeRoutingMutations({ rules: [unrelatedRule] }, true);
    expect(result.changed).toBe(true);
    expect(result.table.rules).toHaveLength(DEV_FAKE_MODELS.length + 1);
    expect(result.table.rules?.at(-1)).toEqual(unrelatedRule);
    expect(result.table.rules?.find((rule) => rule.id === "agent-dev-fake-tool-128k")).toEqual({
      id: "agent-dev-fake-tool-128k",
      enabled: true,
      when: [{ provider: "agent", value: "dev-fake-tool-128k" }],
      use: { models: ["easy-dev-fake/tool-128k"] },
    });
  });

  it("replaces stale fake routes idempotently and removes them when disabled", () => {
    const staleRule = {
      id: "custom-old-fake-route",
      enabled: false,
      when: [{ provider: "agent", value: "dev-fake-tool-128k" }],
      use: { models: ["anthropic/claude-opus-4-8"] },
    };
    const enabled = applyDevFakeRoutingMutations({ rules: [unrelatedRule, staleRule] }, true);
    expect(enabled.table.rules?.[0]?.id).toBe("agent-dev-fake-16k");
    expect(applyDevFakeRoutingMutations(enabled.table, true)).toEqual({
      table: enabled.table,
      changed: false,
    });

    const disabled = applyDevFakeRoutingMutations(enabled.table, false);
    expect(disabled.changed).toBe(true);
    expect(disabled.table.rules).toEqual([unrelatedRule]);
  });
});

describe("dev-fake-provider HTTP server", () => {
  let server: http.Server | undefined;

  function parseSseFrames(text: string): any[] {
    return text
      .split("\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map((line) => JSON.parse(line.slice("data: ".length)));
  }

  function expectedUsage(messages: unknown, output: string) {
    const promptTokens = estimatePromptTokens(messages); // secret-scan-ok: simulated usage count
    const completionTokens = Math.ceil(output.length / 4); // secret-scan-ok: simulated usage count
    return {
      prompt_tokens: promptTokens, // secret-scan-ok: simulated usage count
      completion_tokens: completionTokens, // secret-scan-ok: simulated usage count
      total_tokens: promptTokens + completionTokens, // secret-scan-ok: simulated usage count
    };
  }

  afterEach(async () => {
    if (server) {
      await new Promise<void>((r) => server!.close(() => r()));
      server = undefined;
    }
  });

  async function start(): Promise<string> {
    server = createDevFakeServer();
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    const addr = server!.address();
    if (!addr || typeof addr === "string") throw new Error("no address");
    return `http://127.0.0.1:${addr.port}/v1/chat/completions`;
  }

  async function post(url: string, payload: unknown): Promise<{ status: number; json: any }> {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    return { status: res.status, json: await res.json() };
  }

  it.each(DEV_FAKE_MODELS)("returns exact character-based usage for $id", async ({ id }) => {
    const url = await start();
    const reply = `usage check for ${id}`;
    const messages = [{ role: "user", content: reply }];
    const { status, json } = await post(url, {
      model: id,
      messages,
    });
    expect(status).toBe(200);
    expect(json.choices[0].message.content).toBe(reply);
    expect(json.usage).toEqual(expectedUsage(messages, reply));
  });

  it("returns 400 with context_window_exceeded when the prompt overflows", async () => {
    const url = await start();
    // echo-16k is 16 000 tokens => need > 64 000 chars of serialised messages.
    const { status, json } = await post(url, {
      model: "echo-16k",
      messages: [{ role: "user", content: "padding ".repeat(10_000) }],
    });
    expect(status).toBe(400);
    expect(json.error.code).toBe("context_window_exceeded");
  });

  it("rejects an unknown model id", async () => {
    const url = await start();
    const { status, json } = await post(url, {
      model: "not-a-real-model",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(status).toBe(400);
    expect(json.error.code).toBe("model_not_found");
  });

  it("streams SSE frames terminated by [DONE]", async () => {
    const url = await start();
    const messages = [{ role: "user", content: "one two" }];
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "echo-64k",
        stream: true,
        messages,
      }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    const frames = parseSseFrames(text);
    expect(text).toContain("chat.completion.chunk");
    expect(text).toContain('"finish_reason":"stop"');
    expect(frames.find((frame) => frame.usage)?.usage).toEqual(expectedUsage(messages, "one two"));
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it("returns a standard tool call and then a deterministic tool-result reply", async () => {
    const url = await start();
    const command = 'tool exec {"command":"printf tool-ok"}';
    const tools = [
      {
        type: "function",
        function: {
          name: "exec",
          description: "Run a command",
          parameters: { type: "object", properties: { command: { type: "string" } } },
        },
      },
    ];
    const first = await post(url, {
      model: DEV_FAKE_TOOL_MODEL_ID,
      messages: [
        { role: "user", content: command },
        { role: "user", content: "[system] time: 1:30:42pm 6/Jul/2026 UTC [/system]" },
      ],
      tools,
    });
    expect(first.status).toBe(200);
    expect(first.json.choices[0].finish_reason).toBe("tool_calls");
    const call = first.json.choices[0].message.tool_calls[0];
    expect(call).toMatchObject({
      type: "function",
      function: { name: "exec", arguments: '{"command":"printf tool-ok"}' },
    });
    const expectedToolOutputTokens = Math.ceil(
      (call.function.name.length + call.function.arguments.length) / 4,
    );
    expect(first.json.usage).toEqual({
      prompt_tokens: estimatePromptTokens([ // secret-scan-ok: simulated usage count
        { role: "user", content: command },
        { role: "user", content: "[system] time: 1:30:42pm 6/Jul/2026 UTC [/system]" },
      ]),
      completion_tokens: expectedToolOutputTokens, // secret-scan-ok: simulated usage count
      total_tokens:
        estimatePromptTokens([
          { role: "user", content: command },
          { role: "user", content: "[system] time: 1:30:42pm 6/Jul/2026 UTC [/system]" },
        ]) + expectedToolOutputTokens,
    });

    const second = await post(url, {
      model: DEV_FAKE_TOOL_MODEL_ID,
      messages: [
        { role: "user", content: command },
        first.json.choices[0].message,
        { role: "tool", tool_call_id: call.id, content: "tool-ok" },
        { role: "user", content: "[system] time: 1:31:00pm 6/Jul/2026 UTC [/system]" },
      ],
      tools,
    });
    expect(second.status).toBe(200);
    expect(second.json.choices[0].finish_reason).toBe("stop");
    expect(second.json.choices[0].message).toEqual({
      role: "assistant",
      content: "Tool exec returned:\ntool-ok",
    });
  });

  it("streams an OpenAI-compatible tool-call delta", async () => {
    const url = await start();
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: DEV_FAKE_TOOL_MODEL_ID,
        stream: true,
        messages: [{ role: "user", content: 'tool read {"path":"README.md"}' }],
        tools: [
          {
            type: "function",
            function: { name: "read", parameters: { type: "object" } },
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"finish_reason":"tool_calls"');
    expect(text).toContain('"name":"read"');
    expect(text).toContain('"arguments":"{\\"path\\":\\"README.md\\"}"');
    const frames = parseSseFrames(text);
    const promptTokens = estimatePromptTokens([ // secret-scan-ok: simulated usage count
      { role: "user", content: 'tool read {"path":"README.md"}' },
    ]);
    const completionTokens = Math.ceil(("read".length + '{"path":"README.md"}'.length) / 4);
    expect(frames.find((frame) => frame.usage)?.usage).toEqual({
      prompt_tokens: promptTokens, // secret-scan-ok: simulated usage count
      completion_tokens: completionTokens, // secret-scan-ok: simulated usage count
      total_tokens: promptTokens + completionTokens, // secret-scan-ok: simulated usage count
    });
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it("returns a clear reply when the requested tool was not offered", async () => {
    const url = await start();
    const { status, json } = await post(url, {
      model: DEV_FAKE_TOOL_MODEL_ID,
      messages: [{ role: "user", content: "tool missing {}" }],
      tools: [],
    });
    expect(status).toBe(200);
    expect(json.choices[0].finish_reason).toBe("stop");
    expect(json.choices[0].message.content).toContain('could not call "missing"');
  });
});
