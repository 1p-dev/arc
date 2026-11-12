/**
 * The one place a catalogue row's request facts become an Amazon Bedrock
 * Converse request (pi-ai's `bedrock-converse-stream` adapter).
 *
 * pi-ai picks a request shape from the model id: adaptive thinking for the ids
 * it knows, a thinking budget plus the interleaved-thinking beta for every
 * other Claude id (Opus 5.5 and Haiku 5.5 among them, which the adaptive
 * generation refuses), `max` sent as `high`, and nothing at all for a model
 * that is not Claude. For a curated row the shape comes from the row instead,
 * and this shaper REPLACES `additionalModelRequestFields` wholesale:
 *
 *   - a Claude row (`compat.anthropicAdaptiveThinking`) takes Anthropic's
 *     fields, planned by `planAnthropicThinking` exactly as on Anthropic's own
 *     API and written in Converse's place for them: `thinking` and
 *     `output_config.effort`, never effort inside `thinking` (AWS refuses that
 *     with a ValidationException);
 *   - `compat.bedrockReasoning: "reasoning-config"` (Amazon Nova) takes
 *     `reasoningConfig: {type, maxReasoningEffort}`; at high, Bedrock refuses a
 *     token limit or sampling settings, so they go;
 *   - `compat.bedrockReasoning: "reasoning-effort"` (GLM 5.3) takes
 *     `reasoning_effort: <level>`;
 *   - `compat.bedrockReasoning: "reasoning-object-effort"` (Kimi K3) takes
 *     `reasoning: {effort: <level>}`, with off sent as the effort `none`;
 *   - any other row sends no reasoning field (it lists one level).
 *
 * Every level is written out, the row's default and native levels included,
 * so a request never depends on what the model does with no field (Kimi K3
 * takes GLM's `reasoning_effort` and ignores it, silently).
 *
 * It also strips what the row says the model refuses, sends a refused forced
 * tool choice as `auto`, places the row's own cache points (`params.cachePoint`)
 * in place of pi's, and keeps earlier reasoning out of a request where a replay
 * is unproven (every row that is not Claude; Kimi K3's card says Converse
 * fails with InternalServerException on one) or could be refused (a Claude row
 * that binds its thinking blocks to the prefix: until a live probe shows
 * Bedrock takes the binding field, its blocks are not replayed).
 *
 * Whatever the row, a request to a standard Bedrock runtime endpoint is pinned
 * to that endpoint's region through the call's scoped `env.AWS_REGION`, which
 * pi-ai reads ahead of the process environment: the rows were listed, and
 * priced, for that region (resolveAmazonBedrockRegion), and a Bedrock API key
 * works only in the region it was created in. A request that carries a key
 * goes only to such an endpoint, and never while the process environment
 * redirects the SDK's endpoint. A non-secret marker standing in for a key (the
 * models.json marker, an environment variable's name, the registry's inert
 * key) is never forwarded, since pi-ai sends any `apiKey` as a Bedrock bearer
 * token.
 */
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  type BedrockReasoning,
  clampEffortLevel,
  curatedAnthropicAdaptiveThinking,
  curatedBedrockReasoning,
  curatedEffortSpec,
  curatedModelParams,
  curatedRequestShape,
  type CuratedRequestShape,
  EFFORT_LEVEL_ORDER,
  type EffortLevel,
  type EffortSpec,
} from "../../catalog/curated-models.js";
import { INERT_REGISTRATION_API_KEY } from "../../catalog/register-curated-providers.js";
import {
  AWS_ENDPOINT_OVERRIDE_ENV,
  BedrockEndpointRefusedError,
  bedrockRegionFromBaseUrl,
} from "../amazon-bedrock-region.js";
import { AWS_BEARER_TOKEN_ENV, AWS_BEDROCK_SKIP_AUTH_ENV } from "../aws-credentials.js";
import { awsProfileBedrockEndpoint } from "../aws-shared-config.js";
import { isNonSecretApiKeyMarker } from "../model-auth-markers.js";
import { AMBIENT_AUTH_MARKER, streamSimple } from "../pi-api-registry.js";
import { type AnthropicThinkingPlan, planAnthropicThinking } from "./anthropic-request-shape.js";
import { log } from "./logger.js";
import { streamWithPayloadPatch } from "./stream-payload-utils.js";
import { carriesEphemeralModelContent, getEphemeralModelContent } from "./trailing-model-context.js";

export const BEDROCK_CONVERSE_API = "bedrock-converse-stream";

/** Where a Converse request takes a cache point. */
export const BEDROCK_CACHE_FIELDS = ["system", "tools", "messages"] as const;
export type BedrockCacheField = (typeof BEDROCK_CACHE_FIELDS)[number];

/** A row's cache points (`params.cachePoint`): `ttl` is written only when the row names one. */
export interface BedrockCachePointPlan {
  ttl?: "5m" | "1h";
  fields: readonly BedrockCacheField[];
}

/** Everything a curated row decides about one Converse request. */
export interface BedrockRequestPlan {
  /** `<provider>/<id>`, for the log. */
  ref: string;
  /** The level the request runs at, after clamping to the row's levels. */
  level: EffortLevel;
  /** `additionalModelRequestFields` exactly as sent; undefined sends none. */
  additionalModelRequestFields?: Record<string, unknown>;
  /** `inferenceConfig` keys left out. */
  dropInferenceConfig: ReadonlyArray<"maxTokens" | "temperature" | "topP">;
  /** The row's cache points; undefined places none. */
  cachePoint?: BedrockCachePointPlan;
  /** Keep the assistant turns' earlier reasoning (`reasoningContent`) out of the request. */
  stripReplayedReasoning: boolean;
  /** A forced tool choice (`any`, or one named tool) goes as `auto`. */
  forcedToolChoiceToAuto: boolean;
  /** One line for the log when an effort was clamped to an off setting's ceiling. */
  clampNote?: string;
}

const rank = (level: EffortLevel): number => EFFORT_LEVEL_ORDER.indexOf(level);

/** Region names that reject Claude's `thinking.display` (pi-ai's GovCloud rule). */
const isGovCloudRegion = (region: string | undefined): boolean => Boolean(region?.startsWith("us-gov-"));

/** The row's cache points, read defensively: `params` is an opaque object. */
function readCachePoint(params: Record<string, unknown> | undefined): BedrockCachePointPlan | undefined {
  const raw = params?.cachePoint;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const entry = raw as { type?: unknown; ttl?: unknown; fields?: unknown };
  if (entry.type !== undefined && entry.type !== "default") {
    return undefined;
  }
  const ttl = entry.ttl === "5m" || entry.ttl === "1h" ? entry.ttl : undefined;
  const fields = Array.isArray(entry.fields)
    ? BEDROCK_CACHE_FIELDS.filter((field) => (entry.fields as unknown[]).includes(field))
    : [...BEDROCK_CACHE_FIELDS];
  return fields.length > 0 ? { ...(ttl ? { ttl } : {}), fields } : undefined;
}

/** Claude's fields for one plan, in Converse's `additionalModelRequestFields`. */
function claudeFields(
  plan: AnthropicThinkingPlan,
  region: string | undefined,
): { fields?: Record<string, unknown>; clampNote?: string } {
  if (plan.kind === "omit" || plan.kind === "keep") {
    return {};
  }
  if (plan.kind === "off") {
    let effort = plan.effort;
    let clampNote: string | undefined;
    if (plan.maxEffort && effort && rank(effort) > rank(plan.maxEffort)) {
      clampNote = `effort ${effort} clamped to ${plan.maxEffort}, the highest its off setting accepts`;
      effort = plan.maxEffort;
    }
    return {
      fields: { thinking: { type: plan.type }, ...(effort ? { output_config: { effort } } : {}) },
      ...(clampNote ? { clampNote } : {}),
    };
  }
  // GovCloud's Converse schema refuses `thinking.display` (pi-ai's own rule).
  const display = isGovCloudRegion(region) ? {} : { display: "summarized" };
  return {
    fields: {
      thinking: { type: "adaptive", ...display },
      ...(plan.effort ? { output_config: { effort: plan.effort } } : {}),
    },
  };
}

/** The reasoning field a non-Claude mechanism sends at one level. */
function mechanismFields(mechanism: BedrockReasoning, level: EffortLevel): Record<string, unknown> {
  switch (mechanism) {
    case "reasoning-config":
      return level === "off"
        ? { reasoningConfig: { type: "disabled" } }
        : { reasoningConfig: { type: "enabled", maxReasoningEffort: level } };
    case "reasoning-effort":
      return { reasoning_effort: level };
    case "reasoning-object-effort":
      // Kimi K3's live check (amazon-bedrock.jsonc): `none` is its off, and
      // produces no reasoning at all.
      return { reasoning: { effort: level === "off" ? "none" : level } };
  }
}

/**
 * The request a curated Converse row makes at `thinkingLevel` (the row's
 * default when none is given), or undefined for an id the catalogue does not
 * carry, whose request goes as pi-ai built it. Pure: it reads the row and
 * returns what to write.
 */
export function planBedrockRequest(params: {
  provider: string;
  id: string;
  thinkingLevel?: string;
  /** The region the request is pinned to, for GovCloud's display rule. */
  region?: string;
}): BedrockRequestPlan | undefined {
  const { provider, id } = params;
  const spec: EffortSpec | undefined = curatedEffortSpec(provider, id);
  if (!spec) {
    return undefined;
  }
  const shape: CuratedRequestShape | undefined = curatedRequestShape(provider, id);
  const level = clampEffortLevel((params.thinkingLevel ?? spec.default) as EffortLevel, spec);
  const claude = curatedAnthropicAdaptiveThinking(provider, id);
  const mechanism = curatedBedrockReasoning(provider, id);
  const refused = shape?.refusedParams ?? [];
  const drop = new Set<"maxTokens" | "temperature" | "topP">();
  if (refused.includes("temperature")) {
    drop.add("temperature");
  }
  if (refused.includes("top_p")) {
    drop.add("topP");
  }

  let additionalModelRequestFields: Record<string, unknown> | undefined;
  let clampNote: string | undefined;
  if (claude) {
    const rendered = claudeFields(planAnthropicThinking(level, spec, shape), params.region);
    additionalModelRequestFields = rendered.fields;
    clampNote = rendered.clampNote;
  } else if (mechanism) {
    additionalModelRequestFields = mechanismFields(mechanism, level);
    if (mechanism === "reasoning-config" && level === "high") {
      // The Nova user guide (extended thinking): at high effort, maxTokens,
      // temperature, topP and topK must all be unset.
      drop.add("maxTokens");
      drop.add("temperature");
      drop.add("topP");
    }
  }

  return {
    ref: `${provider}/${id}`,
    level,
    ...(additionalModelRequestFields ? { additionalModelRequestFields } : {}),
    dropInferenceConfig: [...drop],
    ...(() => {
      const cachePoint = readCachePoint(curatedModelParams(provider, id));
      return cachePoint ? { cachePoint } : {};
    })(),
    // Earlier reasoning is replayed only on a Claude row that does not bind
    // its blocks to the prefix: a replay without a signature is unproven on
    // every other model (Kimi K3 on Converse refuses one), and a binding row's
    // field is not yet proven on Bedrock.
    stripReplayedReasoning: !claude || shape?.thinkingBinding === "prefix",
    forcedToolChoiceToAuto: shape ? !shape.forcedToolChoice : false,
    ...(clampNote ? { clampNote } : {}),
  };
}

/**
 * The least reasoning a curated Converse row can be sent at: `off` where the
 * row lists it, else its lowest level (a row that always reasons). Undefined
 * for an id the catalogue does not carry. The protocol proxy sends this when
 * its caller asked for no effort.
 */
export function bedrockLeastEffortLevel(provider: string, id: string): EffortLevel | undefined {
  const ordered = (curatedEffortSpec(provider, id)?.levels ?? []).filter((level) => rank(level) >= 0);
  return ordered.toSorted((a, b) => rank(a) - rank(b))[0];
}

/** One log line per model and kind of change, for the life of the process. */
const noted = new Set<string>();

function note(ref: string, what: string): void {
  const key = `${ref}\u0000${what}`;
  if (noted.has(key)) {
    return;
  }
  noted.add(key);
  log.info(`bedrock request shape: ${ref}: ${what}`);
}

/** Test hook: forget which changes were logged. */
export function resetBedrockRequestShapeNotesForTest(): void {
  noted.clear();
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const isCachePointBlock = (block: unknown): boolean => isObject(block) && "cachePoint" in block;

/** Removes every cache point from a list of blocks, in place. */
function removeCachePoints(blocks: unknown): void {
  if (!Array.isArray(blocks)) {
    return;
  }
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    if (isCachePointBlock(blocks[i])) {
      blocks.splice(i, 1);
    }
  }
}

function cachePointBlock(plan: BedrockCachePointPlan): Json {
  return { cachePoint: { type: "default", ...(plan.ttl ? { ttl: plan.ttl } : {}) } };
}

/**
 * The user turn the messages cache point goes on: the newest one that is not
 * this request's alone. A one-off message (a trailing-context copy on the call
 * that introduces it, the compaction call's instruction) is gone next request,
 * so a point on it caches text nothing reads again; the point goes on the user
 * turn before it, which the next request sends the same, as the Anthropic and
 * OpenRouter wrappers place their marks (placeFinalMessageCacheMarkerOnStableContent).
 */
function stableUserTurn(messages: unknown[], ephemeralTexts: readonly string[]): Json | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!isObject(message) || message.role !== "user") {
      continue;
    }
    if (ephemeralTexts.length > 0 && carriesEphemeralModelContent(message, ephemeralTexts)) {
      continue;
    }
    return message;
  }
  return undefined;
}

/** At most 3 points (Bedrock allows 4): the end of `system`, of the tools, and of the newest user turn that stays. */
function placeCachePoints(
  payload: Json,
  plan: BedrockCachePointPlan | undefined,
  ephemeralTexts: readonly string[],
): void {
  const toolConfig = isObject(payload.toolConfig) ? payload.toolConfig : undefined;
  const messages = Array.isArray(payload.messages) ? (payload.messages as unknown[]) : [];
  removeCachePoints(payload.system);
  removeCachePoints(toolConfig?.tools);
  for (const message of messages) {
    if (isObject(message)) {
      removeCachePoints(message.content);
    }
  }
  if (!plan) {
    return;
  }
  if (plan.fields.includes("system") && Array.isArray(payload.system) && payload.system.length > 0) {
    payload.system.push(cachePointBlock(plan));
  }
  if (plan.fields.includes("tools") && Array.isArray(toolConfig?.tools) && toolConfig.tools.length > 0) {
    toolConfig.tools.push(cachePointBlock(plan));
  }
  const last = messages.at(-1);
  if (!plan.fields.includes("messages") || !isObject(last) || last.role !== "user") {
    return;
  }
  const target = stableUserTurn(messages, ephemeralTexts);
  if (target && Array.isArray(target.content) && target.content.length > 0) {
    target.content.push(cachePointBlock(plan));
  }
}

const isUserTurn = (message: unknown): message is Json & { content: unknown[] } =>
  isObject(message) && message.role === "user" && Array.isArray(message.content);

/**
 * Removes the assistant turns' `reasoningContent` blocks; returns how many
 * went. An assistant turn left with nothing is dropped, since Converse refuses
 * one with no content (a turn cut off mid-reasoning holds only reasoning), and
 * the user turns either side of it are joined, so the strip adds no pair of
 * adjacent user turns of its own. User turns that were already adjacent are
 * left as they came.
 *
 * The history does not otherwise alternate. The user-turn merge
 * (mergeConsecutiveUserMessages, under validateAnthropicTurns) never joins a
 * trailing-context copy (`agent-turn-context`) or a team-chat guidance entry,
 * and pi-ai's Converse conversion neither merges nor promotes user turns, so
 * the operator's message and its trailing-context copy already go as two user
 * turns in a row, on every Bedrock row, Claude included. Whether Converse
 * takes that is a live probe (amazon-bedrock.jsonc). Joining across a copy is
 * safe here: Converse has no mid-conversation system role, so a copy joined to
 * the next message gains no authority, and every replay joins the same way.
 */
function stripReasoning(payload: Json): number {
  if (!Array.isArray(payload.messages)) {
    return 0;
  }
  let stripped = 0;
  let droppedTurn = false;
  const kept: unknown[] = [];
  for (const message of payload.messages as unknown[]) {
    if (isObject(message) && message.role === "assistant" && Array.isArray(message.content)) {
      const content = message.content.filter((block) => !(isObject(block) && "reasoningContent" in block));
      stripped += message.content.length - content.length;
      droppedTurn = content.length === 0;
      if (!droppedTurn) {
        kept.push({ ...message, content });
      }
      continue;
    }
    const previous = kept.at(-1);
    if (droppedTurn && isUserTurn(message) && isUserTurn(previous)) {
      kept[kept.length - 1] = { ...previous, content: [...previous.content, ...message.content] };
    } else {
      kept.push(message);
    }
    droppedTurn = false;
  }
  payload.messages = kept;
  return stripped;
}

/**
 * Shapes a Converse payload pi-ai built for a curated row, in place, from the
 * row's plan (planBedrockRequest).
 */
export function shapeBedrockPayload(
  payload: Json,
  plan: BedrockRequestPlan,
  options?: {
    noCache?: boolean;
    /** The wire texts of this request's one-off messages (trailing-model-context.ts), which take no cache point. */
    ephemeralTexts?: readonly string[];
  },
): void {
  if (plan.additionalModelRequestFields) {
    payload.additionalModelRequestFields = structuredClone(plan.additionalModelRequestFields);
  } else {
    delete payload.additionalModelRequestFields;
  }
  if (plan.clampNote) {
    note(plan.ref, plan.clampNote);
  }

  const inference = isObject(payload.inferenceConfig) ? payload.inferenceConfig : undefined;
  for (const key of plan.dropInferenceConfig) {
    if (inference && key in inference) {
      delete inference[key];
      note(plan.ref, `inferenceConfig.${key} left out, which the model refuses at this level`);
    }
  }
  if (inference && Object.keys(inference).length === 0) {
    delete payload.inferenceConfig;
  }

  placeCachePoints(payload, options?.noCache ? undefined : plan.cachePoint, options?.ephemeralTexts ?? []);

  if (plan.stripReplayedReasoning && stripReasoning(payload) > 0) {
    note(plan.ref, "earlier reasoning left out of the history, since its replay is unproven on this model");
  }

  if (plan.forcedToolChoiceToAuto && isObject(payload.toolConfig)) {
    const choice = payload.toolConfig.toolChoice;
    if (isObject(choice) && ("any" in choice || "tool" in choice)) {
      payload.toolConfig.toolChoice = { auto: {} };
      note(plan.ref, "forced tool choice sent as auto, since the model refuses a forced tool choice");
    }
  }
}

/** True for an `apiKey` that is a marker standing in for a credential, never one. */
function isPlaceholderApiKey(apiKey: string | undefined): boolean {
  if (!apiKey) {
    return false;
  }
  const trimmed = apiKey.trim();
  return trimmed === INERT_REGISTRATION_API_KEY || trimmed === AMBIENT_AUTH_MARKER || isNonSecretApiKeyMarker(trimmed);
}

export { BedrockEndpointRefusedError };

/**
 * A provider switch exactly as pi-ai reads it (getProviderEnvValue): the
 * call's scoped value, else the process's, untrimmed. The skip-auth and key
 * checks below must agree with pi-ai to the character, or a value such as
 * `"1 "` would read as skip-auth here and as a key to send there.
 */
const piEnvValue = (env: Record<string, string> | undefined, name: string): string | undefined =>
  env?.[name] || process.env[name] || undefined;

/**
 * The call's options for a Bedrock request.
 *
 *   - A standard Bedrock runtime endpoint pins the request to its region
 *     through the scoped `env.AWS_REGION`: the rows were listed and priced for
 *     that region, and pi-ai otherwise lets the host's `AWS_REGION` win.
 *   - A Bedrock API key (the call's `apiKey`, or AWS_BEARER_TOKEN_BEDROCK,
 *     which pi-ai reads when no key is given) travels as a bearer token, so it
 *     goes only to a standard Bedrock runtime endpoint, and never while
 *     AWS_ENDPOINT_URL_BEDROCK_RUNTIME or AWS_ENDPOINT_URL would send the SDK
 *     elsewhere, or while the active AWS profile names an endpoint of its own
 *     (aws-shared-config.ts). Any other endpoint (one written into meta or
 *     config, a proxy) is refused here, where no write path can go round the
 *     check.
 *
 * Any other endpoint (a VPC endpoint or proxy, on SigV4) is left to pi-ai. A
 * placeholder `apiKey` is dropped. Never touches `process.env`.
 */
export function bedrockCallOptions<T extends { env?: Record<string, string>; apiKey?: string } | undefined>(
  model: { baseUrl?: string },
  options: T,
): T {
  const next = { ...options } as NonNullable<T> & { bearerToken?: string };
  if (isPlaceholderApiKey(next.apiKey)) {
    delete next.apiKey;
  }
  const skipAuth = piEnvValue(next.env, AWS_BEDROCK_SKIP_AUTH_ENV) === "1";
  const bearer = !skipAuth && Boolean(next.bearerToken || next.apiKey || piEnvValue(next.env, AWS_BEARER_TOKEN_ENV));
  const region = bedrockRegionFromBaseUrl(model.baseUrl);
  if (bearer) {
    if (!region) {
      throw new BedrockEndpointRefusedError(model.baseUrl);
    }
    // The SDK reads these from the process environment, ahead of the region's endpoint.
    const override = AWS_ENDPOINT_OVERRIDE_ENV.find((name) => process.env[name] || next.env?.[name]);
    if (override) {
      throw new BedrockEndpointRefusedError(model.baseUrl, `since ${override} would send it to another endpoint`);
    }
    // A profile in the shared config can name an endpoint too, which the SDK
    // takes ahead of the region's.
    const profileEndpoint = awsProfileBedrockEndpoint({ ...process.env, ...next.env });
    if (profileEndpoint) {
      throw new BedrockEndpointRefusedError(
        model.baseUrl,
        `since ${profileEndpoint} would send it to another endpoint`,
      );
    }
  }
  if (region) {
    next.env = { ...next.env, AWS_REGION: region };
  }
  return next as T;
}

/** A stream that ends at once with the refusal as an ordinary provider error. */
function refusedStream(model: { api: string; provider: string; id: string }, error: unknown): ReturnType<StreamFn> {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api as AssistantMessage["api"],
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
  };
  queueMicrotask(() => {
    stream.push({ type: "error", reason: "error", error: message });
    stream.end();
  });
  return stream;
}

/**
 * The Bedrock wrapper for an agent run or a simple completion: every Converse
 * request is pinned to its endpoint's region, and a curated row's request is
 * shaped from the row. The outermost Bedrock patch, so its payload edits are
 * the last to land (streamWithPayloadPatch runs the innermost patch first).
 */
export function createBedrockRequestShapeWrapper(
  baseStreamFn: StreamFn | undefined,
  thinkingLevel: string | undefined,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, streamOptions) => {
    if (model.api !== BEDROCK_CONVERSE_API) {
      return underlying(model, context, streamOptions);
    }
    let options: ReturnType<typeof bedrockCallOptions>;
    try {
      options = bedrockCallOptions(model, streamOptions as Parameters<typeof bedrockCallOptions>[1]);
    } catch (error) {
      return refusedStream(model, error);
    }
    const plan = planBedrockRequest({
      provider: model.provider,
      id: model.id ?? "",
      thinkingLevel,
      region: options?.env?.AWS_REGION,
    });
    if (!plan) {
      return underlying(model, context, options as Parameters<StreamFn>[2]);
    }
    // An explicit "none" (the operator's cacheRetention) turns the row's cache points off.
    const noCache = (streamOptions as { cacheRetention?: string } | undefined)?.cacheRetention === "none";
    const ephemeralTexts = getEphemeralModelContent(context) ?? [];
    return streamWithPayloadPatch(underlying, model, context, options as Parameters<StreamFn>[2], (payload) =>
      shapeBedrockPayload(payload, plan, { noCache, ephemeralTexts }),
    );
  };
}
