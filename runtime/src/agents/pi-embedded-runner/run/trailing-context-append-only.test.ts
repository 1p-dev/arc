import { Agent, type AgentMessage, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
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
import { validateAnthropicTurns, validateGeminiTurns } from "../../pi-embedded-helpers.js";
import { installSessionToolResultGuard } from "../../session-tool-result-guard.js";
import { sanitizeToolUseResultPairing } from "../../session-transcript-repair.js";
import { SYSTEM_MESSAGE_MODEL_EXPLANATION } from "../../system-message-context.js";
import { sanitizeToolCallIdsForCloudCodeAssist } from "../../tool-call-id.js";
import { resolveTranscriptPolicy, type TranscriptPolicy } from "../../transcript-policy.js";
import { createAnthropicEffortWrapper } from "../anthropic-stream-wrappers.js";
import { sanitizeSessionHistory } from "../google.js";
import { limitHistoryTurns } from "../history.js";
import { createAnthropicNativeCacheControlWrapper } from "../proxy-stream-wrappers.js";
import { dropThinkingBlocks } from "../thinking.js";
import { attachTrailingModelContext } from "./attach-trailing-model-context.js";
import { wrapStreamFnSanitizeMalformedToolCalls } from "./attempt.js";

/**
 * #888: the trailing model context is append-only.
 *
 * Claude Opus 5.5, Fable 5.1 and Sonnet 5.5 bind every thinking block to the
 * exact prefix that preceded it when it was made, and the prompt cache reads
 * only a byte-identical prefix. So every request of a chat must be the request
 * before it with messages appended, and nothing else: within a run (the calls
 * of one tool loop) and across runs (the next run replays the transcript).
 * The per-call trailing copy broke both: call N's copy was gone from in front
 * of the assistant turn it produced by call N+1, and the transcript never held
 * one at all.
 *
 * These drive pi's real agent loop with a scripted model, persist the loop's
 * messages the way the session does, replay the transcript through the
 * runtime's own history pipeline, and capture the real Anthropic payloads at
 * onPayload. Nothing is dispatched.
 *
 * Only modules that predate the fix are imported, so the file runs against
 * the old code too, where every assertion below on consecutive requests fails.
 */

type Payload = Record<string, unknown>;
type PayloadMessage = { role?: unknown; content?: unknown };

const ROW = realCatalogue.where(
  "a direct Anthropic row that takes mid-conversation system messages",
  (row) => row.provider === "anthropic" && row.systemRoleMessages === true,
);
const TRAILING = '[Active surfaces: web chat]\n\n[Job "Rollout" status: 1 pending, 0 in progress, 0 done, 0 failed]';
const CHANGED_TRAILING =
  '[Active surfaces: web chat]\n\n[Job "Rollout" status: 0 pending, 0 in progress, 1 done, 0 failed]';
const RULES = "[Active conversation mode: Speak back]";
const QUOTED = '[Active surfaces: browser; looking at "Basket" (shop.example)]';
const CACHE_PARAMS = { cache_control: { type: "ephemeral", ttl: "1h" } };
const API_KEY = "sk-ant-api03-trailing-append-only-test"; // secret-scan-ok: fake key, nothing is dispatched

const model = {
  id: ROW.id,
  name: ROW.id,
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: true,
  input: ["text"],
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

/**
 * The two ways a Claude row can treat thinking today: the built-in providers
 * strip every block before dispatch (`dropThinkingBlockModelHints`), and any
 * other provider id on the Anthropic API replays them signed. The second is
 * where the binding check fires; both must stay append-only.
 */
const POLICIES: Array<{ label: string; policy: () => TranscriptPolicy }> = [
  {
    label: "thinking stripped (the built-in anthropic provider)",
    policy: () => resolveTranscriptPolicy({ modelApi: "anthropic-messages", provider: "anthropic", modelId: ROW.id }),
  },
  {
    label: "thinking replayed signed (the binding check applies)",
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

/** A tool round: a signed thinking block, then the call. */
function toolCallTurn(id: string): AssistantMessage {
  return assistant(
    [
      { type: "thinking", thinking: "", thinkingSignature: `signature-${id}` },
      { type: "toolCall", id, name: "read", arguments: { path: `${id}.txt` } },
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

/**
 * A local teammate send, as the real `teammate` tool answers one: the result
 * carries the outgoing descriptor the tool-result guard turns into the
 * transcript copy the UI draws its card from.
 */
const teammateTool = {
  name: "teammate",
  label: "Teammate",
  description: "Send a message to a teammate.",
  parameters: Type.Object({ action: Type.String(), sessionKey: Type.String(), message: Type.String() }),
  execute: async (_id: string, args: unknown) => {
    const { sessionKey, message } = args as { sessionKey: string; message: string };
    return {
      content: [{ type: "text" as const, text: JSON.stringify({ status: "accepted", sessionKey }) }],
      details: {
        status: "accepted",
        teamChatMessages: [
          {
            message,
            teamChat: {
              threadId: "thread-rhymes",
              fromAgentId: "main",
              fromSessionKey: "agent:main:main",
              toAgentId: "general",
              toSessionKey: sessionKey,
              deliveryMode: "wake",
              direction: "outgoing",
            },
            provenance: { kind: "inter_session", sourceSessionKey: "agent:main:main", sourceTool: "teammate" },
          },
        ],
      },
    };
  },
} satisfies AgentTool;

/**
 * The provider half of the stack `run/attempt.ts` builds for a direct
 * Anthropic model, in its order: the per-call transcript sanitiser outermost,
 * the per-call tool-call id sanitiser under it (the history pipeline applies
 * the same one when the transcript is replayed), the thinking strip when the
 * policy asks for one, then the system role, effort and cache wrappers over
 * pi-ai's own serialiser.
 */
function providerStack(policy: TranscriptPolicy): StreamFn {
  let fn: StreamFn = streamSimple as unknown as StreamFn;
  fn = createAnthropicNativeCacheControlWrapper(fn, CACHE_PARAMS);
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
  return wrapStreamFnSanitizeMalformedToolCalls(fn, new Set(["read", "teammate"]), policy);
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

/**
 * One run: pi's loop over a scripted model, every request captured at
 * onPayload, every message persisted the way `AgentSession` persists it.
 */
async function runOnce(params: {
  policy: TranscriptPolicy;
  history: AgentMessage[];
  transcript: SessionManager;
  trailing: string;
  quoted?: string;
  prompt: string | AgentMessage;
  /** Queued before the prompt, as `run/attempt.ts` queues a teammate delivery's guidance. */
  steer?: AgentMessage[];
  script: AssistantMessage[];
  runId: string;
  /**
   * Clone the loop's messages before every call, as pi-coding-agent's session
   * does: its `transformContext` runs the extensions' context hook on
   * `structuredClone(messages)` (`ExtensionRunner.emitContext`), on every call,
   * whether or not an extension listens.
   */
  cloneContext?: boolean;
}): Promise<Payload[]> {
  const stack = providerStack(params.policy);
  const payloads: Payload[] = [];
  let call = 0;
  const streamFn: StreamFn = async (_model, context) => {
    payloads.push(await capturePayload(stack, context));
    const reply = params.script[call];
    call += 1;
    if (!reply) {
      throw new Error(`the script has no reply for call ${call}`);
    }
    return completed(reply);
  };
  const agent = new Agent({
    initialState: { model, tools: [readTool, teammateTool], messages: params.history },
    streamFn,
    ...(params.cloneContext ? { transformContext: async (messages: AgentMessage[]) => structuredClone(messages) } : {}),
  });
  agent.subscribe((event) => {
    if (event.type !== "message_end") {
      return;
    }
    const role = (event.message as { role?: unknown }).role;
    if (role === "user" || role === "assistant" || role === "toolResult") {
      params.transcript.appendMessage(event.message as never);
    }
  });
  for (const message of params.steer ?? []) {
    agent.steer(message);
  }
  attachTrailingModelContext(agent, {
    runId: params.runId,
    trailingModelContext: params.trailing,
    ...(params.quoted ? { trailingQuotedContext: params.quoted } : {}),
  });
  if (typeof params.prompt === "string") {
    await agent.prompt(params.prompt);
  } else {
    await agent.prompt(params.prompt);
  }
  return payloads;
}

/** Everything `run/attempt.ts` puts between the session file and pi's state. */
async function replay(transcript: SessionManager, policy: TranscriptPolicy): Promise<AgentMessage[]> {
  const prior = await sanitizeSessionHistory({
    messages: transcript.buildSessionContext().messages,
    modelApi: model.api,
    modelId: model.id,
    provider: model.provider,
    sessionManager: SessionManager.inMemory(),
    sessionId: "trailing-append-only",
    policy,
  });
  const validatedGemini = policy.validateGeminiTurns ? validateGeminiTurns(prior) : prior;
  const validated = policy.validateAnthropicTurns ? validateAnthropicTurns(validatedGemini) : validatedGemini;
  const limited = limitHistoryTurns(validated, 20);
  return policy.repairToolUseResultPairing ? sanitizeToolUseResultPairing(limited) : limited;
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

/** The serialised messages before the first assistant turn of a payload. */
function prefixBeforeFirstAssistant(payload: Payload): string[] {
  const messages = serialisedMessages(payload);
  const firstAssistant = messages.findIndex((message) => JSON.parse(message).role === "assistant");
  return firstAssistant < 0 ? messages : messages.slice(0, firstAssistant);
}

function textsOf(payload: Payload): string[] {
  return serialisedMessages(payload).map((message) => {
    const parsed = JSON.parse(message) as { content: Array<{ text?: string }> };
    return parsed.content.map((block) => block.text ?? "").join("\n");
  });
}

function copiesIn(payload: Payload, text: string): number {
  return textsOf(payload).filter((body) => body.includes(text)).length;
}

/** The index of the message carrying the payload's final message breakpoint. */
function finalBreakpointIndex(payload: Payload): number {
  const messages = (Array.isArray(payload.messages) ? payload.messages : []) as PayloadMessage[];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const content = messages[index]?.content;
    if (Array.isArray(content) && content.some((block) => (block as Record<string, unknown>)?.cache_control)) {
      return index;
    }
  }
  return -1;
}

describe("the trailing context is append-only (#888)", () => {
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
    const toolLoop = () => [toolCallTurn("call_a"), toolCallTurn("call_b"), answerTurn("Both files summarised.")];

    it("keeps the prefix before the first assistant turn byte-identical across the calls of one run", async () => {
      const policy = policyOf();
      const payloads = await runOnce({
        policy,
        history: [],
        transcript: SessionManager.inMemory(),
        trailing: TRAILING,
        prompt: "Read both files and summarise them.",
        script: toolLoop(),
        runId: "run-within",
      });

      expect(payloads).toHaveLength(3);
      const first = prefixBeforeFirstAssistant(payloads[1]);
      expect(prefixBeforeFirstAssistant(payloads[0])).toEqual(first);
      expect(prefixBeforeFirstAssistant(payloads[2])).toEqual(first);
      // The context the first call read is still there, in front of the
      // assistant turn it produced, and the model reads it once.
      expect(first.some((message) => message.includes("[Active surfaces: web chat]"))).toBe(true);
      for (const payload of payloads) {
        expect(copiesIn(payload, "[Active surfaces: web chat]")).toBe(1);
      }
    });

    it("makes every request of the run the one before it with messages appended", async () => {
      const policy = policyOf();
      const payloads = await runOnce({
        policy,
        history: [],
        transcript: SessionManager.inMemory(),
        trailing: TRAILING,
        prompt: "Read both files and summarise them.",
        script: toolLoop(),
        runId: "run-appended",
      });

      for (let index = 1; index < payloads.length; index += 1) {
        const earlier = serialisedMessages(payloads[index - 1]);
        const later = serialisedMessages(payloads[index]);
        expect(later.slice(0, earlier.length), `request ${index} edited request ${index - 1}`).toEqual(earlier);
      }
    });

    it("sends the operator's words as a user turn and the context apart from them", async () => {
      const payloads = await runOnce({
        policy: policyOf(),
        history: [],
        transcript: SessionManager.inMemory(),
        trailing: TRAILING,
        prompt: "Read both files and summarise them.",
        script: toolLoop(),
        runId: "run-roles",
      });

      const messages = (payloads[2].messages ?? []) as PayloadMessage[];
      const texts = textsOf(payloads[2]);
      const operator = texts.findIndex((text) => text.includes("Read both files and summarise them."));
      const copy = texts.findIndex((text) => text.includes("[Active surfaces: web chat]"));
      expect(operator).toBeGreaterThan(-1);
      expect(copy).toBe(operator + 1);
      expect(messages[operator]?.role).toBe("user");
      expect(texts[operator]).not.toContain("[Active surfaces");
      // Promoted where the row takes mid-conversation system messages: it
      // follows a user turn and precedes the assistant reply.
      expect(messages[copy]?.role).toBe("system");
    });

    it("writes what quotes somebody and the rules as two copies, each only when its own text changes", async () => {
      const policy = policyOf();
      const transcript = SessionManager.inMemory();
      const turn = async (prompt: string, quoted: string, trailing: string, script: AssistantMessage[]) =>
        await runOnce({
          policy,
          history: transcript.getEntries().length > 0 ? await replay(transcript, policy) : [],
          transcript,
          trailing,
          quoted,
          prompt,
          script,
          runId: `run-${prompt}`,
        });
      const rolesOf = (payload: Payload) => (payload.messages as PayloadMessage[]).map(({ role }) => role);
      const newOf = (payload: Payload, before: number) => rolesOf(payload).slice(before);
      const TAB = QUOTED.replace("Basket", "Checkout");

      const first = await turn("Read both files.", QUOTED, RULES, toolLoop());
      // The rules last, where they still follow a user turn and end the request.
      expect(rolesOf(first[0])).toEqual(["user", "user", "system"]);
      expect(textsOf(first[0])[1]).toContain(QUOTED);
      expect(textsOf(first[0])[2]).toContain(RULES);
      // The cache marker stays on the operator's message, in front of both new copies.
      expect(finalBreakpointIndex(first[0])).toBe(0);
      expect(copiesIn(first[2], QUOTED) + copiesIn(first[2], RULES)).toBe(2);

      let sent = first.at(-1) as Payload;
      for (const [prompt, quoted, rules, roles] of [
        ["Nothing changed.", QUOTED, RULES, ["user"]],
        ["A tab opened.", TAB, RULES, ["user", "user"]],
        ["The mode ended.", TAB, "## Component versions", ["user", "system"]],
        ["Both changed.", QUOTED, RULES, ["user", "user", "system"]],
      ] as const) {
        const [payload] = await turn(prompt, quoted, rules, [answerTurn(prompt)]);
        const before = serialisedMessages(sent);
        // Every earlier request, replayed as it was sent; then the last reply, the new message and its new copies.
        expect(serialisedMessages(payload).slice(0, before.length), prompt).toEqual(before);
        expect(newOf(payload, before.length), prompt).toEqual(["assistant", ...roles]);
        expect(finalBreakpointIndex(payload), prompt).toBe(before.length + 1);
        sent = payload;
      }
    });

    it("replays the whole of the previous run in front of the next one", async () => {
      const policy = policyOf();
      const transcript = SessionManager.inMemory();
      const first = await runOnce({
        policy,
        history: [],
        transcript,
        trailing: TRAILING,
        prompt: "Read both files and summarise them.",
        script: toolLoop(),
        runId: "run-one",
      });
      const second = await runOnce({
        policy,
        history: await replay(transcript, policy),
        transcript,
        trailing: TRAILING,
        prompt: "Now compare them.",
        script: [answerTurn("They agree.")],
        runId: "run-two",
      });

      const lastOfFirst = serialisedMessages(first.at(-1) as Payload);
      const firstOfSecond = serialisedMessages(second[0]);
      expect(firstOfSecond.slice(0, lastOfFirst.length)).toEqual(lastOfFirst);
      expect(prefixBeforeFirstAssistant(second[0])).toEqual(prefixBeforeFirstAssistant(first[0]));
      // Nothing changed, so nothing new was written: one copy, the first run's.
      expect(copiesIn(second[0], "[Active surfaces: web chat]")).toBe(1);
    });

    it("writes a new copy after the next operator message when the context changed, and edits nothing", async () => {
      const policy = policyOf();
      const transcript = SessionManager.inMemory();
      const first = await runOnce({
        policy,
        history: [],
        transcript,
        trailing: TRAILING,
        prompt: "Read both files and summarise them.",
        script: toolLoop(),
        runId: "run-before",
      });
      const second = await runOnce({
        policy,
        history: await replay(transcript, policy),
        transcript,
        trailing: CHANGED_TRAILING,
        prompt: "Is the rollout done?",
        script: [answerTurn("Yes.")],
        runId: "run-after",
      });

      const lastOfFirst = serialisedMessages(first.at(-1) as Payload);
      expect(serialisedMessages(second[0]).slice(0, lastOfFirst.length)).toEqual(lastOfFirst);
      const texts = textsOf(second[0]);
      expect(texts.at(-2)).toContain("Is the rollout done?");
      expect(texts.at(-1)).toContain("1 done");
      expect(copiesIn(second[0], "[Active surfaces: web chat]")).toBe(2);
    });
  });

  // The live shape on mai (2026-09-29): a chat whose history already holds a
  // typed system entry, and pi cloning the loop's messages before every call.
  // The clone dropped the symbol that marks a converted entry's text, so on the
  // calls of the run that wrote a copy the copy was the first entry the
  // per-call sanitiser could see, and it took the one-time "[System message]"
  // explanation; replayed next run, the earlier entry kept it and the copy did
  // not. The next run's cache matched only up to the operator's message before
  // the copy, and a bound thinking block after it would not verify.
  describe.each(POLICIES)("with an earlier typed entry and pi's per-call clone, $label", ({ policy: policyOf }) => {
    it("replays the run that wrote a copy byte for byte, and explains system messages once", async () => {
      const policy = policyOf();
      const transcript = SessionManager.inMemory();
      transcript.appendMessage({ role: "user", content: "An earlier question.", timestamp: 1 } as never);
      transcript.appendMessage(
        buildSystemEntryMessage({ type: "system-notice", text: "An earlier notice.", now: 2 }) as never,
      );
      transcript.appendMessage(answerTurn("An earlier answer.") as never);

      const first = await runOnce({
        policy,
        history: await replay(transcript, policy),
        transcript,
        trailing: TRAILING,
        prompt: "Read both files and summarise them.",
        script: [toolCallTurn("call_a"), toolCallTurn("call_b"), answerTurn("Both files summarised.")],
        runId: "run-cloned-one",
        cloneContext: true,
      });
      const second = await runOnce({
        policy,
        history: await replay(transcript, policy),
        transcript,
        trailing: TRAILING,
        prompt: "Now compare them.",
        script: [answerTurn("They agree.")],
        runId: "run-cloned-two",
        cloneContext: true,
      });

      const lastOfFirst = serialisedMessages(first.at(-1) as Payload);
      expect(serialisedMessages(second[0]).slice(0, lastOfFirst.length)).toEqual(lastOfFirst);
      for (const payload of [...first, ...second]) {
        const explained = textsOf(payload).filter((text) => text.includes(SYSTEM_MESSAGE_MODEL_EXPLANATION));
        expect(explained).toHaveLength(1);
        expect(explained[0]).toContain("An earlier notice.");
      }
    });
  });

  // The 0.3.274 shakedown on Sonnet 5.5 (2026-09-29): a run woken by a
  // teammate's reply ends on that reply's hidden guidance, and the Anthropic
  // adapter sends the guidance as a `role: "system"` message. The final message
  // breakpoint sat on it, and the next run never read what that run wrote: 490
  // tokens written, and the next run read 49,896 rather than 50,386. The
  // breakpoint belongs on the teammate's message, the user turn the guidance
  // follows: a user turn is sent the same way by every later request, while a
  // promoted message's role is decided by what follows it on each request.
  const TEAMMATE: TeamChatRecord = {
    threadId: "thread-rhymes",
    fromAgentId: "general",
    fromSessionKey: "agent:general:subagent:rhymes",
    toAgentId: "main",
    deliveryMode: "wake",
    direction: "incoming",
  };
  const teammateReply = (): AgentMessage =>
    ({
      role: "user",
      content: "bat, hat, mat",
      timestamp: Date.now(),
      teamChat: TEAMMATE,
      provenance: { kind: "inter_session", sourceTool: "teammate" },
    }) as unknown as AgentMessage;

  /** An operator run that asked a teammate, the run the reply woke, and the operator's next run. */
  async function wokenThenNext(policy: TranscriptPolicy, wokenReply: AssistantMessage, asked = "", later = asked) {
    const transcript = SessionManager.inMemory();
    await runOnce({
      policy,
      history: [],
      transcript,
      trailing: TRAILING,
      quoted: asked,
      prompt: "Ask Sam for three rhymes with cat.",
      script: [answerTurn("Asked Sam.")],
      runId: "run-asked",
    });
    const guidance = buildTeamChatGuidanceSystemEntry({ teamChat: TEAMMATE, idempotencyKey: "run-woken:guidance" });
    expect(guidance).toBeDefined();
    const woken = await runOnce({
      policy,
      history: await replay(transcript, policy),
      transcript,
      trailing: TRAILING,
      quoted: later,
      prompt: teammateReply(),
      steer: [guidance as AgentMessage],
      script: [wokenReply],
      runId: "run-woken",
    });
    const next = await runOnce({
      policy,
      history: await replay(transcript, policy),
      transcript,
      trailing: TRAILING,
      quoted: later,
      prompt: "What did Sam say?",
      script: [answerTurn("bat, hat, mat.")],
      runId: "run-next",
    });
    return { woken: woken.at(-1) as Payload, next: next[0] };
  }

  function expectWokenCacheReadByNextRun(woken: Payload, next: Payload): void {
    const messages = (woken.messages ?? []) as PayloadMessage[];
    const marked = finalBreakpointIndex(woken);
    expect(marked, "the woken run's request carries no message breakpoint").toBeGreaterThan(-1);
    // On the teammate's words, never on the guidance promoted after them.
    expect(messages[marked]?.role).toBe("user");
    expect(textsOf(woken)[marked]).toContain("bat, hat, mat");
    expect(messages.at(-1)?.role).toBe("system");
    // Everything the woken run cached is the next run's request, byte for byte.
    const cached = serialisedMessages(woken).slice(0, marked + 1);
    expect(serialisedMessages(next).slice(0, cached.length)).toEqual(cached);
  }

  describe.each(POLICIES)("a run woken by a teammate's reply, $label", ({ policy: policyOf }) => {
    it("puts the final breakpoint where the next run reads it", async () => {
      const { woken, next } = await wokenThenNext(policyOf(), answerTurn("Sam answered."));
      expectWokenCacheReadByNextRun(woken, next);
      // The guidance itself is unchanged: promoted, and followed by the reply.
      const nextMessages = (next.messages ?? []) as PayloadMessage[];
      const guidanceIndex = textsOf(next).findIndex((text) => text.startsWith('Use teammate(action="send"'));
      expect(guidanceIndex).toBeGreaterThan(-1);
      expect(nextMessages[guidanceIndex]?.role).toBe("system");
    });
  });

  it.each(POLICIES)("keeps the guidance promoted when what the context quotes has changed, $label", async (given) => {
    const TAB = QUOTED.replace("Basket", "Checkout");
    const { woken, next } = await wokenThenNext(given.policy(), answerTurn("Sam answered."), QUOTED, TAB);
    const texts = textsOf(woken);
    const roles = (payload: Payload) => (payload.messages as PayloadMessage[]).map(({ role }) => role);
    // The teammate's words, the new copy, the guidance.
    expect(roles(woken).slice(-3)).toEqual(["user", "user", "system"]);
    expect(texts.at(-3)).toContain("bat, hat, mat");
    expect(texts.at(-2)).toContain(TAB);
    expect(texts.at(-1)?.startsWith('Use teammate(action="send"')).toBe(true);
    // The next run sends all of it again as it was, the guidance's role included, and reads the cache up to the copy.
    expect(serialisedMessages(next).slice(0, texts.length)).toEqual(serialisedMessages(woken));
    expect(finalBreakpointIndex(woken)).toBe(texts.length - 2);
  });

  it("keeps the breakpoint readable when the woken run's reply leaves nothing on the wire", async () => {
    // A reply of thinking alone, under the built-in strip, replays as nothing,
    // so on the next request the guidance is followed by the operator's
    // message and keeps its user role. A breakpoint on the promoted guidance
    // could never be read back; one on the teammate's message is.
    const policy = POLICIES[0].policy();
    expect(policy.dropThinkingBlocks).toBe(true);
    const { woken, next } = await wokenThenNext(
      policy,
      assistant([{ type: "thinking", thinking: "", thinkingSignature: "signature-silent" }], "stop"),
    );
    expectWokenCacheReadByNextRun(woken, next);
  });

  // The 0.3.274 shakedown: the tool-result guard copies the agent's own
  // teammate send into the transcript after the send's result, outside pi's
  // loop, so the run never carried it and the replay did, in front of the
  // assistant turn that answered those results. With thinking replayed that is
  // an edit before a bound block. The copy is for the UI's card; the model
  // reads the send in its own tool call, live and replayed alike.
  describe.each(POLICIES)("an agent's own teammate send, $label", ({ policy: policyOf }) => {
    it("replays the turn after the send as it was sent, and keeps the copy for the UI", async () => {
      const policy = policyOf();
      const transcript = SessionManager.inMemory();
      installSessionToolResultGuard(transcript);
      const sendAndRead = assistant(
        [
          { type: "thinking", thinking: "", thinkingSignature: "signature-send" },
          {
            type: "toolCall",
            id: "call_send",
            name: "teammate",
            arguments: {
              action: "send",
              sessionKey: "agent:general:subagent:rhymes",
              message: "Three rhymes with cat.",
            },
          },
          { type: "toolCall", id: "call_read", name: "read", arguments: { path: "notes.txt" } },
        ],
        "toolUse",
      );
      const first = await runOnce({
        policy,
        history: [],
        transcript,
        trailing: TRAILING,
        prompt: "Ask Sam for three rhymes with cat.",
        script: [sendAndRead, answerTurn("Asked Sam.")],
        runId: "run-send",
      });
      const second = await runOnce({
        policy,
        history: await replay(transcript, policy),
        transcript,
        trailing: TRAILING,
        prompt: "Any answer yet?",
        script: [answerTurn("Not yet.")],
        runId: "run-after-send",
      });

      // The request that produced "Asked Sam." is the next run's prefix, and
      // "Asked Sam." follows it directly: nothing was written in between.
      const lastOfFirst = serialisedMessages(first.at(-1) as Payload);
      const firstOfSecond = serialisedMessages(second[0]);
      expect(firstOfSecond.slice(0, lastOfFirst.length)).toEqual(lastOfFirst);
      expect(JSON.parse(firstOfSecond[lastOfFirst.length] ?? "{}").role).toBe("assistant");
      expect(textsOf(second[0]).filter((text) => text === "Three rhymes with cat.")).toEqual([]);
      // The transcript still holds the copy the card is drawn from.
      const copies = transcript
        .buildSessionContext()
        .messages.filter(
          (message) => (message as { teamChat?: { direction?: string } }).teamChat?.direction === "outgoing",
        );
      expect(copies).toHaveLength(1);
    });
  });

  it("writes the context afresh after a compaction took the old copy away", async () => {
    const policy = POLICIES[0].policy();
    const transcript = SessionManager.inMemory();
    await runOnce({
      policy,
      history: [],
      transcript,
      trailing: TRAILING,
      prompt: "Read both files and summarise them.",
      script: [toolCallTurn("call_a"), answerTurn("Summarised.")],
      runId: "run-pre-compaction",
    });
    await runOnce({
      policy,
      history: await replay(transcript, policy),
      transcript,
      trailing: TRAILING,
      prompt: "Thanks.",
      script: [answerTurn("You're welcome.")],
      runId: "run-kept",
    });
    // Compact everything before the second operator message: its turn is the
    // retained trail, and that turn carries no copy of its own.
    const kept = transcript
      .getEntries()
      .find(
        (entry) =>
          entry.type === "message" &&
          (entry.message as { role?: unknown }).role === "user" &&
          JSON.stringify(entry.message).includes("Thanks."),
      );
    expect(kept).toBeDefined();
    transcript.appendCompaction("The operator asked for a summary of two files; it was given.", kept?.id ?? "", 1_000);

    const after = await runOnce({
      policy,
      history: await replay(transcript, policy),
      transcript,
      trailing: TRAILING,
      quoted: QUOTED,
      prompt: "One more question.",
      script: [answerTurn("Go ahead.")],
      runId: "run-post-compaction",
    });

    const texts = textsOf(after[0]);
    expect(copiesIn(after[0], "[Active surfaces: web chat]")).toBe(1);
    expect(texts.at(-3)).toContain("One more question.");
    expect(texts.at(-2)).toContain(QUOTED);
    expect(texts.at(-1)).toContain("[Active surfaces: web chat]");
    expect((after[0].messages as PayloadMessage[]).slice(-3).map(({ role }) => role)).toEqual([
      "user",
      "user",
      "system",
    ]);
  });
});
