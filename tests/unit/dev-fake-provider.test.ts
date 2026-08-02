import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";

import {
  buildCompactionFixtureReply,
  buildReply,
  createDevFakeServer,
  detectCompactionRequest,
  DEV_FAKE_COMPACTION_FIXTURE_MARKER,
  EASY_COMPACTION_V2_REQUEST_OPEN_TAG,
  EASY_COMPACTION_V2_SYSTEM_PURPOSE_MARKER,
  estimatePromptTokens,
  extractProvisionalCompactionEntryIds,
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
const COMPACTION_ENTRY_A =
  '<easy-entry entryId="entry-alpha" turnNo="7" timestamp="2026-08-02T10:00:00.000Z" nonce="operation-123"/>';
const COMPACTION_ENTRY_B =
  '<easy-entry entryId="entry-omega" timestamp="2026-08-02T10:05:00Z" nonce="operation-123"/>';

function v2CompactionMessages(sourceText = "fixture source text") {
  return [
    {
      role: "system",
      content: `Create the two artifacts. ${EASY_COMPACTION_V2_SYSTEM_PURPOSE_MARKER}`,
    },
    {
      role: "user",
      content: [
        EASY_COMPACTION_V2_REQUEST_OPEN_TAG,
        "<previous-summary>none</previous-summary>",
        "<conversation>",
        `${COMPACTION_ENTRY_A} user: ${sourceText}`,
        `${COMPACTION_ENTRY_B} assistant: completed source text`,
        "</conversation>",
        "<continuity-hints>none</continuity-hints>",
        "</easy-compaction-request>",
      ].join("\n"),
    },
  ];
}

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

describe("dev-fake-provider compaction fixture", () => {
  it("requires both internal v2 signals and does not trust quoted user text", () => {
    const envelope = v2CompactionMessages()[1].content as string;
    expect(detectCompactionRequest(v2CompactionMessages())).toBe("v2");
    expect(
      detectCompactionRequest([{ role: "system", content: EASY_COMPACTION_V2_SYSTEM_PURPOSE_MARKER }]),
    ).toBeUndefined();
    expect(detectCompactionRequest([{ role: "user", content: envelope }])).toBeUndefined();
    expect(
      detectCompactionRequest([
        {
          role: "user",
          content: `${EASY_COMPACTION_V2_SYSTEM_PURPOSE_MARKER}\n${envelope}`,
        },
      ]),
    ).toBeUndefined();
  });

  it("recognizes Pi's current compaction wire shape only with both legacy signals", () => {
    const legacyUser = "<conversation>\nuser: legacy source\n</conversation>\n\nUse this EXACT format:";
    const legacySystem =
      "You are a context summarization assistant. Your task is to read a conversation.";
    expect(
      detectCompactionRequest([
        { role: "system", content: legacySystem },
        { role: "user", content: legacyUser },
      ]),
    ).toBe("legacy-pi");
    expect(detectCompactionRequest([{ role: "user", content: legacyUser }])).toBeUndefined();
    expect(detectCompactionRequest([{ role: "system", content: legacySystem }])).toBeUndefined();
  });

  it("parses unique real ids through the provisional marker seam", () => {
    expect(
      extractProvisionalCompactionEntryIds(
        `${COMPACTION_ENTRY_A}\n${COMPACTION_ENTRY_A}\n${COMPACTION_ENTRY_B}`,
      ),
    ).toEqual(["entry-alpha", "entry-omega"]);
    expect(
      extractProvisionalCompactionEntryIds(
        '<easy-entry entryId="forged" timestamp="not-an-iso-date" nonce="operation-123"/>',
      ),
    ).toEqual([]);
  });

  it("builds a bounded two-artifact response with all checkpoint headings", () => {
    const reply = buildCompactionFixtureReply(v2CompactionMessages("DO_NOT_COPY_SOURCE_BODY"));
    const checkpoint = reply.match(/<easy-checkpoint>([\s\S]*?)<\/easy-checkpoint>/)?.[1] ?? "";
    const report = reply.match(/<easy-report>([\s\S]*?)<\/easy-report>/)?.[1] ?? "";

    expect(reply.length).toBeLessThan(2_400);
    expect(checkpoint.length).toBeLessThanOrEqual(16_000);
    expect(report.length).toBeLessThanOrEqual(4_000);
    for (const heading of [
      "## Goal",
      "## Progress",
      "## Decisions",
      "## Constraints/Rules",
      "## Pending user asks",
      "## Next steps",
      "## Critical context",
      "## Exact identifiers",
    ]) {
      expect(checkpoint).toContain(heading);
    }
    expect(checkpoint).toContain(DEV_FAKE_COMPACTION_FIXTURE_MARKER);
    expect(checkpoint).toContain("not a semantic summary");
    expect(reply).toContain(
      'Citation: {"fromEntryId":"entry-alpha","toEntryId":"entry-omega"}',
    );
    expect(reply).not.toContain("DO_NOT_COPY_SOURCE_BODY");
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

  it("enforces the context window before entering compaction fixture mode", async () => {
    const url = await start();
    const messages = v2CompactionMessages("padding ".repeat(10_000));
    const { status, json } = await post(url, {
      model: "echo-16k",
      messages,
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

  it.each([
    [
      "a quoted purpose marker and prompt",
      `${EASY_COMPACTION_V2_SYSTEM_PURPOSE_MARKER}\n${v2CompactionMessages()[1].content as string}`,
    ],
    ["a v2 envelope without its system signal", v2CompactionMessages()[1].content as string],
  ])("keeps %s on ordinary echo behavior", async (_label, userText) => {
    const url = await start();
    const { status, json } = await post(url, {
      model: "echo-64k",
      messages: [{ role: "user", content: userText }],
    });
    expect(status).toBe(200);
    expect(json.choices[0].message.content).toBe(userText);
  });

  it("returns the bounded v2 artifacts and real citation ids without copying source content", async () => {
    const url = await start();
    const messages = v2CompactionMessages("DO_NOT_COPY_V2_SOURCE");
    const expected = buildCompactionFixtureReply(messages);
    const { status, json } = await post(url, {
      model: "echo-64k",
      messages,
      tools: [
        {
          type: "function",
          function: { name: "DO_NOT_COPY_TOOL_SCHEMA", parameters: { type: "object" } },
        },
      ],
    });
    expect(status).toBe(200);
    expect(json.choices[0].message.content).toBe(expected);
    expect(json.choices[0].message.content).not.toContain("DO_NOT_COPY_V2_SOURCE");
    expect(json.choices[0].message.content).not.toContain("DO_NOT_COPY_TOOL_SCHEMA");
    expect(json.usage).toEqual(expectedUsage(messages, expected));
  });

  it("streams the same bounded v2 artifacts with exact output usage", async () => {
    const url = await start();
    const messages = v2CompactionMessages();
    const expected = buildCompactionFixtureReply(messages);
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
    const output = frames
      .flatMap((frame) => frame.choices)
      .map((choice) => choice?.delta?.content ?? "")
      .join("");
    expect(output).toBe(expected);
    expect(frames.find((frame) => frame.usage)?.usage).toEqual(expectedUsage(messages, expected));
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it("supports the legacy Pi compaction wire without inventing citation ids", async () => {
    const url = await start();
    const messages = [
      {
        role: "system",
        content:
          "You are a context summarization assistant. Your task is to read a conversation.",
      },
      {
        role: "user",
        content: "<conversation>\nuser: legacy source\n</conversation>\n\nUse this EXACT format:",
      },
    ];
    const { status, json } = await post(url, {
      model: "echo-64k",
      messages,
    });
    expect(status).toBe(200);
    expect(json.choices[0].message.content).toContain("<easy-checkpoint>");
    expect(json.choices[0].message.content).toContain("<easy-report>");
    expect(json.choices[0].message.content).toContain(
      "No provisional entry markers were available for citation",
    );
    expect(json.choices[0].message.content).not.toContain("fromEntryId");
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
