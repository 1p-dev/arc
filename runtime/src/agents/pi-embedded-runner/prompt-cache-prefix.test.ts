import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import openaiCodexPlugin from "../../../extensions/openai-codex/index.js";
import openaiPlugin from "../../../extensions/openai/index.js";
import xaiPlugin from "../../../extensions/xai/index.js";
import { providersOf } from "../../../test/helpers/bundled-provider-plugins.js";
import { fixtureModel } from "../../../test/helpers/models.js";
import { buildSystemEntryMessage } from "../../sessions/system-entry.js";
import { normalizeProviderId } from "../model-selection.js";
import { CODEX_SESSION_HEADER_PATCH, piAiPatchApplied } from "../pi-ai-patch-state.test-support.js";
import { streamSimple } from "../pi-api-registry.js";
import { validateAnthropicTurns, validateGeminiTurns } from "../pi-embedded-helpers.js";
import { __testing as providerCapabilitiesTesting } from "../provider-capabilities.js";
import { resolveTranscriptPolicy, type TranscriptPolicy } from "../transcript-policy.js";
import { __testing as extraParamsTesting, applyExtraParamsToAgent } from "./extra-params.js";
import { sanitizeSessionHistory } from "./google.js";
import { OPENAI_CODEX_STUB_INSTRUCTIONS } from "./openai-stream-wrappers.js";
import { agentPromptCacheKey } from "./prompt-cache-key.js";
import { wrapStreamFnSanitizeMalformedToolCalls } from "./run/attempt.js";
import { buildAgentTurnContextEntry, withTrailingModelContext } from "./trailing-model-context.js";

/**
 * Two chats of one agent, as the providers see them (#849).
 *
 * A provider prompt cache pays only when two requests share a byte-identical
 * prefix AND reach the same cache. The prefix is the prompt's job; reaching the
 * same cache is the key's. OpenAI partitions its cache by `prompt_cache_key`,
 * so while the key was the chat's session id every new chat of an agent read
 * nothing, although the two chats below were already identical through tools
 * and system prompt (measured 2026-09-25, every shape here).
 *
 * The requests are the real ones: the runtime's wrapper stack over pi-ai's own
 * serialisers, captured at onPayload. Nothing is dispatched: fetch answers 400,
 * which every adapter treats as final.
 *
 * Guarded, for both the OpenAI and the Anthropic request shapes:
 * - two chats of one agent share everything up to their first conversation item;
 * - a chat's second turn keeps the whole of its first turn, trailing context
 *   included (#888: the context is append-only, persisted where it was sent);
 * - every chat of one agent and model carries one cache key, and the key
 *   separates agents and models.
 */

type Payload = Record<string, unknown>;

/** The same standing prompt for every chat of the agent, long enough to matter. */
const SYSTEM_PROMPT = Array.from(
  { length: 40 },
  (_, index) =>
    `## Standing section ${index}\n\nIdentity, skills and standing instructions. ${"Stable text. ".repeat(20)}`,
).join("\n\n");

const TOOLS = [
  {
    name: "read",
    description: "Read a file from the workspace.",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "write",
    description: "Write a file in the workspace.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
];

const TRAILING_CONTEXT = "Surfaces attached: web chat.";
const FIXED_TIMESTAMP = 1_700_000_000_000;
const MODEL_ID = fixtureModel("api-flagship").id;
const OTHER_MODEL_ID = fixtureModel("api-mini").id;

/** A fake ChatGPT OAuth token: the Codex adapter reads the account id from its claims. */
function codexToken(): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    encode({ alg: "none" }),
    encode({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-test" } }),
    "sig",
  ].join(".");
}

type Shape = {
  label: string;
  provider: string;
  api: Api;
  baseUrl: string;
  apiKey: () => string;
  extraOptions?: Record<string, unknown>;
  /** Where this shape carries its cache key, when it has one. */
  keyAt?: { body: string } | { header: string };
};

const SHAPES: Shape[] = [
  {
    label: "openai-codex Responses (ChatGPT backend)",
    provider: "openai-codex",
    api: "openai-codex-responses",
    baseUrl: "https://chatgpt.com/backend-api",
    apiKey: codexToken,
    extraOptions: { transport: "sse" },
    keyAt: { body: "prompt_cache_key" },
  },
  {
    label: "openai Responses over HTTP",
    provider: "openai",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    apiKey: () => "sk-test-openai",
    keyAt: { body: "prompt_cache_key" },
  },
  {
    label: "openai Chat Completions",
    provider: "openai",
    api: "openai-completions",
    baseUrl: "https://api.openai.com/v1",
    apiKey: () => "sk-test-openai",
    keyAt: { body: "prompt_cache_key" },
  },
  {
    label: "xai Chat Completions",
    provider: "xai",
    api: "openai-completions",
    baseUrl: "https://api.x.ai/v1",
    apiKey: () => "xai-test",
    keyAt: { header: "x-grok-conv-id" },
  },
  {
    // xAI on Responses (#867): prompt_cache_key routes like x-grok-conv-id.
    label: "xai Responses",
    provider: "xai",
    api: "openai-responses",
    baseUrl: "https://api.x.ai/v1",
    apiKey: () => "xai-test",
    keyAt: { body: "prompt_cache_key" },
  },
  {
    // No key: Anthropic matches on the prefix alone, per workspace.
    label: "anthropic Messages",
    provider: "anthropic",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    apiKey: () => "sk-ant-api03-test",
  },
];

function modelFor(shape: Shape, modelId = MODEL_ID): Model<Api> {
  return {
    id: modelId,
    name: modelId,
    api: shape.api,
    provider: shape.provider,
    baseUrl: shape.baseUrl,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 4096, // secret-scan-ok: model output limit
  } as unknown as Model<Api>;
}

function userText(text: string): AgentMessage {
  return { role: "user", content: text, timestamp: FIXED_TIMESTAMP } as unknown as AgentMessage;
}

function assistantText(shape: Shape, text: string): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: FIXED_TIMESTAMP,
    provider: shape.provider,
    api: shape.api,
    model: MODEL_ID,
    stopReason: "stop",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
  } as unknown as AgentMessage;
}

/** A new chat's first turn: its time entry, then the operator's opening message. */
function firstTurn(opening: string): AgentMessage[] {
  return [
    buildSystemEntryMessage({
      type: "system-notice",
      text: "time: 2026-09-25 07:03 (Europe/London)",
      now: FIXED_TIMESTAMP,
    }),
    userText(opening),
  ];
}

/**
 * The same chat one turn later: the first turn's trailing-context copy where
 * the first call put it, the reply, then the next message. The context has not
 * changed, so the second turn appends no copy of its own.
 */
function secondTurn(shape: Shape, opening: string): AgentMessage[] {
  return [
    ...firstTurn(opening),
    buildAgentTurnContextEntry(TRAILING_CONTEXT),
    assistantText(shape, "Here is my answer."),
    userText("And a follow-up."),
  ];
}

type Sanitiser = Pick<TranscriptPolicy, "validateGeminiTurns" | "validateAnthropicTurns">;

/**
 * The provider-facing half of the stack attempt.ts builds: extra params, the
 * per-request transcript sanitiser when a policy is given, then the trailing
 * context outermost. `introducesContext` is the call on which the run's
 * steering drain appends a new copy (the context changed, or the chat has
 * none yet); on any other call the copy already in the history is all there is.
 */
function buildStack(
  shape: Shape,
  agentId: string,
  modelId: string,
  sanitiser?: Sanitiser,
  introducesContext = true,
): StreamFn {
  const agent = { streamFn: streamSimple as unknown as StreamFn };
  applyExtraParamsToAgent(agent, undefined, shape.provider, modelId, undefined, "high", agentId);
  const inner = sanitiser
    ? wrapStreamFnSanitizeMalformedToolCalls(agent.streamFn, new Set(TOOLS.map((tool) => tool.name)), sanitiser)
    : agent.streamFn;
  return (model, context, options) =>
    inner(
      model,
      (introducesContext
        ? withTrailingModelContext(context as unknown as Context, TRAILING_CONTEXT)
        : context) as never,
      options,
    );
}

/**
 * What `run/attempt.ts` hands pi at attempt start from the session file:
 * `sanitizeSessionHistory`'s output, turn-validated. pi appends the prompt to
 * it afterwards.
 */
async function historyAtAttemptStart(shape: Shape, persisted: AgentMessage[], policy: TranscriptPolicy) {
  const prior = await sanitizeSessionHistory({
    messages: persisted,
    modelApi: shape.api,
    modelId: MODEL_ID,
    provider: shape.provider,
    sessionManager: SessionManager.inMemory(),
    sessionId: "chat-a",
    policy,
  });
  const validatedGemini = policy.validateGeminiTurns ? validateGeminiTurns(prior) : prior;
  return policy.validateAnthropicTurns ? validateAnthropicTurns(validatedGemini) : validatedGemini;
}

type Capture = { payload: Payload; headers: Record<string, string> };

let lastHeaders: Record<string, string> = {};

async function capture(params: {
  shape: Shape;
  sessionId: string;
  messages: AgentMessage[];
  agentId?: string;
  modelId?: string;
  options?: Record<string, unknown>;
  sanitiser?: Sanitiser;
  introducesContext?: boolean;
}): Promise<Capture> {
  const modelId = params.modelId ?? MODEL_ID;
  const stack = buildStack(params.shape, params.agentId ?? "main", modelId, params.sanitiser, params.introducesContext);
  let payload: Payload | undefined;
  lastHeaders = {};
  try {
    const stream = await stack(
      modelFor(params.shape, modelId) as never,
      { systemPrompt: SYSTEM_PROMPT, messages: [...params.messages], tools: TOOLS } as never,
      {
        apiKey: params.shape.apiKey(),
        sessionId: params.sessionId,
        ...params.shape.extraOptions,
        ...params.options,
        onPayload: (next: unknown) => {
          payload ??= JSON.parse(JSON.stringify(next)) as Payload;
        },
      } as never,
    );
    await stream.result();
  } catch {
    // No transport; the payload is what matters.
  }
  expect(payload, `${params.shape.label} built no payload`).toBeDefined();
  return { payload: payload as Payload, headers: { ...lastHeaders } };
}

function cacheKeyOf(shape: Shape, captured: Capture): unknown {
  if (!shape.keyAt) {
    return undefined;
  }
  return "body" in shape.keyAt ? captured.payload[shape.keyAt.body] : captured.headers[shape.keyAt.header];
}

/**
 * Cache markers are request metadata, not cached content, and a message's
 * string content is the API's shorthand for one text block: pi-ai writes the
 * marked message as a block array and the unmarked one as a string.
 */
function normalise(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalise);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => key !== "cache_control" && key !== "prompt_cache_breakpoint")
        .map(([key, entry]) => [key, normalise(entry)]),
    );
  }
  return value;
}

type Segment = { name: string; item: number; text: string };

/**
 * The payload's cacheable content, one segment per content block, in the
 * order a prefix match walks it: tools, the system prompt (`instructions` on
 * Responses, `system` on Anthropic, the first message on Chat Completions),
 * then the conversation. `item` is the conversation item a segment belongs
 * to, -1 before the conversation.
 */
function prefixSegments(payload: Payload): Segment[] {
  const segments: Segment[] = [{ name: "tools", item: -1, text: JSON.stringify(normalise(payload.tools ?? [])) }];
  if (typeof payload.instructions === "string") {
    segments.push({ name: "instructions", item: -1, text: payload.instructions });
  }
  if (payload.system !== undefined) {
    segments.push({ name: "system", item: -1, text: JSON.stringify(normalise(payload.system)) });
  }
  const listName = payload.input ? "input" : "messages";
  const items = (payload.input ?? payload.messages ?? []) as unknown[];
  items.forEach((raw, item) => {
    const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
    const content = typeof record?.content === "string" ? [{ type: "text", text: record.content }] : record?.content;
    if (record && Array.isArray(content)) {
      const { content: _content, ...frame } = record;
      segments.push({ name: `${listName}[${item}]`, item, text: JSON.stringify(normalise(frame)) });
      content.forEach((block, index) => {
        segments.push({ name: `${listName}[${item}].content[${index}]`, item, text: JSON.stringify(normalise(block)) });
      });
      return;
    }
    segments.push({ name: `${listName}[${item}]`, item, text: JSON.stringify(normalise(raw)) });
  });
  return segments;
}

/** The first segment where two payloads' cacheable content differs. */
function firstDifference(a: Payload, b: Payload): Segment | undefined {
  const left = prefixSegments(a);
  const right = prefixSegments(b);
  return left.find((segment, index) => segment.name !== right[index]?.name || segment.text !== right[index]?.text);
}

/** How many leading segments of `earlier` the `later` request carries unchanged. */
function keptSegments(earlier: Payload, later: Payload): number {
  const before = prefixSegments(earlier);
  const after = prefixSegments(later);
  let kept = 0;
  while (kept < before.length && before[kept].name === after[kept]?.name && before[kept].text === after[kept]?.text) {
    kept += 1;
  }
  return kept;
}

/** Where a first turn's trailing context starts: the first segment of the item that carries it. */
function stableSegmentCount(payload: Payload): number {
  const segments = prefixSegments(payload);
  const tail = segments.find((segment) => segment.text.includes(TRAILING_CONTEXT));
  expect(tail, "the trailing context reached the payload").toBeDefined();
  return segments.findIndex((segment) => segment.item === tail?.item);
}

describe("two chats of one agent share a prefix and a prompt cache key (#849)", () => {
  let realFetch: typeof globalThis.fetch;

  beforeAll(() => {
    // Stand in the bundled provider plugins directly (zero jiti cost) so
    // provider-owned stream wrappers (Codex developer instructions, xAI
    // prompt-cache affinity, Anthropic system-role/tools cache) run as in production.
    const bundledProviders = providersOf(
      anthropicPlugin,
      anthropicSubscriptionPlugin,
      openaiPlugin,
      openaiCodexPlugin,
      xaiPlugin,
    );
    const findProvider = (provider: string) => {
      const normalized = normalizeProviderId(provider);
      return bundledProviders.find(
        (entry) =>
          normalizeProviderId(entry.id) === normalized ||
          (entry.aliases ?? []).some((alias) => normalizeProviderId(alias) === normalized),
      );
    };
    extraParamsTesting.setProviderRuntimeDepsForTest({
      prepareProviderExtraParams: (params) =>
        findProvider(params.provider)?.prepareExtraParams?.(params.context) ?? undefined,
      wrapProviderStreamFn: (params) => findProvider(params.provider)?.wrapStreamFn?.(params.context) ?? undefined,
      resolveProviderMessagesForward: (params) => findProvider(params.provider)?.messagesForward,
    });
    providerCapabilitiesTesting.setResolveProviderCapabilitiesWithPluginForTest(() => undefined);
  });

  afterAll(() => {
    extraParamsTesting.resetProviderRuntimeDepsForTest();
    providerCapabilitiesTesting.resetDepsForTests();
  });

  beforeEach(() => {
    realFetch = globalThis.fetch;
    globalThis.fetch = ((input: unknown, init?: { headers?: unknown }) => {
      const recorded: Record<string, string> = {};
      const source = init?.headers ?? (input instanceof Request ? input.headers : undefined);
      if (source instanceof Headers) {
        source.forEach((value, key) => {
          recorded[key.toLowerCase()] = value;
        });
      } else if (source && typeof source === "object") {
        for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
          if (typeof value === "string") {
            recorded[key.toLowerCase()] = value;
          }
        }
      }
      lastHeaders = recorded;
      return Promise.resolve(new Response(JSON.stringify({ error: { message: "captured" } }), { status: 400 }));
    }) as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  describe.each(SHAPES)("$label", (shape) => {
    it("shares everything up to the first conversation item, and keeps it on the next turn", async () => {
      const chatA = await capture({ shape, sessionId: "chat-a", messages: firstTurn("Summarise the report.") });
      const chatB = await capture({ shape, sessionId: "chat-b", messages: firstTurn("What is on my calendar?") });
      const chatATurn2 = await capture({
        shape,
        sessionId: "chat-a",
        introducesContext: false,
        messages: secondTurn(shape, "Summarise the report."),
      });

      // Identical through tools, system prompt and time entry: the first byte
      // that differs is in the operator's opening message.
      const opening = prefixSegments(chatA.payload).find((segment) => segment.text.includes("Summarise the report."));
      const difference = firstDifference(chatA.payload, chatB.payload);
      expect(difference?.item, `first difference at ${difference?.name}`).toBe(opening?.item);
      // The next turn keeps all of the first, its trailing context included.
      expect(keptSegments(chatA.payload, chatATurn2.payload)).toBe(prefixSegments(chatA.payload).length);
    });

    if (shape.keyAt) {
      it("sends every chat of the agent under one key, not the chat's session id", async () => {
        const chatA = await capture({ shape, sessionId: "chat-a", messages: firstTurn("Summarise the report.") });
        const chatB = await capture({ shape, sessionId: "chat-b", messages: firstTurn("What is on my calendar?") });
        const chatATurn2 = await capture({
          shape,
          sessionId: "chat-a",
          introducesContext: false,
          messages: secondTurn(shape, "Summarise the report."),
        });

        const key = agentPromptCacheKey({ agentId: "main", provider: shape.provider, modelId: MODEL_ID });
        expect(cacheKeyOf(shape, chatA)).toBe(key);
        expect(cacheKeyOf(shape, chatB)).toBe(key);
        expect(cacheKeyOf(shape, chatATurn2)).toBe(key);
      });

      it("gives another agent, or another model, its own key", async () => {
        const main = await capture({ shape, sessionId: "chat-a", messages: firstTurn("Hello.") });
        const helper = await capture({ shape, sessionId: "chat-b", messages: firstTurn("Hello."), agentId: "helper" });
        const mini = await capture({
          shape,
          sessionId: "chat-c",
          messages: firstTurn("Hello."),
          modelId: OTHER_MODEL_ID,
        });

        expect(cacheKeyOf(shape, helper)).not.toBe(cacheKeyOf(shape, main));
        expect(cacheKeyOf(shape, mini)).not.toBe(cacheKeyOf(shape, main));
      });
    }
  });

  // #867. At attempt start the history merges a chat's consecutive user
  // entries for a provider whose policy asks for it (every OpenAI-compatible
  // Chat Completions provider but OpenAI, and Anthropic), and pi appends the
  // prompt only after that. So a first turn's time entry and opening message
  // went as two messages, which every later turn replays as one: xAI on Chat
  // Completions matched nothing after the system prompt on turn 2. Each turn
  // here goes through the history pipeline and the per-request sanitiser as
  // the run does.
  //
  // #888. The trailing context is now part of what turn 2 keeps: turn 1's copy
  // is persisted where it was sent, replayed as a message of its own (never
  // merged into the operator's), and turn 2, whose context has not changed,
  // appends no new one. On every provider shape turn 2 therefore carries the
  // whole of turn 1 unchanged, which is what the cache and Anthropic's bound
  // thinking blocks both need.
  describe.each(SHAPES)("$label, through the history pipeline and the per-request sanitiser", (shape) => {
    it("sends the whole of turn 1, trailing context included, at the start of turn 2", async () => {
      const policy = resolveTranscriptPolicy({ modelApi: shape.api, provider: shape.provider, modelId: MODEL_ID });
      const [timeEntry, opening] = firstTurn("Summarise the report.");
      const copy = buildAgentTurnContextEntry(TRAILING_CONTEXT);
      const reply = assistantText(shape, "Here is my answer.");

      const turn1 = await capture({
        shape,
        sessionId: "chat-a",
        sanitiser: policy,
        messages: [...(await historyAtAttemptStart(shape, [timeEntry], policy)), opening],
      });
      const turn2 = await capture({
        shape,
        sessionId: "chat-a",
        sanitiser: policy,
        introducesContext: false,
        messages: [
          ...(await historyAtAttemptStart(shape, [timeEntry, opening, copy, reply], policy)),
          userText("And a follow-up."),
        ],
      });

      const turn1Segments = prefixSegments(turn1.payload);
      const kept = keptSegments(turn1.payload, turn2.payload);
      expect(kept, `turn 2 left turn 1 at ${turn1Segments[kept]?.name}`).toBe(turn1Segments.length);
      // The opening message and the context both sit inside what turn 2 keeps,
      // as items of their own.
      const openingAt = turn1Segments.findIndex((segment) => segment.text.includes("Summarise the report."));
      const contextAt = stableSegmentCount(turn1.payload);
      expect(openingAt).toBeGreaterThan(-1);
      expect(openingAt).toBeLessThan(contextAt);
      expect(turn1Segments[openingAt]?.text).not.toContain(TRAILING_CONTEXT);
      // Nothing changed, so turn 2 holds the one copy turn 1 wrote.
      const copies = new Set(
        prefixSegments(turn2.payload)
          .filter((segment) => segment.text.includes(TRAILING_CONTEXT))
          .map((segment) => segment.item),
      );
      expect(copies.size).toBe(1);
    });
  });

  it("names each Codex chat in x-client-request-id: pi-ai keys the connection and its continuation on the chat", async () => {
    const codex = SHAPES[0];
    const chatA = await capture({ shape: codex, sessionId: "chat-a", messages: firstTurn("Hello.") });
    const chatB = await capture({ shape: codex, sessionId: "chat-b", messages: firstTurn("Hello.") });
    expect(chatA.headers["x-client-request-id"]).toBe("chat-a");
    expect(chatB.headers["x-client-request-id"]).toBe("chat-b");
  });

  it("moves Codex standing instructions to input[0] as a developer message so GPT-6.2 caches them", async () => {
    const codex = SHAPES[0];
    const chatA = await capture({ shape: codex, sessionId: "chat-a", messages: firstTurn("Hello.") });
    expect(chatA.payload.instructions).toBe(OPENAI_CODEX_STUB_INSTRUCTIONS);
    const input = chatA.payload.input as Array<{ role?: string; content?: Array<{ type?: string; text?: string }> }>;
    expect(input[0]).toEqual({
      role: "developer",
      content: [{ type: "input_text", text: SYSTEM_PROMPT }],
    });
  });

  // The Codex backend's cache follows the session-id header as well as the body
  // key: with the key shared and the header per chat, mai's second new chat
  // still read 0 (#849). The postinstall patch moves the header with the key,
  // as the official Codex client does; it skips where this tree's pi-ai has not
  // been re-installed with it (pi-ai-codex-session-header.test.ts says why).
  it.skipIf(!piAiPatchApplied(CODEX_SESSION_HEADER_PATCH))(
    "sends both Codex chats of the agent under one session-id header, the agent key, and names each in thread-id",
    async () => {
      const codex = SHAPES[0];
      const key = agentPromptCacheKey({ agentId: "main", provider: codex.provider, modelId: MODEL_ID });
      const chatA = await capture({ shape: codex, sessionId: "chat-a", messages: firstTurn("Hello.") });
      const chatB = await capture({ shape: codex, sessionId: "chat-b", messages: firstTurn("Hello.") });
      expect(chatA.headers["session-id"]).toBe(key);
      expect(chatB.headers["session-id"]).toBe(key);
      expect(chatA.headers["thread-id"]).toBe("chat-a");
      expect(chatB.headers["thread-id"]).toBe("chat-b");
    },
  );

  it("sends no Codex key when retention is none", async () => {
    const codex = SHAPES[0];
    const chatA = await capture({
      shape: codex,
      sessionId: "chat-a",
      messages: firstTurn("Hello."),
      options: { cacheRetention: "none" },
    });
    expect(chatA.payload.prompt_cache_key).toBeUndefined();
  });

  it("gives Anthropic no key or affinity hint at all", async () => {
    const anthropic = SHAPES[SHAPES.length - 1];
    const chatA = await capture({ shape: anthropic, sessionId: "chat-a", messages: firstTurn("Hello.") });
    expect(chatA.payload).not.toHaveProperty("prompt_cache_key");
    expect(chatA.headers).not.toHaveProperty("x-session-affinity");
  });
});
