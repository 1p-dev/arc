import { Agent, type AgentMessage, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { convertToLlm } from "@earendil-works/pi-coding-agent/core/messages";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { Type } from "@sinclair/typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../../extensions/anthropic/index.js";
import { createAnthropicSystemRoleMessagesWrapper } from "../../../../extensions/anthropic/stream.js";
import cliproxyPlugin from "../../../../extensions/cliproxy/index.js";
import { useBundledProviderPlugins } from "../../../../test/helpers/bundled-provider-plugins.js";
import { realCatalogue } from "../../../../test/helpers/models.js";

vi.mock("../../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin, cliproxyPlugin]);
import { buildSystemEntryMessage } from "../../../sessions/system-entry.js";
import { buildTeamChatGuidanceSystemEntry, type TeamChatRecord } from "../../../sessions/team-chat.js";
import { INBOUND_CONTEXT_CUSTOM_TYPE } from "../../../sessions/transcript-records.js";
import { validateAnthropicTurns, validateGeminiTurns } from "../../pi-embedded-helpers.js";
import { sanitizeToolUseResultPairing } from "../../session-transcript-repair.js";
import { formatMidTurnSteerText, MID_TURN_CUSTOM_TYPE } from "../../steering.js";
import { sanitizeToolCallIdsForCloudCodeAssist } from "../../tool-call-id.js";
import { resolveTranscriptPolicy, type TranscriptPolicy } from "../../transcript-policy.js";
import { createAnthropicEffortWrapper } from "../anthropic-stream-wrappers.js";
import { sanitizeSessionHistory } from "../google.js";
import { limitHistoryTurns } from "../history.js";
import { createLiveToolAttach } from "../live-tool-attach.js";
import { createAnthropicNativeCacheControlWrapper } from "../proxy-stream-wrappers.js";
import { createRunToolPlan, type RunToolPlan } from "../run-tool-plan.js";
import { dropThinkingBlocks } from "../thinking.js";
import { attachTrailingModelContext } from "./attach-trailing-model-context.js";
import { resolveAttemptHistoryForTurn } from "./attempt-prompt-isolation.js";
import { wrapStreamFnSanitizeMalformedToolCalls } from "./attempt.js";

/**
 * The cached prefix guard (A-1125-69).
 *
 * Frank, 25 Nov 2026, on the Arc 4.0.38 beta prompt-cache sweep: fix the cache
 * bug "permanently so nothing else can trigger it". The breaks found that night
 * were each one kind of injected turn sending its history, tools or system
 * prompt a little differently from an ordinary turn, such as a system-entry
 * turn that skipped the history image prune (A-1125-68; the prune itself is
 * gone since A-1126, and the real-path replay, attempt.cache-prefix.harness.test.ts,
 * covers answered images).
 * Anthropic's cache reads only a byte-identical prefix, and Claude's thinking
 * blocks are bound to the prefix they were made after (#888), so one such turn
 * re-writes the whole prompt and can strand the next ordinary turn's read.
 *
 * The rule, for every kind of turn the runtime injects: every request of a chat
 * is the request before it with messages appended. Its `tools` and `system` are
 * byte-identical, every message the earlier request sent is sent again
 * identically, and each cache breakpoint of the earlier request sits on content
 * the later one still sends. Each case runs an ordinary turn, the injected
 * turn, then an ordinary turn, and checks every consecutive pair of requests,
 * within runs and across them.
 *
 * Built on the #888 harness (`trailing-context-append-only.test.ts`): pi's real
 * agent loop over a scripted model, messages persisted as the session persists
 * them, the transcript replayed through the runtime's own history pipeline, and
 * the real Anthropic payload captured at onPayload. Asserted in bytes; nothing
 * is dispatched to a provider.
 */

type Payload = Record<string, unknown>;
type PayloadMessage = { role?: unknown; content?: unknown };

const ROW = realCatalogue.where(
  "a direct Anthropic row that takes mid-conversation system messages",
  (row) => row.provider === "anthropic" && row.systemRoleMessages === true,
);
const SYSTEM_PROMPT = "You are Mai, the operator's assistant. Answer briefly.";
const TRAILING = '[Active surfaces: web chat]\n\n[Job "Rollout" status: 1 pending, 0 in progress, 0 done, 0 failed]';
const CACHE_PARAMS = { cache_control: { type: "ephemeral", ttl: "1h" } };
const API_KEY = "sk-ant-api03-cache-prefix-guard-test"; // secret-scan-ok: fake key, nothing is dispatched
const model = {
  id: ROW.id,
  name: ROW.id,
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: true,
  // Images on, so a history image reaches the payload as an image block rather
  // than pi-ai's text placeholder.
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8_192, // secret-scan-ok: model output limit
} as unknown as Model<"anthropic-messages">;

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Thinking stripped before dispatch (the built-in provider) and replayed signed (the binding check applies). */
const POLICIES: Array<{ label: string; policy: () => TranscriptPolicy }> = [
  {
    label: "thinking stripped",
    policy: () => resolveTranscriptPolicy({ modelApi: "anthropic-messages", provider: "anthropic", modelId: ROW.id }),
  },
  {
    label: "thinking replayed signed",
    policy: () => ({
      ...resolveTranscriptPolicy({ modelApi: "anthropic-messages", provider: "anthropic", modelId: ROW.id }),
      dropThinkingBlocks: false,
    }),
  },
];

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason,
    timestamp: Date.now(),
  };
}

function toolCallTurn(
  id: string,
  name = "read",
  args: Record<string, unknown> = { path: `${id}.txt` },
): AssistantMessage {
  return assistant(
    [
      { type: "thinking", thinking: "", thinkingSignature: `signature-${id}` },
      { type: "toolCall", id, name, arguments: args },
    ],
    "toolUse",
  );
}

function answerTurn(text: string): AssistantMessage {
  return assistant(
    [
      { type: "thinking", thinking: "", thinkingSignature: `signature-${text.length}` },
      { type: "text", text },
    ],
    "stop",
  );
}

function completed(message: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
  stream.end();
  return stream;
}

const readTool = {
  name: "read",
  label: "Read",
  description: "Read a file from the workspace.",
  parameters: Type.Object({ path: Type.String() }),
  execute: async (_id: string, args: unknown) => ({
    content: [{ type: "text" as const, text: `contents of ${(args as { path: string }).path}` }],
    details: {},
  }),
} satisfies AgentTool;

const webSearchTool = {
  name: "web_search",
  label: "Web search",
  description: "Search the web.",
  parameters: Type.Object({ query: Type.String() }),
  execute: async () => ({ content: [{ type: "text" as const, text: "no results" }], details: {} }),
} satisfies AgentTool;

/** The tools a chat sends, and the run tool plan its cache wrapper reads. */
type ToolSet = { tools: () => AgentTool[]; names: Set<string>; plan?: RunToolPlan; bind?: (agent: Agent) => void };

const PLAIN_TOOLS: ToolSet = { tools: () => [readTool], names: new Set(["read"]) };

/**
 * A declared deferred universe, as a flagged Anthropic run has one: `read` and
 * `tools_load` in the kernel, `web_search` declared `defer_loading` from the
 * first request. `tools_load` answers a first load with the name and a repeat
 * with `alreadyPresent`, as the real tool does, and runs through the live
 * attach the run wraps it in (`live-tool-attach.test.ts`, setupPlanned).
 */
function plannedTools(): ToolSet {
  const plan = createRunToolPlan({
    kernel: ["read", "tools_load"],
    deferred: ["web_search"],
    enabled: true,
    fingerprint: "fp-cache-guard",
  });
  const attach = createLiveToolAttach<{ name: string; execute?: (...args: never[]) => unknown }>({
    resolveDefs: () => [],
    allowedToolNames: new Set(["read", "tools_load"]),
    loadableToolNames: new Set(["web_search"]),
    toolPlan: plan,
    runId: "run-cache-guard",
  });
  let loads = 0;
  const toolsLoadTool = {
    name: "tools_load",
    label: "Load tools",
    description: "Load deferred tools by name.",
    parameters: Type.Object({ tools: Type.Array(Type.String()) }),
    execute: async () => {
      loads += 1;
      return loads === 1
        ? {
            content: [{ type: "text" as const, text: "loaded web_search" }],
            details: { status: "ok", loaded: ["web_search"] },
            addedToolNames: ["web_search"],
          }
        : {
            content: [{ type: "text" as const, text: "web_search is already loaded" }],
            details: { status: "ok", loaded: [], alreadyPresent: ["web_search"] },
          };
    },
  };
  const wrapped = attach.wrapTools([readTool, toolsLoadTool] as never) as unknown as AgentTool[];
  return {
    tools: () => [...wrapped, webSearchTool],
    names: new Set(["read", "tools_load", "web_search"]),
    plan,
    bind: (agent) => attach.setAgent(agent as never),
  };
}

/** The provider half of the stack `run/attempt.ts` builds for a direct Anthropic model, in its order. */
function providerStack(policy: TranscriptPolicy, toolSet: ToolSet, sidekickEntriesHidden = false): StreamFn {
  let fn: StreamFn = streamSimple as unknown as StreamFn;
  fn = createAnthropicNativeCacheControlWrapper(fn, CACHE_PARAMS, toolSet.plan);
  fn = createAnthropicEffortWrapper(fn, "high");
  fn = createAnthropicSystemRoleMessagesWrapper(fn);
  if (policy.dropThinkingBlocks) {
    const inner = fn;
    fn = (m, context, options) =>
      inner(m, { ...context, messages: dropThinkingBlocks(context.messages as AgentMessage[]) } as never, options);
  }
  const mode = policy.toolCallIdMode;
  if (policy.sanitizeToolCallIds && mode) {
    const inner = fn;
    fn = (m, context, options) =>
      inner(
        m,
        {
          ...context,
          messages: sanitizeToolCallIdsForCloudCodeAssist(context.messages as AgentMessage[], mode),
        } as never,
        options,
      );
  }
  return wrapStreamFnSanitizeMalformedToolCalls(fn, toolSet.names, policy, {
    dropOperatorDeviceEntries: sidekickEntriesHidden,
  });
}

async function capturePayload(stack: StreamFn, context: Parameters<StreamFn>[1]): Promise<Payload> {
  let captured: Payload | undefined;
  try {
    const stream = await stack(
      model as never,
      { ...context, tools: context.tools ?? [] } as never,
      {
        apiKey: API_KEY,
        onPayload: (payload: unknown) => {
          captured ??= JSON.parse(JSON.stringify(payload)) as Payload;
        },
      } as never,
    );
    await stream.result();
  } catch {
    // The transport is deliberately absent; the payload is what matters.
  }
  expect(captured, "the request built no payload").toBeDefined();
  return captured as Payload;
}

/** A hidden custom record, as `AgentSession.sendCustomMessage` and the mid-turn steer write one. */
type CustomRecord = {
  role: "custom";
  customType: string;
  content: string;
  display: boolean;
  details?: Record<string, unknown>;
  timestamp: number;
};

function customRecord(customType: string, content: string, details: Record<string, unknown>): CustomRecord {
  return { role: "custom", customType, content, display: false, details, timestamp: Date.now() };
}

/** One turn of a chat: what the run is handed, and what the scripted model answers. */
type Turn = {
  label: string;
  prompt: string | AgentMessage;
  script: AssistantMessage[];
  /** The turn's input is a typed system entry, as `run/attempt.ts`'s `inputSystemEntry`. */
  inputSystemEntry?: true;
  /** Written ahead of the prompt with `triggerTurn: false`, as the inbound request context is. */
  before?: CustomRecord[];
  /** Queued before the prompt, as `run/attempt.ts` queues a teammate delivery's guidance. */
  steer?: AgentMessage[];
  /** Steered into the loop while the model answers call `atCall` (0-based), as a mid-turn message is. */
  midTurn?: { atCall: number; message: AgentMessage };
  /** True for a stranger, voice caller or non-owner turn whose model may not read operator device entries (#810). */
  sidekickEntriesHidden?: boolean;
};

type CapturedRequest = { label: string; payload: Payload };

/**
 * One run: pi's loop over a scripted model, every request captured at
 * onPayload, every message persisted the way `AgentSession` persists it
 * (custom records as custom message entries), and pi-coding-agent's own
 * `convertToLlm`, so a custom record reaches the model as the session sends it.
 */
async function runOnce(params: {
  policy: TranscriptPolicy;
  toolSet: ToolSet;
  history: AgentMessage[];
  transcript: SessionManager;
  turn: Turn;
  runId: string;
}): Promise<CapturedRequest[]> {
  const { turn, transcript } = params;
  const stack = providerStack(params.policy, params.toolSet, turn.sidekickEntriesHidden === true);
  const requests: CapturedRequest[] = [];
  let call = 0;
  // Assigned before the first call; the stream function only runs inside prompt().
  let agent: Agent | undefined;
  const streamFn: StreamFn = async (_model, context) => {
    requests.push({ label: `${turn.label}, call ${call + 1}`, payload: await capturePayload(stack, context) });
    const reply = turn.script[call];
    if (turn.midTurn && turn.midTurn.atCall === call) {
      agent?.steer(turn.midTurn.message);
    }
    call += 1;
    if (!reply) {
      throw new Error(`the script for ${turn.label} has no reply for call ${call}`);
    }
    return completed(reply);
  };
  agent = new Agent({
    initialState: { model, systemPrompt: SYSTEM_PROMPT, tools: params.toolSet.tools(), messages: params.history },
    streamFn,
    convertToLlm,
  });
  params.toolSet.bind?.(agent);
  agent.subscribe((event) => {
    if (event.type !== "message_end") {
      return;
    }
    const message = event.message as { role?: unknown };
    if (message.role === "custom") {
      const record = event.message as unknown as CustomRecord;
      transcript.appendCustomMessageEntry(record.customType, record.content, record.display, record.details);
    } else if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
      transcript.appendMessage(event.message as never);
    }
  });
  for (const record of turn.before ?? []) {
    agent.state.messages.push(record as unknown as AgentMessage);
    transcript.appendCustomMessageEntry(record.customType, record.content, record.display, record.details);
  }
  for (const message of turn.steer ?? []) {
    agent.steer(message);
  }
  attachTrailingModelContext(agent, { runId: params.runId, trailingModelContext: TRAILING });
  if (typeof turn.prompt === "string") {
    await agent.prompt(turn.prompt);
  } else {
    await agent.prompt(turn.prompt);
  }
  expect(call, `${turn.label} left scripted replies unused`).toBe(turn.script.length);
  return requests;
}

/**
 * Everything `run/attempt.ts` puts between the session file and pi's state.
 * The transcript is read through JSON, as a run reads the session file.
 */
async function replay(transcript: SessionManager, policy: TranscriptPolicy, turn: Turn): Promise<AgentMessage[]> {
  const fromFile = JSON.parse(JSON.stringify(transcript.buildSessionContext().messages)) as AgentMessage[];
  const prior = await sanitizeSessionHistory({
    messages: resolveAttemptHistoryForTurn({
      messages: fromFile,
      sidekickEntriesHidden: turn.sidekickEntriesHidden === true,
    }),
    modelApi: model.api,
    modelId: model.id,
    provider: model.provider,
    sessionManager: SessionManager.inMemory(),
    sessionId: "cache-prefix-guard",
    policy,
  });
  const validatedGemini = policy.validateGeminiTurns ? validateGeminiTurns(prior) : prior;
  const validated = policy.validateAnthropicTurns ? validateAnthropicTurns(validatedGemini) : validatedGemini;
  const limited = limitHistoryTurns(validated, 20);
  const history = policy.repairToolUseResultPairing ? sanitizeToolUseResultPairing(limited) : limited;
  return history;
}

/** Every request of a chat, in order: each turn replays the transcript the turns before it wrote. */
async function chat(params: {
  policy: TranscriptPolicy;
  turns: Turn[];
  toolSet?: ToolSet;
  seed?: (transcript: SessionManager) => void;
}): Promise<CapturedRequest[]> {
  const transcript = SessionManager.inMemory();
  params.seed?.(transcript);
  const toolSet = params.toolSet ?? PLAIN_TOOLS;
  const requests: CapturedRequest[] = [];
  for (const [index, turn] of params.turns.entries()) {
    requests.push(
      ...(await runOnce({
        policy: params.policy,
        toolSet,
        history: await replay(transcript, params.policy, turn),
        transcript,
        turn,
        runId: `run-${index + 1}`,
      })),
    );
  }
  return requests;
}

/**
 * A payload's messages as the prefix match reads them: cache markers are
 * request metadata, not cached content, and a string is the shorthand for one
 * text block.
 */
function serialisedMessages(payload: Payload): string[] {
  const messages = (Array.isArray(payload.messages) ? payload.messages : []) as PayloadMessage[];
  return messages.map((message) => {
    const content =
      typeof message.content === "string" ? [{ type: "text", text: message.content }] : (message.content as unknown[]);
    return JSON.stringify({
      role: message.role,
      content: (content ?? []).map((block) => {
        const { cache_control: _marker, ...rest } = block as Record<string, unknown>;
        return rest;
      }),
    });
  });
}

/** The indexes of the messages carrying a cache breakpoint. */
function markedMessageIndexes(payload: Payload): number[] {
  const messages = (Array.isArray(payload.messages) ? payload.messages : []) as PayloadMessage[];
  return messages.flatMap((message, index) =>
    Array.isArray(message.content) &&
    message.content.some((block) => (block as Record<string, unknown> | undefined)?.cache_control)
      ? [index]
      : [],
  );
}

/** The rule itself, for one pair of consecutive requests. */
function expectCachedPrefixKept(earlier: CapturedRequest, later: CapturedRequest): void {
  const pair = `"${later.label}" after "${earlier.label}"`;
  expect(JSON.stringify(later.payload.tools), `${pair}: the tools changed`).toBe(JSON.stringify(earlier.payload.tools));
  expect(JSON.stringify(later.payload.system), `${pair}: the system prompt changed`).toBe(
    JSON.stringify(earlier.payload.system),
  );
  const before = serialisedMessages(earlier.payload);
  const after = serialisedMessages(later.payload);
  expect(after.length, `${pair}: nothing was appended`).toBeGreaterThan(before.length);
  expect(after.slice(0, before.length), `${pair}: an earlier message was edited`).toEqual(before);
  const marked = markedMessageIndexes(earlier.payload);
  expect(marked.length, `"${earlier.label}" carries no message breakpoint`).toBeGreaterThan(0);
  for (const index of marked) {
    expect(after[index], `${pair}: the breakpoint on message ${index} is not read back`).toBe(before[index]);
  }
}

function expectEveryRequestAppendOnly(requests: CapturedRequest[]): void {
  expect(requests.length).toBeGreaterThan(2);
  expect(requests[0]?.payload.system, "the request carries no system prompt").toBeDefined();
  for (let index = 1; index < requests.length; index += 1) {
    expectCachedPrefixKept(requests[index - 1], requests[index]);
  }
}

const ordinary = (label: string, prompt: string): Turn => ({
  label,
  prompt,
  script: [toolCallTurn(`call_${label.replace(/\W+/g, "_")}`), answerTurn(`Done: ${prompt}`)],
});

const TEAMMATE: TeamChatRecord = {
  threadId: "thread-rhymes",
  fromAgentId: "general",
  fromSessionKey: "agent:general:subagent:rhymes",
  toAgentId: "main",
  deliveryMode: "wake",
  direction: "incoming",
};

const timeBlock = (time: string): CustomRecord =>
  customRecord(INBOUND_CONTEXT_CUSTOM_TYPE, `[system] time: ${time} 25/Nov/2026 UTC [/system]`, {
    source: "request_context",
  });

describe("the cached prefix is append-only for every kind of injected turn (A-1125-69)", () => {
  let realFetch: typeof globalThis.fetch;

  beforeEach(() => {
    realFetch = globalThis.fetch;
    // pi-ai awaits onPayload before sending, so the capture is complete by the
    // time the transport is asked for.
    globalThis.fetch = (() => Promise.reject(new Error("payload captured"))) as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  describe.each(POLICIES)("with $label", ({ policy: policyOf }) => {
    it("a session-end notice leaves the cached prefix byte-identical", async () => {
      const requests = await chat({
        policy: policyOf(),
        turns: [
          ordinary("turn N", "Read notes.txt and summarise it."),
          {
            label: "turn N+1 (session-end notice)",
            prompt: buildSystemEntryMessage({
              type: "session-end",
              text: 'Session "rhymes" ended: completed.',
              now: 1_000,
            }) as AgentMessage,
            script: [answerTurn("Noted: rhymes is done.")],
          },
          ordinary("turn N+2", "What next?"),
        ],
      });
      expectEveryRequestAppendOnly(requests);
    });

    it("a time block in the inbound context leaves the cached prefix byte-identical", async () => {
      const requests = await chat({
        policy: policyOf(),
        turns: [
          { ...ordinary("turn N", "Read notes.txt and summarise it."), before: [timeBlock("9:41:00pm")] },
          {
            label: "turn N+1 (new time block)",
            prompt: "Is it late?",
            before: [timeBlock("11:58:30pm")],
            script: [answerTurn("Nearly midnight.")],
          },
          { ...ordinary("turn N+2", "What next?"), before: [timeBlock("11:59:10pm")] },
        ],
      });
      expectEveryRequestAppendOnly(requests);
      // The time blocks reached the model, so the case is not vacuous.
      const last = (requests.at(-1) as CapturedRequest).payload;
      expect(JSON.stringify(last)).toContain("[system] time: 11:58:30pm");
    });

    it("a teammate's message and its guidance leave the cached prefix byte-identical", async () => {
      const guidance = buildTeamChatGuidanceSystemEntry({ teamChat: TEAMMATE, idempotencyKey: "run-2:guidance" });
      expect(guidance).toBeDefined();
      const requests = await chat({
        policy: policyOf(),
        turns: [
          ordinary("turn N", "Ask Sam for three rhymes with cat."),
          {
            label: "turn N+1 (teammate message)",
            prompt: {
              role: "user",
              content: "bat, hat, mat",
              timestamp: Date.now(),
              teamChat: TEAMMATE,
              provenance: { kind: "inter_session", sourceTool: "teammate" },
            } as unknown as AgentMessage,
            steer: [guidance as AgentMessage],
            script: [answerTurn("Sam answered.")],
          },
          ordinary("turn N+2", "What did Sam say?"),
        ],
      });
      expectEveryRequestAppendOnly(requests);
    });

    it("a mid-turn steer leaves the cached prefix byte-identical", async () => {
      const requests = await chat({
        policy: policyOf(),
        turns: [
          ordinary("turn N", "Read notes.txt and summarise it."),
          {
            label: "turn N+1 (mid-turn steer)",
            prompt: "Read plan.txt.",
            midTurn: {
              atCall: 0,
              message: customRecord(MID_TURN_CUSTOM_TYPE, formatMidTurnSteerText("Also check the dates."), {
                source: "user",
              }) as unknown as AgentMessage,
            },
            script: [toolCallTurn("call_plan"), answerTurn("Read it; the dates hold.")],
          },
          ordinary("turn N+2", "What next?"),
        ],
      });
      expectEveryRequestAppendOnly(requests);
      expect(JSON.stringify((requests.at(-1) as CapturedRequest).payload)).toContain("Also check the dates.");
    });

    it("a tool load, first or repeat, never changes anything before the last cache breakpoint", async () => {
      const requests = await chat({
        policy: policyOf(),
        toolSet: plannedTools(),
        turns: [
          ordinary("turn N", "Read notes.txt and summarise it."),
          {
            label: "turn N+1 (tools_load, then again)",
            prompt: "Search the web for the release notes.",
            script: [
              toolCallTurn("call_load_1", "tools_load", { tools: ["web_search"] }),
              toolCallTurn("call_load_2", "tools_load", { tools: ["web_search"] }),
              answerTurn("Loaded web_search."),
            ],
          },
          ordinary("turn N+2", "What next?"),
        ],
      });
      expectEveryRequestAppendOnly(requests);
      // The universe was declared from the first request, and the load was read.
      for (const { label, payload } of requests) {
        const tools = (payload.tools ?? []) as Array<Record<string, unknown>>;
        expect(
          tools.find((tool) => tool.name === "web_search")?.defer_loading,
          `${label} did not declare web_search deferred`,
        ).toBe(true);
      }
      expect(JSON.stringify((requests.at(-1) as CapturedRequest).payload)).toContain('"tool_reference"');
    });

    it("hidden operator-device entries keep the same history shape and stay byte-identical across hidden turns (#810)", async () => {
      const requests = await chat({
        policy: policyOf(),
        seed: (transcript) => {
          transcript.appendMessage(
            buildSystemEntryMessage({
              type: "sidekick-mode-changed",
              text: "[Sidekick on Sam's PC: Full access]",
              rollupKey: "sidekick-mode:n-pc",
              modelContextLimit: 1,
              data: { nodeId: "n-pc", computer: "Sam's PC", mode: "full-access" },
              now: 1_000,
            }) as never,
          );
          transcript.appendMessage({ role: "user", content: "Check the build.", timestamp: 1_001 } as never);
          transcript.appendMessage(answerTurn("Build is green.") as never);
          transcript.appendMessage(
            buildSystemEntryMessage({
              type: "gateway-restart",
              text: "Gateway restarted cleanly.",
              now: 1_002,
            }) as never,
          );
        },
        turns: [
          { label: "owner turn", prompt: "Owner follow-up.", script: [answerTurn("Owner reply.")] },
          {
            label: "hidden turn 1",
            prompt: "Stranger question.",
            sidekickEntriesHidden: true,
            script: [answerTurn("Stranger reply 1.")],
          },
          {
            label: "hidden turn 2",
            prompt: "Another stranger question.",
            sidekickEntriesHidden: true,
            script: [answerTurn("Stranger reply 2.")],
          },
        ],
      });

      const [ownerReq, hiddenReq1, hiddenReq2] = requests;
      expect(ownerReq).toBeDefined();
      expect(hiddenReq1).toBeDefined();
      expect(hiddenReq2).toBeDefined();

      // Privacy: no device details leak on hidden turns.
      expect(JSON.stringify(hiddenReq1.payload)).not.toContain("Sidekick");
      expect(JSON.stringify(hiddenReq1.payload)).not.toContain("Sam's PC");
      expect(JSON.stringify(hiddenReq1.payload)).not.toContain("Full access");

      // History shape stays identical between the owner turn and the hidden turn:
      // the device entry slot stays in place, so later messages (including the
      // later gateway-restart system entry) do not shift index or gain the
      // one-time system explanation.
      const ownerMessages = serialisedMessages(ownerReq.payload);
      const hiddenMessages1 = serialisedMessages(hiddenReq1.payload);
      expect(hiddenMessages1.length).toBeGreaterThan(ownerMessages.length);
      expect(hiddenMessages1.slice(1, ownerMessages.length)).toEqual(ownerMessages.slice(1));

      // Consecutive hidden turns keep the entire cached prefix byte-identical.
      expectCachedPrefixKept(hiddenReq1, hiddenReq2);
    });
  });

  it.todo(
    "a tool-free notice turn keeps the session's tool block (next item: prove why session-end turns kept theirs)",
  );
});
