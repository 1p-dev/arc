import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Context, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { initialCacheCallRoom, nextCacheCallRoom, selectCacheCallCut } from "./compaction-cache-cut.js";
import { decodePlayerOneCompactionResponse } from "./compaction-prompt.js";
import { detectContextOverflow } from "./context-overflow-detection.js";
import type { PromptCacheLifetime } from "./pi-embedded-runner/prompt-cache-lifetime.js";
import { withEphemeralModelContent } from "./pi-embedded-runner/trailing-model-context.js";
import { extractAssistantText } from "./pi-embedded-utils.js";
import { routerTraceOf } from "./providers/cliproxy-trace.js";
import { readInternalServedAccount } from "./providers/served-model-capture.js";
import { parseVirtualAccountProfileId } from "./providers/virtual-account-adapter.js";
import { extractToolCallsFromAssistant } from "./tool-call-id.js";
import { reportSystemUsage } from "./usage-sink.js";

// A compaction call that is the turn's own request with one instruction added
// at the end (private-repo/1p/plans/compaction-cache-reuse/sections/01-the-call.md).
//
// The request is assembled by the same steps Pi's loop runs before each model
// call (agent-loop.js, streamAssistantResponse): transformContext, convertToLlm,
// then the agent's stream function with the loop's options. Nothing here may
// differ from a turn's request before the instruction, or the provider reads
// the conversation afresh instead of from its cache. The parity test beside
// this file holds that.

const log = createSubsystemLogger("compaction/cache-call");

export const CACHE_CALL_MAX_ATTEMPTS = 3;

export type CompactionCacheCallFailure =
  | "no_measured_request"
  | "cache_cold"
  | "no_request_leaves_room"
  | "cut_keeps_too_much"
  | "aborted"
  | "provider_error"
  | "call_failed"
  | "tool_call"
  | "no_heading"
  | "attempts_exhausted";

/** The token figures of the attempt that wrote the summary, for the line that says the compaction was made. */
export type CompactionCallUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Provider-reported thinking/reasoning subset of `output`, when exposed. */
  reasoning?: number;
};

export type CompactionCacheCallResult =
  | {
      ok: true;
      /** The summary as the model wrote it. */
      summary: string;
      /** The first message kept word for word after the summary. */
      firstKeptMessage: AgentMessage;
      prefixTokens: number;
      attempts: number;
      usage: CompactionCallUsage;
    }
  | { ok: false; reason: CompactionCacheCallFailure; attempts: number };

/** The public fields of Pi's Agent that one model call reads. */
export type CacheCallAgent = Pick<
  Agent,
  | "state"
  | "convertToLlm"
  | "transformContext"
  | "streamFunction"
  | "getApiKey"
  | "onPayload"
  | "onResponse"
  | "sessionId"
  | "thinkingBudgets"
  | "transport"
  | "maxRetryDelayMs"
>;

type AttemptOutcome =
  | { kind: "summary"; text: string; usage: CompactionCallUsage }
  | { kind: "tool_call"; reply: AssistantMessage }
  | { kind: "more_room"; refusal?: { observedTokens?: number; limitTokens?: number } }
  | { kind: "failed"; reason: CompactionCacheCallFailure; shape?: string };

function buildInstructionMessage(instruction: string, now: number): AgentMessage {
  return { role: "user", content: [{ type: "text", text: instruction }], timestamp: now } as AgentMessage;
}

/**
 * Said to each tool call a summary reply makes: the call carries the turn's
 * tools, so the model can still reach for one. It says the refusal is not an
 * event of the conversation: one summary on the dev host wrote it up as the
 * runtime refusing the agent's compact call (roll 15).
 */
export const CACHE_CALL_TOOL_REFUSAL =
  "This call was not made: no tool runs while you write the summary. It is not part of the conversation, so leave it out of the summary.";

/**
 * The stray reply, a refusal for each of its tool calls, and the instruction
 * again, sent after the first instruction on the next try, so the reply
 * answers the instruction and not the refusal: on the dev host a reply to the
 * refusal alone had no summary headings. The conversation before them is
 * unchanged, so the provider still reads it from its cache.
 */
function answerToolCalls(reply: AssistantMessage, instruction: AgentMessage, now: number): AgentMessage[] {
  const refusals = extractToolCallsFromAssistant(reply).map(
    (call) =>
      ({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name ?? "",
        content: [{ type: "text", text: CACHE_CALL_TOOL_REFUSAL }],
        isError: true,
        timestamp: now,
      }) as AgentMessage,
  );
  return [reply as AgentMessage, ...refusals, { ...instruction, timestamp: now } as AgentMessage];
}

/** What a reply with no summary heading looked like, for the log: its size and heading-like lines, never its text. */
function describeReplyShape(text: string): string {
  const lines = text.split(/\r?\n/u);
  const headingLike = lines.filter((line) => /^\s*#{1,6}\s/u.test(line) || /^\s*\*\*[^*]+\*\*\s*$/u.test(line)).length;
  return `chars=${text.length} lines=${lines.length} headingLike=${headingLike}`;
}

async function sendOnce(params: {
  agent: CacheCallAgent;
  messages: AgentMessage[];
  instruction: string;
  wholeRequestOptions?: Pick<SimpleStreamOptions, "transport">;
  signal: AbortSignal;
}): Promise<AssistantMessage> {
  const { agent } = params;
  const transformed = agent.transformContext
    ? await agent.transformContext(params.messages, params.signal)
    : params.messages;
  const llmMessages = await agent.convertToLlm(transformed);
  // The instruction is this call's alone: registered so the cache marker stays
  // on the message before it and it is never merged into that message.
  const context: Context = withEphemeralModelContent(
    { systemPrompt: agent.state.systemPrompt, messages: llmMessages, tools: agent.state.tools.slice() },
    [params.instruction],
  );
  const model = agent.state.model;
  const options: SimpleStreamOptions = {
    reasoning: agent.state.thinkingLevel === "off" ? undefined : agent.state.thinkingLevel,
    sessionId: agent.sessionId,
    onPayload: agent.onPayload,
    onResponse: agent.onResponse,
    transport: agent.transport,
    thinkingBudgets: agent.thinkingBudgets,
    maxRetryDelayMs: agent.maxRetryDelayMs,
    apiKey: (await agent.getApiKey?.(model.provider)) || undefined,
    signal: params.signal,
    // On a transport that sends only what is new, what makes this one request go out whole.
    ...params.wholeRequestOptions,
  };
  const stream = await agent.streamFunction(model, context, options);
  return await stream.result();
}

function usageOf(message: AssistantMessage): CompactionCallUsage {
  const reasoning = message.usage?.reasoning;
  return {
    input: message.usage?.input ?? 0, // secret-scan-ok: token count
    output: message.usage?.output ?? 0, // secret-scan-ok: token count
    cacheRead: message.usage?.cacheRead ?? 0, // secret-scan-ok: token count
    cacheWrite: message.usage?.cacheWrite ?? 0, // secret-scan-ok: token count
    ...(typeof reasoning === "number" && Number.isFinite(reasoning) && reasoning >= 0
      ? { reasoning: Math.floor(reasoning) }
      : {}),
  };
}

function reportUsage(
  message: AssistantMessage,
  sessionKey: string | undefined,
  authProfileId: string | undefined,
): void {
  const usage = message.usage;
  if (!usage) {
    return;
  }
  const accountProfileId = readInternalServedAccount(message) ?? (authProfileId?.trim() || undefined);
  const { routerTrace } = routerTraceOf(message);
  const routerProvider = routerTrace
    ? ((accountProfileId ? parseVirtualAccountProfileId(accountProfileId)?.adapter : undefined) ??
      (typeof message.provider === "string" && message.provider.trim() ? message.provider : undefined))
    : undefined;
  reportSystemUsage({
    ...(sessionKey ? { sessionKey } : {}),
    ...(accountProfileId ? { accountProfileId } : {}),
    ...(routerTrace ? { routerTrace } : {}),
    ...(routerProvider ? { routerProvider } : {}),
    purpose: "compaction",
    model: message.model,
    inputTokens: usage.input ?? 0, // secret-scan-ok: token count
    outputTokens: usage.output ?? 0, // secret-scan-ok: token count
    cacheReadTokens: usage.cacheRead ?? 0, // secret-scan-ok: token count
    cacheWriteTokens: usage.cacheWrite ?? 0, // secret-scan-ok: token count
    costUsd: usage.cost?.total ?? 0,
  });
}

function readOutcome(message: AssistantMessage): AttemptOutcome {
  if (message.stopReason === "aborted") {
    return { kind: "failed", reason: "aborted" };
  }
  if (message.stopReason === "error") {
    const verdict = detectContextOverflow({ provider: message.provider, errorMessage: message.errorMessage });
    return verdict.overflow
      ? { kind: "more_room", refusal: { observedTokens: verdict.observedTokens, limitTokens: verdict.limitTokens } } // secret-scan-ok -- token count
      : { kind: "failed", reason: "provider_error" };
  }
  if (message.stopReason === "toolUse" || extractToolCallsFromAssistant(message).length > 0) {
    return { kind: "tool_call", reply: message };
  }
  if (message.stopReason === "length") {
    // A summary that stops part-way loses its last sections: try again with more room.
    return { kind: "more_room" };
  }
  const decoded = decodePlayerOneCompactionResponse(extractAssistantText(message));
  return decoded.ok
    ? { kind: "summary", text: decoded.text, usage: usageOf(message) }
    : { kind: "failed", reason: "no_heading", shape: describeReplyShape(extractAssistantText(message)) };
}

/**
 * Sends the compaction call and reads the summary. A call the provider refuses
 * for size, or whose reply it cuts off, is tried again with the cut further
 * back. Never throws for an expected failure: the caller falls back to the
 * separate compactor on `ok: false`.
 */
export async function runCompactionCacheCall(params: {
  agent: CacheCallAgent;
  contextWindowTokens: number;
  instruction: string;
  estimatedInstructionTokens: number;
  /** The room the cut leaves for the reply, from the session's summary size (compaction-summary-size.ts). */
  replyRoomTokens: number;
  /** How long the route's cache keeps a request: how far back a cut may step and still be read from it. */
  cacheLifetime: PromptCacheLifetime;
  /** Added to the call's stream options so its request goes out whole (compaction-cache-call-transport.ts). */
  wholeRequestOptions?: Pick<SimpleStreamOptions, "transport">;
  signal: AbortSignal;
  now?: () => number;
  /** The session the call compacts: its usage is recorded under this key. */
  sessionKey?: string;
  /** The auth profile id of the account serving the turn, used when the stream message carries none. */
  authProfileId?: string;
}): Promise<CompactionCacheCallResult> {
  const now = params.now ?? Date.now;
  const messages = params.agent.state.messages;
  const model = { provider: params.agent.state.model.provider, id: params.agent.state.model.id };
  let roomTokens = initialCacheCallRoom(params.estimatedInstructionTokens, params.replyRoomTokens); // secret-scan-ok -- token count
  let beforeIndex: number | undefined;
  // A reply that calls a tool is answered once, at the same cut; a second one fails.
  let answered: { cutIndex: number; instruction: AgentMessage; messages: AgentMessage[] } | undefined;

  for (let attempt = 1; attempt <= CACHE_CALL_MAX_ATTEMPTS; attempt += 1) {
    if (params.signal.aborted) {
      return { ok: false, reason: "aborted", attempts: attempt - 1 };
    }
    const cut = selectCacheCallCut({
      messages,
      model,
      contextWindowTokens: params.contextWindowTokens, // secret-scan-ok -- token count
      roomTokens,
      now: now(),
      cacheLifetime: params.cacheLifetime,
      beforeIndex,
    });
    if (!cut.ok) {
      log.info(
        `evt=compaction_cache_call_declined reason=${cut.reason} attempt=${attempt} ` +
          `room=${roomTokens} window=${params.contextWindowTokens} cacheLifetime=${params.cacheLifetime} ` +
          `model=${model.provider}/${model.id}`,
      );
      return { ok: false, reason: cut.reason, attempts: attempt - 1 };
    }
    const startedAt = now();
    const prior = answered?.cutIndex === cut.cutIndex ? answered : undefined;
    const instructionMessage = prior?.instruction ?? buildInstructionMessage(params.instruction, startedAt);
    let outcome: AttemptOutcome;
    let reply: AssistantMessage | undefined;
    try {
      reply = await sendOnce({
        agent: params.agent,
        messages: [...messages.slice(0, cut.cutIndex), instructionMessage, ...(prior?.messages ?? [])],
        instruction: params.instruction,
        wholeRequestOptions: params.wholeRequestOptions,
        signal: params.signal,
      });
      reportUsage(reply, params.sessionKey, params.authProfileId);
      outcome = readOutcome(reply);
    } catch (error) {
      outcome = { kind: "failed", reason: params.signal.aborted ? "aborted" : "call_failed" };
      if (outcome.reason === "call_failed") {
        log.warn(
          `evt=compaction_cache_call_threw attempt=${attempt} ` +
            `error=${error instanceof Error ? error.name : typeof error} model=${model.provider}/${model.id}`,
        );
      }
    }
    log.info(
      `evt=compaction_cache_call_attempt attempt=${attempt} outcome=${outcome.kind}` +
        `${outcome.kind === "failed" ? ` reason=${outcome.reason}${outcome.shape ? ` ${outcome.shape}` : ""}` : ""} ` +
        `prefix=${cut.prefixTokens} room=${roomTokens} window=${params.contextWindowTokens} ` +
        `expectedCache=${cut.expectedCache} requestAgeMs=${cut.requestAgeMs ?? "none"} ` +
        `cacheLifetime=${params.cacheLifetime} ` +
        `cacheRead=${reply?.usage?.cacheRead ?? 0} cacheWrite=${reply?.usage?.cacheWrite ?? 0} ` +
        `input=${reply?.usage?.input ?? 0} output=${reply?.usage?.output ?? 0}` +
        `${
          typeof reply?.usage?.reasoning === "number" &&
          Number.isFinite(reply.usage.reasoning) &&
          reply.usage.reasoning >= 0
            ? ` reasoning=${Math.floor(reply.usage.reasoning)}`
            : ""
        } ` +
        `stop=${reply?.stopReason ?? "none"} durationMs=${now() - startedAt} model=${model.provider}/${model.id}`,
    );
    if (outcome.kind === "summary") {
      return {
        ok: true,
        summary: outcome.text,
        firstKeptMessage: messages[cut.cutIndex],
        prefixTokens: cut.prefixTokens, // secret-scan-ok -- token count
        attempts: attempt,
        usage: outcome.usage,
      };
    }
    if (outcome.kind === "failed") {
      return { ok: false, reason: outcome.reason, attempts: attempt };
    }
    if (outcome.kind === "tool_call") {
      if (prior) {
        return { ok: false, reason: "tool_call", attempts: attempt };
      }
      answered = {
        cutIndex: cut.cutIndex,
        instruction: instructionMessage,
        messages: answerToolCalls(outcome.reply, instructionMessage, now()),
      };
      continue;
    }
    roomTokens = nextCacheCallRoom({ roomTokens, refusal: outcome.refusal }); // secret-scan-ok -- token count
    beforeIndex = cut.cutIndex;
  }
  return { ok: false, reason: "attempts_exhausted", attempts: CACHE_CALL_MAX_ATTEMPTS };
}
