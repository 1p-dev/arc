import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { ANTHROPIC_DROPPED_FEATURES, parseAnthropicMessagesRequest } from "./anthropic-wire.js";

// What Claude Code actually puts on the wire, and what the translating
// endpoint (/proxy/anthropic-any) must make of it.
//
// Provenance: Claude Code 2.1.258 driven at an Anthropic-wire recorder with
// ANTHROPIC_BASE_URL pointed at it, ANTHROPIC_MODEL=google/gemini-3-flash-preview
// and CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1 (2026-09-04, #696). The
// prompt text below is shortened; every structural detail -- block counts,
// `cache_control` placement, field names, the trailing `system`-role message --
// is the capture's.
//
// The finding the fixtures encode: whether Claude Code emits a `system`-ROLE
// message inside `messages` depends on whether the client recognises the model
// id. Without a `behavesAs` mapping it falls back to its unknown-model prompt
// profile, which appends the agent roster as a `system`-role message; with the
// mapping the same content is folded into `<system-reminder>` blocks in the
// user turn and no such message is sent. The endpoint must serve both, because
// only one of the two is under the caller's control.

const geminiModel = {
  id: "gemini-3-flash-preview",
  name: "Gemini 3 Flash Preview",
  api: "google-generative-ai",
  provider: "google",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 64_000,
} as unknown as Model<Api>;

const BILLING_BLOCK = "x-anthropic-billing-header: cc_version=2.1.258; cc_entrypoint=claude-vscode;";
const AGENT_SDK_BLOCK = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";
const TITLE_INSTRUCTION_BLOCK = "You are naming a coding session so the user can pick it out of a long list.";
const INTERACTIVE_BLOCK = "You are an interactive agent that helps users with software engineering tasks.";
const AGENT_ROSTER = "Available agent types for the Agent tool:\n- claude: Catch-all for any task.";
const SESSION_REMINDER = "<system-reminder>\nToday's date is 2026-09-04.\n</system-reminder>";

/** The session-title request: `query_source: generate_session_title`. */
function titleRequest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "google/gemini-3-flash-preview",
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "<session>\nReply with the single word: pong\n</session>" }],
      },
    ],
    system: [
      { type: "text", text: BILLING_BLOCK },
      { type: "text", text: AGENT_SDK_BLOCK },
      { type: "text", text: TITLE_INSTRUCTION_BLOCK },
    ],
    tools: [],
    metadata: { user_id: '{"device_id":"…","account_uuid":"","session_id":"…"}' },
    max_tokens: 32_000,
    output_config: {
      effort: "high",
      format: {
        type: "json_schema",
        schema: {
          type: "object",
          properties: { title: { type: "string" } },
          required: ["title"],
          additionalProperties: false,
        },
      },
    },
    stream: true,
    ...over,
  };
}

/** The main turn, from the UNKNOWN-model profile: note the `system` role. */
function mainRequestUnknownModel(): Record<string, unknown> {
  return {
    model: "google/gemini-3-flash-preview",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: SESSION_REMINDER },
          { type: "text", text: "Reply with the single word: pong" },
        ],
      },
      {
        role: "system",
        content: [{ type: "text", text: AGENT_ROSTER, cache_control: { type: "ephemeral" } }],
      },
    ],
    system: [
      { type: "text", text: BILLING_BLOCK },
      { type: "text", text: AGENT_SDK_BLOCK, cache_control: { type: "ephemeral" } },
      { type: "text", text: INTERACTIVE_BLOCK, cache_control: { type: "ephemeral" } },
    ],
    tools: [
      { name: "Bash", description: "Run a command", input_schema: { type: "object", properties: {} } },
      { name: "Read", description: "Read a file", input_schema: { type: "object", properties: {} } },
    ],
    metadata: { user_id: '{"device_id":"…","account_uuid":"","session_id":"…"}' },
    max_tokens: 32_000,
    thinking: { type: "adaptive", display: "omitted" },
    context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
    output_config: { effort: "high" },
    stream: true,
  };
}

/** The same turn from the KNOWN-model profile, once `behavesAs` is mapped. */
function mainRequestMappedModel(): Record<string, unknown> {
  const body = mainRequestUnknownModel();
  body.messages = [
    {
      role: "user",
      content: [
        { type: "text", text: `<system-reminder>\n${AGENT_ROSTER}\n</system-reminder>` },
        { type: "text", text: SESSION_REMINDER },
        { type: "text", text: "Reply with the single word: pong", cache_control: { type: "ephemeral" } },
      ],
    },
  ];
  return body;
}

describe("the request Claude Code sends", () => {
  it("maps the session-title request: a top-level system, one user turn, json_schema dropped by name", () => {
    const parsed = parseAnthropicMessagesRequest(titleRequest(), geminiModel);
    expect(parsed.requestedModel).toBe("google/gemini-3-flash-preview");
    expect(parsed.context.systemPrompt).toBe([BILLING_BLOCK, AGENT_SDK_BLOCK, TITLE_INSTRUCTION_BLOCK].join("\n\n"));
    expect(parsed.context.messages).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "<session>\nReply with the single word: pong\n</session>" }],
        timestamp: expect.any(Number),
      },
    ]);
    expect(parsed.maxTokens).toBe(32_000);
    expect(parsed.stream).toBe(true);
    expect(parsed.context.tools).toBeUndefined();
    // The structured-output ask is the one thing the title request loses, and
    // it is named rather than silently ignored.
    expect(parsed.dropped).toEqual([ANTHROPIC_DROPPED_FEATURES.metadata, ANTHROPIC_DROPPED_FEATURES.outputConfig]);
  });

  it("takes the title request's thinking:disabled as no effort at all", () => {
    const parsed = parseAnthropicMessagesRequest(titleRequest({ thinking: { type: "disabled" } }), geminiModel);
    expect(parsed.reasoningEffort).toBeUndefined();
    expect(parsed.dropped).not.toContain(ANTHROPIC_DROPPED_FEATURES.reasoningBudget);
  });

  it("folds the unknown-model profile's system-role message into the system prompt", () => {
    const parsed = parseAnthropicMessagesRequest(mainRequestUnknownModel(), geminiModel);
    // The top-level system first, in its own order, then what arrived as a
    // message, in wire order. Nothing is lost and no refused role goes out.
    expect(parsed.context.systemPrompt).toBe(
      [BILLING_BLOCK, AGENT_SDK_BLOCK, INTERACTIVE_BLOCK, AGENT_ROSTER].join("\n\n"),
    );
    expect(parsed.context.messages.map((message) => message.role)).toEqual(["user"]);
    expect(parsed.context.messages[0]).toMatchObject({
      content: [
        { type: "text", text: SESSION_REMINDER },
        { type: "text", text: "Reply with the single word: pong" },
      ],
    });
    expect(parsed.reasoningEffort).toBe("medium");
    expect(parsed.context.tools?.map((tool) => tool.name)).toEqual(["Bash", "Read"]);
    expect(parsed.dropped).toEqual([
      ANTHROPIC_DROPPED_FEATURES.cacheControl,
      ANTHROPIC_DROPPED_FEATURES.contextManagement,
      ANTHROPIC_DROPPED_FEATURES.metadata,
      ANTHROPIC_DROPPED_FEATURES.outputConfig,
    ]);
  });

  it("is the same conversation either way: the mapped profile needs no folding", () => {
    // The control that the fold above is driven by the input rather than
    // always on: with `behavesAs` mapped the client sends no `system` role,
    // and the system prompt is exactly the top-level blocks.
    const parsed = parseAnthropicMessagesRequest(mainRequestMappedModel(), geminiModel);
    expect(parsed.context.systemPrompt).toBe([BILLING_BLOCK, AGENT_SDK_BLOCK, INTERACTIVE_BLOCK].join("\n\n"));
    expect(parsed.context.messages.map((message) => message.role)).toEqual(["user"]);
    const unknown = parseAnthropicMessagesRequest(mainRequestUnknownModel(), geminiModel);
    expect(parsed.context.systemPrompt?.includes(AGENT_ROSTER)).toBe(false);
    expect(unknown.context.systemPrompt?.includes(AGENT_ROSTER)).toBe(true);
  });

  it("leaves the caller's 32k budget alone: a real Claude Code turn warns about nothing", () => {
    const parsed = parseAnthropicMessagesRequest(mainRequestUnknownModel(), geminiModel);
    expect(parsed.dropped).not.toContain(ANTHROPIC_DROPPED_FEATURES.reasoningBudget);
  });
});
