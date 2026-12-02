import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import { isPlayerOneAiModel } from "../../canon/player-one-plans.js";
import { curatedModelParams, isCuratedModel, isCuratedProvider } from "../../catalog/curated-models.js";
import { streamSimple } from "../pi-api-registry.js";
import { resolveProviderAttributionHeaders } from "../provider-attribution.js";
import { resolveEffectiveModelIdentity } from "../providers/router-feature-carry.js";
import { isTestHarnessAnthropicModel } from "../test-harness/catalog.js";
import { promptCacheRoutingKey } from "./prompt-cache-key.js";
import {
  type RunToolPlan,
  type RunToolPlanDrift,
  createPlanNameResolver,
  isRunToolPlanActive,
} from "./run-tool-plan.js";
import { getFinalSystemContextForCache } from "./system-prompt-cache-context.js";
import { getEphemeralModelContent } from "./trailing-model-context.js";
const KILOCODE_FEATURE_HEADER = "X-KILOCODE-FEATURE";
const KILOCODE_FEATURE_DEFAULT = "player-one";
const KILOCODE_FEATURE_ENV_VAR = "KILOCODE_FEATURE";

function resolveKilocodeAppHeaders(): Record<string, string> {
  const feature = process.env[KILOCODE_FEATURE_ENV_VAR]?.trim() || KILOCODE_FEATURE_DEFAULT;
  return { [KILOCODE_FEATURE_HEADER]: feature };
}

export function isOpenRouterAnthropicModel(provider: string, modelId: string): boolean {
  return provider.toLowerCase() === "openrouter" && modelId.toLowerCase().startsWith("anthropic/");
}

function mapThinkingLevelToOpenRouterReasoningEffort(
  thinkingLevel: ThinkLevel,
): "none" | "minimal" | "low" | "medium" | "high" | "xhigh" {
  if (thinkingLevel === "off") {
    return "none";
  }
  if (thinkingLevel === "adaptive") {
    return "medium";
  }
  if (thinkingLevel === "max") {
    // OpenRouter's unified reasoning effort tops out at xhigh.
    return "xhigh";
  }
  return thinkingLevel;
}

function normalizeProxyReasoningPayload(payload: unknown, thinkingLevel?: ThinkLevel): void {
  if (!payload || typeof payload !== "object") {
    return;
  }

  const payloadObj = payload as Record<string, unknown>;
  delete payloadObj.reasoning_effort;
  if (!thinkingLevel || thinkingLevel === "off") {
    return;
  }

  const existingReasoning = payloadObj.reasoning;
  if (existingReasoning && typeof existingReasoning === "object" && !Array.isArray(existingReasoning)) {
    const reasoningObj = existingReasoning as Record<string, unknown>;
    if (!("max_tokens" in reasoningObj) && !("effort" in reasoningObj)) {
      reasoningObj.effort = mapThinkingLevelToOpenRouterReasoningEffort(thinkingLevel);
    }
  } else if (!existingReasoning) {
    payloadObj.reasoning = {
      effort: mapThinkingLevelToOpenRouterReasoningEffort(thinkingLevel),
    };
  }
}

export type AnthropicCacheControl = {
  type: "ephemeral";
  ttl?: "5m" | "1h";
};

/** The mark the OpenRouter wrapper gives its Claude rows: no ttl, so Anthropic's default lifetime. */
export const OPENROUTER_ANTHROPIC_CACHE_CONTROL: Readonly<AnthropicCacheControl> = { type: "ephemeral" };

// Marks the last item in an array (system message content blocks, or tool
// definitions) with OpenRouter's Claude mark. Anthropic caches from the start
// of the payload up to and including each cache breakpoint, so a single
// marker on the last entry caches the entire prefix.
function markLastEntryEphemeral(arr: unknown[]): void {
  if (arr.length === 0) {
    return;
  }
  const last = arr[arr.length - 1];
  if (last && typeof last === "object") {
    (last as Record<string, unknown>).cache_control = { ...OPENROUTER_ANTHROPIC_CACHE_CONTROL };
  }
}

function normalizeAnthropicCacheControl(value: unknown): AnthropicCacheControl | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const control = value as Record<string, unknown>;
  if (control.type !== "ephemeral") {
    return undefined;
  }
  if (control.ttl !== undefined && control.ttl !== "5m" && control.ttl !== "1h") {
    return undefined;
  }
  return {
    type: "ephemeral",
    ...(control.ttl ? { ttl: control.ttl } : {}),
  };
}

function markLastEntryWithAnthropicCacheControl(arr: unknown[], cacheControl: AnthropicCacheControl): void {
  if (arr.length === 0) {
    return;
  }
  const last = arr[arr.length - 1];
  if (last && typeof last === "object" && !Array.isArray(last)) {
    (last as Record<string, unknown>).cache_control = { ...cacheControl };
  }
}

// pi 0.8x marks the last IMMEDIATE tool itself (supportsCacheControlOnTools)
// with the default short TTL, and appends deferred (defer_loading) tools after
// the breakpoint. Two failure modes if we naively add our own marker on the
// last array entry: with a deferred tail the request carries five breakpoints
// ("A maximum of 4 blocks with cache_control may be provided. Found 5."), and
// leaving pi's short-TTL marker while our system blocks carry ttl 1h violates
// Anthropic's TTL ordering ("a ttl='1h' cache_control block must not come
// after a ttl='5m' cache_control block" — tools precede system in the prefix).
// So: strip every existing tool marker and place exactly one, carrying OUR
// resolved control, on the last non-deferred tool.
function markLastImmediateAnthropicTool(arr: unknown[], cacheControl: AnthropicCacheControl): void {
  const entries = arr.filter(
    (entry): entry is Record<string, unknown> => !!entry && typeof entry === "object" && !Array.isArray(entry),
  );
  if (entries.length === 0) {
    return;
  }
  for (const entry of entries) {
    if ("cache_control" in entry) {
      delete entry.cache_control;
    }
  }
  const target = [...entries].toReversed().find((entry) => entry.defer_loading !== true);
  if (target) {
    target.cache_control = { ...cacheControl };
  }
}

/**
 * Impose the run's tool plan on an Anthropic payload's `tools` array.
 *
 * pi 0.82 decides deferral from the TRANSCRIPT: `splitDeferredTools` defers a
 * name once it has seen it in a tool result's `addedToolNames`, and emits the
 * array as [immediate..., transcript-deferred...]. That set grows with every
 * `tools_load`, so the array changes shape mid-session, which is exactly the
 * `tools_changed` divergence we are removing. For a flagged model the plan, not
 * the transcript, decides: the deferred block is the same names in the same
 * order on every turn of the session.
 *
 * We do this in our own layer and never by patching pi, so the ordering is
 * re-derived here rather than suppressed upstream:
 *
 *   [ plan kernel, in plan order ]
 *   [ anything unplanned pi left immediate, in payload order ]
 *   [ plan deferred, in plan order ]
 *   [ anything pi deferred that the plan does not name, in payload order ]
 *
 * That last group matters. A tool pi deferred that the plan does not name is
 * left deferred rather than promoted: promoting it mid-session would move it
 * INTO the cached tools prefix and cost the whole cache, which is worse than
 * the one-time miss it already costs today. A tool the plan puts in the kernel
 * has any `defer_loading` pi added stripped, for the same reason in reverse.
 *
 * `cache_control` is not touched here. `markLastImmediateAnthropicTool` runs
 * straight after, strips every tool marker and places exactly one on the last
 * non-deferred entry, which after this reordering is the last kernel tool, or
 * the last tool kept in full behind it (see the two cases in the body).
 */
/**
 * Names the payload's transcript CALLS but never reveals.
 *
 * pi defers a name only when its load result precedes every call of it in the
 * context (`utils/deferred-tools.js`), and emits a `tool_reference` only for
 * names it deferred. A compaction that summarises the load result away while
 * keeping a later call of the tool therefore leaves pi with the tool immediate
 * and no reference anywhere -- and if we then forced it back to
 * `defer_loading`, the model would hold a transcript in which it calls a tool
 * whose schema it cannot see, for the rest of the session.
 *
 * References live inside a `tool_result` block's own content, so this walks one
 * level into a block's `content` as well as the message's.
 */
function anthropicToolNamesUsedWithoutReference(messages: unknown): Set<string> {
  const used = new Set<string>();
  const referenced = new Set<string>();
  if (!Array.isArray(messages)) {
    return used;
  }
  const visitBlock = (block: unknown, depth: number): void => {
    if (!block || typeof block !== "object" || Array.isArray(block)) {
      return;
    }
    const record = block as Record<string, unknown>;
    if (record.type === "tool_use" && typeof record.name === "string") {
      used.add(record.name);
    } else if (record.type === "tool_reference" && typeof record.tool_name === "string") {
      referenced.add(record.tool_name);
    }
    if (depth > 0 && Array.isArray(record.content)) {
      for (const nested of record.content) {
        visitBlock(nested, depth - 1);
      }
    }
  };
  for (const message of messages) {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      continue;
    }
    const content = (message as Record<string, unknown>).content;
    if (!Array.isArray(content)) {
      continue;
    }
    for (const block of content) {
      visitBlock(block, 1);
    }
  }
  for (const name of referenced) {
    used.delete(name);
  }
  return used;
}

function applyRunToolPlanToAnthropicTools(
  arr: unknown[],
  plan: RunToolPlan | undefined,
  messages?: unknown,
): RunToolPlanDrift | undefined {
  if (!isRunToolPlanActive(plan) || arr.length === 0) {
    return undefined;
  }
  const active = plan as RunToolPlan;
  // Where pi's transcript beats the plan, the first case: a tool the context
  // already CALLS with no reference to reveal it. Deferring it would hide a
  // schema the transcript depends on; leaving it immediate costs one re-cache
  // on a turn whose context has changed shape anyway (compaction, a rewind, a
  // voice mode flip). Empty for every ordinary turn, so nothing else moves.
  const usedWithoutReference = anthropicToolNamesUsedWithoutReference(messages);
  // The second case: a tool the session already holds that pi left immediate.
  // pi defers a name only when a `tools_load` result in the transcript names
  // it, so a tool written straight to the row (the reply tool a delivery gives
  // a session before its run, a pin on another session) is immediate here and
  // nothing in the transcript would ever reveal it. Deferring it would declare
  // a tool the run counts as loaded and the model cannot see. A tool the
  // transcript does reveal arrives from pi already deferred and is untouched.
  const held = new Set(active.heldAtRunStart ?? []);
  const entries: Record<string, unknown>[] = [];
  for (const entry of arr) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      // A shape we do not recognise: leave the array exactly as pi built it
      // rather than reordering around something we cannot classify.
      return undefined;
    }
    entries.push(entry as Record<string, unknown>);
  }
  // The array carries the names that go on the wire, which on a Claude sign-in
  // are not always the plan's spelling (`read` goes out as `Read`). The plan and
  // the row's loads are looked up by the plan's own spelling; the transcript's
  // blocks above are read off the wire, so they are compared by the wire name.
  const planName = createPlanNameResolver(
    active,
    new Set(entries.flatMap((entry) => (typeof entry.name === "string" ? [entry.name] : []))),
  );

  const kernelRank = new Map(active.kernel.map((name, index) => [name, index]));
  const deferredRank = new Map(active.deferred.map((name, index) => [name, index]));
  const kernel: Array<{ rank: number; entry: Record<string, unknown> }> = [];
  const deferred: Array<{ rank: number; entry: Record<string, unknown> }> = [];
  const unplannedImmediate: Record<string, unknown>[] = [];
  const unplannedDeferred: Record<string, unknown>[] = [];
  // For the tripwire: the plan's deferred names some tool answered to, and the
  // names on the request that the plan does not name.
  const answered = new Set<string>();
  const unplanned: string[] = [];

  for (const entry of entries) {
    const wireName = typeof entry.name === "string" ? entry.name : undefined;
    const name = wireName === undefined ? undefined : planName(wireName);
    const deferredIndex = name === undefined ? undefined : deferredRank.get(name);
    if (name !== undefined && deferredIndex !== undefined) {
      answered.add(name);
      if (
        wireName !== undefined &&
        entry.defer_loading !== true &&
        (usedWithoutReference.has(wireName) || held.has(name))
      ) {
        // pi left it immediate because the context calls it, or the session
        // holds it, and nothing reveals it. Keep its full schema on this
        // request.
        unplannedImmediate.push(entry);
        continue;
      }
      deferred.push({ rank: deferredIndex, entry });
      continue;
    }
    const kernelIndex = name === undefined ? undefined : kernelRank.get(name);
    if (kernelIndex !== undefined) {
      kernel.push({ rank: kernelIndex, entry });
      continue;
    }
    if (wireName !== undefined) {
      unplanned.push(wireName);
    }
    if (entry.defer_loading === true) {
      unplannedDeferred.push(entry);
      continue;
    }
    unplannedImmediate.push(entry);
  }

  if (deferred.length === 0) {
    // None of the plan's deferred tools are on this request. Nothing of ours to
    // impose, and reordering the kernel alone would only risk churn. It is also
    // how a call that does not use the plan looks, so the tripwire stays silent
    // here (a plan whose every deferred name is renamed is the blind spot).
    return undefined;
  }
  // A request built from the plan that still has plan names nobody answers to
  // beside names the plan does not know: a rename we do not read. The array is
  // shaped as below either way; this only says so once.
  const unmatchedDeferred = active.deferred.filter((name) => !answered.has(name));
  const drift: RunToolPlanDrift | undefined =
    unmatchedDeferred.length > 0 && unplanned.length > 0 ? { unmatchedDeferred, unplanned } : undefined;

  kernel.sort((a, b) => a.rank - b.rank);
  deferred.sort((a, b) => a.rank - b.rank);
  for (const { entry } of kernel) {
    if ("defer_loading" in entry) {
      delete entry.defer_loading;
    }
  }
  for (const { entry } of deferred) {
    entry.defer_loading = true;
  }

  const ordered = [
    ...kernel.map((item) => item.entry),
    ...unplannedImmediate,
    ...deferred.map((item) => item.entry),
    ...unplannedDeferred,
  ];
  arr.length = 0;
  arr.push(...ordered);
  return drift;
}

function visitAnthropicContentBlocks(
  payload: Record<string, unknown>,
  visit: (block: Record<string, unknown>) => void,
): void {
  const visitBlocks = (blocks: unknown): void => {
    if (!Array.isArray(blocks)) {
      return;
    }
    for (const block of blocks) {
      if (block && typeof block === "object" && !Array.isArray(block)) {
        visit(block as Record<string, unknown>);
      }
    }
  };

  visitBlocks(payload.system);
  if (!Array.isArray(payload.messages)) {
    return;
  }
  for (const message of payload.messages) {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      continue;
    }
    visitBlocks((message as Record<string, unknown>).content);
  }
}

function findAnthropicPayloadCacheControl(payload: Record<string, unknown>): AnthropicCacheControl | undefined {
  let found: AnthropicCacheControl | undefined;
  visitAnthropicContentBlocks(payload, (block) => {
    const control = normalizeAnthropicCacheControl(block.cache_control);
    if (!control) {
      return;
    }
    if (!found || control.ttl === "1h") {
      found = control;
    }
  });
  return found;
}

function replaceAnthropicPayloadCacheControls(
  payload: Record<string, unknown>,
  cacheControl: AnthropicCacheControl,
): void {
  visitAnthropicContentBlocks(payload, (block) => {
    if (Object.hasOwn(block, "cache_control")) {
      block.cache_control = { ...cacheControl };
    }
  });

  if (typeof payload.system === "string" && payload.system.length > 0) {
    payload.system = [
      {
        type: "text",
        text: payload.system,
        cache_control: { ...cacheControl },
      },
    ];
  } else if (Array.isArray(payload.system)) {
    markLastEntryWithAnthropicCacheControl(payload.system, cacheControl);
  }

  if (!Array.isArray(payload.messages)) {
    return;
  }
  for (let index = payload.messages.length - 1; index >= 0; index -= 1) {
    const candidate = payload.messages[index];
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      continue;
    }
    const message = candidate as Record<string, unknown>;
    if (message.role !== "user") {
      continue;
    }
    if (typeof message.content === "string" && message.content.length > 0) {
      message.content = [
        {
          type: "text",
          text: message.content,
          cache_control: { ...cacheControl },
        },
      ];
    } else if (Array.isArray(message.content)) {
      markLastEntryWithAnthropicCacheControl(message.content, cacheControl);
    }
    return;
  }
}

/**
 * Explicit generic Anthropic cache retention setting from `extraParams`
 * (`cacheRetention` takes precedence over legacy `cacheControlTtl`).
 */
export function resolveExplicitGenericAnthropicCacheRetention(
  extraParams: Record<string, unknown> | undefined,
): "none" | "short" | "long" | undefined {
  const retention = extraParams?.cacheRetention;
  if (retention === "none" || retention === "short" || retention === "long") {
    return retention;
  }
  const legacyTtl = extraParams?.cacheControlTtl;
  if (legacyTtl === "5m") {
    return "short";
  }
  if (legacyTtl === "1h") {
    return "long";
  }
  return undefined;
}

function hasExplicitGenericAnthropicCacheSetting(extraParams: Record<string, unknown> | undefined): boolean {
  return resolveExplicitGenericAnthropicCacheRetention(extraParams) !== undefined;
}

function stripAllAnthropicPayloadCacheControls(payload: Record<string, unknown>): void {
  visitAnthropicContentBlocks(payload, (block) => {
    if ("cache_control" in block) {
      delete block.cache_control;
    }
  });
  if (Array.isArray(payload.tools)) {
    for (const tool of payload.tools) {
      if (tool && typeof tool === "object" && !Array.isArray(tool) && "cache_control" in tool) {
        delete (tool as Record<string, unknown>).cache_control;
      }
    }
  }
}

/**
 * Turn the final agent-specific suffix into its own Anthropic system block.
 * The existing marker stays on the suffix and is copied to the stable prefix,
 * giving Claude an explicit cache write before changes to agent skills or memory.
 * This uses the fourth explicit breakpoint alongside tools, the full system
 * suffix, and pi-ai's last-user marker.
 */
function splitFinalSystemContextCacheBlock(blocks: unknown[], finalSystemContext: string | undefined): void {
  const finalText = finalSystemContext?.trim();
  if (!finalText) {
    return;
  }

  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const candidate = blocks[index];
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      continue;
    }
    const block = candidate as Record<string, unknown>;
    if (block.type !== "text" || typeof block.text !== "string" || !block.cache_control) {
      continue;
    }

    const text = block.text.trimEnd();
    if (!text.endsWith(finalText)) {
      continue;
    }
    const prefix = text.slice(0, text.length - finalText.length).trimEnd();
    if (!prefix) {
      return;
    }

    blocks.splice(index, 1, { ...block, text: prefix }, { ...block, text: finalText });
    return;
  }
}

/** The object-shaped content blocks of a payload message, in order. */
function messageContentBlocks(message: Record<string, unknown>): Array<Record<string, unknown>> {
  if (!Array.isArray(message.content)) {
    return [];
  }
  return message.content.filter(
    (block): block is Record<string, unknown> => Boolean(block) && typeof block === "object" && !Array.isArray(block),
  );
}

/** True when this message carries any of the turn's ephemeral wire texts. */
function isEphemeralMessage(message: Record<string, unknown>, ephemeralTexts: readonly string[]): boolean {
  const carries = (text: string): boolean => {
    if (typeof message.content === "string") {
      return message.content.includes(text);
    }
    return messageContentBlocks(message).some((block) => typeof block.text === "string" && block.text.includes(text));
  };
  return ephemeralTexts.some(carries);
}

/**
 * Put the final message cache breakpoint on the last STABLE message.
 *
 * The payload allows four breakpoints and the message-array cache exists only
 * as the prefix ending at the last one, so that marker must sit on content that
 * will be byte-identical next turn. Ephemeral, model-only injections are not:
 * marking one caches text that is gone next turn, the next request cannot match
 * that entry, and it falls back to the system breakpoint — losing the entire
 * message cache every turn the injection fires.
 *
 * So: strip the marker from any trailing ephemeral messages and re-place it on
 * the newest non-ephemeral user-role message, carrying the same TTL. The
 * ephemeral tail then sits after the cached prefix and costs only its own
 * tokens.
 *
 * A no-op when the turn registered no ephemeral content, which is every
 * ordinary turn — the existing placement is untouched.
 */
function placeFinalMessageCacheMarkerOnStableContent(
  payload: Record<string, unknown>,
  ephemeralTexts: readonly string[] | undefined,
): void {
  if (!ephemeralTexts?.length || !Array.isArray(payload.messages)) {
    return;
  }

  let released: AnthropicCacheControl | undefined;
  let stableUserMessage: Record<string, unknown> | undefined;

  for (let index = payload.messages.length - 1; index >= 0; index -= 1) {
    const candidate = payload.messages[index];
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      continue;
    }
    const message = candidate as Record<string, unknown>;
    if (message.role !== "user") {
      continue;
    }
    if (isEphemeralMessage(message, ephemeralTexts)) {
      // Remember the TTL we are taking off so the stable site inherits it
      // rather than a re-derived default, then clear it.
      for (const block of messageContentBlocks(message)) {
        const control = normalizeAnthropicCacheControl(block.cache_control);
        if (control && (!released || control.ttl === "1h")) {
          released = control;
        }
        delete block.cache_control;
      }
      continue;
    }
    stableUserMessage = message;
    break;
  }

  if (!stableUserMessage) {
    // Nothing stable to mark (a first turn whose only user content is
    // ephemeral). Leaving the messages unmarked is correct: the system
    // breakpoint still caches the prompt, and there is no prefix worth
    // caching behind it yet.
    return;
  }

  const cacheControl = released ?? findAnthropicPayloadCacheControl(payload);
  if (!cacheControl) {
    return;
  }
  if (typeof stableUserMessage.content === "string" && stableUserMessage.content.length > 0) {
    stableUserMessage.content = [{ type: "text", text: stableUserMessage.content, cache_control: { ...cacheControl } }];
    return;
  }
  if (Array.isArray(stableUserMessage.content)) {
    markLastEntryWithAnthropicCacheControl(stableUserMessage.content, cacheControl);
  }
}

function findBedrockPayloadCachePoint(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  let found: Record<string, unknown> | undefined;
  const visitBlocks = (blocks: unknown): void => {
    if (!Array.isArray(blocks)) {
      return;
    }
    for (const block of blocks) {
      if (!block || typeof block !== "object" || Array.isArray(block)) {
        continue;
      }
      const cachePoint = (block as Record<string, unknown>).cachePoint;
      if (!cachePoint || typeof cachePoint !== "object" || Array.isArray(cachePoint)) {
        continue;
      }
      const candidate = { ...(cachePoint as Record<string, unknown>) };
      if (!found || candidate.ttl === "1h") {
        found = candidate;
      }
    }
  };

  visitBlocks(payload.system);
  if (Array.isArray(payload.messages)) {
    for (const message of payload.messages) {
      if (message && typeof message === "object" && !Array.isArray(message)) {
        visitBlocks((message as Record<string, unknown>).content);
      }
    }
  }
  return found;
}

function appendBedrockToolsCachePoint(arr: unknown[], cachePoint: Record<string, unknown> | undefined): void {
  if (arr.length === 0 || !cachePoint) {
    return;
  }
  const last = arr[arr.length - 1];
  if (last && typeof last === "object" && "cachePoint" in last) {
    (last as Record<string, unknown>).cachePoint = { ...cachePoint };
    return;
  }
  arr.push({ cachePoint: { ...cachePoint } });
}

/**
 * OpenRouter's sticky-routing key: requests that share it stay on one upstream
 * provider, so its cache can serve them. It carries the agent's prompt cache
 * key, so every chat of an agent reaches the provider holding its shared
 * prefix (#849); outside the agent runner it falls back to the session id.
 */
function applyOpenRouterSessionId(payload: unknown, routingKey: string | undefined): void {
  if (!routingKey || !payload || typeof payload !== "object" || Array.isArray(payload)) {
    return;
  }
  (payload as Record<string, unknown>).session_id = routingKey;
}

export function createOpenRouterSystemCacheWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (
      typeof model.provider !== "string" ||
      typeof model.id !== "string" ||
      !isOpenRouterAnthropicModel(model.provider, model.id)
    ) {
      return underlying(model, context, options);
    }

    const originalOnPayload = options?.onPayload;
    const finalSystemContext = getFinalSystemContextForCache(context);
    const ephemeralModelContent = getEphemeralModelContent(context);
    return underlying(model, context, {
      ...options,
      onPayload: (payload) => {
        const obj = payload as Record<string, unknown>;
        const messages = obj?.messages;
        if (Array.isArray(messages)) {
          for (const msg of messages as Array<{ role?: string; content?: unknown }>) {
            if (msg.role !== "system" && msg.role !== "developer") {
              continue;
            }
            if (typeof msg.content === "string") {
              msg.content = [
                { type: "text", text: msg.content, cache_control: { ...OPENROUTER_ANTHROPIC_CACHE_CONTROL } },
              ];
            } else if (Array.isArray(msg.content) && msg.content.length > 0) {
              markLastEntryEphemeral(msg.content);
            }
            if (Array.isArray(msg.content)) {
              splitFinalSystemContextCacheBlock(msg.content, finalSystemContext);
            }
          }
        }
        // Also cache the tool schema -- this is the ~5-8 KB block that
        // Claude Code's 92% cache hit rate hinges on. Without this marker,
        // tool definitions are recomputed at full price every turn.
        const tools = obj?.tools;
        if (Array.isArray(tools)) {
          markLastEntryEphemeral(tools);
        }
        placeFinalMessageCacheMarkerOnStableContent(obj, ephemeralModelContent);
        return originalOnPayload?.(payload, model);
      },
    });
  };
}

/**
 * The tripwire's reporter: the first finding a wrapper sees goes to `report`,
 * the rest are dropped. A wrapper is built for each attempt of a run, so this is
 * a line an attempt, not a line a request. A report that throws is dropped too:
 * the tripwire is a log, and it never fails the request it is watching.
 */
function reportOnce(report: ((drift: RunToolPlanDrift) => void) | undefined): (drift?: RunToolPlanDrift) => void {
  let reported = false;
  return (drift) => {
    if (reported || !drift || !report) {
      return;
    }
    reported = true;
    try {
      report(drift);
    } catch {
      // Nowhere to say so that would not be the thing that just failed.
    }
  };
}

/**
 * INTERIM: replaced by router step 1's cache split.
 * Narrow allow for custom or router (non-curated) provider rows talking
 * `anthropic-messages` with a curated Anthropic model id (for example
 * `claude-sonnet-5-5`), keyed on wire + curated id with no provider-name
 * branch in core. Curated non-Anthropic providers (such as `opencode`) keep
 * their own catalogue policy untouched.
 */
export function isInterimAnthropicMessagesCuratedModel(
  provider: string,
  api: string | undefined,
  modelId: string,
): boolean {
  return !isCuratedProvider(provider) && api === "anthropic-messages" && isCuratedModel("anthropic", modelId);
}

// Anthropic-family detection for the tools-only cache wrapper. Direct
// Anthropic and Vertex use cache_control on a tool definition. Bedrock
// Converse uses a separate cachePoint entry in toolConfig.tools. Router
// providers that map a model to canonical `anthropic/*` and speak the native
// Anthropic Messages wire (without dropping prompt caching) also qualify.
function isDirectAnthropicFamily(provider: string, modelId: string, api?: string): boolean {
  const p = provider.toLowerCase();
  const id = modelId.toLowerCase();
  if (p === "anthropic" || p === "anthropic-vertex") {
    return true;
  }
  if (p === "amazon-bedrock" && id.includes("claude")) {
    return true;
  }
  const identity = resolveEffectiveModelIdentity({ provider, modelId });
  if (identity.isDelegated) {
    return (
      identity.effectiveProvider === "anthropic" &&
      (api === undefined || api === "anthropic-messages") &&
      identity.routerCapabilities?.nativeAnthropicWire !== "dropped" &&
      identity.routerCapabilities?.promptCache !== "dropped"
    );
  }
  // INTERIM: non-delegated custom anthropic-messages endpoints (PR #614).
  if (isInterimAnthropicMessagesCuratedModel(provider, api, modelId)) {
    return true;
  }
  return false;
}

// pi-ai applies each provider's cache marker to the system and last user
// content, but not to the tool schema. Copy the marker from the generated
// payload so tools use the exact same TTL and caching remains off when the
// provider emitted no marker.
function createAnthropicCacheControlWrapper(
  baseStreamFn: StreamFn | undefined,
  nativeCacheControl?: AnthropicCacheControl,
  toolPlan?: RunToolPlan,
  onPlanDrift?: (drift: RunToolPlanDrift) => void,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  const reportDrift = reportOnce(onPlanDrift);
  return (model, context, options) => {
    if (
      typeof model.provider !== "string" ||
      typeof model.id !== "string" ||
      !isDirectAnthropicFamily(model.provider, model.id, model.api)
    ) {
      return underlying(model, context, options);
    }
    const originalOnPayload = options?.onPayload;
    const finalSystemContext = getFinalSystemContextForCache(context);
    const ephemeralModelContent = getEphemeralModelContent(context);
    return underlying(model, context, {
      ...options,
      onPayload: (payload) => {
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          return originalOnPayload?.(payload, model);
        }
        const payloadObj = payload as Record<string, unknown>;
        if (nativeCacheControl) {
          replaceAnthropicPayloadCacheControls(payloadObj, nativeCacheControl);
        }
        const system = payloadObj?.system;
        if (Array.isArray(system)) {
          splitFinalSystemContextCacheBlock(system, finalSystemContext);
        }
        if (model.provider.toLowerCase() === "amazon-bedrock") {
          const toolConfig = payloadObj?.toolConfig;
          if (toolConfig && typeof toolConfig === "object" && !Array.isArray(toolConfig)) {
            const tools = (toolConfig as Record<string, unknown>).tools;
            if (Array.isArray(tools)) {
              appendBedrockToolsCachePoint(tools, findBedrockPayloadCachePoint(payloadObj));
            }
          }
        } else {
          const tools = payloadObj?.tools;
          if (Array.isArray(tools)) {
            // Order and mark first, so the breakpoint below lands on the last
            // tool kept in full (the kernel's, or a held one behind it) rather
            // than on whatever pi happened to leave last.
            reportDrift(applyRunToolPlanToAnthropicTools(tools, toolPlan, payloadObj.messages));
            const cacheControl = nativeCacheControl ?? findAnthropicPayloadCacheControl(payloadObj);
            if (cacheControl) {
              markLastImmediateAnthropicTool(tools, cacheControl);
            }
          }
        }
        placeFinalMessageCacheMarkerOnStableContent(payloadObj, ephemeralModelContent);
        return originalOnPayload?.(payload, model);
      },
    });
  };
}

/**
 * Keep the final message breakpoint off ephemeral content, and change nothing
 * else about the payload.
 *
 * The relocation is a placement rule, not a cache-control translation. pi-ai
 * marks the last user-role message for EVERY retention shape it is given — the
 * generic `cacheRetention`, the legacy `cacheControlTtl`, and its own "short"
 * default when nothing is configured — and the ephemeral tail is exactly that
 * message. So a request whose markers we do not otherwise touch still needs the
 * marker moved back onto stable content, or it re-writes the whole conversation
 * every tool step of every turn that injects trailing context.
 *
 * This wrapper asserts no TTL of its own: the marker it moves carries whatever
 * control the request already had.
 */
function createAnthropicMessageCachePlacementWrapper(
  baseStreamFn: StreamFn | undefined,
  toolPlan?: RunToolPlan,
  onPlanDrift?: (drift: RunToolPlanDrift) => void,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  const reportDrift = reportOnce(onPlanDrift);
  return (model, context, options) => {
    if (
      typeof model.provider !== "string" ||
      typeof model.id !== "string" ||
      !isDirectAnthropicFamily(model.provider, model.id, model.api)
    ) {
      return underlying(model, context, options);
    }
    const originalOnPayload = options?.onPayload;
    const ephemeralModelContent = getEphemeralModelContent(context);
    return underlying(model, context, {
      ...options,
      onPayload: (payload) => {
        if (payload && typeof payload === "object" && !Array.isArray(payload)) {
          const payloadObj = payload as Record<string, unknown>;
          // An explicit generic cache setting owns the TTL, so we still leave
          // pi's markers alone here. The tools array is a different question:
          // the plan has to shape it either way, or it keeps changing shape
          // across a load and the marker placement is moot.
          if (Array.isArray(payloadObj.tools)) {
            reportDrift(applyRunToolPlanToAnthropicTools(payloadObj.tools, toolPlan, payloadObj.messages));
          }
          placeFinalMessageCacheMarkerOnStableContent(payloadObj, ephemeralModelContent);
        }
        return originalOnPayload?.(payload, model);
      },
    });
  };
}

export function createAnthropicToolsCacheWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  return createAnthropicCacheControlWrapper(baseStreamFn);
}

/**
 * Whether the native cache-control wrapper is installed for a model: direct
 * Anthropic, Claude on Vertex, and the test harness's Anthropic models. Vertex
 * takes the rows' `ttl: "1h"` as Anthropic's API does
 * (https://docs.cloud.google.com/vertex-ai/generative-ai/docs/partner-models/claude/prompt-caching: "You can
 * extend the TTL to one hour by setting "ttl": "1h" within the cache_control
 * object"), on every model but the Claude 3 ones its rows no longer carry.
 */
export function appliesAnthropicNativeCacheControl(provider: string, modelId: string, api?: string): boolean {
  if (provider === "anthropic" || provider === "anthropic-vertex" || isTestHarnessAnthropicModel(provider, modelId)) {
    return true;
  }
  const identity = resolveEffectiveModelIdentity({ provider, modelId });
  if (identity.isDelegated) {
    if (identity.effectiveProvider !== "anthropic") {
      return false;
    }
    if (api !== undefined && api !== "anthropic-messages") {
      return false;
    }
    if (
      identity.routerCapabilities?.nativeAnthropicWire === "dropped" ||
      identity.routerCapabilities?.promptCache === "dropped"
    ) {
      return false;
    }
    return true;
  }
  return isInterimAnthropicMessagesCuratedModel(provider, api, modelId);
}

/**
 * Single shared gate deciding whether a route actually runs `applyRunToolPlanToAnthropicTools`
 * to stamp `defer_loading: true` on the outgoing Anthropic Messages wire (T-1202).
 *
 * Both `attempt.ts` (`modelSupportsDeferredToolUniverse`, which appends deferred tool schemas to
 * `context.tools`) and `extra-params.ts` (which passes `toolPlan` into
 * `createAnthropicNativeCacheControlWrapper`) read this one gate, so no plan, Vertex, Bedrock,
 * router or self-hosted route can ever emit deferred tool definitions without `defer_loading: true`.
 */
export function appliesAnthropicRunToolPlan(provider: string, modelId: string, api?: string): boolean {
  if (api !== undefined && api !== "anthropic-messages") {
    return false;
  }
  const normalizedProvider = provider.trim().toLowerCase();
  // Deferred tool loading is off on Vertex, Bedrock, the masked Player One AI plan row
  // (until defer_loading billing through providers.1p.dev is proven — T-1202; unmasked
  // player-one-provider rows stay unchanged), the loopback test harness, and non-delegated
  // interim custom anthropic-messages endpoints (PR #614).
  if (
    normalizedProvider === "anthropic-vertex" ||
    normalizedProvider === "amazon-bedrock" ||
    isPlayerOneAiModel(provider, modelId)
  ) {
    return false;
  }
  if (isTestHarnessAnthropicModel(provider, modelId)) {
    return false;
  }
  if (
    !resolveEffectiveModelIdentity({ provider, modelId }).isDelegated &&
    isInterimAnthropicMessagesCuratedModel(provider, api, modelId)
  ) {
    return false;
  }
  return appliesAnthropicNativeCacheControl(provider, modelId, api) && isDirectAnthropicFamily(provider, modelId, api);
}

/**
 * The cache_control the native wrapper applies: the catalogue's or the
 * config's own entry. Undefined when there is none, and when an explicit
 * generic setting owns the TTL: pi-ai's markers are then left as they are
 * rather than overlaid with a translation of the native param.
 */
export function resolveAnthropicNativeCacheControl(
  extraParams: Record<string, unknown> | undefined,
): AnthropicCacheControl | undefined {
  return hasExplicitGenericAnthropicCacheSetting(extraParams)
    ? undefined
    : normalizeAnthropicCacheControl(extraParams?.cache_control);
}

/** Apply Anthropic's own cache_control catalogue/config entry without translating it. */
export function createAnthropicNativeCacheControlWrapper(
  baseStreamFn: StreamFn | undefined,
  extraParams: Record<string, unknown> | undefined,
  toolPlan?: RunToolPlan,
  onPlanDrift?: (drift: RunToolPlanDrift) => void,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  const nativeCacheControl = resolveAnthropicNativeCacheControl(extraParams);
  return nativeCacheControl
    ? createAnthropicCacheControlWrapper(underlying, nativeCacheControl, toolPlan, onPlanDrift)
    : createAnthropicMessageCachePlacementWrapper(underlying, toolPlan, onPlanDrift);
}

/**
 * INTERIM: replaced by router step 1's cache split.
 * Applies Anthropic's curated 1h `cache_control`, system-block split, and
 * tool-schema cache breakpoint to custom or router (non-curated)
 * `anthropic-messages` rows serving a curated Anthropic model id, self-gating
 * on `model.provider` + `model.api`. Explicit generic overrides: `"none"`
 * disables and strips all `cache_control`, `"short"`/`"5m"` keeps plain 5m,
 * and `"long"`/`"1h"` (or unset) applies the interim 1h path. Leaves
 * `RunToolPlan` (`defer_loading`) off until upstream handling is proven.
 */
export function createInterimAnthropicMessagesCacheControlWrapper(
  baseStreamFn: StreamFn | undefined,
  extraParams: Record<string, unknown> | undefined,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (
      typeof model.provider !== "string" ||
      typeof model.id !== "string" ||
      !isInterimAnthropicMessagesCuratedModel(model.provider, model.api, model.id)
    ) {
      return underlying(model, context, options);
    }
    const explicitRetention = resolveExplicitGenericAnthropicCacheRetention(extraParams);
    if (explicitRetention === "none") {
      const originalOnPayload = options?.onPayload;
      return underlying(model, context, {
        ...options,
        cacheRetention: "none",
        onPayload: (payload) => {
          if (payload && typeof payload === "object" && !Array.isArray(payload)) {
            stripAllAnthropicPayloadCacheControls(payload as Record<string, unknown>);
          }
          return originalOnPayload?.(payload, model);
        },
      } as typeof options);
    }
    if (explicitRetention === "short") {
      const wrapped = createAnthropicMessageCachePlacementWrapper(underlying);
      return wrapped(model, context, options);
    }
    const nativeCacheControl =
      explicitRetention === "long"
        ? ({ type: "ephemeral", ttl: "1h" } as const)
        : (normalizeAnthropicCacheControl(extraParams?.cache_control) ??
          normalizeAnthropicCacheControl(curatedModelParams("anthropic", model.id)?.cache_control));
    const wrapped = nativeCacheControl
      ? createAnthropicCacheControlWrapper(underlying, nativeCacheControl)
      : createAnthropicMessageCachePlacementWrapper(underlying);
    return wrapped(model, context, options);
  };
}

/**
 * The placement rule alone, on every route that sends Anthropic's message
 * format. pi-ai's adapter marks the last user message of each request on all of
 * them, and when that message is this request's alone (a trailing-context copy
 * on the call that introduces it, the compaction call's instruction) the mark
 * is moved onto the message before it, which the next request sends the same.
 * The native wrapper does this already for Anthropic's own API and Vertex;
 * this covers Kimi, MiniMax and the Claude rows of the gateways. It changes no TTL, adds no
 * mark, and does nothing on a request that registered no one-off message.
 */
export function createAnthropicMessagesStableCachePlacementWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const ephemeralModelContent = getEphemeralModelContent(context);
    if (model.api !== "anthropic-messages" || !ephemeralModelContent?.length) {
      return underlying(model, context, options);
    }
    const originalOnPayload = options?.onPayload;
    return underlying(model, context, {
      ...options,
      onPayload: (payload) => {
        if (payload && typeof payload === "object" && !Array.isArray(payload)) {
          placeFinalMessageCacheMarkerOnStableContent(payload as Record<string, unknown>, ephemeralModelContent);
        }
        return originalOnPayload?.(payload, model);
      },
    });
  };
}

export function createOpenRouterWrapper(baseStreamFn: StreamFn | undefined, thinkingLevel?: ThinkLevel): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const onPayload = options?.onPayload;
    const attributionHeaders = resolveProviderAttributionHeaders("openrouter");
    return underlying(model, context, {
      ...options,
      headers: {
        ...attributionHeaders,
        ...options?.headers,
      },
      onPayload: (payload) => {
        normalizeProxyReasoningPayload(payload, thinkingLevel);
        applyOpenRouterSessionId(payload, promptCacheRoutingKey(options));
        return onPayload?.(payload, model);
      },
    });
  };
}

export function isProxyReasoningUnsupported(modelId: string): boolean {
  return modelId.toLowerCase().startsWith("x-ai/");
}

export function createKilocodeWrapper(baseStreamFn: StreamFn | undefined, thinkingLevel?: ThinkLevel): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const onPayload = options?.onPayload;
    return underlying(model, context, {
      ...options,
      headers: {
        ...options?.headers,
        ...resolveKilocodeAppHeaders(),
      },
      onPayload: (payload) => {
        normalizeProxyReasoningPayload(payload, thinkingLevel);
        return onPayload?.(payload, model);
      },
    });
  };
}
