// The model catalogue's file format: its types, its strict schema, and the
// published layout.
//
// The catalogue's DATA lives in `models/` beside this file: `index.jsonc`
// (schema version, revision, news and the ordered provider list) and one
// `<provider>.jsonc` per provider. This module is the one reader and validator
// of those files. The runtime loads them through it (curated-models.ts), and the
// publish gate and the signer run it directly under plain Node
// (scripts/models-catalogue/*.mjs), which is why it imports nothing but Node
// built-ins and uses only type syntax Node can strip.
//
// The runtime does not read those files: it reads their published bytes from
// bundled-catalogue.generated.ts, which lock.mjs --write generates from them
// (see "The bundled module" below), so every build carries the catalogue.
//
// STRICT WHERE IT IS WRITTEN, LENIENT WHERE IT IS READ. The publish gate and
// the build read strictly: a field this runtime does not know is refused, so a
// typo never ships. A runtime reading a hosted or cached catalogue reads it
// leniently (`lenient: true`), because that catalogue may be newer than the
// runtime: what it does not understand is set aside in the smallest unit and
// named in `ignored`, never a reason to refuse the whole catalogue (see "The
// lenient read" below). Known fields are validated as strictly either way. A
// row that needs a newer runtime says so in `minRuntimeVersion`, and an older
// runtime drops that row BEFORE validation.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// ── Vocabulary ──────────────────────────────────────────────────────────────

export const MODEL_ROLES = [
  "agentic",
  "chat",
  "tool-use",
  "coding",
  "reasoning",
  "passthrough",
  "vision",
  "translate",
  "image",
  // Judgment models (TypeSafe's Jev): typed questions in, probabilities out.
  // British spelling by operator ruling; agents/routing/roles.ts owns the id.
  "judgement",
] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];

export const CAPABILITY_GRADES = ["native", "limited", "unsupported"] as const;
export type CapabilityGrade = (typeof CAPABILITY_GRADES)[number];

export const CURATED_MODEL_APIS = [
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
  "google-generative-ai",
  "ollama",
  // Amazon Bedrock's Converse API (ConverseStream), which pi-ai signs with
  // SigV4 or a Bedrock API key. Its request is shaped from the row by
  // agents/pi-embedded-runner/bedrock-request-shape.ts.
  "bedrock-converse-stream",
] as const;
export type CuratedModelApi = (typeof CURATED_MODEL_APIS)[number];

/**
 * The wires a provider's decision models speak (`judgementApi` on a provider
 * file), the decision-model counterpart of a chat row's `api`, and named as
 * wire formats the way chat's are, never as a provider. Each is one adapter
 * factory in the judge (judge/wires.ts), so a provider on a known wire is added
 * with catalogue rows alone:
 *   - `typesafe-decisions`: TypeSafe's envelope, `{ model, state, questions }`
 *     in and answers keyed by question out, at `{base}/systemone` (TypeSafe's
 *     own API, OpenRouter's decisions);
 *   - `openai-decisions`: OpenAI's Decisions API at `{base}/decisions` (OpenAI,
 *     Vercel AI Gateway, an operator's own decisions endpoint);
 *   - `google-decisions`: Google's Decisions API at `{base}/decisions` (Gemini
 *     Decision).
 *
 * GATE A NEW PROVIDER'S DECISION ROWS. `judgementApi` is first read by
 * JUDGEMENT_API_MIN_RUNTIME; a runtime before it calls only the providers its
 * own code had adapters for (TypeSafe, OpenAI and Vercel AI Gateway, and
 * OpenRouter and Google from that same release). So a NEW decision provider
 * that only `judgementApi` makes callable carries `minRuntimeVersion` at or
 * above JUDGEMENT_API_MIN_RUNTIME on every one of its decision rows: an older
 * runtime would list them with no adapter to call them. The same holds for a
 * provider moved onto a wire that a release adds later: its rows are gated to
 * that release.
 */
export const JUDGEMENT_APIS = ["typesafe-decisions", "openai-decisions", "google-decisions"] as const;
export type JudgementApi = (typeof JUDGEMENT_APIS)[number];

/** The first release that reads `judgementApi` (see JUDGEMENT_APIS): the gate for a new decision provider's rows. */
export const JUDGEMENT_API_MIN_RUNTIME = "4.0.25";

/**
 * The first release that resolves row-level `inheritsFrom` pointers (`<provider>/<modelId>`).
 * Every row declaring `inheritsFrom` must carry `minRuntimeVersion` at or above this version
 * so older runtimes (`<= 4.0.44`, including the v4.0.44 Beta hotfix) drop the row before
 * validation rather than failing the catalogue.
 */
export const INHERITS_FROM_MIN_RUNTIME = "4.0.45";

/**
 * First runtime release that honours `manualOnly: true` on a catalogue row.
 * An older runtime ignores unknown fields on lenient reads and would treat the
 * row as automatic (entering Auto, role chains, need picks and implicit-default
 * ranking). v4.0.44 is the Codex-only Beta hotfix (without main features), so
 * `manualOnly` rows gate at 4.0.45+.
 */
export const MANUAL_ONLY_MIN_RUNTIME = "4.0.45";

/**
 * Where a speed comes from (`speedSource.basis` on a provider, `speedBasis` on
 * a row that differs from its provider):
 *   - `measured`: a dated measurement of this endpoint (a third party's, which
 *     only grades it, or the provider's own published stats);
 *   - `claim`: the provider states a figure for this endpoint, not measured by
 *     anyone else ("about 180 tokens a second");
 *   - `borrowed`: nothing measures this endpoint, so the row takes its model's
 *     timing on the maker's own API;
 *   - `estimate`: nothing measures the model anywhere.
 * A speed label ("Fast") or an SLA floor for a tier Player One does not use is none
 * of these, and gives no figure.
 */
export const SPEED_BASES = ["measured", "claim", "borrowed", "estimate"] as const;
export type SpeedBasis = (typeof SPEED_BASES)[number];

/**
 * What a row's relative cost is measured from (the projection's `relativeCostBasis`):
 *   - `price`: the row's own per-token price;
 *   - `plan-rate`: the per-token rate a plan-only provider draws its credits at
 *     (the row's own price on a provider billed only by plan);
 *   - `maker-price`: the model's list price on its maker's own API, for a row a
 *     plan serves at $0 (the quota each call draws is taken to follow it);
 *   - `estimate`: the median price of the model's priced rows on other providers.
 */
export const RELATIVE_COST_BASES = ["price", "plan-rate", "maker-price", "estimate"] as const;
export type RelativeCostBasis = (typeof RELATIVE_COST_BASES)[number];

/**
 * A row's grades as a provider file holds them: this model ON THIS PROVIDER.
 * Whole numbers from 0 to 10 on ONE scale across every provider, 10 the
 * highest (power 10 is the most capable, cost 10 the most expensive, speed 10
 * the fastest). Power and speed are authored from public measurements
 * (dev-skills/models-runbook has the anchors): power at the row's default
 * effort, speed at the effort a pick by need runs it at (`pickEffort` in
 * curated-models.ts). Cost is never authored: publishing computes it from the
 * row's price (`costGrade`), so it can never disagree with one. Relative cost
 * is not in the file at all: the runtime computes it from the catalogue in hand
 * (`relativeCostsForCatalogue`), since it reads other providers' prices.
 *
 * The model's own grades across all providers (overall, reasoning, coding,
 * agent) are not here: they are its family's (`ModelFamily`, in the index).
 */
export interface RowGrades {
  power: number;
  speed: number;
  /**
   * Power with thinking off, where the model is measured that way. Only on a
   * row that can turn thinking off. A pick that runs the row at `off` checks
   * its floor against this; absent, it counts the row one point below power.
   * The displayed grade is always `power`.
   */
  powerOff?: number;
  /** Output tokens per second on this endpoint, where a source may be quoted (never Artificial Analysis's). */
  tokensPerSecond?: number;
  /** Seconds to the first token on this endpoint, from the same kind of source. */
  timeToFirstToken?: number;
  /** Where this row's speed comes from, when that is not its provider's `speedSource.basis`. */
  speedBasis?: SpeedBasis;
  /** How the row behaves when a plan serves it, only where that differs and there is evidence. */
  onPlan?: { power?: number; speed?: number };
  /** Published only: the cost grade `costGrade` gives the row's `cost`. */
  cost?: number;
}

/** The grades a provider file authors. Publishing adds `cost`. */
export type AuthoredModelGrades = Omit<RowGrades, "cost">;

export const GRADE_MAX = 10;
const REQUIRED_GRADE_FIELDS = ["power", "speed"] as const;
const AUTHORED_GRADE_FIELDS = [
  ...REQUIRED_GRADE_FIELDS,
  "powerOff",
  "tokensPerSecond",
  "timeToFirstToken",
  "speedBasis",
  "onPlan",
] as const;
const GRADE_FIELDS = [...AUTHORED_GRADE_FIELDS, "cost"] as const;
/** The whole-number grades among a row's grades. */
const WHOLE_GRADE_FIELDS = ["power", "speed", "powerOff", "cost"] as const;
const ON_PLAN_FIELDS = ["power", "speed"] as const;

/** A model's own grades across all providers (a family's): capability, not price or speed. */
export const GLOBAL_GRADE_FIELDS = ["overall", "reasoning", "coding", "agent"] as const;
export type GlobalGradeName = (typeof GLOBAL_GRADE_FIELDS)[number];

/**
 * Where a family grade comes from: `independent`, an independent source's own
 * results (rankingSources); `maker-reported`, the maker's own published
 * results, used until an independent source has the model.
 */
export const GRADE_EVIDENCE = ["independent", "maker-reported"] as const;
export type GradeEvidence = (typeof GRADE_EVIDENCE)[number];

/**
 * One model's global grades, authored once in the index's `families`: the
 * model itself, a family of results across every provider that serves it. A
 * row names its family (`family`); variants that behave as the same model (a
 * quantised or TEE build, a high-speed endpoint) share it, and their provider
 * grades show the difference.
 */
export interface ModelFamily {
  /** The model's name, as its maker gives it. */
  name: string;
  /** Whole numbers 0 to 10 on one scale. A grade no source supports is left out. */
  grades?: Partial<Record<GlobalGradeName, number>>;
  /**
   * Where the grades come from: one value for all of them, or one per grade
   * when their sources differ. Present exactly when `grades` is.
   */
  evidence?: GradeEvidence | Partial<Record<GlobalGradeName, GradeEvidence>>;
  /**
   * `<provider>/<id>`: the model's row on its maker's own API, one of this
   * family's rows. Its speed is the family's reference speed, and its price is
   * the list price a plan row of this family is costed at.
   */
  reference?: string;
  /**
   * USD per 1M tokens, only where the maker publishes a price and no priced
   * reference row exists in the catalogue (the page is cited in a comment).
   */
  listPrice?: { input: number; output: number; cacheRead: number };
}

/** What a ranking source's data grades: the families, or the rows' power or speed. */
export const RANKING_SOURCE_COVERS = ["global", "power", "speed"] as const;
export type RankingSourceCover = (typeof RANKING_SOURCE_COVERS)[number];

/** A public source grades are derived from, with the credit its licence asks for. */
export interface RankingSource {
  name: string;
  url: string;
  /** The licence or terms, as short text ("CC BY 4.0"). */
  licence: string;
  /** The credit line, as the source asks for it. */
  credit: string;
  /** When its data was read, YYYY-MM-DD. */
  readAt: string;
  covers: RankingSourceCover[];
}

/** Where a provider's speeds come from: the default for its rows. */
export interface SpeedSource {
  basis: SpeedBasis;
  /** The page the figures or the measurement come from; required for `measured` and `claim`. */
  url?: string;
  /** When that page was read, YYYY-MM-DD; with `url`. */
  readAt?: string;
  note?: string;
}

/** What happens past a plan's allowance: billed per token, or nothing more is served until it refills. */
export const BILLING_OVERAGES = ["per-token", "none"] as const;
export type BillingOverage = (typeof BILLING_OVERAGES)[number];

/**
 * How the provider bills, as it declares it: per token, by plan, or both. It
 * agrees with `account.plan` (the publish gate holds them together); `account`
 * says when an instance's account is on the plan, this says what the provider
 * sells.
 */
export interface ProviderBilling {
  perToken: boolean;
  plan: boolean;
  overage?: BillingOverage;
}

/**
 * The blended price the cost grade reads, in USD per 1M tokens: Artificial
 * Analysis's own blend of 7 parts cached input, 2 parts input and 1 part
 * output. It is the figure AA's pages publish, so the grade and AA agree, and
 * it fits Player One's traffic: agent turns resend a long, mostly cached prefix.
 */
export function blendedPricePerMillion(cost: { input: number; output: number; cacheRead: number }): number {
  return (7 * cost.cacheRead + 2 * cost.input + cost.output) / 10;
}

/** The blended price that grades 1; each point above it doubles the price. */
const COST_GRADE_ONE_USD = 0.02;

/**
 * The cost grade of a price: 0 when the row costs nothing per token (a plan
 * surface, a free trial); otherwise one point per doubling of the blended
 * price from $0.02 per 1M, rounded and held between 1 and 10. So 1 is under
 * about $0.03, 5 about $0.32, 8 about $2.56, and 10 is $7.24 and above.
 */
export function costGrade(cost: { input: number; output: number; cacheRead: number }): number {
  const blended = blendedPricePerMillion(cost);
  if (blended <= 0) {
    return 0;
  }
  return Math.min(GRADE_MAX, Math.max(1, Math.round(1 + Math.log2(blended / COST_GRADE_ONE_USD))));
}

/**
 * Effort/thinking levels in the platform's unified vocabulary. Structurally
 * identical to auto-reply's ThinkLevel (kept separate so the catalog — which is
 * re-exported through the plugin SDK — stays dependency-free).
 */
export type EffortLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "adaptive";

/** Ascending significance of the ordinal levels ("adaptive" is categorical, not ordinal). */
export const EFFORT_LEVEL_ORDER: readonly EffortLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_LEVELS: readonly EffortLevel[] = [...EFFORT_LEVEL_ORDER, "adaptive"];

const INPUT_KINDS = ["text", "image", "document"] as const;

/**
 * What a row can be the provider's default FOR (`defaultFor`): the model that
 * does that job when the operator has named none. At most one row per provider
 * per purpose.
 * - `image-description`: describing an image; the row takes image input.
 * - `web-search`: the provider's own web search tool (Gemini grounding with
 *   Google Search, xAI's web_search tool); the row is one the provider
 *   documents for that tool, and it dispatches (has `api`). A search API that
 *   returns results with no model call (Kimi's, Brave's) has no such row.
 * - `audio-description` and `video-description`: media understanding's audio
 *   and video jobs where the provider runs them on a chat model (Google sends
 *   audio and video to Gemini); the row is one the provider documents for that
 *   input, and it dispatches (has `api`).
 *
 * The purposes of the other model kinds (speech, transcription, realtime,
 * embedding, search) are KIND_PURPOSES, each valid only in its own block.
 */
export const DEFAULT_PURPOSES = ["image-description", "web-search", "audio-description", "video-description"] as const;
export type DefaultPurpose = (typeof DEFAULT_PURPOSES)[number];

/** The chat purposes whose row is sent as a request, so it must dispatch. */
const DISPATCHED_PURPOSES = ["web-search", "audio-description", "video-description"] as const;

/**
 * The kinds of model a provider file holds OUTSIDE its chat `models`, each in
 * a top-level block of its own (`speech`, `transcription`, `realtime`,
 * `embedding`, `search`) with its own row schema. `search` is a web search
 * product that runs no chat model (Brave's, Exa's, Kimi's and Perplexity's
 * search APIs); a grounded search by a chat model stays a chat row marked for
 * `web-search`. They never share `models`: whether a
 * provider is curated, its first row, dispatch, the pickers, the router, pin
 * repair and the allowlist all read `models`, so a speech row can reach none
 * of them. An older runtime drops a block it does not know as an unknown
 * top-level field, so it never sees these rows at all.
 */
export const MODEL_KINDS = ["speech", "transcription", "realtime", "embedding", "search"] as const;
export type ModelKind = (typeof MODEL_KINDS)[number];

/**
 * What a row of each kind can be its provider's default FOR (`defaultFor` in
 * that kind's block). A purpose belongs to exactly one kind. At most one row per
 * provider per purpose.
 * - `speech`: spoken replies (live calls, audio_say's default route, oc_tts).
 * - `narration`: audio_say's expressive route (voiceover, narration, emphasis).
 * - `transcription`: transcribing a file (a voice note, an audio attachment).
 * - `realtime-transcription`: transcribing a live call; the row has `realtime: true`.
 * - `realtime-voice`: a speech-to-speech live call.
 * - `embedding`: text embeddings, the installation's embedding model.
 * - `search`: the provider's default web search product, the one its search
 *   provider calls. Its own name, kept apart from the chat purpose `web-search`.
 */
export const KIND_PURPOSES = {
  speech: ["speech", "narration"],
  transcription: ["transcription", "realtime-transcription"],
  realtime: ["realtime-voice"],
  embedding: ["embedding"],
  search: ["search"],
} as const;
export type KindPurpose<K extends ModelKind = ModelKind> = (typeof KIND_PURPOSES)[K][number];

/** The kind whose block holds rows for `purpose`, or undefined for a chat purpose (or none). */
export function kindOfPurpose(purpose: string): ModelKind | undefined {
  return MODEL_KINDS.find((kind) => (KIND_PURPOSES[kind] as readonly string[]).includes(purpose));
}

/** What an embedding row embeds (`input` on an embedding row). */
export const EMBEDDING_INPUT_KINDS = ["text", "image", "audio", "video", "document"] as const;
export type EmbeddingInputKind = (typeof EMBEDDING_INPUT_KINDS)[number];

/**
 * The rates a kind row's `price` can carry, all USD. The token rates are per
 * 1M tokens of what they name; `perMinute` and `perHour` are per minute or hour
 * of audio; `perMillionCharacters` is per 1M characters of text;
 * `perThousandRequests` is per 1,000 calls (a search API). A row carries
 * the rates its provider publishes for the surface Player One calls, in the unit the
 * provider publishes them in.
 */
export const PRICE_FIELDS = [
  "textInput",
  "textCachedInput",
  "textOutput",
  "audioInput",
  "audioCachedInput",
  "audioOutput",
  "imageInput",
  "videoInput",
  "perMinute",
  "perHour",
  "perMillionCharacters",
  "perThousandRequests",
] as const;

/**
 * The coding harnesses' vocabularies for a model (`harnessNames`): `claude` is
 * what Arc's model control sends Claude Code's adapter, `claude-cli` what Claude
 * Code lists behind a gateway. The harness definitions name these keys
 * (`canon/harnesses/claude.ts`), and `canon/harnesses/harnesses.test.ts` pins
 * the copy, since this module imports nothing but Node built-ins.
 */
export const HARNESS_NAME_KEYS = ["claude", "claude-cli"] as const;
export type HarnessNameKey = (typeof HARNESS_NAME_KEYS)[number];

/** The parts of an image row's geometry (`imageGeometry`) a row can narrow. */
export const IMAGE_GEOMETRY_FIELDS = ["sizes", "aspectRatios", "resolutions"] as const;
export type CuratedImageGeometry = Partial<Record<(typeof IMAGE_GEOMETRY_FIELDS)[number], string[]>>;

/** Per-row OpenAI-compatible payload normalisations (`compat.openAiPayloadNormalization`). */
export const OPENAI_PAYLOAD_NORMALIZATIONS = ["moonshot-thinking"] as const;
export type OpenAiPayloadNormalization = (typeof OPENAI_PAYLOAD_NORMALIZATIONS)[number];

/**
 * How a non-Claude row on Bedrock's Converse API takes its reasoning control
 * (`compat.bedrockReasoning`), as `additionalModelRequestFields` carries it:
 *   - `reasoning-config`: Amazon Nova's `reasoningConfig: {type, maxReasoningEffort}`
 *     (off is `{type: "disabled"}`; low, medium and high are the effort);
 *   - `reasoning-effort`: a top-level `reasoning_effort: <level>` (GLM 5.3 on
 *     Bedrock), with no off setting;
 *   - `reasoning-object-effort`: a `reasoning: {effort: <level>}` object (Kimi
 *     K3 on Bedrock), where off is the effort `none`.
 *
 * A runtime that does not know a row's mechanism drops the row (the lenient
 * read), so a row on a mechanism some released runtime lacks carries
 * `minRuntimeVersion`, the first release that sends it: 4.0.8 for
 * `reasoning-object-effort`.
 */
export const BEDROCK_REASONING_MECHANISMS = [
  "reasoning-config",
  "reasoning-effort",
  "reasoning-object-effort",
] as const;
export type BedrockReasoning = (typeof BEDROCK_REASONING_MECHANISMS)[number];

/**
 * How an adaptive Anthropic row switches thinking off (`thinkingOff.type`), as
 * the `thinking` field carries it: `disabled` is `{type: "disabled"}`;
 * `between_tools` is the lowest setting on a model that refuses `disabled`, and
 * takes no other thinking field.
 */
export const THINKING_OFF_TYPES = ["disabled", "between_tools"] as const;
export type ThinkingOffType = (typeof THINKING_OFF_TYPES)[number];

/**
 * The request parameters a row can say its model refuses (`refusedParams`), on
 * any api: the sampling parameters, and two that pi-ai writes on the Codex wire
 * whatever the model (`parallel_tool_calls: true`, `text.verbosity: "low"`;
 * `verbosity` is also Chat Completions' top-level field). The request contract
 * leaves each one out wherever its wire carries it (request-contract.ts).
 */
export const REFUSABLE_REQUEST_PARAMS = ["temperature", "top_p", "top_k", "parallel_tool_calls", "verbosity"] as const;

/**
 * The first release that reads `refusedParams` on an api other than
 * anthropic-messages and bedrock-converse-stream. A release before it refuses
 * the field there outright (its strict read), and with it the whole catalogue,
 * so the publish gate holds such a row to `minRuntimeVersion` at or above this
 * (checkSourceProviderFile), which an older runtime drops the row by before it
 * reads it. It is a gate rule, never a runtime one: a runtime from this release
 * on reads the field on any api, gated or not, so the rule can go once no
 * instance that fetches the catalogue runs an older release, and a recommended
 * row or a successor (which cannot be gated) can carry it from then on. On the
 * Anthropic and Bedrock rows the field needs no gate: an older runtime drops
 * only the members it does not know and sends as it did before.
 */
export const REFUSED_PARAMS_ANY_API_MIN_RUNTIME = "4.0.38";
export type RefusableRequestParam = (typeof REFUSABLE_REQUEST_PARAMS)[number];

/**
 * What a row's thinking blocks are bound to (`thinkingBinding`). `prefix`: a
 * replayed block is valid only while everything before it (the system prompt,
 * the tools and every earlier message) is unchanged since the model produced it.
 */
export const THINKING_BINDINGS = ["prefix"] as const;
export type ThinkingBinding = (typeof THINKING_BINDINGS)[number];

/** A versioned tool type as a request's `tools[].type` carries it, such as `<name>_20250101`. */
const VERSIONED_TOOL_TYPE = /^[a-z][a-z0-9_]*_\d{8}$/;

/**
 * A client version a sign-in route claims (`signIn.clientVersion`,
 * `signInClientVersion`): a release version, `<major>.<minor>.<patch>`, and
 * nothing else.
 */
export const SIGN_IN_CLIENT_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

// ── Row types ───────────────────────────────────────────────────────────────

/**
 * THE per-model effort surface — the catalogue-owned single source of truth for
 * which effort levels a model distinguishes, what the provider does when we send
 * nothing, and which extra toggles exist. Everything reads THIS (UI level lists,
 * runtime validation/clamping, default resolution, dispatch translation); do NOT
 * reintroduce hardcoded per-model level tables elsewhere (the pre-2026-07
 * xhigh id lists in auto-reply/thinking.shared.ts were exactly that trap).
 * Facts per model are verified in private-repo/1p/plans/models/details/effort-research.md.
 */
export interface EffortSpec {
  /**
   * Levels this model meaningfully distinguishes, in EFFORT_LEVEL_ORDER order
   * ("adaptive" last when present). "off" appears only when reasoning can
   * genuinely be disabled; a single-entry array means fixed/not adjustable.
   */
  levels: EffortLevel[];
  /** What the provider does when we send no effort/thinking parameter at all. */
  native: EffortLevel;
  /** Platform default for fresh sessions (feeds resolveThinkingDefaultForModel). */
  default: EffortLevel;
  /** True when the model self-calibrates its reasoning depth (adaptive modes). */
  adaptive?: boolean;
  /** True when the control is a plain on/off pair — pickers render Off/On. */
  binary?: boolean;
  /**
   * Extra per-model toggles (only where a real, dispatchable knob exists).
   * `fast` is DERIVED from the row's own `fast` field (CuratedFastMode) by
   * effectiveEffortSpec and must never be authored here: a toggle with no
   * declared mechanism is a switch that does nothing, which is how fast mode
   * came to show on models it could not reach.
   */
  toggles?: { fast?: boolean; verbosity?: boolean };
  /** One-line operator-facing caveat for the picker. */
  note?: string;
}

/**
 * Wire-level compatibility overrides carried verbatim onto the dispatch
 * registry row and from there onto pi-ai's `Model.compat` (see
 * register-curated-providers.ts toRegistryModels). A dependency-free mirror of
 * the pi-ai compat fields the catalogue sets -- keep field names identical to
 * pi-ai's so the passthrough stays structural. Display projections ignore it.
 *
 * One field here is ours rather than pi's: `supportsDeferredToolUniverse` is
 * read by our own payload wrapper and live attach, and pi ignores it. It is
 * deliberately NOT named after pi's `supportsToolReferences`, which is a
 * different switch (pi defaults that one on for first-party Claude 4.5+ rows
 * and it only governs whether pi serialises `tool_reference` blocks at all).
 */
export interface CuratedModelCompat {
  /**
   * OpenAI Responses client-executed tool search (gpt-5.4+). With this set,
   * pi-ai (0.82+) splits tools loaded mid-session (marked by
   * `addedToolNames` on the tools_load toolResult) out of the request's
   * `tools` array and replays their definitions at the load point as
   * synthetic `tool_search_call`/`tool_search_output` input items with
   * `defer_loading: true` -- so a mid-session tools_load extends the prompt
   * instead of rewriting its head, preserving the prompt cache (the OpenAI
   * twin of Anthropic's tool-references mechanism). pi defaults this to
   * false and has no per-model detection; the catalogue row is the switch.
   */
  supportsToolSearch?: boolean;
  /**
   * Anthropic declared deferred tool universe. With this set, the agent's
   * whole permitted tool universe is declared in the request's `tools` array
   * from turn one, everything past the force-loaded kernel marked
   * `defer_loading: true` and carrying no `cache_control`, and that array is
   * never edited again for the life of the session. Discovery then happens
   * through the `tool_reference` blocks pi already emits from a tools_load
   * result, so a mid-session load extends the prompt instead of rewriting its
   * head and Anthropic stops reporting `tools_changed` (the Anthropic twin of
   * `supportsToolSearch` above; measured in
   * .local/next-stage/anthropic-deferred-tools-step1.md).
   *
   * OURS, not pi's: pi has no such input and derives deferral from the
   * transcript, so nothing in pi reads this. Our payload wrapper and live
   * attach do. A row without it keeps today's grow-the-array path, which is
   * why the flag is per row rather than a version regex.
   *
   * Off for Haiku 4.5 (it rejects client-side `tool_reference` blocks) and off
   * for every Vertex and Bedrock row: server-side tool search on Bedrock is
   * InvokeModel-only and our Bedrock path is Converse with native cachePoint
   * entries, so the mechanism does not carry over.
   */
  supportsDeferredToolUniverse?: boolean;
  /**
   * The payload normalisation this model needs on an OpenAI-compatible
   * endpoint, where the provider serving it does not already declare one: the
   * per-row twin of the provider capability `openAiPayloadNormalizationMode`.
   * `moonshot-thinking` is Moonshot's thinking plus tool_choice shape, which a
   * Kimi model needs wherever it is served, for example as a local Ollama
   * `<id>:cloud` model. OURS, like the flag above: pi reads nothing here.
   */
  openAiPayloadNormalization?: OpenAiPayloadNormalization;
  /**
   * The row's anthropic-messages endpoint takes Anthropic's adaptive thinking
   * and effort payload (`thinking: {type: "adaptive"}` with
   * `output_config.effort`), which our effort wrapper
   * (createAnthropicEffortWrapper) writes from the row's effort spec. Set on
   * Claude rows, whether Anthropic serves them or a gateway does; never on a
   * non-Claude model on an Anthropic-compatible API (Kimi Code), which takes its
   * own shape.
   *
   * OURS, deliberately not pi's `forceAdaptiveThinking` (considered and rejected
   * 2026-09-24): pi reads that one too, and on it pi also skips its
   * thinking-budget max_tokens adjustment and drops the interleaved-thinking
   * beta, so adopting it would change every Claude request the wrapper already
   * rewrites. pi ignores this field.
   */
  anthropicAdaptiveThinking?: boolean;
  /**
   * The reasoning field a non-Claude row on Bedrock's Converse API takes
   * (BEDROCK_REASONING_MECHANISMS), which the Bedrock request shaper writes
   * from the row's effort spec. Only on `api: "bedrock-converse-stream"`. A
   * Converse row with no reasoning control of its own carries neither this nor
   * `anthropicAdaptiveThinking`, and lists one level. OURS: pi reads nothing here.
   */
  bedrockReasoning?: BedrockReasoning;
  /**
   * OpenAI's current prompt-cache request fields: `prompt_cache_options`
   * (`mode`, `ttl`) and explicit `prompt_cache_breakpoint` markers, which
   * OpenAI documents for its newer models only; older ones reject the options.
   * pi-ai's own field (its Responses adapter sends `{mode: "explicit"}` for
   * retention "none"), also read by our Responses WebSocket stream through
   * curated-models.ts, in place of a model-id version check.
   */
  supportsExplicitPromptCacheMode?: boolean;
  /**
   * OpenAI Responses strict tool-schema mode support (pi-ai's own field).
   * `pi-ai`'s `openai-responses` adapter defaults this to `false` and omits
   * `strict` on function tools unless this flag is `true`, in which case it
   * emits `"strict": false` for non-strict tools. OpenAI's Responses API
   * defaults an omitted `strict` field to `true` and auto-normalizes compatible
   * schemas to require every property (T-1212), so curated OpenAI Responses
   * rows declare `supportsStrictMode: true` to match `pi-ai`'s built-in OpenAI
   * rows and send `"strict": false` explicitly.
   */
  supportsStrictMode?: boolean;
}

/**
 * How an adaptive Anthropic row sends effort `off` and `minimal`
 * (`thinkingOff`). `off` sends `thinking: {type}` with no effort, so the
 * provider's own default effort applies; `minimal` sends it with effort `low`.
 * `maxEffort` is the highest effort the off setting accepts: an effort above it
 * is clamped to it, and the row's effort note says so.
 */
export interface CuratedThinkingOff {
  type: ThinkingOffType;
  maxEffort?: EffortLevel;
}

/**
 * A model's fast-mode mechanism.
 *
 * - `service-tier`: the Responses API's `service_tier` (OpenAI API and the
 *   ChatGPT subscription both call it Fast; "priority" is the tier).
 * - `model-id`: a faster sibling id on the same provider, sent in place of the
 *   row's own id.
 * - `speed`: the Anthropic Messages API's top-level `speed: "fast"` (Claude
 *   Fable 5.2). It is sent with an API key only: over the Claude sign-in the
 *   provider answers 429 "Usage credits are required for fast mode".
 *
 * A runtime that does not know a row's kind drops the row (the lenient read),
 * so a kind some released runtime lacks is gated: the row carries
 * `minRuntimeVersion` at or above FAST_KIND_MIN_RUNTIME's entry for it.
 */
export type CuratedFastMode =
  | { kind: "service-tier"; tier: "priority" }
  | { kind: "model-id"; id: string }
  | { kind: "speed" };

/** The first release that reads each fast kind added after the lenient read shipped; the gate holds rows to it. */
export const FAST_KIND_MIN_RUNTIME: Readonly<Record<string, string>> = { speed: "4.0.24" };

/** Display metadata shared by every curated row. */
export interface CuratedModelMeta {
  /** Public release date, ISO YYYY-MM-DD. Drives picker sort + the date chip. */
  releasedAt?: string;
  /** One-liner (~6-10 words) shown under the model in the chat picker. */
  tagline?: string;
  /** 1-3 sentences shown in the expandable detail in the model adder. */
  description?: string;
  /**
   * This model on this provider, on the catalogue-wide 0 to 10 scale
   * (RowGrades). A provider file authors power and speed; the published file
   * adds cost and relative cost.
   */
  grades?: RowGrades;
  /** The index's `families` entry for this model: its grades across all providers. */
  family?: string;
  /**
   * The model's own page on this provider (https), or its maker's page when the
   * provider has none: the info card's "Learn more".
   */
  docs?: string;
  /**
   * The date the provider has announced it shuts this model down, ISO
   * YYYY-MM-DD. Only an announced shutdown date, never an earliest possible one
   * ("not sooner than"). The info card warns from it, and the publish gate
   * refuses a current row on or past it (check.mjs --as-of).
   */
  retiresOn?: string;
  /**
   * The model's knowledge cutoff as the provider publishes it: YYYY-MM, or
   * YYYY-MM-DD where the provider gives a day. Shown on the info card.
   */
  knowledgeCutoff?: string;
}

/**
 * A decision model's limits for one request (`judgementLimits` on a decision
 * row), in input tokens as the vendor counts them: what the state and one
 * question may come to, and what the state and every question of the request
 * may come to. A vendor may refuse a request past either rather than cut it.
 */
export interface JudgementLimits {
  /** Input tokens for the state plus the longest question. */
  maxQuestionInputTokens: number;
  /** Input tokens for the state plus every question in the request. */
  maxRequestInputTokens: number;
}

export interface CuratedModel extends CuratedModelMeta {
  id: string;
  name: string;
  /**
   * Other ids that name EXACTLY this model on this provider: a `.` for `-`
   * spelling, a preview or undated name the provider also serves, an id our
   * own docs once used. Resolving one never changes which model runs, and it
   * is never shown. Matching is case-insensitive, so a case variant is never
   * listed. Unique within the provider across every row id, other id and
   * superseded key. When a row is superseded, its other ids move into
   * `superseded` beside its id: the old spelling of a dropped model is itself
   * a dropped id.
   */
  otherIds?: string[];
  /**
   * The one short name an operator types for this model, with no provider
   * (`/model <alias>`). It names a TIER, so it moves: when a new row takes the
   * tier, the alias moves to it in the same revision. Lowercase, unique across
   * the whole catalogue, and never equal to any row id, other id or superseded
   * key on any provider, so a bare name has exactly one reading. It seeds the
   * config's `agents.defaults.models[key].alias`. A disabled row holds none.
   */
  alias?: string;
  /**
   * The jobs this row does by default on its provider when the operator has
   * named no model for them. At most one row per provider per purpose; a
   * disabled row holds none. `image-description` needs image input.
   */
  defaultFor?: DefaultPurpose[];
  /**
   * The name a coding harness's CLI accepts for this model, where it differs
   * from the row id (acpx Claude and the Claude CLI name tiers, not ids).
   * Within a provider, each harness name is on at most one row.
   */
  harnessNames?: Partial<Record<HarnessNameKey, string>>;
  /**
   * Claims this row takes from its provider's other rows only in a build that
   * names `requires` among its catalogue capabilities
   * (`RUNTIME_CATALOGUE_CAPABILITIES`), or every name when `requires` is a
   * list: `recommended`, the `alias`, and harness names. A list lets a claim
   * wait for several changes, each naming its own capability, so a build
   * missing any one keeps the old claims; a reader from before lists sets the
   * block aside as malformed, which keeps them too. A build without the name, and every build from before the
   * field, reads the row as if the block were not there, so the provider's
   * own `recommended`, alias and harness names stay where they are. Applied
   * when the catalogue is read (`readProviderFile` with `capabilities`) and
   * consumed there: no reader past that point sees it. Not inherited.
   */
  defaultFrom?: DefaultFromBlock;
  /**
   * Set when this build applied the row's `defaultFrom` block and a claim moved off another row: the rows that held
   * each claim before it moved here, by id; absent when the block took nothing from any row. Never in a published file: written by `applyDefaultFrom` alone. A harness behind Arc's endpoint starts on a row
   * that took its provider's default this way only once an account is known to offer it, and until then on the row
   * that held it (`gateway/harness-pool/served-models.ts`).
   */
  defaultFromTaken?: DefaultFromTaken;
  /**
   * The image geometry this image-generation row accepts where it is narrower
   * than its provider's adapter: the sizes, aspect ratios or resolutions it
   * takes. Only on a row with `capabilities.image: "native"`. The adapter
   * offers the row exactly these, so a request the model would refuse (a lite
   * model's 2K, say) is never sent. Absent means the adapter's own geometry.
   */
  imageGeometry?: CuratedImageGeometry;
  /**
   * The provider's DEFAULT pick -- exactly one row per provider. The picker
   * shows it as "Recommended", and the implicit routing default leads with
   * it (then falls back to the first-non-specialised scan).
   */
  recommended?: boolean;
  /**
   * Opt-in manual selection only. Keeps truthful capability grades and explicit
   * selection/pinning under all existing account, billing and operator controls,
   * while excluding the row from every automatic selector (Auto candidates,
   * capability role chains, need picks/fallbacks, media/image/judgement chains,
   * and implicit-default provider ranking). Cannot be combined with `recommended`
   * and requires `minRuntimeVersion >= MANUAL_ONLY_MIN_RUNTIME`.
   */
  manualOnly?: boolean;
  /**
   * The oldest runtime release that understands this row. An older runtime
   * drops the row before validating the file, so a row that needs a new field
   * cannot make every older instance refuse the whole catalogue. A row that
   * carries it can be neither `recommended` nor a successor, so the rows an
   * older runtime keeps stay complete. Development builds (version 0.0.0)
   * satisfy every minimum.
   */
  minRuntimeVersion?: string;
  /**
   * Canonical maker row `<provider>/<modelId>` whose shared model facts
   * (`family`, `contextWindow`, `maxTokens`, `input`, `reasoning`, `capabilities`,
   * `effort`, request contract, `tokenizerFamily`, `releasedAt`, `knowledgeCutoff`,
   * and borrowed `grades`) this row inherits without duplication. Gated by
   * `minRuntimeVersion >= INHERITS_FROM_MIN_RUNTIME`; also populates the row's
   * canonical reference for provider-ID-agnostic cache/effort/contract wrappers.
   */
  inheritsFrom?: string;
  /** Catalogue/display provider id (also the dispatch provider for registry rows). */
  provider: string;
  /** Dispatch adapter; absent = display/discovery-only (not registry-registerable). */
  api?: CuratedModelApi;
  /**
   * Opaque provider-native runtime defaults. The owning provider decides which
   * entries it understands and how they affect its request payload. Absence
   * leaves that provider's supported caching enabled at its own default.
   */
  params?: Record<string, unknown>;
  reasoning: boolean;
  /** Display superset; the dispatch projection strips "document". */
  input: Array<"text" | "image" | "document">;
  /**
   * Required whenever `api` is set: pi-ai's calculateCost reads
   * model.cost.input with NO guard, so an injected row without cost throws at
   * runtime ("Cannot read properties of undefined (reading 'input')").
   */
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow?: number;
  maxTokens?: number;
  capabilities?: Partial<Record<ModelRole, CapabilityGrade>>;
  /**
   * Where this row's provider stands among the judge's fallbacks, on a row graded
   * `judgement: "limited"`: a whole number from 1, absent meaning 0. The judge
   * takes the fallback providers lowest rank first, and in catalogue provider
   * order within a rank, so a provider added later can sit after those whose
   * routing must not change (`curatedJudgementFallbackChain`). The provider's
   * first `limited` row says; give every one of its rows the same rank.
   */
  judgementFallbackRank?: number;
  /**
   * How much one decision request may carry, on a decision row (graded
   * `judgement` native or limited), as the vendor states it: input tokens for
   * the state plus the longest question (`maxQuestionInputTokens`), and for the
   * state plus every question (`maxRequestInputTokens`). The judge plans a split
   * against them with a margin (judge/budget.ts). Absent: the tightest limits a
   * decision model is known to have, Jev's (32000 and 64000).
   */
  judgementLimits?: JudgementLimits;
  /** Per-model effort surface; absent = derived from `reasoning` (see effortSpecForModel). */
  effort?: EffortSpec;
  /** Wire-level compat overrides forwarded onto pi-ai Model.compat (dispatch only). */
  compat?: CuratedModelCompat;
  /**
   * Model accepts mid-conversation `{"role": "system"}` messages inside
   * `messages` (Anthropic GA feature: Opus 4.8, Opus 5, Fable 5.1, Mythos 5.1
   * — NOT Sonnet 5 or the 4.6/4.7 line; unsupported ids 400). Read via
   * curatedSystemRoleMessages; the Anthropic wire wrapper promotes typed
   * system entries to the system role only when this is set.
   */
  systemRoleMessages?: boolean;
  /**
   * Model accepts a FORCED tool choice on the wire: Anthropic
   * `tool_choice: {"type":"any"}` or `{"type":"tool","name":...}`, and the
   * equivalent on other APIs.
   *
   * Absent means SUPPORTED, and that direction is deliberate. Nearly every
   * model accepts forcing, so a wrong `false` would silently downgrade every
   * caller's explicit `tool_choice` to "auto" across all providers, while a
   * wrong `true` surfaces as one visible 400 from the model that refuses.
   * Fail loud, not silent. This is the same opt-out shape as
   * `capabilitiesDeclareNoToolUse`, and the OPPOSITE of
   * `systemRoleMessages`, which is allowlist-shaped because sending an
   * unsupported system role is a hard 400 everywhere.
   *
   * Set `false` only where the provider documents the refusal. Claude Fable
   * 5.1 and Mythos 5.1 return 400 invalid_request_error.
   *
   * Read via `curatedSupportsForcedToolChoice`. Never re-derive this from a
   * model-id list in a consumer: provider-capability-parity.contract.test.ts
   * exists because exactly that drifted before.
   */
  forcedToolChoice?: boolean;
  /**
   * How this adaptive Anthropic row sends effort `off` and `minimal`
   * (CuratedThinkingOff). Required on an adaptive row whose effort levels
   * include either (the publish gate); an older catalogue without it reads by
   * the rule it replaces (`disabled` when the provider thinks by default).
   * Read by the one Anthropic request shaper (agents/anthropic-request-shape.ts).
   */
  thinkingOff?: CuratedThinkingOff;
  /**
   * The request parameters this model refuses, on any api. The request
   * contract (request-contract.ts) leaves each one out of every request on
   * every path and logs it, rather than send it and take a 400; the Anthropic
   * and Bedrock shapers read it too. Absent: the model takes them.
   */
  refusedParams?: RefusableRequestParam[];
  /**
   * The versioned tool types this model refuses (`tools[].type`), on an
   * anthropic-messages row. The shaper strips a tool of that type and logs it;
   * it never rewrites one to a newer type, since a newer tool generation is a
   * different contract for the agent loop.
   */
  refusedToolTypes?: string[];
  /**
   * What this model's replayed thinking blocks are bound to (ThinkingBinding),
   * on an adaptive Anthropic row. `prefix`: adaptive requests ask the provider
   * to drop a block whose prefix changed rather than refuse the request, and a
   * request at a `between_tools` off setting (which takes no binding field)
   * replays none of this model's thinking blocks.
   */
  thinkingBinding?: ThinkingBinding;
  /**
   * The lowest client version this model needs a sign-in route to claim, where
   * it needs more than its provider's `signIn.clientVersion`. Only on a
   * sign-in provider (account plan "oauth"). The runtime never claims less
   * than its own compiled-in version.
   */
  signInClientVersion?: string;
  /**
   * How this model goes faster when a chat turns fast mode on. Declared per
   * row, read by the one dispatch wrapper (createCatalogueFastModeWrapper),
   * and the only thing that shows the fast toggle in the effort menu. Absent
   * means the model has no fast mode, so the toggle is hidden. Adding fast
   * mode to a model is this one field; a provider with a new mechanism adds a
   * kind here and a case in the wrapper.
   */
  fast?: CuratedFastMode;
  /**
   * Tokenizer identity. Two models share a family if and only if a
   * prompt-token measurement taken on one is exact for the other. Thread size
   * is a function of (thread, model), not a scalar: the SAME bytes cost
   * different token counts on different families, so a measurement must never
   * cross a family boundary into a window check, a budget or a gauge.
   *
   * Anthropic split at Opus 4.7. Everything from 4.7 onward counts the same
   * text roughly 30% higher than the 4.6/4.5 line (vendor-documented range
   * 1.0x-1.35x; one Player One thread measured 1.44x). Anthropic's own migration
   * guidance says counts from a pre-4.7 model must not be reused to estimate
   * cost or context-window fit.
   *
   * Every catalogue row names it. A provider that ships one tokenizer uses its
   * own provider id, which is also what curatedTokenizerFamily answers for a
   * model with no row: that fails SAFE, since an unrecognized model shares a
   * family with nothing it has not been measured against.
   *
   * Background and consequences: private-repo/1p/plans/compaction/sections/09-token-accounting.md.
   */
  tokenizerFamily?: string;
}

/** A row as the provider file holds it: the provider is the file's, not the row's. */
export type CatalogueRow = Omit<CuratedModel, "provider">;

/** A row's `defaultFrom` block: what it claims, and the build capability (or every one of a list) that must be present. */
export type DefaultFromBlock = {
  requires: string | string[];
  recommended?: true;
  alias?: string;
  harnessNames?: Partial<Record<HarnessNameKey, string>>;
};

/** What a row's applied `defaultFrom` block took, as the ids of the rows that held each claim before. */
export type DefaultFromTaken = {
  requires: string | string[];
  recommended?: string;
  alias?: string;
  harnessNames?: Partial<Record<HarnessNameKey, string>>;
};

/**
 * A model the provider withdrew with no replacement. `idPattern` is a regular
 * expression over the model id (anchored for you). It matches this provider's
 * `<provider>/<id>` refs only, unless `anyProvider` is set: then it also
 * matches the bare id and the same id under any provider.
 */
export interface RemovedEntry {
  idPattern: string;
  flags?: string;
  anyProvider?: boolean;
}

/**
 * The values of `account.agentUseDefault`: the canon's (`canon/agent-use.ts`, `AGENT_USE_DEFAULTS`), restated because
 * this module imports nothing but Node built-ins, and pinned to it by `canon/agent-use.test.ts`.
 */
export const CATALOGUE_AGENT_USE_DEFAULTS = ["on", "off"] as const;
export type CatalogueAgentUseDefault = (typeof CATALOGUE_AGENT_USE_DEFAULTS)[number];

/**
 * A provider's own words for the question whether an account is on a plan, where its price page uses "plan" for paying
 * per use too. All of them or none: a screen that mixed them with its own would ask two questions at once.
 */
export interface ProviderPlanWords {
  /** The switch: "This account has a paid plan (Pro, Max or Team)". */
  label: string;
  /** Under the switch, on and off: what each answer means for the bill. */
  on: string;
  off: string;
  /** The answer's name where a page shows it with Yes or No: "Paid plan". */
  fact: string;
  /** The answer inside a sentence about what was approved: "on a paid plan", "no paid plan". */
  answeredOn: string;
  answeredOff: string;
  /** What the account is asked about, after "whether this account": "has a paid plan". */
  asks: string;
}

/**
 * What an operator is told about a provider's account, and what the account can
 * switch. Optional; a provider sets only what applies to it.
 */
export interface ProviderAccount {
  /** Plain text shown on the connect flow and the provider panel, e.g. a plan whose terms restrict it to interactive coding tools. */
  termsNote?: string;
  /** Plain text about how usage is billed, e.g. that usage past the quota is billed at list price from purchased credits. */
  billingNote?: string;
  /**
   * The provider offers a per-account "this account is on a plan" switch, set
   * when the account is connected: on, this provider's rows cost nothing for
   * that account. The catalogue only declares that the switch exists; storing
   * and applying it belongs to the account, not the catalogue.
   */
  accountPlan?: boolean;
  /**
   * How this provider's accounts are billed when no per-account answer is
   * needed. `"always"`: every account is on a plan (a subscription or a token
   * plan), so a turn costs nothing per token and the provider is
   * subscription-served. `"oauth"`: an OAuth sign-in is a plan and an API key is
   * per token. Absent: per token, unless `accountPlan` lets an account say
   * otherwise. The operator's ruling (2026-09-24): a turn a plan serves is
   * recorded at $0.
   */
  plan?: ProviderPlan;
  /**
   * With `plan: "always"` only: every account is on a plan unless the
   * operator unticked "this account is on a plan" for it. The connect card
   * asks, starting on; an account whose stored answer is "off" is priced per
   * token, and one never answered (an older connection, an env key) stays on
   * the plan. An older runtime drops the field and keeps `plan: "always"`, so
   * nothing it prices changes.
   */
  planUnlessDeclined?: true;
  /**
   * The provider's own words for that question, with `accountPlan` or `planUnlessDeclined`. Absent: the screens' own
   * ("This account is on a plan"). An older runtime drops the field and shows those.
   */
  planWords?: ProviderPlanWords;
  /**
   * `false` when the provider's terms or limits rule out unattended work
   * (background jobs no person is watching): a coding plan whose terms allow
   * only interactive coding tools, a free trial for evaluation only. A pick by
   * need never chooses such a provider. Absent means unattended use is fine;
   * `true` is never written.
   */
  unattended?: false;
  /**
   * Whether a coding-harness agent may use one of this provider's accounts while nobody has set the account's own
   * "Let my agents use it" switch (canon `agent-use.ts`): `off` for a plan whose terms want a person driving it. Absent:
   * the canon's fail-safe table decides. An older runtime drops the field.
   */
  agentUseDefault?: CatalogueAgentUseDefault;
  /** Plain text shown beside that switch: why a provider's terms matter for it. */
  agentUseNote?: string;
  /**
   * Links shown after `agentUseNote`, under one label (the provider's own answers, say). Only with the note. An older
   * runtime drops the field and shows the note without them.
   */
  agentUseNoteLinks?: CatalogueAgentUseNoteLinks;
  /**
   * Whether Arc may use one of this provider's accounts at all while nobody has set the account's own "Use in Arc"
   * switch (canon `account-use.ts`, T-1206): `off` where the provider's terms limit use through other apps. Absent: on.
   * Never for an account held on a computer, which has no such switch. An older runtime drops the field.
   */
  arcUseDefault?: CatalogueAgentUseDefault;
  /** Plain text shown at the confirm for turning "Use in Arc" on: what the provider's terms say. Factual, quoted. */
  arcUseWarning?: string;
  /** Links shown after `arcUseWarning`, under one label (the provider's own terms pages). Only with the warning. */
  arcUseWarningLinks?: CatalogueAgentUseNoteLinks;
  /**
   * `subscription`: `arcUseWarning` is about the provider's sign-ins and plans only, so an API-key account of the same
   * provider shows none (a router copy counts as a subscription). Absent: it applies to every account. Only with the
   * warning.
   */
  arcUseWarningAppliesTo?: CatalogueArcUseWarningAppliesTo;
  /** Whether work that came from outside (contacts, callers, peers) may use the account while unset: `off`. Absent: on. */
  othersUseDefault?: CatalogueAgentUseDefault;
  /**
   * `true`: Arc never moves a model to a sibling account of the same router for this provider, even when both are on;
   * the turn fails over to the next model instead (D-1126). Absent: sibling rotation as before. `false` is never written.
   */
  noAccountRotation?: true;
  /** The month (`YYYY-MM`) the provider's own pages were last read for every fact in this block. */
  termsCheckedAt?: string;
  /** Whether the provider trains on what its accounts send, by account kind. Absent: not known. */
  training?: CatalogueAccountTraining;
}

/** The values of `account.arcUseWarningAppliesTo`. */
export const CATALOGUE_ARC_USE_WARNING_APPLIES_TO = ["subscription"] as const;
export type CatalogueArcUseWarningAppliesTo = (typeof CATALOGUE_ARC_USE_WARNING_APPLIES_TO)[number];

/** The values of `account.training.*.trains`. */
export const CATALOGUE_TRAINING_ANSWERS = ["yes", "no", "if_on", "unknown"] as const;
export type CatalogueTrainingAnswer = (typeof CATALOGUE_TRAINING_ANSWERS)[number];

/** One account kind's training facts: whether it trains, the setting that controls it and how to turn it off. */
export interface CatalogueTrainingEntry {
  trains: CatalogueTrainingAnswer;
  /** Where the setting lives, as the provider's page names it ("Settings › Privacy › Model improvement"). */
  setting?: string;
  /** The steps to turn it off, one line each. */
  steps?: string[];
  /** The provider's own page that says so. */
  link?: string;
}

/** `account.training`: a subscription or sign-in reads `subscription`, an API key `apiKey`. */
export interface CatalogueAccountTraining {
  subscription?: CatalogueTrainingEntry;
  apiKey?: CatalogueTrainingEntry;
}

/** `account.agentUseNoteLinks`: the canon's `AgentUseNoteLinks`, restated as `CATALOGUE_AGENT_USE_DEFAULTS` is. */
export interface CatalogueAgentUseNoteLinks {
  label: string;
  urls: string[];
}

/** The most links `account.agentUseNoteLinks` may carry. */
const AGENT_USE_NOTE_LINKS_MAX = 5;

/**
 * How a provider's models endpoint is authorized: `none` (anyone can list it),
 * `key` (an API key), or `sign-in` (a signed-in account's token: an OAuth
 * sign-in, cloud credentials or a device login).
 */
export const MODELS_ENDPOINT_AUTHS = ["none", "key", "sign-in"] as const;
export type ModelsEndpointAuth = (typeof MODELS_ENDPOINT_AUTHS)[number];

/**
 * The provider's own official pages, and the endpoint that lists its models.
 * Every link is optional and https. The connect card, the provider panel and
 * the data-terms box read them through `curatedProviderLinks`.
 */
export interface ProviderLinks {
  /** The page listing the provider's models. */
  models?: string;
  pricing?: string;
  /** Model retirements and shutdown dates. */
  deprecations?: string;
  /** API release notes. */
  changelog?: string;
  /** The API reference. */
  docs?: string;
  status?: string;
  /** Where an operator creates an API key. */
  keys?: string;
  /** The terms that govern an account on this surface. */
  terms?: string;
  /** How the provider uses the data sent through this surface: whether it trains on it, and how long it keeps it. */
  dataUse?: string;
  /**
   * The terms for a subscription sign-in, where this file is reached by one as
   * well as by an API key; `terms` is then the key account's. Only beside `terms`.
   */
  subscriptionTerms?: string;
  /** How the provider uses data sent through a subscription sign-in, as `subscriptionTerms`. Only beside `dataUse`. */
  subscriptionDataUse?: string;
  /** The API endpoint that lists the provider's models, and what it takes to call it (a drift check's input). */
  modelsEndpoint?: { url: string; auth: ModelsEndpointAuth };
}

/** A copy of a links block that shares nothing with it: the models endpoint is copied too. */
export function copyLinks(links: ProviderLinks): ProviderLinks {
  return { ...links, ...(links.modelsEndpoint ? { modelsEndpoint: { ...links.modelsEndpoint } } : {}) };
}

/** The page links of ProviderLinks: every field but `modelsEndpoint`. */
export const PROVIDER_PAGE_LINKS = [
  "models",
  "pricing",
  "deprecations",
  "changelog",
  "docs",
  "status",
  "keys",
  "terms",
  "dataUse",
  "subscriptionTerms",
  "subscriptionDataUse",
] as const;

/** The provider-level plan kinds (`ProviderAccount.plan`). */
export const PROVIDER_PLANS = ["always", "oauth"] as const;
export type ProviderPlan = (typeof PROVIDER_PLANS)[number];

/** The genders a provider can state for one of its voices (`voiceDetails[voice].gender`). */
export const VOICE_GENDERS = ["female", "male", "neutral"] as const;
export type VoiceGender = (typeof VOICE_GENDERS)[number];

/**
 * What the provider states about one of a row's voices, in its own words from
 * its docs, voice library or API labels. Nothing here is read off a voice's
 * name or sample: a fact the provider does not state is left out.
 */
export interface VoiceDetail {
  gender?: VoiceGender;
  /** The accent, as a short plain phrase ("British", "Australian"). */
  accent?: string;
  /** The provider's short description of how the voice sounds. */
  description?: string;
  /** The jobs the provider casts the voice for ("Narration", "Support"). */
  useCases?: string[];
}

/**
 * The streaming sockets a provider serves a speech model on (`sockets` on a
 * speech row), named by the provider's endpoint:
 * - `text-to-speech`: one voice per connection, text streamed in
 *   (ElevenLabs' `/v1/text-to-speech/{voice}/stream-input` and its
 *   multi-context `multi-stream-input`);
 * - `text-to-dialogue`: voices registered on the connection, each input naming
 *   its voice (ElevenLabs' `/v1/text-to-dialogue/stream-input`).
 * A live call streams its replies over the one socket the voice-bot speaks for
 * the provider (`LIVE_CALL_SPEECH_SOCKET` in canon/voice-speech-models.ts).
 */
export const SPEECH_SOCKETS = ["text-to-speech", "text-to-dialogue"] as const;
export type SpeechSocket = (typeof SPEECH_SOCKETS)[number];

/**
 * The voice settings a speech model can be sent (`voiceSettings` on a speech
 * row), as the provider's request names them (ElevenLabs' `voice_settings`).
 */
export const SPEECH_VOICE_SETTINGS = ["stability", "similarity_boost", "style", "use_speaker_boost", "speed"] as const;
export type SpeechVoiceSetting = (typeof SPEECH_VOICE_SETTINGS)[number];

/** A kind row's price: USD, in the units PRICE_FIELDS describes. At least one rate. */
export type KindPrice = Partial<Record<(typeof PRICE_FIELDS)[number], number>>;

/** What every kind row carries, whatever its kind. */
interface KindRowBase<K extends ModelKind> {
  id: string;
  name: string;
  /** Other ids that name exactly this model on this provider, as on a chat row. */
  otherIds?: string[];
  /** The jobs it does by default on its provider (KIND_PURPOSES of its kind). */
  defaultFor?: Array<KindPurpose<K>>;
  /** The oldest runtime release that understands this row, as on a chat row. */
  minRuntimeVersion?: string;
  price: KindPrice;
  releasedAt?: string;
  tagline?: string;
  description?: string;
  /** The model's own page on this provider, as on a chat row. */
  docs?: string;
  /** The provider's announced shutdown date, as on a chat row. */
  retiresOn?: string;
}

/** A text-to-speech model (the `speech` block). */
export interface SpeechRow extends KindRowBase<"speech"> {
  /** The fixed voice ids the model takes. Absent when voices come from the account's own library. */
  voices?: string[];
  /** True when it takes speaking instructions (tone, accent, pace). Absent: it takes none. */
  instructions?: boolean;
  /** What the provider states about some of `voices`, keyed by voice id. */
  voiceDetails?: Record<string, VoiceDetail>;
  /**
   * The streaming sockets the provider serves it on. Empty: none (a request
   * per text only). Absent: not known, and a live call sends it as it always
   * did, whatever socket it streams over.
   */
  sockets?: SpeechSocket[];
  /**
   * The voice settings it takes. A request sends only these and drops the
   * rest. Absent: not known, and a request sends every setting it has, as it
   * always did.
   */
  voiceSettings?: SpeechVoiceSetting[];
}

/** A speech-to-text model (the `transcription` block). */
export interface TranscriptionRow extends KindRowBase<"transcription"> {
  /** True when it streams over the provider's realtime transcription socket; false for files only. */
  realtime: boolean;
}

/** A speech-to-speech model for live calls (the `realtime` block). */
export interface RealtimeRow extends KindRowBase<"realtime"> {
  /** The voices a realtime session takes. */
  voices: string[];
  /** What the provider states about some of `voices`, keyed by voice id. */
  voiceDetails?: Record<string, VoiceDetail>;
}

/** An embedding model (the `embedding` block). */
export interface EmbeddingRow extends KindRowBase<"embedding"> {
  /** What it embeds. */
  input: EmbeddingInputKind[];
  /** The length of the vector it returns by default. */
  dimensions: number;
  /**
   * The output lengths it can be asked for, as the provider documents them
   * (including `dimensions`); a configured length is checked against these.
   * Absent when the adapter never asks for a length.
   */
  dimensionOptions?: number[];
  /** The most tokens one input may hold. */
  maxInputTokens: number;
  /** True when it takes a task type (Gemini's `taskType`). Absent: none is sent. */
  taskTypes?: boolean;
}

/** A web search product that runs no chat model (the `search` block): the common fields only. */
export type SearchRow = KindRowBase<"search">;

/** The row schema of each kind. */
export interface KindRowByKind {
  speech: SpeechRow;
  transcription: TranscriptionRow;
  realtime: RealtimeRow;
  embedding: EmbeddingRow;
  search: SearchRow;
}
export type KindRow<K extends ModelKind = ModelKind> = KindRowByKind[K];

/**
 * One kind's block in a provider file: the same four lists as the chat half,
 * with the same rules scoped to the block (names unique within it, a successor
 * is a current row of the same block, a disabled row holds no default).
 */
export interface KindBlock<K extends ModelKind = ModelKind> {
  models: Array<KindRow<K>>;
  /** Dropped id -> the current row of this block that replaces it. */
  superseded: Record<string, string>;
  removed: RemovedEntry[];
  disabled: Array<KindRow<K>>;
}

/** A kind row as the runtime holds it: stamped with its provider, as a CuratedModel is. */
export type CuratedKindModel<K extends ModelKind = ModelKind> = KindRow<K> & { provider: string };

/**
 * What a sign-in route claims about its client, for a provider whose sign-in
 * gates models on the client version it claims. `clientVersion` is a release
 * version; the runtime claims the highest of its own compiled-in version, this
 * and the row's `signInClientVersion`, so a catalogue can raise the claim but
 * never lower it.
 */
export interface ProviderSignIn {
  clientVersion: string;
}

/** One provider file, as authored. */
export interface ProviderFile {
  provider: string;
  /**
   * Player One's own provider (Player One Voice, labelled "Included"), on the account the
   * installation came with: the platform's, or the owner's own key on a self-hosted one. Only `true`, and only on a
   * provider with no chat rows, so an included account never serves chat.
   */
  included?: true;
  links?: ProviderLinks;
  account?: ProviderAccount;
  /** How the provider bills: per token, by plan, or both. */
  billing?: ProviderBilling;
  /** Where its rows' speeds come from, unless a row says otherwise (`grades.speedBasis`). */
  speedSource?: SpeedSource;
  /** What its sign-in route claims about the client (ProviderSignIn); only on a sign-in provider. */
  signIn?: ProviderSignIn;
  /**
   * The wire its decision rows speak (JUDGEMENT_APIS). Required on a provider
   * with decision rows: the judge calls a provider through its wire's adapter
   * and keeps no list of providers of its own.
   */
  judgementApi?: JudgementApi;
  /**
   * Where the decisions endpoint is, when it is not where the wire puts it: a
   * URL reference resolved against the connection's base URL (RFC 3986), the
   * base taken as a directory.
   *   - A leading `/` replaces the base's path: the reference is
   *     origin-relative. OpenRouter's base is `https://openrouter.ai/api/v1`
   *     and its path `/api/alpha/decisions`, so it posts to
   *     `https://openrouter.ai/api/alpha/decisions`.
   *   - No leading `/` appends to the base's path: `systemone` against
   *     `https://api.typesafe.ai/v1` is `https://api.typesafe.ai/v1/systemone`.
   * Never an absolute URL, one that names a host, or one with a `.` or `..`
   * segment (isJudgementPath), so the key goes only to the host the connection
   * names; judge/decisions-url.ts refuses a result on any other origin again.
   * Only with `judgementApi`.
   */
  judgementPath?: string;
  models: CatalogueRow[];
  /** Dropped id -> the current row that replaces it, on this provider. */
  superseded: Record<string, string>;
  removed: RemovedEntry[];
  /** Full rows paused on purpose; not current, kept so they return unchanged. */
  disabled: CatalogueRow[];
  /** The provider's models that are not chat models, one block per kind (MODEL_KINDS); each is optional. */
  speech?: KindBlock<"speech">;
  transcription?: KindBlock<"transcription">;
  realtime?: KindBlock<"realtime">;
  embedding?: KindBlock<"embedding">;
  search?: KindBlock<"search">;
}

/**
 * One published news item, kept in the index after its revision so a runtime
 * that jumps several revisions in one update still shows what it skipped.
 */
export interface NewsItem {
  revision: number;
  /** Markdown, as `news` is. */
  text: string;
}

/** The most news items an index may hold: a runtime refuses an index with more. */
export const NEWS_HISTORY_CAP = 20;

/**
 * The most news items the catalogue keeps (operator, 2026-09-26: "just keep the last 5 items of news
 * only"). The source gate refuses more, and once the history holds this many, its oldest items may be
 * trimmed off the end. It sits below NEWS_HISTORY_CAP so a runtime still reads an index published
 * before the rule, which held up to 20.
 */
export const NEWS_HISTORY_KEEP = 5;

/** The source index (`models/index.jsonc`). */
export interface IndexSource {
  schemaVersion: number;
  revision: number;
  news: string | null;
  /**
   * The news items published so far, newest first, at most NEWS_HISTORY_CAP.
   * Optional: an index without it has no history, and a runtime older than
   * this field sets it aside (the lenient read) instead of refusing the index.
   */
  newsHistory?: NewsItem[];
  /** Provider ids in catalogue order. The order decides every "first provider wins" chain. */
  providers: string[];
  /** The sources grades are derived from, with their credits. */
  rankingSources?: RankingSource[];
  /** Each model's global grades, by family id; a row names its family. */
  families?: Record<string, ModelFamily>;
}

/** One provider entry of the published index. */
export interface PublishedIndexEntry {
  id: string;
  /** SHA-256 of the provider file's exact published bytes, lowercase hex. */
  sha256: string;
  /** The provider file's name beside the index: `<id>.<first 16 hex of sha256>.json`. */
  url: string;
}

/** The published index (`models/index.json`), the only signed file. */
export interface PublishedIndex {
  schemaVersion: number;
  revision: number;
  news: string | null;
  newsHistory?: NewsItem[];
  providers: PublishedIndexEntry[];
  rankingSources?: RankingSource[];
  families?: Record<string, ModelFamily>;
}

export type FormatResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

/**
 * A read that may have set parts aside: `ignored` names each one (empty for a
 * strict read, which refuses instead).
 */
export type LenientResult<T> = { ok: true; value: T; ignored: string[] } | { ok: false; errors: string[] };

/** The one schema version this runtime reads. */
export const CATALOGUE_SCHEMA_VERSION = 1;

// ── JSONC ───────────────────────────────────────────────────────────────────
// Line and block comments, and trailing commas before a closing bracket.

type ScanStep = { emit: string; next: number };

/** Walks `text`, handing every character outside a string to `visit`. */
function scan(text: string, visit: (text: string, index: number) => ScanStep): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        j += text[j] === "\\" ? 2 : 1;
      }
      if (j >= text.length) {
        throw new Error("unterminated string");
      }
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    const step = visit(text, i);
    out += step.emit;
    i = step.next;
  }
  return out;
}

function withoutComments(text: string): string {
  return scan(text, (t, i) => {
    if (t[i] === "/" && t[i + 1] === "/") {
      const end = t.indexOf("\n", i);
      return { emit: "", next: end < 0 ? t.length : end };
    }
    if (t[i] === "/" && t[i + 1] === "*") {
      const end = t.indexOf("*/", i + 2);
      if (end < 0) {
        throw new Error("unterminated block comment");
      }
      return { emit: "", next: end + 2 };
    }
    return { emit: t[i] ?? "", next: i + 1 };
  });
}

function withoutTrailingCommas(text: string): string {
  return scan(text, (t, i) => {
    if (t[i] === ",") {
      let j = i + 1;
      while (j < t.length && /\s/.test(t[j] ?? "")) {
        j++;
      }
      if (t[j] === "}" || t[j] === "]") {
        return { emit: "", next: i + 1 };
      }
    }
    return { emit: t[i] ?? "", next: i + 1 };
  });
}

/** Parses JSONC: JSON plus comments and trailing commas. */
export function parseJsonc(text: string): unknown {
  return JSON.parse(withoutTrailingCommas(withoutComments(text.replace(/^﻿/u, ""))));
}

/**
 * The exact bytes a catalogue document is published as. The signer, the
 * runtime's bundled copy and every hash use this one serialisation, so the
 * same content always hashes the same everywhere.
 */
export function canonicalJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function sha256Hex(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The published name of a provider file, content-addressed so it never changes in place. */
export function publishedProviderFileName(provider: string, sha256: string): string {
  return `${provider}.${sha256.slice(0, 16)}.json`;
}

// ── Runtime versions ────────────────────────────────────────────────────────

const RELEASE_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

function versionCore(version: string): [number, number, number] | undefined {
  const core = version.trim().replace(/^v/, "").split(/[-+]/)[0] ?? "";
  const match = RELEASE_VERSION.exec(core);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/**
 * The stamp a bare-metal host build carries: `<base>-dev.<YYYYMMDDHHMM>.<sha>`
 * (`scripts/deploy/remote/build-on-host.sh`). Its base is a nearby release
 * tag, not what the build holds: mai on main stamped 4.0.43-dev while its code
 * served rows floored at 4.0.45 (T-3b8e6c1d4f27).
 */
const DEPLOY_DEV_STAMP = /-dev\.\d{12}\.[0-9a-f]{7,40}$/;

/**
 * Whether a runtime at `running` understands a row that needs `minimum`.
 *
 * A development build satisfies every minimum: it runs main, which is never
 * older than a published row, and main's floors name the next release, often
 * not tagged yet. That is core version 0.0.0 (every unstamped build and every
 * `0.0.0-dev.*` image stamp) and every deploy dev stamp, whatever its base. A
 * release stamp (no `-dev.<UTC>.<sha>`) compares numerically. An unreadable
 * running version is treated as a development build, since refusing rows on a
 * version we cannot read would drop models from a working instance.
 *
 * The accepted cost: a host build of a lane commit off older main also passes
 * every floor. Dev lanes are recent main plus a PR, so that is acceptable.
 */
export function runtimeSatisfiesMinimum(running: string, minimum: string): boolean {
  const have = versionCore(running);
  const need = versionCore(minimum);
  if (!have || (have[0] === 0 && have[1] === 0 && have[2] === 0) || DEPLOY_DEV_STAMP.test(running.trim())) {
    return true;
  }
  if (!need) {
    return false;
  }
  for (let i = 0; i < 3; i++) {
    if (have[i] !== need[i]) {
      return have[i] > need[i];
    }
  }
  return true;
}

// ── Validation helpers ──────────────────────────────────────────────────────

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isPositiveInteger = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0;
const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const PROVIDER_ID = /^[a-z0-9][a-z0-9-]*$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function checkKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  at: string,
  errors: string[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      errors.push(`${at}: unknown field "${key}"`);
    }
  }
  for (const key of required) {
    if (!(key in value)) {
      errors.push(`${at}: missing "${key}"`);
    }
  }
}

function checkOneOf(value: unknown, allowed: readonly string[], at: string, errors: string[]): void {
  if (typeof value !== "string" || !allowed.includes(value)) {
    errors.push(`${at} must be one of ${allowed.join(", ")}, not ${JSON.stringify(value)}`);
  }
}

function checkBoolean(value: unknown, at: string, errors: string[]): void {
  if (typeof value !== "boolean") {
    errors.push(`${at} must be true or false`);
  }
}

const YEAR_MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;

/** A real calendar date, YYYY-MM-DD. Date.parse alone rolls 2026-02-30 over into March. */
function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_DATE.test(value)) {
    return false;
  }
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
}

/** An absolute https URL of at most LINK_MAX_LENGTH characters, with no spaces and no user name or password. */
function checkLink(value: unknown, at: string, errors: string[]): void {
  if (typeof value !== "string" || value.length === 0 || value.length > LINK_MAX_LENGTH || /\s/.test(value)) {
    errors.push(`${at} must be an https URL of at most ${LINK_MAX_LENGTH} characters, with no spaces`);
    return;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    errors.push(`${at} must be an absolute https URL`);
    return;
  }
  if (url.protocol !== "https:") {
    errors.push(`${at} must be an https URL`);
  }
  if (url.username !== "" || url.password !== "") {
    errors.push(`${at} must not carry a user name or password`);
  }
}

/** What any row (chat or kind) can say about where to read more and when it shuts down. */
function checkPageAndRetirement(value: Record<string, unknown>, label: string, errors: string[]): void {
  if (value.docs !== undefined) {
    checkLink(value.docs, `${label}.docs`, errors);
  }
  if (value.retiresOn !== undefined) {
    if (!isCalendarDate(value.retiresOn)) {
      errors.push(`${label}.retiresOn must be a calendar date YYYY-MM-DD`);
    } else if (typeof value.releasedAt === "string" && value.retiresOn <= value.releasedAt) {
      errors.push(`${label}.retiresOn ${value.retiresOn} must come after its releasedAt ${value.releasedAt}`);
    }
  }
}

const ROW_FIELDS = [
  "id",
  "name",
  "otherIds",
  "alias",
  "defaultFor",
  "harnessNames",
  "defaultFrom",
  "imageGeometry",
  "recommended",
  "manualOnly",
  "minRuntimeVersion",
  "inheritsFrom",
  "api",
  "reasoning",
  "input",
  "contextWindow",
  "maxTokens",
  "cost",
  "tokenizerFamily",
  "capabilities",
  "judgementFallbackRank",
  "judgementLimits",
  "effort",
  "fast",
  "compat",
  "params",
  "systemRoleMessages",
  "forcedToolChoice",
  "thinkingOff",
  "refusedParams",
  "refusedToolTypes",
  "thinkingBinding",
  "signInClientVersion",
  "releasedAt",
  "grades",
  "tagline",
  "description",
  "docs",
  "retiresOn",
  "knowledgeCutoff",
  "family",
] as const;
// Every fact a row carries is explicit: no default is filled in by code.
const ROW_REQUIRED = ["id", "name", "reasoning", "input", "tokenizerFamily", "capabilities", "effort"] as const;
const COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite"] as const;
const EFFORT_FIELDS = ["levels", "native", "default", "adaptive", "binary", "toggles", "note"] as const;
const COMPAT_FLAGS = [
  "supportsToolSearch",
  "supportsDeferredToolUniverse",
  "anthropicAdaptiveThinking",
  "supportsExplicitPromptCacheMode",
  "supportsStrictMode",
] as const;
const COMPAT_FIELDS = [...COMPAT_FLAGS, "openAiPayloadNormalization", "bedrockReasoning"] as const;
const EFFORT_TOGGLE_FIELDS = ["fast", "verbosity"] as const;
const THINKING_OFF_FIELDS = ["type", "maxEffort"] as const;
const SIGN_IN_FIELDS = ["clientVersion"] as const;
const FAST_KINDS = ["service-tier", "model-id", "speed"] as const;
const FAST_SERVICE_TIERS = ["priority"] as const;
const ACCOUNT_FIELDS = [
  "termsNote",
  "billingNote",
  "accountPlan",
  "plan",
  "planUnlessDeclined",
  "planWords",
  "unattended",
  "agentUseDefault",
  "agentUseNote",
  "agentUseNoteLinks",
  "arcUseDefault",
  "arcUseWarning",
  "arcUseWarningLinks",
  "arcUseWarningAppliesTo",
  "othersUseDefault",
  "noAccountRotation",
  "termsCheckedAt",
  "training",
] as const;
const PLAN_WORDS_FIELDS = ["label", "on", "off", "fact", "answeredOn", "answeredOff", "asks"] as const;
const AGENT_USE_NOTE_LINKS_FIELDS = ["label", "urls"] as const;
const TRAINING_FIELDS = ["subscription", "apiKey"] as const;
const TRAINING_ENTRY_FIELDS = ["trains", "setting", "steps", "link"] as const;
/** The longest line of a provider's words for the plan question. */
export const PLAN_WORDS_MAX = 160;
/** The most steps one training entry may carry. */
const TRAINING_STEPS_MAX = 10;
const LINK_FIELDS = [...PROVIDER_PAGE_LINKS, "modelsEndpoint"] as const;
const MODELS_ENDPOINT_FIELDS = ["url", "auth"] as const;
/** The longest link a provider file may carry. */
const LINK_MAX_LENGTH = 500;
const REMOVED_FIELDS = ["idPattern", "flags", "anyProvider"] as const;
const PROVIDER_FILE_FIELDS = [
  "provider",
  "included",
  "links",
  "account",
  "billing",
  "speedSource",
  "signIn",
  "judgementApi",
  "judgementPath",
  "models",
  "superseded",
  "removed",
  "disabled",
  ...MODEL_KINDS,
] as const;
const JUDGEMENT_LIMIT_FIELDS = ["maxQuestionInputTokens", "maxRequestInputTokens"] as const;
const KIND_BLOCK_FIELDS = ["models", "superseded", "removed", "disabled"] as const;
const KIND_ROW_COMMON_FIELDS = [
  "id",
  "name",
  "otherIds",
  "defaultFor",
  "minRuntimeVersion",
  "price",
  "releasedAt",
  "tagline",
  "description",
  "docs",
  "retiresOn",
] as const;
const KIND_ROW_FIELDS: Readonly<Record<ModelKind, readonly string[]>> = {
  speech: [...KIND_ROW_COMMON_FIELDS, "voices", "instructions", "voiceDetails", "sockets", "voiceSettings"],
  transcription: [...KIND_ROW_COMMON_FIELDS, "realtime"],
  realtime: [...KIND_ROW_COMMON_FIELDS, "voices", "voiceDetails"],
  embedding: [...KIND_ROW_COMMON_FIELDS, "input", "dimensions", "dimensionOptions", "maxInputTokens", "taskTypes"],
  search: KIND_ROW_COMMON_FIELDS,
};
// Every fact a kind row carries is explicit, as on a chat row.
const VOICE_DETAIL_FIELDS = ["gender", "accent", "description", "useCases"] as const;
const KIND_ROW_REQUIRED: Readonly<Record<ModelKind, readonly string[]>> = {
  speech: ["id", "name", "price"],
  transcription: ["id", "name", "price", "realtime"],
  realtime: ["id", "name", "price", "voices"],
  embedding: ["id", "name", "price", "input", "dimensions", "maxInputTokens"],
  search: ["id", "name", "price"],
};
const INDEX_FIELDS = [
  "schemaVersion",
  "revision",
  "news",
  "newsHistory",
  "providers",
  "rankingSources",
  "families",
] as const;
const INDEX_REQUIRED_FIELDS = ["schemaVersion", "revision", "news", "providers"] as const;
const NEWS_ITEM_FIELDS = ["revision", "text"] as const;
const INDEX_ENTRY_FIELDS = ["id", "sha256", "url"] as const;
const FAMILY_FIELDS = ["name", "grades", "evidence", "reference", "listPrice"] as const;
const LIST_PRICE_FIELDS = ["input", "output", "cacheRead"] as const;
const RANKING_SOURCE_FIELDS = ["name", "url", "licence", "credit", "readAt", "covers"] as const;
const SPEED_SOURCE_FIELDS = ["basis", "url", "readAt", "note"] as const;
const BILLING_FIELDS = ["perToken", "plan", "overage"] as const;
/** A family id: lower case, digits, dots and hyphens, as model names are written (`claude-opus-5.5`). */
const FAMILY_ID = /^[a-z0-9][a-z0-9.-]*$/;
/** A row reference, `<provider>/<id>`. */
const ROW_REF = /^([a-z0-9][a-z0-9-]*)\/(\S+)$/;
/** An alias is typed bare, so it is one lowercase word: no provider slash, no effort brackets. */
const ALIAS_SHAPE = /^[a-z0-9][a-z0-9.-]*$/;

function checkEffort(value: unknown, at: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${at} must be an object`);
    return;
  }
  checkKeys(value, EFFORT_FIELDS, ["levels", "native", "default"], at, errors);
  const levels = value.levels;
  if (!Array.isArray(levels) || levels.length === 0) {
    errors.push(`${at}.levels must be a non-empty array`);
  } else {
    levels.forEach((level, i) => checkOneOf(level, EFFORT_LEVELS, `${at}.levels[${i}]`, errors));
    if (new Set(levels).size !== levels.length) {
      errors.push(`${at}.levels repeats a level`);
    }
  }
  for (const field of ["native", "default"] as const) {
    checkOneOf(value[field], EFFORT_LEVELS, `${at}.${field}`, errors);
    if (Array.isArray(levels) && !levels.includes(value[field])) {
      errors.push(`${at}.${field} ${JSON.stringify(value[field])} is not one of its levels`);
    }
  }
  for (const field of ["adaptive", "binary"] as const) {
    if (value[field] !== undefined) {
      checkBoolean(value[field], `${at}.${field}`, errors);
    }
  }
  if (value.note !== undefined && typeof value.note !== "string") {
    errors.push(`${at}.note must be a string`);
  }
  if (value.toggles !== undefined) {
    if (!isObject(value.toggles)) {
      errors.push(`${at}.toggles must be an object`);
    } else {
      if ("fast" in value.toggles) {
        errors.push(`${at}.toggles.fast is derived from the row's own "fast" field and must not be authored`);
      }
      checkKeys(value.toggles, EFFORT_TOGGLE_FIELDS, [], `${at}.toggles`, errors);
      if (value.toggles.verbosity !== undefined) {
        checkBoolean(value.toggles.verbosity, `${at}.toggles.verbosity`, errors);
      }
    }
  }
}

const isTrimmedString = (value: unknown): value is string => isNonEmptyString(value) && value === value.trim();

/** `otherIds`, when present: a non-empty list of trimmed strings. */
function checkOtherIds(value: Record<string, unknown>, label: string, errors: string[]): void {
  if (value.otherIds === undefined) {
    return;
  }
  const ids = value.otherIds;
  if (!Array.isArray(ids) || ids.length === 0) {
    errors.push(`${label}.otherIds must be a non-empty array; leave it out instead`);
    return;
  }
  ids.forEach((id, i) => {
    if (!isTrimmedString(id)) {
      errors.push(`${label}.otherIds[${i}] must be a non-empty string without surrounding space`);
    }
  });
}

/** `defaultFor`, when present: a non-empty list of distinct purposes from `allowed`. Returns the list, or undefined. */
function checkPurposeList(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
  errors: string[],
): unknown[] | undefined {
  if (value.defaultFor === undefined) {
    return undefined;
  }
  const purposes = value.defaultFor;
  if (!Array.isArray(purposes) || purposes.length === 0) {
    errors.push(`${label}.defaultFor must be a non-empty array; leave it out instead`);
    return undefined;
  }
  purposes.forEach((purpose, i) => checkOneOf(purpose, allowed, `${label}.defaultFor[${i}]`, errors));
  if (new Set(purposes).size !== purposes.length) {
    errors.push(`${label}.defaultFor repeats a purpose`);
  }
  return purposes;
}

/** The shapes of the four naming fields; the rules across rows are checkProviderRules' and checkCatalogueRules'. */
function checkNamingFields(value: Record<string, unknown>, label: string, errors: string[]): void {
  checkOtherIds(value, label, errors);
  if (value.alias !== undefined && (typeof value.alias !== "string" || !ALIAS_SHAPE.test(value.alias))) {
    errors.push(`${label}.alias must be one lowercase word of letters, digits, "." and "-"`);
  }
  const purposes = checkPurposeList(value, DEFAULT_PURPOSES, label, errors);
  if (purposes !== undefined) {
    if (purposes.includes("image-description") && !(Array.isArray(value.input) && value.input.includes("image"))) {
      errors.push(`${label} is a default for image-description but takes no image input`);
    }
    for (const purpose of DISPATCHED_PURPOSES) {
      if (purposes.includes(purpose) && value.api === undefined) {
        errors.push(`${label} is a default for ${purpose} but has no api to be sent on`);
      }
    }
  }
  if (value.harnessNames !== undefined) {
    const names = value.harnessNames;
    if (!isObject(names) || Object.keys(names).length === 0) {
      errors.push(`${label}.harnessNames must be a non-empty object; leave it out instead`);
    } else {
      checkKeys(names, HARNESS_NAME_KEYS, [], `${label}.harnessNames`, errors);
      for (const [harness, name] of Object.entries(names)) {
        if (!isTrimmedString(name)) {
          errors.push(`${label}.harnessNames.${harness} must be a non-empty string without surrounding space`);
        }
      }
    }
  }
}

const DEFAULT_FROM_FIELDS = ["requires", "recommended", "alias", "harnessNames"] as const;
const CAPABILITY_NAME = /^[a-z0-9][a-z0-9-]*$/;

/** The shape of a `defaultFrom` block: a capability name and at least one claim, each shaped as on a row. */
function checkDefaultFromBlock(value: unknown, label: string, errors: string[]): void {
  const at = `${label}.defaultFrom`;
  if (!isObject(value)) {
    errors.push(`${at} must be an object`);
    return;
  }
  checkKeys(value, DEFAULT_FROM_FIELDS, ["requires"], at, errors);
  const names = typeof value.requires === "string" ? [value.requires] : value.requires;
  if (
    !Array.isArray(names) ||
    names.length === 0 ||
    names.some((name) => typeof name !== "string" || !CAPABILITY_NAME.test(name)) ||
    new Set(names).size !== names.length
  ) {
    errors.push(
      `${at}.requires must name a build capability, or a list of distinct ones: lowercase letters, digits and "-"`,
    );
  }
  if (value.recommended !== undefined && value.recommended !== true) {
    errors.push(`${at}.recommended must be true, or left out`);
  }
  if (value.recommended === undefined && value.alias === undefined && value.harnessNames === undefined) {
    errors.push(`${at} claims nothing: name recommended, alias or harnessNames`);
  }
  const naming: Record<string, unknown> = {};
  if (value.alias !== undefined) {
    naming.alias = value.alias;
  }
  if (value.harnessNames !== undefined) {
    naming.harnessNames = value.harnessNames;
  }
  checkNamingFields(naming, at, errors);
}

/** The capabilities a block waits for: its one name, or every name of its list. */
export function defaultFromRequirements(block: Pick<DefaultFromBlock, "requires">): string[] {
  return typeof block.requires === "string" ? [block.requires] : [...block.requires];
}

/**
 * The rows with every `defaultFrom` block whose capabilities `has` all answers yes for
 * applied, and every block removed: each claim moves to its row and off every
 * other row of the provider. Rows are copied, never changed in place.
 */
export function applyDefaultFrom(rows: readonly CatalogueRow[], has: (capability: string) => boolean): CatalogueRow[] {
  const out = rows.map((row) => {
    const { defaultFrom: _block, ...rest } = row;
    return { ...rest, ...(rest.harnessNames ? { harnessNames: { ...rest.harnessNames } } : {}) } as CatalogueRow;
  });
  rows.forEach((row, i) => {
    const block = row.defaultFrom;
    if (block === undefined || !defaultFromRequirements(block).every(has)) {
      return;
    }
    const target = out[i];
    const taken: DefaultFromTaken = { requires: block.requires };
    out.forEach((other, j) => {
      if (j === i) {
        return;
      }
      if (block.recommended === true && other.recommended === true) {
        taken.recommended = other.id;
        delete other.recommended;
      }
      if (block.alias !== undefined && other.alias === block.alias) {
        taken.alias = other.id;
        delete other.alias;
      }
      for (const [harness, name] of Object.entries(block.harnessNames ?? {})) {
        const names = other.harnessNames as Record<string, string> | undefined;
        if (names !== undefined && names[harness]?.toLowerCase() === name?.toLowerCase()) {
          taken.harnessNames = { ...taken.harnessNames, [harness]: other.id };
          delete names[harness];
          if (Object.keys(names).length === 0) {
            delete other.harnessNames;
          }
        }
      }
    });
    if (block.recommended === true) {
      target.recommended = true;
    }
    if (block.alias !== undefined) {
      target.alias = block.alias;
    }
    if (block.harnessNames !== undefined) {
      target.harnessNames = { ...target.harnessNames, ...block.harnessNames };
    }
    // Only when a claim moved off another row: a block whose names no row held (Fable 5.2's `fable`) takes nothing, so
    // there is nothing to wait for evidence about and no held row to handle it as.
    if (taken.recommended !== undefined || taken.alias !== undefined || taken.harnessNames !== undefined) {
      target.defaultFromTaken = taken;
    }
  });
  return out;
}

/**
 * Publish-gate rules for `defaultFrom` blocks across one provider's rows: no
 * two blocks claim the same thing, and no block claims recommended or an alias
 * on a row that a runtime could drop or that could not hold the claim.
 */
function checkDefaultFromClaims(file: Pick<ProviderFile, "provider" | "models" | "disabled">, errors: string[]): void {
  const at = file.provider;
  for (const row of file.disabled) {
    if (row.defaultFrom !== undefined) {
      errors.push(`${at}/${row.id} is disabled, so it cannot carry defaultFrom`);
    }
  }
  const claimants = new Map<string, string>();
  const claim = (key: string, what: string, id: string): void => {
    const holder = claimants.get(key);
    if (holder !== undefined) {
      errors.push(`${at}: ${what} is claimed by the defaultFrom blocks of both ${holder} and ${id}`);
    } else {
      claimants.set(key, id);
    }
  };
  for (const row of file.models) {
    const block = row.defaultFrom;
    if (block === undefined) {
      continue;
    }
    // A runtime too old for the row drops it before any block applies, so the claims stay where they were published.
    // Recommended or an alias must not hang on a row an older runtime drops; a harness name may: a build without the
    // row has no use for its name, and one that lists the row but predates `defaultFrom` (or lacks the capability)
    // reads the row without the block, so the names stay where they were.
    if (row.minRuntimeVersion !== undefined && (block.recommended === true || block.alias !== undefined)) {
      errors.push(
        `${at}/${row.id} carries minRuntimeVersion, so its defaultFrom can claim only harness names (an older runtime would drop it)`,
      );
    }
    if (block.recommended === true) {
      if (row.manualOnly === true) {
        errors.push(`${at}/${row.id} is manualOnly, so its defaultFrom cannot claim recommended`);
      }
      claim("recommended", "recommended", row.id);
    }
    if (block.alias !== undefined) {
      claim(`alias:${block.alias}`, `the alias ${JSON.stringify(block.alias)}`, row.id);
    }
    for (const [harness, name] of Object.entries(block.harnessNames ?? {})) {
      claim(
        `harness:${harness}:${String(name).toLowerCase()}`,
        `the ${harness} harness name ${JSON.stringify(name)}`,
        row.id,
      );
    }
  }
}

/** `imageGeometry`: known parts only, each a non-empty list of distinct strings, on an image row. */
function checkImageGeometry(value: Record<string, unknown>, label: string, errors: string[]): void {
  const geometry = value.imageGeometry;
  if (geometry === undefined) {
    return;
  }
  if (!isObject(geometry) || Object.keys(geometry).length === 0) {
    errors.push(`${label}.imageGeometry must be a non-empty object; leave it out instead`);
    return;
  }
  checkKeys(geometry, IMAGE_GEOMETRY_FIELDS, [], `${label}.imageGeometry`, errors);
  for (const [field, list] of Object.entries(geometry)) {
    if (!Array.isArray(list) || list.length === 0 || !list.every((entry) => isTrimmedString(entry))) {
      errors.push(`${label}.imageGeometry.${field} must be a non-empty list of strings`);
    } else if (new Set(list).size !== list.length) {
      errors.push(`${label}.imageGeometry.${field} repeats a value`);
    }
  }
  const capabilities = value.capabilities;
  if (!isObject(capabilities) || capabilities.image !== "native") {
    errors.push(`${label}.imageGeometry is only for a row with capabilities.image "native"`);
  }
}

function checkJudgementFallbackRank(value: Record<string, unknown>, label: string, errors: string[]): void {
  if (value.judgementFallbackRank === undefined) {
    return;
  }
  if (!isPositiveInteger(value.judgementFallbackRank)) {
    errors.push(`${label}.judgementFallbackRank must be a whole number from 1; leave it out for the default order`);
  }
  const capabilities = value.capabilities;
  if (!isObject(capabilities) || capabilities.judgement !== "limited") {
    errors.push(`${label}.judgementFallbackRank is only for a row with capabilities.judgement "limited"`);
  }
}

/** `judgementLimits`: two positive whole numbers of input tokens, the question's no larger than the request's, on a decision row. */
function checkJudgementLimits(value: Record<string, unknown>, label: string, errors: string[]): void {
  const limits = value.judgementLimits;
  if (limits === undefined) {
    return;
  }
  if (!isObject(limits)) {
    errors.push(`${label}.judgementLimits must be an object of ${JUDGEMENT_LIMIT_FIELDS.join(" and ")}`);
    return;
  }
  checkKeys(limits, JUDGEMENT_LIMIT_FIELDS, JUDGEMENT_LIMIT_FIELDS, `${label}.judgementLimits`, errors);
  for (const field of JUDGEMENT_LIMIT_FIELDS) {
    if (!isPositiveInteger(limits[field])) {
      errors.push(`${label}.judgementLimits.${field} must be a positive whole number of tokens`);
    }
  }
  if (
    isPositiveInteger(limits.maxQuestionInputTokens) &&
    isPositiveInteger(limits.maxRequestInputTokens) &&
    limits.maxQuestionInputTokens > limits.maxRequestInputTokens
  ) {
    errors.push(`${label}.judgementLimits.maxQuestionInputTokens cannot be more than maxRequestInputTokens`);
  }
  const capabilities = value.capabilities;
  if (!isObject(capabilities) || (capabilities.judgement !== "native" && capabilities.judgement !== "limited")) {
    errors.push(`${label}.judgementLimits is only for a decision row (capabilities.judgement "native" or "limited")`);
  }
}

/**
 * A provider's decisions wire and path (`judgementApi`, `judgementPath`). The
 * path is a relative URL reference that cannot leave the connection's host: no
 * scheme, no `//` authority, no `..` segment, no query or fragment, no
 * backslash or whitespace.
 */
function checkJudgementWire(raw: Record<string, unknown>, provider: string, errors: string[]): void {
  if (raw.judgementApi !== undefined) {
    checkOneOf(raw.judgementApi, JUDGEMENT_APIS, `${provider}.judgementApi`, errors);
  }
  if (raw.judgementPath === undefined) {
    return;
  }
  if (raw.judgementApi === undefined) {
    errors.push(`${provider}.judgementPath is only for a provider with a judgementApi`);
  }
  if (!isJudgementPath(raw.judgementPath)) {
    errors.push(
      `${provider}.judgementPath must be a path on the connection's host, such as "/api/alpha/decisions" or "decisions"`,
    );
  }
}

/** The longest decisions path a provider file may carry. */
const JUDGEMENT_PATH_MAX_LENGTH = 200;

/** A relative URL reference that resolves on its base's host (checkJudgementWire). */
export function isJudgementPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= JUDGEMENT_PATH_MAX_LENGTH &&
    // No colon (a first segment with one reads as a scheme), no `%` (the URL parser reads `%2e%2e` as `..`), no
    // `?`, `#`, backslash or space.
    /^[A-Za-z0-9/._~-]+$/.test(value) &&
    !value.startsWith("//") &&
    !value.split("/").some((segment) => segment === ".." || segment === ".")
  );
}

/** The efforts an off setting can take as its ceiling: a real effort, never off, minimal or adaptive. */
const OFF_CEILING_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

/** A non-empty list of distinct strings, each passing `valid`. */
function checkDistinctList(
  value: unknown,
  valid: (member: unknown) => boolean,
  what: string,
  at: string,
  errors: string[],
): void {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push(`${at} must be a non-empty list`);
    return;
  }
  value.forEach((member, i) => {
    if (!valid(member)) {
      errors.push(`${at}[${i}] must be ${what}, not ${JSON.stringify(member)}`);
    }
  });
  if (new Set(value).size !== value.length) {
    errors.push(`${at} repeats a member`);
  }
}

/**
 * The fields that shape a request from the row: how thinking is switched off,
 * the parameters and tool types the model refuses, what its thinking blocks are
 * bound to, and the client version its sign-in needs. Each is read by a request
 * shaper (the Anthropic one, and the Bedrock Converse one for the fields it
 * renders), so each is allowed only where a shaper reads it: a field no adapter
 * reads would be a switch that does nothing. `refusedParams` is held on every
 * api, by the request contract (request-contract.ts).
 */
function checkRequestShape(value: Record<string, unknown>, label: string, errors: string[]): void {
  const anthropic = value.api === "anthropic-messages";
  const adaptive = isObject(value.compat) && value.compat.anthropicAdaptiveThinking === true;
  const levels = isObject(value.effort) && Array.isArray(value.effort.levels) ? value.effort.levels : [];
  if (value.thinkingOff !== undefined) {
    const off = value.thinkingOff;
    if (!isObject(off)) {
      errors.push(`${label}.thinkingOff must be an object`);
    } else {
      checkKeys(off, THINKING_OFF_FIELDS, ["type"], `${label}.thinkingOff`, errors);
      checkOneOf(off.type, THINKING_OFF_TYPES, `${label}.thinkingOff.type`, errors);
      if (off.maxEffort !== undefined) {
        checkOneOf(off.maxEffort, OFF_CEILING_LEVELS, `${label}.thinkingOff.maxEffort`, errors);
        if (!levels.includes(off.maxEffort)) {
          errors.push(
            `${label}.thinkingOff.maxEffort ${JSON.stringify(off.maxEffort)} is not one of its effort levels`,
          );
        }
      }
    }
    if (!adaptive) {
      errors.push(`${label}.thinkingOff needs compat.anthropicAdaptiveThinking`);
    }
    if (!levels.includes("off") && !levels.includes("minimal")) {
      errors.push(`${label}.thinkingOff needs "off" or "minimal" among its effort levels`);
    }
  }
  if (value.refusedParams !== undefined) {
    checkDistinctList(
      value.refusedParams,
      (member) => typeof member === "string" && (REFUSABLE_REQUEST_PARAMS as readonly string[]).includes(member),
      `one of ${REFUSABLE_REQUEST_PARAMS.join(", ")}`,
      `${label}.refusedParams`,
      errors,
    );
  }
  if (value.refusedToolTypes !== undefined) {
    checkDistinctList(
      value.refusedToolTypes,
      (member) => typeof member === "string" && VERSIONED_TOOL_TYPE.test(member),
      "a versioned tool type such as <name>_20250101",
      `${label}.refusedToolTypes`,
      errors,
    );
    if (!anthropic) {
      errors.push(`${label}.refusedToolTypes needs api "anthropic-messages"`);
    }
  }
  if (value.thinkingBinding !== undefined) {
    checkOneOf(value.thinkingBinding, THINKING_BINDINGS, `${label}.thinkingBinding`, errors);
    if (!adaptive) {
      errors.push(`${label}.thinkingBinding needs compat.anthropicAdaptiveThinking`);
    }
  }
  if (value.signInClientVersion !== undefined) {
    if (typeof value.signInClientVersion !== "string" || !SIGN_IN_CLIENT_VERSION.test(value.signInClientVersion)) {
      errors.push(`${label}.signInClientVersion must be a release version such as 2.1.0`);
    }
    if (!anthropic) {
      errors.push(`${label}.signInClientVersion needs api "anthropic-messages"`);
    }
  }
}

/** The levels each Bedrock reasoning mechanism can send (BEDROCK_REASONING_MECHANISMS). */
const BEDROCK_REASONING_LEVELS: Readonly<Record<BedrockReasoning, readonly EffortLevel[]>> = {
  // reasoningConfig: disabled, or enabled with maxReasoningEffort low, medium or high.
  "reasoning-config": ["off", "low", "medium", "high"],
  // reasoning_effort: an effort only; no off setting, and no adaptive mode.
  "reasoning-effort": ["low", "medium", "high", "xhigh", "max"],
  // reasoning.effort: none (sent for off), low, medium, high, xhigh or max; no minimal, and no adaptive mode.
  "reasoning-object-effort": ["off", "low", "medium", "high", "xhigh", "max"],
};

/**
 * A row on Bedrock's Converse API lists only levels its request shaper can
 * send: a Claude row through Anthropic's fields (`anthropicAdaptiveThinking`),
 * another through its `bedrockReasoning` mechanism, and a row with neither
 * offers one level, since nothing on the wire would tell two apart.
 */
function checkBedrockReasoningLevels(value: Record<string, unknown>, label: string, errors: string[]): void {
  if (value.api !== "bedrock-converse-stream") {
    return;
  }
  const levels = isObject(value.effort) && Array.isArray(value.effort.levels) ? value.effort.levels : [];
  const compat = isObject(value.compat) ? value.compat : {};
  const mechanism = compat.bedrockReasoning;
  if (compat.anthropicAdaptiveThinking === true) {
    return;
  }
  if (typeof mechanism === "string" && mechanism in BEDROCK_REASONING_LEVELS) {
    const allowed = BEDROCK_REASONING_LEVELS[mechanism as BedrockReasoning];
    for (const level of levels) {
      if (typeof level === "string" && !(allowed as readonly string[]).includes(level)) {
        errors.push(
          `${label}.effort.levels ${JSON.stringify(level)} cannot be sent by compat.bedrockReasoning ${JSON.stringify(mechanism)} (it sends ${allowed.join(", ")})`,
        );
      }
    }
    return;
  }
  if (levels.length > 1) {
    errors.push(
      `${label} lists ${levels.length} effort levels on api "bedrock-converse-stream" but declares no way to send them: set compat.anthropicAdaptiveThinking or compat.bedrockReasoning, or list one level`,
    );
  }
}

const INHERITS_FROM_REF = /^[a-z0-9][a-z0-9-]*\/[^\s]+$/;

function checkRow(
  value: unknown,
  at: string,
  errors: string[],
  options: { allowPartialInherited?: boolean } = {},
): void {
  if (!isObject(value)) {
    errors.push(`${at} is not an object`);
    return;
  }
  const label = typeof value.id === "string" ? `${at} (${value.id})` : at;
  const hasInheritsFrom = value.inheritsFrom !== undefined;
  const partialInherited = options.allowPartialInherited === true && hasInheritsFrom;
  checkKeys(
    value,
    ROW_FIELDS,
    partialInherited ? (["id", "name", "inheritsFrom", "minRuntimeVersion"] as const) : ROW_REQUIRED,
    label,
    errors,
  );
  if (!isNonEmptyString(value.id) || value.id !== value.id.trim()) {
    errors.push(`${label}.id must be a non-empty string without surrounding space`);
  }
  if (!isNonEmptyString(value.name)) {
    errors.push(`${label}.name must be a non-empty string`);
  }
  checkNamingFields(value, label, errors);
  if (value.defaultFrom !== undefined) {
    checkDefaultFromBlock(value.defaultFrom, label, errors);
  }
  if (value.recommended !== undefined) {
    checkBoolean(value.recommended, `${label}.recommended`, errors);
  }
  if (value.manualOnly !== undefined) {
    checkBoolean(value.manualOnly, `${label}.manualOnly`, errors);
    if (value.manualOnly === true) {
      if (value.recommended === true) {
        errors.push(`${label} cannot be both recommended and manualOnly`);
      }
      if (
        typeof value.minRuntimeVersion !== "string" ||
        !runtimeSatisfiesMinimum(value.minRuntimeVersion, MANUAL_ONLY_MIN_RUNTIME)
      ) {
        errors.push(
          `${label}.manualOnly needs minRuntimeVersion ${MANUAL_ONLY_MIN_RUNTIME} or later: an older runtime ignores unknown fields and would route the row automatically`,
        );
      }
    }
  }
  if (value.minRuntimeVersion !== undefined) {
    if (typeof value.minRuntimeVersion !== "string" || !RELEASE_VERSION.test(value.minRuntimeVersion)) {
      errors.push(`${label}.minRuntimeVersion must be a release version like 0.3.220`);
    }
  }
  if (hasInheritsFrom) {
    if (typeof value.inheritsFrom !== "string" || !INHERITS_FROM_REF.test(value.inheritsFrom)) {
      errors.push(`${label}.inheritsFrom must be "<provider>/<modelId>" with no whitespace`);
    }
    if (
      typeof value.minRuntimeVersion !== "string" ||
      !runtimeSatisfiesMinimum(value.minRuntimeVersion, INHERITS_FROM_MIN_RUNTIME)
    ) {
      errors.push(
        `${label}.inheritsFrom needs minRuntimeVersion ${INHERITS_FROM_MIN_RUNTIME} or later: an older runtime drops a row whose inheritsFrom pointer it does not know`,
      );
    }
  }
  if (value.api !== undefined) {
    checkOneOf(value.api, CURATED_MODEL_APIS, `${label}.api`, errors);
    if (!partialInherited && value.cost === undefined) {
      errors.push(`${label} has an api but no cost (pi-ai reads cost.input unguarded)`);
    }
  }
  if (!partialInherited || value.reasoning !== undefined) {
    checkBoolean(value.reasoning, `${label}.reasoning`, errors);
  }
  if (!partialInherited || value.input !== undefined) {
    if (!Array.isArray(value.input) || value.input.length === 0) {
      errors.push(`${label}.input must be a non-empty array`);
    } else {
      value.input.forEach((kind, i) => checkOneOf(kind, INPUT_KINDS, `${label}.input[${i}]`, errors));
      if (new Set(value.input).size !== value.input.length) {
        errors.push(`${label}.input repeats a kind`);
      }
    }
  }
  for (const field of ["contextWindow", "maxTokens"] as const) {
    if (value[field] !== undefined && !isPositiveInteger(value[field])) {
      errors.push(`${label}.${field} must be a positive whole number`);
    }
  }
  if (value.cost !== undefined) {
    if (!isObject(value.cost)) {
      errors.push(`${label}.cost must be an object`);
    } else {
      checkKeys(value.cost, COST_FIELDS, COST_FIELDS, `${label}.cost`, errors);
      for (const field of COST_FIELDS) {
        const price = value.cost[field];
        if (typeof price !== "number" || !Number.isFinite(price) || price < 0) {
          errors.push(`${label}.cost.${field} must be a number of at least 0`);
        }
      }
    }
  }
  if ((!partialInherited || value.tokenizerFamily !== undefined) && !isNonEmptyString(value.tokenizerFamily)) {
    errors.push(`${label}.tokenizerFamily must be a non-empty string`);
  }
  if (!partialInherited || value.capabilities !== undefined) {
    if (!isObject(value.capabilities)) {
      errors.push(`${label}.capabilities must be an object`);
    } else {
      checkKeys(value.capabilities, MODEL_ROLES, ["agentic"], `${label}.capabilities`, errors);
      for (const [role, grade] of Object.entries(value.capabilities)) {
        checkOneOf(grade, CAPABILITY_GRADES, `${label}.capabilities.${role}`, errors);
      }
    }
  }
  checkImageGeometry(value, label, errors);
  checkJudgementFallbackRank(value, label, errors);
  checkJudgementLimits(value, label, errors);
  if (!partialInherited || value.effort !== undefined) {
    checkEffort(value.effort, `${label}.effort`, errors);
  }
  if (value.fast !== undefined) {
    const fast = value.fast;
    if (!isObject(fast)) {
      errors.push(`${label}.fast must be an object`);
    } else if (fast.kind === "service-tier") {
      checkKeys(fast, ["kind", "tier"], ["kind", "tier"], `${label}.fast`, errors);
      checkOneOf(fast.tier, FAST_SERVICE_TIERS, `${label}.fast.tier`, errors);
    } else if (fast.kind === "model-id") {
      checkKeys(fast, ["kind", "id"], ["kind", "id"], `${label}.fast`, errors);
      if (!isNonEmptyString(fast.id)) {
        errors.push(`${label}.fast.id must be a non-empty string`);
      }
    } else if (fast.kind === "speed") {
      checkKeys(fast, ["kind"], ["kind"], `${label}.fast`, errors);
      if (value.api !== "anthropic-messages") {
        errors.push(`${label}.fast kind "speed" needs api "anthropic-messages"`);
      }
    } else {
      errors.push(`${label}.fast.kind must be "service-tier", "model-id" or "speed"`);
    }
    const kind = isObject(fast) && typeof fast.kind === "string" ? fast.kind : undefined;
    const gate = kind === undefined ? undefined : FAST_KIND_MIN_RUNTIME[kind];
    if (
      gate !== undefined &&
      (typeof value.minRuntimeVersion !== "string" || !runtimeSatisfiesMinimum(value.minRuntimeVersion, gate))
    ) {
      errors.push(
        `${label}.fast kind ${JSON.stringify(kind)} needs minRuntimeVersion ${gate} or later: an older runtime drops a row whose fast kind it does not know`,
      );
    }
  }
  if (value.compat !== undefined) {
    if (!isObject(value.compat)) {
      errors.push(`${label}.compat must be an object`);
    } else {
      // supportsTools is projected from capabilities["tool-use"] and never authored.
      checkKeys(value.compat, COMPAT_FIELDS, [], `${label}.compat`, errors);
      for (const field of COMPAT_FLAGS) {
        if (value.compat[field] !== undefined) {
          checkBoolean(value.compat[field], `${label}.compat.${field}`, errors);
        }
      }
      if (
        value.compat.anthropicAdaptiveThinking === true &&
        value.api !== "anthropic-messages" &&
        value.api !== "bedrock-converse-stream"
      ) {
        errors.push(
          `${label}.compat.anthropicAdaptiveThinking needs api "anthropic-messages" or "bedrock-converse-stream"`,
        );
      }
      if (value.compat.bedrockReasoning !== undefined) {
        checkOneOf(
          value.compat.bedrockReasoning,
          BEDROCK_REASONING_MECHANISMS,
          `${label}.compat.bedrockReasoning`,
          errors,
        );
        if (value.api !== "bedrock-converse-stream") {
          errors.push(`${label}.compat.bedrockReasoning needs api "bedrock-converse-stream"`);
        }
        if (value.compat.anthropicAdaptiveThinking === true) {
          errors.push(`${label}.compat.bedrockReasoning and anthropicAdaptiveThinking cannot both be set`);
        }
      }
      if (value.compat.openAiPayloadNormalization !== undefined) {
        checkOneOf(
          value.compat.openAiPayloadNormalization,
          OPENAI_PAYLOAD_NORMALIZATIONS,
          `${label}.compat.openAiPayloadNormalization`,
          errors,
        );
      }
    }
  }
  if (value.params !== undefined && !isObject(value.params)) {
    errors.push(`${label}.params must be an object`);
  }
  for (const field of ["systemRoleMessages", "forcedToolChoice"] as const) {
    if (value[field] !== undefined) {
      checkBoolean(value[field], `${label}.${field}`, errors);
    }
  }
  checkRequestShape(value, label, errors);
  checkBedrockReasoningLevels(value, label, errors);
  if (value.releasedAt !== undefined) {
    if (!isCalendarDate(value.releasedAt)) {
      errors.push(`${label}.releasedAt must be an ISO date YYYY-MM-DD`);
    }
  }
  if (value.grades !== undefined) {
    checkGrades(value, label, errors);
  }
  if (value.family !== undefined && !(typeof value.family === "string" && FAMILY_ID.test(value.family))) {
    errors.push(`${label}.family must be a family id (lower case, digits, dots and hyphens)`);
  }
  for (const field of ["tagline", "description"] as const) {
    if (value[field] !== undefined && typeof value[field] !== "string") {
      errors.push(`${label}.${field} must be a string`);
    }
  }
  checkPageAndRetirement(value, label, errors);
  if (value.knowledgeCutoff !== undefined) {
    const cutoff = value.knowledgeCutoff;
    if (!isCalendarDate(cutoff) && !(typeof cutoff === "string" && YEAR_MONTH.test(cutoff))) {
      errors.push(`${label}.knowledgeCutoff must be a month YYYY-MM or a calendar date YYYY-MM-DD`);
    }
  }
}

const isGrade = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= GRADE_MAX;

/** A measured quantity: a finite number above 0. */
const isPositiveNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/** A row's cost as the schema checks it: every field a number of at least 0. */
function isCompleteCost(value: unknown): value is { input: number; output: number; cacheRead: number } {
  return (
    isObject(value) &&
    COST_FIELDS.every((field) => typeof value[field] === "number" && Number.isFinite(value[field]) && value[field] >= 0)
  );
}

/**
 * A row's speed facts beside its grades: tokens per second and seconds to the
 * first token (each above 0), the basis when it differs from the provider's,
 * and how the row behaves on a plan (`onPlan`, at least one grade).
 */
function checkSpeedFacts(grades: Record<string, unknown>, at: string, errors: string[]): void {
  for (const field of ["tokensPerSecond", "timeToFirstToken"] as const) {
    if (grades[field] !== undefined && !isPositiveNumber(grades[field])) {
      errors.push(`${at}.${field} must be a number above 0`);
    }
  }
  if (grades.speedBasis !== undefined) {
    checkOneOf(grades.speedBasis, SPEED_BASES, `${at}.speedBasis`, errors);
  }
  if (grades.onPlan !== undefined) {
    const onPlan = grades.onPlan;
    if (!isObject(onPlan) || Object.keys(onPlan).length === 0) {
      errors.push(`${at}.onPlan must name the power or speed a plan changes; leave it out otherwise`);
      return;
    }
    checkKeys(onPlan, ON_PLAN_FIELDS, [], `${at}.onPlan`, errors);
    for (const field of ON_PLAN_FIELDS) {
      if (onPlan[field] !== undefined && !isGrade(onPlan[field])) {
        errors.push(`${at}.onPlan.${field} must be a whole number from 0 to ${GRADE_MAX}`);
      }
    }
  }
}

/**
 * A row's `grades`: power and speed, each a whole number from 0 to 10, an
 * optional power with thinking off (only on a row that can turn it off, and
 * never above power), and, in the published form only, the cost grade
 * `costGrade` gives the row's `cost`. A cost grade on a row with no cost, or
 * one that disagrees with its cost, is refused, so a published file can never
 * carry a stale one. A provider file never authors it
 * (`checkSourceProviderFile`).
 */
function checkGrades(row: Record<string, unknown>, label: string, errors: string[]): void {
  const grades = row.grades;
  if (!isObject(grades)) {
    errors.push(`${label}.grades must be an object`);
    return;
  }
  checkKeys(grades, GRADE_FIELDS, REQUIRED_GRADE_FIELDS, `${label}.grades`, errors);
  for (const field of WHOLE_GRADE_FIELDS) {
    if (grades[field] !== undefined && !isGrade(grades[field])) {
      errors.push(`${label}.grades.${field} must be a whole number from 0 to ${GRADE_MAX}`);
    }
  }
  checkSpeedFacts(grades, `${label}.grades`, errors);
  if (grades.powerOff !== undefined) {
    const levels = isObject(row.effort) && Array.isArray(row.effort.levels) ? row.effort.levels : [];
    if (!levels.includes("off") || levels.length < 2) {
      errors.push(`${label}.grades.powerOff is power with thinking off, and the row cannot turn thinking off`);
    } else if (isGrade(grades.powerOff) && isGrade(grades.power) && grades.powerOff > grades.power) {
      errors.push(`${label}.grades.powerOff cannot be above power: thinking off is never the stronger setting`);
    }
  }
  if (grades.cost === undefined) {
    return;
  }
  if (!isCompleteCost(row.cost)) {
    errors.push(`${label}.grades.cost is computed from cost, and the row has none`);
  } else if (grades.cost !== costGrade(row.cost)) {
    errors.push(
      `${label}.grades.cost must be ${costGrade(row.cost)}, the grade its cost gives, not ${JSON.stringify(grades.cost)}`,
    );
  }
}

/**
 * The rules only a provider file AS AUTHORED must meet, beyond the schema that
 * both forms share: its rows never write `grades.cost`, which the published
 * form computes from the price; its `billing` agrees with its `account.plan`
 * (billingAgreesWithAccount); and, with `requireGrades` (the catalogue the
 * runtime ships):
 *   - every row that dispatches and can chat, current or disabled, carries its
 *     power and speed, so a pick by need can rank every model it may take. A
 *     specialist that never chats (a web-search model) needs none: no pick
 *     takes it;
 *   - every graded row names its `family`, so it has the model's own grades
 *     beside its provider grades;
 *   - a provider with such a row (a chat provider) says how it bills
 *     (`billing`, which its chat rows' relative cost reads) and where its
 *     speeds come from (`speedSource`). A provider with only kind models
 *     carries neither.
 * The publish gate, the lock and the build's check run it on the JSONC; a
 * published or cached file is never held to it, and neither is a test fixture,
 * whose rows carry grades only where a test needs them.
 */
export function checkSourceProviderFile(
  provider: string,
  raw: unknown,
  options: { requireGrades?: boolean } = {},
): string[] {
  if (!isObject(raw)) {
    return [];
  }
  const errors: string[] = [];
  let chatProvider = false;
  const signInProvider = isObject(raw.account) && raw.account.plan === "oauth";
  if (raw.signIn !== undefined && !signInProvider) {
    errors.push(`${provider}.signIn is only for a sign-in provider (account plan "oauth")`);
  }
  for (const field of ["models", "disabled"] as const) {
    const rows = raw[field];
    if (!Array.isArray(rows)) {
      continue;
    }
    rows.forEach((row, i) => {
      if (!isObject(row)) {
        return;
      }
      const label =
        typeof row.id === "string" ? `${provider}.${field}[${i}] (${row.id})` : `${provider}.${field}[${i}]`;
      if (isObject(row.grades) && row.grades.cost !== undefined) {
        errors.push(
          `${label}.grades.cost is computed from the row's cost when the catalogue is published; leave it out`,
        );
      }
      const chats = row.api !== undefined && !(isObject(row.capabilities) && row.capabilities.chat === "unsupported");
      chatProvider ||= chats;
      // A source rule, not a runtime one: a runtime may read a catalogue
      // published before thinkingOff existed, and reads such a row by the rule
      // the field replaced.
      const levels = isObject(row.effort) && Array.isArray(row.effort.levels) ? row.effort.levels : [];
      if (
        isObject(row.compat) &&
        row.compat.anthropicAdaptiveThinking === true &&
        (levels.includes("off") || levels.includes("minimal")) &&
        row.thinkingOff === undefined
      ) {
        errors.push(
          `${label} can switch thinking off but has no thinkingOff: say how, "disabled" or "between_tools" (docs/technical/subsystems/models.md)`,
        );
      }
      if (row.signInClientVersion !== undefined && !signInProvider) {
        errors.push(`${label}.signInClientVersion is only for a sign-in provider (account plan "oauth")`);
      }
      // A source rule, not a runtime one (REFUSED_PARAMS_ANY_API_MIN_RUNTIME): a runtime before that release refuses
      // `refusedParams` off the Anthropic and Bedrock rows, so the row carries the release's minRuntimeVersion. A row
      // on an api the format does not know is refused, or set aside, by its own rule.
      const gate = REFUSED_PARAMS_ANY_API_MIN_RUNTIME;
      if (
        row.refusedParams !== undefined &&
        (CURATED_MODEL_APIS as readonly unknown[]).includes(row.api) &&
        row.api !== "anthropic-messages" &&
        row.api !== "bedrock-converse-stream" &&
        (typeof row.minRuntimeVersion !== "string" || !runtimeSatisfiesMinimum(row.minRuntimeVersion, gate))
      ) {
        errors.push(
          `${label}.refusedParams on api ${JSON.stringify(row.api)} needs minRuntimeVersion ${gate} or later: a runtime before it refuses the field off the Anthropic and Bedrock rows`,
        );
      }
      if (!options.requireGrades) {
        return;
      }
      if (row.inheritsFrom !== undefined) {
        // Inherited rows borrow grades and family from their target maker row
        // during cross-file inheritance resolution; check them after resolving.
        return;
      }
      if (chats && row.grades === undefined) {
        errors.push(
          `${label} dispatches but carries no grades: add its power and speed (docs/technical/subsystems/models.md)`,
        );
      }
      if (row.grades !== undefined && row.family === undefined) {
        errors.push(
          `${label} carries grades but no family: name the model's family from index.jsonc (docs/technical/subsystems/models.md)`,
        );
      }
    });
  }
  if (options.requireGrades && chatProvider) {
    if (raw.billing === undefined) {
      errors.push(
        `${provider} serves chat models but has no billing: say how it bills, per token, by plan or both, as its account block does (docs/technical/subsystems/models.md)`,
      );
    }
    if (raw.speedSource === undefined) {
      errors.push(
        `${provider} serves chat models but has no speedSource: say where its rows' speeds come from (docs/technical/subsystems/models.md)`,
      );
    }
  }
  errors.push(...billingAgreesWithAccount(provider, raw));
  return errors;
}

/**
 * The billing a provider's `account` block implies, in `billing`'s words:
 * `plan: "always"` is plan only (both, with `planUnlessDeclined`); `plan:
 * "oauth"` or the `accountPlan` switch is both; neither is per token only.
 */
export function billingImpliedByAccount(account: unknown): { perToken: boolean; plan: boolean } {
  const plan = isObject(account) ? account.plan : undefined;
  if (plan === "always") {
    return { perToken: isObject(account) && account.planUnlessDeclined === true, plan: true };
  }
  if (plan === "oauth" || (isObject(account) && account.accountPlan === true)) {
    return { perToken: true, plan: true };
  }
  return { perToken: true, plan: false };
}

/**
 * A publish-gate rule, not a runtime one (a lenient read may drop an account
 * field, and that must never refuse a file): a declared `billing` says what the
 * `account` block implies (billingImpliedByAccount), so the two can never
 * disagree about whether a plan serves the provider.
 */
function billingAgreesWithAccount(provider: string, raw: Record<string, unknown>): string[] {
  const billing = raw.billing;
  if (!isObject(billing) || typeof billing.perToken !== "boolean" || typeof billing.plan !== "boolean") {
    return [];
  }
  const implied = billingImpliedByAccount(raw.account);
  if (billing.perToken === implied.perToken && billing.plan === implied.plan) {
    return [];
  }
  return [
    `${provider}.billing says perToken ${billing.perToken} and plan ${billing.plan}, but its account block means perToken ${implied.perToken} and plan ${implied.plan}`,
  ];
}

/** A kind row's `price`: known rates only, at least one, each a number of at least 0. */
function checkPrice(value: unknown, at: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${at} must be an object of rates`);
    return;
  }
  checkKeys(value, PRICE_FIELDS, [], at, errors);
  const rates = PRICE_FIELDS.filter((field) => value[field] !== undefined);
  if (rates.length === 0) {
    errors.push(`${at} names no rate; give at least one of ${PRICE_FIELDS.join(", ")}`);
  }
  for (const field of rates) {
    const rate = value[field];
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) {
      errors.push(`${at}.${field} must be a number of at least 0`);
    }
  }
}

/** A non-empty list of distinct trimmed strings (voice ids). */
function checkNameList(value: unknown, at: string, errors: string[]): void {
  if (!Array.isArray(value) || value.length === 0 || !value.every((entry) => isTrimmedString(entry))) {
    errors.push(`${at} must be a non-empty list of strings without surrounding space`);
  } else if (new Set(value).size !== value.length) {
    errors.push(`${at} repeats a value`);
  }
}

/** A list of members of a fixed set, each at most once; it may be empty. */
function checkMemberList(value: unknown, allowed: readonly string[], at: string, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push(`${at} must be an array`);
    return;
  }
  value.forEach((member, i) => checkOneOf(member, allowed, `${at}[${i}]`, errors));
  if (new Set(value).size !== value.length) {
    errors.push(`${at} repeats a member`);
  }
}

/**
 * A speech or realtime row's `voiceDetails`: keyed by the row's own voices,
 * each entry naming at least one fact, a gender from VOICE_GENDERS, and text
 * without surrounding space.
 */
function checkVoiceDetails(value: unknown, voices: unknown, label: string, errors: string[]): void {
  const at = `${label}.voiceDetails`;
  if (!isObject(value)) {
    errors.push(`${at} must be an object keyed by voice id`);
    return;
  }
  const known = Array.isArray(voices) ? voices : [];
  for (const [voice, detail] of Object.entries(value)) {
    const where = `${at}.${voice}`;
    if (!known.includes(voice)) {
      errors.push(`${where} names a voice that is not in ${label}.voices`);
    }
    if (!isObject(detail)) {
      errors.push(`${where} must be an object`);
      continue;
    }
    checkKeys(detail, VOICE_DETAIL_FIELDS, [], where, errors);
    if (Object.keys(detail).length === 0) {
      errors.push(`${where} states nothing; leave the voice out instead`);
    }
    if (detail.gender !== undefined) {
      checkOneOf(detail.gender, VOICE_GENDERS, `${where}.gender`, errors);
    }
    for (const field of ["accent", "description"] as const) {
      if (detail[field] !== undefined && !isTrimmedString(detail[field])) {
        errors.push(`${where}.${field} must be a non-empty string without surrounding space`);
      }
    }
    if (detail.useCases !== undefined) {
      checkNameList(detail.useCases, `${where}.useCases`, errors);
    }
  }
}

/** One row of a kind block, against that kind's schema. */
function checkKindRow(kind: ModelKind, value: unknown, at: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${at} is not an object`);
    return;
  }
  const label = typeof value.id === "string" ? `${at} (${value.id})` : at;
  checkKeys(value, KIND_ROW_FIELDS[kind], KIND_ROW_REQUIRED[kind], label, errors);
  if (!isTrimmedString(value.id)) {
    errors.push(`${label}.id must be a non-empty string without surrounding space`);
  }
  if (!isNonEmptyString(value.name)) {
    errors.push(`${label}.name must be a non-empty string`);
  }
  checkOtherIds(value, label, errors);
  const purposes = checkPurposeList(value, KIND_PURPOSES[kind], label, errors);
  if (value.minRuntimeVersion !== undefined) {
    if (typeof value.minRuntimeVersion !== "string" || !RELEASE_VERSION.test(value.minRuntimeVersion)) {
      errors.push(`${label}.minRuntimeVersion must be a release version like 0.3.220`);
    }
  }
  if (value.price !== undefined) {
    checkPrice(value.price, `${label}.price`, errors);
  }
  if (value.releasedAt !== undefined) {
    if (!isCalendarDate(value.releasedAt)) {
      errors.push(`${label}.releasedAt must be an ISO date YYYY-MM-DD`);
    }
  }
  for (const field of ["tagline", "description"] as const) {
    if (value[field] !== undefined && typeof value[field] !== "string") {
      errors.push(`${label}.${field} must be a string`);
    }
  }
  checkPageAndRetirement(value, label, errors);
  switch (kind) {
    case "speech":
      if (value.voices !== undefined) {
        checkNameList(value.voices, `${label}.voices`, errors);
      }
      if (value.instructions !== undefined) {
        checkBoolean(value.instructions, `${label}.instructions`, errors);
      }
      if (value.voiceDetails !== undefined) {
        checkVoiceDetails(value.voiceDetails, value.voices, label, errors);
      }
      if (value.sockets !== undefined) {
        checkMemberList(value.sockets, SPEECH_SOCKETS, `${label}.sockets`, errors);
      }
      if (value.voiceSettings !== undefined) {
        checkMemberList(value.voiceSettings, SPEECH_VOICE_SETTINGS, `${label}.voiceSettings`, errors);
      }
      break;
    case "transcription":
      checkBoolean(value.realtime, `${label}.realtime`, errors);
      if (purposes?.includes("realtime-transcription") && value.realtime !== true) {
        errors.push(`${label} is a default for realtime-transcription but does not stream (realtime is not true)`);
      }
      break;
    case "realtime":
      checkNameList(value.voices, `${label}.voices`, errors);
      if (value.voiceDetails !== undefined) {
        checkVoiceDetails(value.voiceDetails, value.voices, label, errors);
      }
      break;
    case "embedding": {
      const input = value.input;
      if (!Array.isArray(input) || input.length === 0) {
        errors.push(`${label}.input must be a non-empty array`);
      } else {
        input.forEach((entry, i) => checkOneOf(entry, EMBEDDING_INPUT_KINDS, `${label}.input[${i}]`, errors));
        if (new Set(input).size !== input.length) {
          errors.push(`${label}.input repeats a kind`);
        }
      }
      for (const field of ["dimensions", "maxInputTokens"] as const) {
        if (!isPositiveInteger(value[field])) {
          errors.push(`${label}.${field} must be a positive whole number`);
        }
      }
      if (value.dimensionOptions !== undefined) {
        const options = value.dimensionOptions;
        if (!Array.isArray(options) || options.length === 0 || !options.every((entry) => isPositiveInteger(entry))) {
          errors.push(`${label}.dimensionOptions must be a non-empty list of positive whole numbers`);
        } else if (new Set(options).size !== options.length) {
          errors.push(`${label}.dimensionOptions repeats a value`);
        } else if (!options.some((option) => option === value.dimensions)) {
          errors.push(
            `${label}.dimensionOptions must include its default dimensions ${JSON.stringify(value.dimensions)}`,
          );
        }
      }
      if (value.taskTypes !== undefined) {
        checkBoolean(value.taskTypes, `${label}.taskTypes`, errors);
      }
      break;
    }
  }
}

/** A provider's `billing`: per token, by plan, or both (at least one), and what happens past a plan. */
function checkBilling(value: unknown, at: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${at} must be an object of perToken, plan and overage`);
    return;
  }
  checkKeys(value, BILLING_FIELDS, ["perToken", "plan"], at, errors);
  checkBoolean(value.perToken, `${at}.perToken`, errors);
  checkBoolean(value.plan, `${at}.plan`, errors);
  if (value.perToken === false && value.plan === false) {
    errors.push(`${at} bills neither per token nor by plan`);
  }
  if (value.overage !== undefined) {
    checkOneOf(value.overage, BILLING_OVERAGES, `${at}.overage`, errors);
    if (value.plan !== true) {
      errors.push(`${at}.overage says what happens past a plan, and the provider sells none`);
    }
  }
}

/** A provider's `speedSource`: its basis, and the page behind a measurement or a claim, with when it was read. */
/** A provider's `signIn`: its client version, a release version and nothing else. */
function checkSignIn(value: unknown, at: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${at} must be an object`);
    return;
  }
  checkKeys(value, SIGN_IN_FIELDS, SIGN_IN_FIELDS, at, errors);
  if (typeof value.clientVersion !== "string" || !SIGN_IN_CLIENT_VERSION.test(value.clientVersion)) {
    errors.push(`${at}.clientVersion must be a release version such as 2.1.0`);
  }
}

function checkSpeedSource(value: unknown, at: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${at} must be an object of basis, url, readAt and note`);
    return;
  }
  checkKeys(value, SPEED_SOURCE_FIELDS, ["basis"], at, errors);
  checkOneOf(value.basis, SPEED_BASES, `${at}.basis`, errors);
  if (value.url !== undefined) {
    checkLink(value.url, `${at}.url`, errors);
    if (!isCalendarDate(value.readAt)) {
      errors.push(`${at}.readAt must be the calendar date YYYY-MM-DD its page was read`);
    }
  } else if (value.basis === "measured" || value.basis === "claim") {
    errors.push(`${at}.url must name the page a ${String(value.basis)} speed comes from`);
  } else if (value.readAt !== undefined) {
    errors.push(`${at}.readAt dates its url, and there is none`);
  }
  if (value.note !== undefined && !isNonEmptyString(value.note)) {
    errors.push(`${at}.note must be non-empty plain text`);
  }
}

function checkAccount(value: unknown, at: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${at} must be an object`);
    return;
  }
  checkKeys(value, ACCOUNT_FIELDS, [], at, errors);
  if (Object.keys(value).length === 0) {
    errors.push(`${at} is empty; leave it out instead`);
  }
  for (const field of ["termsNote", "billingNote", "agentUseNote", "arcUseWarning"] as const) {
    if (value[field] !== undefined && !isNonEmptyString(value[field])) {
      errors.push(`${at}.${field} must be non-empty plain text`);
    }
  }
  if (value.accountPlan !== undefined) {
    checkBoolean(value.accountPlan, `${at}.accountPlan`, errors);
  }
  if (value.plan !== undefined) {
    checkOneOf(value.plan, PROVIDER_PLANS, `${at}.plan`, errors);
    if (value.plan === "always" && value.accountPlan === true) {
      errors.push(`${at}.accountPlan asks a question plan "always" already answers; leave it out`);
    }
  }
  if (value.planUnlessDeclined !== undefined) {
    if (value.planUnlessDeclined !== true) {
      errors.push(`${at}.planUnlessDeclined must be true (leave it out otherwise)`);
    } else if (value.plan !== "always") {
      errors.push(`${at}.planUnlessDeclined needs plan "always", the answer it lets an account decline`);
    }
  }
  if (value.planWords !== undefined) {
    checkPlanWords(value.planWords, `${at}.planWords`, errors);
    if (value.accountPlan !== true && value.planUnlessDeclined !== true) {
      errors.push(`${at}.planWords word a question this provider's accounts are not asked`);
    }
  }
  if (value.unattended !== undefined && value.unattended !== false) {
    errors.push(`${at}.unattended must be false (leave it out when unattended use is allowed)`);
  }
  if (value.agentUseDefault !== undefined) {
    checkOneOf(value.agentUseDefault, CATALOGUE_AGENT_USE_DEFAULTS, `${at}.agentUseDefault`, errors);
  }
  if (value.agentUseNoteLinks !== undefined) {
    checkAgentUseNoteLinks(value.agentUseNoteLinks, `${at}.agentUseNoteLinks`, errors);
    if (value.agentUseNote === undefined) {
      errors.push(`${at}.agentUseNoteLinks follow agentUseNote, and there is none`);
    }
  }
  for (const field of ["arcUseDefault", "othersUseDefault"] as const) {
    if (value[field] !== undefined) {
      checkOneOf(value[field], CATALOGUE_AGENT_USE_DEFAULTS, `${at}.${field}`, errors);
    }
  }
  if (value.arcUseWarningLinks !== undefined) {
    checkAgentUseNoteLinks(value.arcUseWarningLinks, `${at}.arcUseWarningLinks`, errors);
    if (value.arcUseWarning === undefined) {
      errors.push(`${at}.arcUseWarningLinks follow arcUseWarning, and there is none`);
    }
  }
  if (value.arcUseWarningAppliesTo !== undefined) {
    checkOneOf(
      value.arcUseWarningAppliesTo,
      CATALOGUE_ARC_USE_WARNING_APPLIES_TO,
      `${at}.arcUseWarningAppliesTo`,
      errors,
    );
    if (value.arcUseWarning === undefined) {
      errors.push(`${at}.arcUseWarningAppliesTo qualifies arcUseWarning, and there is none`);
    }
  }
  if (value.noAccountRotation !== undefined && value.noAccountRotation !== true) {
    errors.push(`${at}.noAccountRotation must be true (leave it out otherwise)`);
  }
  if (value.termsCheckedAt !== undefined && !isCatalogueMonth(value.termsCheckedAt)) {
    errors.push(`${at}.termsCheckedAt must be a month, YYYY-MM`);
  }
  if (value.training !== undefined) {
    checkTraining(value.training, `${at}.training`, errors);
  }
}

function checkPlanWords(value: unknown, at: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${at} must be an object of ${PLAN_WORDS_FIELDS.join(", ")}`);
    return;
  }
  checkKeys(value, PLAN_WORDS_FIELDS, PLAN_WORDS_FIELDS, at, errors);
  for (const field of PLAN_WORDS_FIELDS) {
    const text = value[field];
    if (text !== undefined && (!isNonEmptyString(text) || text.length > PLAN_WORDS_MAX || /[\r\n]/u.test(text))) {
      errors.push(`${at}.${field} must be one line of plain text, ${PLAN_WORDS_MAX} characters at most`);
    }
  }
}

/** A `YYYY-MM` month. */
function isCatalogueMonth(value: unknown): boolean {
  const match = typeof value === "string" ? /^(\d{4})-(\d{2})$/.exec(value) : null;
  return Boolean(match && Number(match[2]) >= 1 && Number(match[2]) <= 12);
}

function checkTraining(value: unknown, at: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${at} must be an object of subscription and apiKey`);
    return;
  }
  checkKeys(value, TRAINING_FIELDS, [], at, errors);
  if (Object.keys(value).length === 0) {
    errors.push(`${at} is empty; leave it out instead`);
  }
  for (const kind of TRAINING_FIELDS) {
    const entry = value[kind];
    if (entry === undefined) {
      continue;
    }
    const where = `${at}.${kind}`;
    if (!isObject(entry)) {
      errors.push(`${where} must be an object`);
      continue;
    }
    checkKeys(entry, TRAINING_ENTRY_FIELDS, ["trains"], where, errors);
    if (entry.trains !== undefined) {
      checkOneOf(entry.trains, CATALOGUE_TRAINING_ANSWERS, `${where}.trains`, errors);
    }
    if (entry.setting !== undefined && !isNonEmptyString(entry.setting)) {
      errors.push(`${where}.setting must be non-empty plain text`);
    }
    if (entry.steps !== undefined) {
      if (
        !Array.isArray(entry.steps) ||
        entry.steps.length === 0 ||
        entry.steps.length > TRAINING_STEPS_MAX ||
        !entry.steps.every(isNonEmptyString)
      ) {
        errors.push(`${where}.steps must be a list of 1 to ${TRAINING_STEPS_MAX} lines of plain text`);
      }
    }
    if (entry.link !== undefined) {
      checkLink(entry.link, `${where}.link`, errors);
    }
  }
}

function checkAgentUseNoteLinks(value: unknown, at: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${at} must be an object of label and urls`);
    return;
  }
  checkKeys(value, AGENT_USE_NOTE_LINKS_FIELDS, AGENT_USE_NOTE_LINKS_FIELDS, at, errors);
  if (value.label !== undefined && !isNonEmptyString(value.label)) {
    errors.push(`${at}.label must be non-empty plain text`);
  }
  if (value.urls === undefined) {
    return;
  }
  if (!Array.isArray(value.urls) || value.urls.length === 0 || value.urls.length > AGENT_USE_NOTE_LINKS_MAX) {
    errors.push(`${at}.urls must be a list of 1 to ${AGENT_USE_NOTE_LINKS_MAX} links`);
    return;
  }
  value.urls.forEach((url, index) => checkLink(url, `${at}.urls[${index}]`, errors));
}

function checkLinks(value: unknown, at: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${at} must be an object`);
    return;
  }
  checkKeys(value, LINK_FIELDS, [], at, errors);
  if (Object.keys(value).length === 0) {
    errors.push(`${at} is empty; leave it out instead`);
  }
  for (const field of PROVIDER_PAGE_LINKS) {
    if (value[field] !== undefined) {
      checkLink(value[field], `${at}.${field}`, errors);
    }
  }
  // The subscription pair is the second of two: the plain link is the key account's.
  for (const [subscription, plain] of [
    ["subscriptionTerms", "terms"],
    ["subscriptionDataUse", "dataUse"],
  ] as const) {
    if (value[subscription] !== undefined && value[plain] === undefined) {
      errors.push(`${at}.${subscription} needs ${plain} beside it (the API key account's)`);
    }
  }
  const endpoint = value.modelsEndpoint;
  if (endpoint !== undefined) {
    if (!isObject(endpoint)) {
      errors.push(`${at}.modelsEndpoint must be an object of url and auth`);
      return;
    }
    checkKeys(endpoint, MODELS_ENDPOINT_FIELDS, MODELS_ENDPOINT_FIELDS, `${at}.modelsEndpoint`, errors);
    if (endpoint.url !== undefined) {
      checkLink(endpoint.url, `${at}.modelsEndpoint.url`, errors);
    }
    if (endpoint.auth !== undefined) {
      checkOneOf(endpoint.auth, MODELS_ENDPOINT_AUTHS, `${at}.modelsEndpoint.auth`, errors);
    }
  }
}

/** Compiles a removed entry into the pattern tested against a `<provider>/<id>` ref or a bare id. */
export function compileRemovedPattern(provider: string, entry: RemovedEntry): RegExp {
  const flags = entry.flags ?? "";
  return entry.anyProvider
    ? new RegExp(`(?:^|\\/)(?:${entry.idPattern})$`, flags)
    : new RegExp(`^${provider}\\/(?:${entry.idPattern})$`, flags);
}

function checkRemoved(value: unknown, provider: string, at: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${at} is not an object`);
    return;
  }
  checkKeys(value, REMOVED_FIELDS, ["idPattern"], at, errors);
  if (!isNonEmptyString(value.idPattern)) {
    errors.push(`${at}.idPattern must be a non-empty string`);
    return;
  }
  if (value.flags !== undefined && (typeof value.flags !== "string" || !/^[imsu]*$/.test(value.flags))) {
    // g and y make RegExp.test stateful across calls, which would alternate answers.
    errors.push(`${at}.flags may only hold i, m, s and u`);
    return;
  }
  if (value.anyProvider !== undefined) {
    checkBoolean(value.anyProvider, `${at}.anyProvider`, errors);
  }
  try {
    compileRemovedPattern(provider, value as unknown as RemovedEntry);
  } catch (err) {
    errors.push(`${at}.idPattern does not compile: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The rows the id, successor and naming rules read: the chat half of a provider file, or one kind block. */
interface RuleRows {
  models: readonly RuleRow[];
  disabled: readonly RuleRow[];
  superseded: Readonly<Record<string, string>>;
  removed: readonly RemovedEntry[];
}
interface RuleRow {
  id: string;
  otherIds?: string[];
  alias?: string;
  defaultFor?: readonly string[];
  harnessNames?: Partial<Record<HarnessNameKey, string>>;
  minRuntimeVersion?: string;
}

/** Each id once across the current and the disabled rows. `at` names the rows in messages. */
function checkDuplicateIds(at: string, rows: RuleRows, errors: string[]): void {
  const seen = new Set<string>();
  for (const row of [...rows.models, ...rows.disabled]) {
    if (seen.has(row.id)) {
      errors.push(`${at}/${row.id} appears twice`);
    }
    seen.add(row.id);
  }
}

/** A superseded key is no current row, and its successor is a current row older runtimes keep, one step away. */
function checkSuccessorRules(at: string, rows: RuleRows, errors: string[]): void {
  const current = new Set(rows.models.map((row) => row.id));
  const gated = new Set(rows.models.filter((row) => row.minRuntimeVersion !== undefined).map((row) => row.id));
  for (const [id, successor] of Object.entries(rows.superseded)) {
    if (current.has(id)) {
      errors.push(`superseded ${at}/${id} is still a current row`);
    }
    if (!current.has(successor)) {
      errors.push(`superseded ${at}/${id} -> ${JSON.stringify(successor)} is not a current ${at} row`);
    } else if (gated.has(successor)) {
      errors.push(
        `superseded ${at}/${id} -> ${successor} carries minRuntimeVersion, so an older runtime would lose it`,
      );
    }
    if (rows.superseded[successor] !== undefined) {
      errors.push(`superseded ${at}/${id} -> ${successor} takes two steps; point it at the final row`);
    }
  }
}

/**
 * The rules across one provider's rows; `file` has already passed the schema.
 * `droppedRecommended`: a lenient read dropped the recommended row, so the
 * provider may have none (every reader then takes its first row).
 * `droppedJudgementApi`: a lenient read set aside a wire this runtime does not
 * speak, so the provider's decision rows stay listed and the judge has no
 * adapter for them.
 */
function checkProviderRules(
  file: ProviderFile,
  errors: string[],
  relaxed: { droppedRecommended: boolean; droppedJudgementApi: boolean },
): void {
  const at = file.provider;
  checkDuplicateIds(at, file, errors);
  const decisionRows = file.models.filter(
    (row) => row.capabilities?.judgement === "native" || row.capabilities?.judgement === "limited",
  );
  // Refused on a lenient read too, as a chat provider with no default is: every catalogue this runtime reads is at
  // least as new as its own, and every one since the field came names it, so a file without it is malformed, and the
  // catalogue in hand (whose judge works) stays rather than one whose decision rows no adapter could call.
  if (decisionRows.length > 0 && file.judgementApi === undefined && !relaxed.droppedJudgementApi) {
    errors.push(
      `${at} has decision rows (${decisionRows[0].id}) but no judgementApi: name the wire they speak (${JUDGEMENT_APIS.join(", ")})`,
    );
  }
  const chatRows = file.models.filter((row) => row.capabilities?.chat !== "unsupported");
  const recommended = file.models.filter((row) => row.recommended === true);
  // A provider that serves chat has exactly one default; a specialist-only
  // provider (image, judgement) may have none.
  if (chatRows.length > 0 && recommended.length !== 1 && !(relaxed.droppedRecommended && recommended.length === 0)) {
    errors.push(`${at} must have exactly one recommended row, has ${recommended.length}`);
  }
  if (chatRows.length === 0 && recommended.length > 1) {
    errors.push(`${at} has ${recommended.length} recommended rows`);
  }
  for (const row of chatRows) {
    if (row.contextWindow === undefined && row.inheritsFrom === undefined) {
      errors.push(`${at}/${row.id} is a chat model with no contextWindow`);
    }
  }
  for (const row of recommended) {
    if (row.minRuntimeVersion !== undefined) {
      // A provider whose EVERY chat row is gated at or above the recommended
      // row's minRuntimeVersion (such as a brand-new `inheritsFrom`-only file
      // like `player-one-provider.jsonc`) drops cleanly to zero chat rows on
      // older runtimes instead of leaving chat rows without a recommended row.
      const allChatRowsGatedAtOrAbove =
        chatRows.length > 0 &&
        chatRows.every(
          (candidate) =>
            candidate.minRuntimeVersion !== undefined &&
            runtimeSatisfiesMinimum(candidate.minRuntimeVersion, row.minRuntimeVersion!),
        );
      if (!allChatRowsGatedAtOrAbove) {
        errors.push(
          `${at}/${row.id} is recommended, so it cannot carry minRuntimeVersion (an older runtime would drop it)`,
        );
      }
    }
  }
  checkSuccessorRules(at, file, errors);
  checkNamingRules(at, file.provider, file, DEFAULT_PURPOSES, errors);
  for (const kind of MODEL_KINDS) {
    const block = file[kind];
    if (block !== undefined) {
      checkKindBlockRules(file.provider, kind, block, errors);
    }
  }
}

/** The rules across one kind block's rows, scoped to the block: its own ids, successors, names and defaults. */
function checkKindBlockRules(provider: string, kind: ModelKind, block: KindBlock, errors: string[]): void {
  const at = `${provider}.${kind}`;
  checkDuplicateIds(at, block, errors);
  checkSuccessorRules(at, block, errors);
  checkNamingRules(at, provider, block, KIND_PURPOSES[kind], errors);
}

/**
 * Every name a provider answers to (row ids, other ids, superseded keys) is
 * one name, compared case-insensitively, because every lookup is. The one
 * overlap allowed is a superseded key naming a disabled row. Roles
 * (`alias`, `defaultFor`) belong to serving rows only, and each harness name
 * picks out one row. `at` names the rows in messages (the provider, or its
 * kind block); `provider` is what a removed entry matches against.
 */
function checkNamingRules(
  at: string,
  provider: string,
  file: RuleRows,
  purposes: readonly string[],
  errors: string[],
): void {
  const current = new Set(file.models.map((row) => row.id));
  const names = new Map<string, string>();
  const claim = (name: string, owner: string): void => {
    const key = name.toLowerCase();
    const holder = names.get(key);
    if (holder === undefined) {
      names.set(key, owner);
    } else if (holder !== owner) {
      errors.push(`${at}: ${JSON.stringify(name)} (${owner}) is already ${holder}`);
    }
  };
  const rows = [...file.models, ...file.disabled];
  const seen = new Set<string>();
  for (const row of rows) {
    // An exact duplicate id is reported as appearing twice.
    if (!seen.has(row.id)) {
      seen.add(row.id);
      claim(row.id, `the id of ${at}/${row.id}`);
    }
  }
  for (const row of rows) {
    const own = new Set<string>();
    for (const otherId of row.otherIds ?? []) {
      if (own.has(otherId.toLowerCase())) {
        errors.push(`${at}/${row.id} lists the other id ${JSON.stringify(otherId)} twice`);
        continue;
      }
      own.add(otherId.toLowerCase());
      claim(otherId, `an other id of ${at}/${row.id}`);
      const ref = `${provider}/${otherId}`;
      if (file.removed.some((entry) => compileRemovedPattern(provider, entry).test(ref))) {
        errors.push(`${at}/${row.id}: the other id ${JSON.stringify(otherId)} is matched by a removed entry`);
      }
    }
  }
  // A disabled row may also be superseded: it is paused, and pins on it move to
  // the successor meanwhile. Its id and other ids can be keys.
  const paused = new Set(
    file.disabled.flatMap((row) => [row.id, ...(row.otherIds ?? [])].map((name) => name.toLowerCase())),
  );
  for (const id of Object.keys(file.superseded)) {
    // A key that is a current row is reported as still current.
    if (!current.has(id) && !paused.has(id.toLowerCase())) {
      claim(id, `a superseded key of ${at}`);
    }
  }
  for (const row of file.disabled) {
    for (const field of ["alias", "defaultFor"] as const) {
      if (row[field] !== undefined) {
        errors.push(`${at}/${row.id} is disabled, so it cannot carry ${field}; move it to a current row`);
      }
    }
  }
  for (const purpose of purposes) {
    const defaults = file.models.filter((row) => row.defaultFor?.includes(purpose));
    if (defaults.length > 1) {
      errors.push(`${at} has ${defaults.length} defaults for ${purpose}: ${defaults.map((row) => row.id).join(", ")}`);
    }
  }
  for (const harness of HARNESS_NAME_KEYS) {
    const owners = new Map<string, string>();
    for (const row of rows) {
      const name = row.harnessNames?.[harness];
      if (name === undefined) {
        continue;
      }
      const owner = owners.get(name.toLowerCase());
      if (owner !== undefined) {
        errors.push(`${at}: the ${harness} harness name ${JSON.stringify(name)} is on both ${owner} and ${row.id}`);
      } else {
        owners.set(name.toLowerCase(), row.id);
      }
    }
  }
}

/**
 * The account fields every runtime with the lenient read (70a49aa9e) knows.
 * Fields added since are dropped by such a runtime, and before C6c it refused
 * the account block that dropping left empty, so it kept its last good
 * catalogue.
 */
export const LENIENT_READ_ACCOUNT_FIELDS = ["termsNote", "billingNote", "accountPlan"] as const;

/**
 * A publish-gate rule (check.mjs), not a runtime one: every account block keeps
 * at least one field the oldest lenient runtime knows, so that runtime drops the
 * newer fields and is left with a valid block. A runtime from C6c on removes an
 * emptied block itself; this keeps the catalogue safe for the ones before it.
 */
export function checkAccountReadableByLenientRuntimes(file: Pick<ProviderFile, "provider" | "account">): string[] {
  const { account } = file;
  if (account === undefined || LENIENT_READ_ACCOUNT_FIELDS.some((field) => account[field] !== undefined)) {
    return [];
  }
  return [
    `${file.provider}.account carries none of ${LENIENT_READ_ACCOUNT_FIELDS.join(", ")}; an older runtime would drop the rest and refuse the empty block, so add one (a billingNote, say)`,
  ];
}

/** What the rules across providers read from each validated provider file. */
export type CatalogueRulesInput = ReadonlyArray<Pick<ProviderFile, "provider" | "models" | "disabled" | "superseded">>;

/**
 * The rules ACROSS provider files, for a whole catalogue whose files each
 * passed readProviderFile: an alias is typed with no provider, so it is unique
 * across the catalogue and never equal to any provider's row id, other id or
 * superseded key. The runtime runs this where it builds a snapshot and the
 * publish gate runs it too, so both refuse the same catalogue.
 */
export function checkCatalogueRules(files: CatalogueRulesInput): string[] {
  const errors = checkCatalogueRulesOnce(files);
  if (files.some((file) => file.models.some((row) => row.defaultFrom !== undefined))) {
    const applied = files.map((file) => ({ ...file, models: applyDefaultFrom(file.models, () => true) }));
    for (const error of checkCatalogueRulesOnce(applied)) {
      if (!errors.includes(error)) {
        errors.push(`with every defaultFrom applied: ${error}`);
      }
    }
  }
  return errors;
}

function checkCatalogueRulesOnce(files: CatalogueRulesInput): string[] {
  const errors: string[] = [];
  const ids = new Map<string, string>();
  for (const file of files) {
    for (const row of [...file.models, ...file.disabled]) {
      for (const name of [row.id, ...(row.otherIds ?? [])]) {
        ids.set(name.toLowerCase(), `${file.provider}/${row.id}`);
      }
    }
    for (const id of Object.keys(file.superseded)) {
      ids.set(id.toLowerCase(), `${file.provider}'s superseded ${id}`);
    }
  }
  const aliases = new Map<string, string>();
  for (const file of files) {
    for (const row of file.models) {
      if (row.alias === undefined) {
        continue;
      }
      const where = `${file.provider}/${row.id}`;
      const holder = aliases.get(row.alias);
      if (holder !== undefined) {
        errors.push(`the alias ${JSON.stringify(row.alias)} is on both ${holder} and ${where}`);
      } else {
        aliases.set(row.alias, where);
      }
      const id = ids.get(row.alias.toLowerCase());
      if (id !== undefined) {
        errors.push(`the alias ${JSON.stringify(row.alias)} of ${where} is also a model id (${id})`);
      }
    }
  }
  return errors;
}

const INHERITABLE_ROW_FIELDS = [
  "family",
  "manualOnly",
  "api",
  "reasoning",
  "input",
  "contextWindow",
  "maxTokens",
  "cost",
  "tokenizerFamily",
  "capabilities",
  "effort",
  "fast",
  "compat",
  "params",
  "systemRoleMessages",
  "forcedToolChoice",
  "thinkingOff",
  "refusedParams",
  "refusedToolTypes",
  "thinkingBinding",
  "releasedAt",
  "knowledgeCutoff",
  "docs",
  "imageGeometry",
  "judgementLimits",
] as const;

function cloneInheritedValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneInheritedValue(item)) as unknown as T;
  }
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = cloneInheritedValue(entry);
    }
    return out as T;
  }
  return value;
}

function mergeInheritedRow(
  target: CatalogueRow,
  child: CatalogueRow,
  options: { inheritJudgement: boolean },
): CatalogueRow {
  const merged: Record<string, unknown> = {};
  for (const field of INHERITABLE_ROW_FIELDS) {
    if (!options.inheritJudgement && field === "judgementLimits") {
      continue;
    }
    const inherited = (target as unknown as Record<string, unknown>)[field];
    if (inherited !== undefined) {
      merged[field] = cloneInheritedValue(inherited);
    }
  }
  if (!options.inheritJudgement && child.capabilities === undefined && isObject(merged.capabilities)) {
    // A chat router without its own `judgementApi` cannot serve decision calls
    // just because a maker row (such as `openai/gpt-6-luna`) also judges.
    delete merged.capabilities.judgement;
  }
  if (child.grades === undefined && target.grades !== undefined) {
    const clonedGrades = cloneInheritedValue(target.grades) as unknown as Record<string, unknown>;
    clonedGrades.speedBasis = "borrowed";
    merged.grades = clonedGrades;
  }
  for (const [key, value] of Object.entries(child)) {
    if (value !== undefined) {
      merged[key] = cloneInheritedValue(value);
    }
  }
  if (isObject(merged.grades) && isCompleteCost(merged.cost)) {
    merged.grades = { ...merged.grades, cost: costGrade(merged.cost) };
  }
  return merged as unknown as CatalogueRow;
}

/**
 * Resolves cross-provider `inheritsFrom` pointers (`<provider>/<modelId>`) across
 * validated provider files. Rejects dangling targets, self-references, and chained
 * inheritance (target rows that themselves use `inheritsFrom`), then strictly
 * re-validates every resolved row with `checkRow`.
 */
export function resolveCatalogueInheritance(files: readonly ProviderFile[]): FormatResult<ProviderFile[]> {
  const currentByRef = new Map<string, { provider: string; row: CatalogueRow }>();
  for (const file of files) {
    for (const row of [...file.models, ...file.disabled]) {
      currentByRef.set(`${file.provider}/${row.id}`, { provider: file.provider, row });
    }
  }

  const errors: string[] = [];
  const resolveList = (
    provider: string,
    field: "models" | "disabled",
    rows: readonly CatalogueRow[],
    inheritJudgement: boolean,
  ): CatalogueRow[] =>
    rows.map((row, index) => {
      if (row.inheritsFrom === undefined) {
        return row;
      }
      const at = `${provider}.${field}[${index}] (${row.id})`;
      const ownRef = `${provider}/${row.id}`;
      if (row.inheritsFrom === ownRef) {
        errors.push(`${at}.inheritsFrom cannot reference itself (${ownRef})`);
        return row;
      }
      const target = currentByRef.get(row.inheritsFrom);
      if (!target) {
        errors.push(
          `${at}.inheritsFrom targets ${JSON.stringify(row.inheritsFrom)}, which is not a current row in the catalogue`,
        );
        return row;
      }
      if (target.row.inheritsFrom !== undefined) {
        errors.push(
          `${at}.inheritsFrom targets ${JSON.stringify(row.inheritsFrom)}, which also uses inheritsFrom (chained inheritance is not allowed)`,
        );
        return row;
      }
      if (target.row.minRuntimeVersion !== undefined) {
        if (
          row.minRuntimeVersion === undefined ||
          !runtimeSatisfiesMinimum(row.minRuntimeVersion, target.row.minRuntimeVersion)
        ) {
          errors.push(
            `${at}.minRuntimeVersion (${row.minRuntimeVersion ?? "none"}) must be at or above target ${JSON.stringify(row.inheritsFrom)} minRuntimeVersion (${target.row.minRuntimeVersion})`,
          );
          return row;
        }
      }
      const resolved = mergeInheritedRow(target.row, row, { inheritJudgement });
      checkRow(resolved, at, errors, { allowPartialInherited: false });
      if (resolved.capabilities?.chat !== "unsupported" && resolved.contextWindow === undefined) {
        errors.push(`${at} is a chat model with no contextWindow after resolving inheritsFrom`);
      }
      return resolved;
    });

  const resolvedFiles = files.map((file) => {
    const inheritJudgement = file.judgementApi !== undefined;
    return {
      ...file,
      models: resolveList(file.provider, "models", file.models, inheritJudgement),
      disabled: resolveList(file.provider, "disabled", file.disabled, inheritJudgement),
    };
  });

  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: resolvedFiles };
}

/**
 * Reads one provider file. Rows whose `minRuntimeVersion` is above
 * runtime keeps every row it understands. Omit `runtimeVersion` to validate
 * every row (the publish gate does). With `lenient`, what this runtime does not
 * know is set aside first (relaxProviderFile) and named in `ignored`.
 */
export function readProviderFile(
  input: unknown,
  options: {
    provider: string;
    runtimeVersion?: string;
    lenient?: boolean;
    /**
     * The build's catalogue capabilities: `defaultFrom` blocks are applied for
     * those it names and then removed. Left out (the publish gate), the blocks
     * stay, and the file must hold its rules both without them and with every
     * one applied.
     */
    capabilities?: ReadonlySet<string>;
  },
): LenientResult<ProviderFile> {
  const errors: string[] = [];
  const { provider } = options;
  if (!isObject(input)) {
    return { ok: false, errors: [`${provider}: the file is not an object`] };
  }
  const keep = (row: unknown): boolean => {
    if (options.runtimeVersion === undefined || !isObject(row) || typeof row.minRuntimeVersion !== "string") {
      return true;
    }
    return runtimeSatisfiesMinimum(options.runtimeVersion, row.minRuntimeVersion);
  };
  const relaxed = options.lenient ? relaxProviderFile(input, provider, keep) : undefined;
  const raw = relaxed?.raw ?? input;
  checkKeys(raw, PROVIDER_FILE_FIELDS, ["provider", "models", "superseded", "removed", "disabled"], provider, errors);
  if (raw.provider !== provider) {
    errors.push(`${provider}: the file says provider ${JSON.stringify(raw.provider)}`);
  }
  if (raw.included !== undefined) {
    if (raw.included !== true) {
      errors.push(`${provider}.included must be true, or left out`);
    } else if (
      (Array.isArray(raw.models) && raw.models.length > 0) ||
      (Array.isArray(raw.disabled) && raw.disabled.length > 0)
    ) {
      errors.push(
        `${provider} is included with Player One, so it serves no chat rows: its models and disabled stay empty`,
      );
    }
  }
  if (raw.links !== undefined) {
    checkLinks(raw.links, `${provider}.links`, errors);
  }
  if (raw.account !== undefined) {
    checkAccount(raw.account, `${provider}.account`, errors);
  }
  if (raw.billing !== undefined) {
    checkBilling(raw.billing, `${provider}.billing`, errors);
  }
  if (raw.speedSource !== undefined) {
    checkSpeedSource(raw.speedSource, `${provider}.speedSource`, errors);
  }
  if (raw.signIn !== undefined) {
    checkSignIn(raw.signIn, `${provider}.signIn`, errors);
  }
  checkJudgementWire(raw, provider, errors);
  const rows = (field: "models" | "disabled"): unknown[] => {
    const list = raw[field];
    if (!Array.isArray(list)) {
      errors.push(`${provider}.${field} must be an array`);
      return [];
    }
    const kept = list.filter(keep);
    kept.forEach((row, i) => checkRow(row, `${provider}.${field}[${i}]`, errors, { allowPartialInherited: true }));
    return kept;
  };
  const models = rows("models");
  const disabled = rows("disabled");
  if (!isObject(raw.superseded)) {
    errors.push(`${provider}.superseded must be an object of id -> successor id`);
  } else {
    for (const [id, successor] of Object.entries(raw.superseded)) {
      if (!isNonEmptyString(id) || !isNonEmptyString(successor)) {
        errors.push(`${provider}.superseded ${JSON.stringify(id)} must map an id to a successor id`);
      }
    }
  }
  if (!Array.isArray(raw.removed)) {
    errors.push(`${provider}.removed must be an array`);
  } else {
    raw.removed.forEach((entry, i) => checkRemoved(entry, provider, `${provider}.removed[${i}]`, errors));
  }
  const blocks: Record<string, KindBlock> = {};
  for (const kind of MODEL_KINDS) {
    if (raw[kind] !== undefined) {
      const block = readKindBlock(kind, raw[kind], provider, keep, errors);
      if (block !== undefined) {
        blocks[kind] = block;
      }
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  const file: ProviderFile = {
    provider,
    ...(raw.included === true ? { included: true as const } : {}),
    ...(raw.links !== undefined ? { links: copyLinks(raw.links as ProviderLinks) } : {}),
    ...(raw.account !== undefined ? { account: { ...(raw.account as ProviderAccount) } } : {}),
    ...(raw.billing !== undefined ? { billing: { ...(raw.billing as ProviderBilling) } } : {}),
    ...(raw.speedSource !== undefined ? { speedSource: { ...(raw.speedSource as SpeedSource) } } : {}),
    ...(raw.signIn !== undefined ? { signIn: { ...(raw.signIn as ProviderSignIn) } } : {}),
    ...(raw.judgementApi !== undefined ? { judgementApi: raw.judgementApi as JudgementApi } : {}),
    ...(raw.judgementPath !== undefined ? { judgementPath: raw.judgementPath as string } : {}),
    models: models as CatalogueRow[],
    superseded: { ...(raw.superseded as Record<string, string>) },
    removed: raw.removed as RemovedEntry[],
    disabled: disabled as CatalogueRow[],
    ...(blocks as unknown as Pick<ProviderFile, ModelKind>),
  };
  const relaxedRules = {
    droppedRecommended: relaxed?.droppedRecommended ?? false,
    droppedJudgementApi: relaxed?.droppedJudgementApi ?? false,
  };
  checkProviderRules(file, errors, relaxedRules);
  const ignored = relaxed?.ignored ?? [];
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  if (!file.models.some((row) => row.defaultFrom !== undefined)) {
    return { ok: true, value: file, ignored };
  }
  if (options.capabilities === undefined) {
    checkDefaultFromClaims(file, errors);
    const applied = { ...file, models: applyDefaultFrom(file.models, () => true) };
    const appliedErrors: string[] = [];
    checkProviderRules(applied, appliedErrors, relaxedRules);
    errors.push(...appliedErrors.map((error) => `with every defaultFrom applied: ${error}`));
    return errors.length > 0 ? { ok: false, errors } : { ok: true, value: file, ignored };
  }
  const capabilities = options.capabilities;
  const applied = { ...file, models: applyDefaultFrom(file.models, (name) => capabilities.has(name)) };
  const appliedErrors: string[] = [];
  checkProviderRules(applied, appliedErrors, relaxedRules);
  if (appliedErrors.length === 0) {
    return { ok: true, value: applied, ignored };
  }
  // A block this build cannot honour never costs it the file: the rows stay as published without it.
  ignored.push(`${provider}: defaultFrom set aside, because ${appliedErrors[0]}`);
  return { ok: true, value: { ...file, models: applyDefaultFrom(file.models, () => false) }, ignored };
}

/**
 * One kind block of a provider file, against its schema: the four lists, each
 * row against its kind's schema, after the rows this runtime is too old for
 * (`keep`) are dropped. Undefined when the block is not an object.
 */
function readKindBlock(
  kind: ModelKind,
  raw: unknown,
  provider: string,
  keep: (row: unknown) => boolean,
  errors: string[],
): KindBlock | undefined {
  const at = `${provider}.${kind}`;
  if (!isObject(raw)) {
    errors.push(`${at} must be an object of models, superseded, removed and disabled`);
    return undefined;
  }
  checkKeys(raw, KIND_BLOCK_FIELDS, KIND_BLOCK_FIELDS, at, errors);
  const rows = (field: "models" | "disabled"): unknown[] => {
    const list = raw[field];
    if (!Array.isArray(list)) {
      errors.push(`${at}.${field} must be an array`);
      return [];
    }
    const kept = list.filter(keep);
    kept.forEach((row, i) => checkKindRow(kind, row, `${at}.${field}[${i}]`, errors));
    return kept;
  };
  const models = rows("models");
  const disabled = rows("disabled");
  if (!isObject(raw.superseded)) {
    errors.push(`${at}.superseded must be an object of id -> successor id`);
  } else {
    for (const [id, successor] of Object.entries(raw.superseded)) {
      if (!isNonEmptyString(id) || !isNonEmptyString(successor)) {
        errors.push(`${at}.superseded ${JSON.stringify(id)} must map an id to a successor id`);
      }
    }
  }
  if (!Array.isArray(raw.removed)) {
    errors.push(`${at}.removed must be an array`);
  } else {
    raw.removed.forEach((entry, i) => checkRemoved(entry, provider, `${at}.removed[${i}]`, errors));
  }
  return {
    models: models as KindRow[],
    superseded: isObject(raw.superseded) ? { ...(raw.superseded as Record<string, string>) } : {},
    removed: Array.isArray(raw.removed) ? (raw.removed as RemovedEntry[]) : [],
    disabled: disabled as KindRow[],
  };
}

function checkIndexHead(raw: Record<string, unknown>, errors: string[]): void {
  if (raw.schemaVersion !== CATALOGUE_SCHEMA_VERSION) {
    errors.push(
      `index: schemaVersion ${JSON.stringify(raw.schemaVersion)} is not the ${CATALOGUE_SCHEMA_VERSION} this runtime reads`,
    );
  }
  if (!isPositiveInteger(raw.revision)) {
    errors.push(`index: revision must be a whole number of at least 1, not ${JSON.stringify(raw.revision)}`);
  }
  if (raw.news !== null && !isNonEmptyString(raw.news)) {
    errors.push("index: news must be null or a non-empty Markdown string");
  }
  checkNewsHistory(raw, errors);
  if (raw.rankingSources !== undefined) {
    if (!Array.isArray(raw.rankingSources) || raw.rankingSources.length === 0) {
      errors.push("index: rankingSources must be a non-empty array; leave it out otherwise");
    } else {
      raw.rankingSources.forEach((source, i) =>
        errors.push(...rankingSourceErrors(source, `index.rankingSources[${i}]`)),
      );
      const names = raw.rankingSources.map((source) => (isObject(source) ? source.name : undefined));
      if (new Set(names).size !== names.length) {
        errors.push("index: rankingSources names a source twice");
      }
    }
  }
  if (raw.families !== undefined) {
    if (!isObject(raw.families)) {
      errors.push("index: families must be an object of family id -> family");
    } else {
      for (const [id, family] of Object.entries(raw.families)) {
        errors.push(...familyErrors(id, family));
      }
    }
  }
}

/** Problems with one `rankingSources` entry (none when it is valid). */
function rankingSourceErrors(value: unknown, at: string): string[] {
  const errors: string[] = [];
  if (!isObject(value)) {
    return [`${at} is not an object`];
  }
  checkKeys(value, RANKING_SOURCE_FIELDS, RANKING_SOURCE_FIELDS, at, errors);
  for (const field of ["name", "licence", "credit"] as const) {
    if (!isTrimmedString(value[field])) {
      errors.push(`${at}.${field} must be non-empty plain text`);
    }
  }
  checkLink(value.url, `${at}.url`, errors);
  if (!isCalendarDate(value.readAt)) {
    errors.push(`${at}.readAt must be the calendar date YYYY-MM-DD its data was read`);
  }
  const covers = value.covers;
  if (!Array.isArray(covers) || covers.length === 0) {
    errors.push(`${at}.covers must name what it grades: ${RANKING_SOURCE_COVERS.join(", ")}`);
  } else {
    covers.forEach((cover, i) => checkOneOf(cover, RANKING_SOURCE_COVERS, `${at}.covers[${i}]`, errors));
    if (new Set(covers).size !== covers.length) {
      errors.push(`${at}.covers repeats a value`);
    }
  }
  return errors;
}

/**
 * Problems with one family (none when it is valid): a family id, a name, whole
 * grades 0 to 10 under known names with the evidence for each (one value, or
 * one per grade, exactly the grades present), a reference `<provider>/<id>`,
 * and a list price. Whether the reference and the rows agree is the catalogue's
 * rule (checkFamilyRules), since it reads the provider files.
 */
function familyErrors(id: string, value: unknown): string[] {
  const at = `index.families.${id}`;
  const errors: string[] = [];
  if (!FAMILY_ID.test(id)) {
    errors.push(`index.families: ${JSON.stringify(id)} is not a family id (lower case, digits, dots and hyphens)`);
  }
  if (!isObject(value)) {
    return [...errors, `${at} is not an object`];
  }
  checkKeys(value, FAMILY_FIELDS, ["name"], at, errors);
  if (!isTrimmedString(value.name)) {
    errors.push(`${at}.name must be non-empty plain text`);
  }
  const grades = value.grades;
  const present: string[] = [];
  if (grades !== undefined) {
    if (!isObject(grades) || Object.keys(grades).length === 0) {
      errors.push(`${at}.grades must hold at least one of ${GLOBAL_GRADE_FIELDS.join(", ")}; leave it out otherwise`);
    } else {
      checkKeys(grades, GLOBAL_GRADE_FIELDS, [], `${at}.grades`, errors);
      for (const [name, grade] of Object.entries(grades)) {
        present.push(name);
        if (!isGrade(grade)) {
          errors.push(`${at}.grades.${name} must be a whole number from 0 to ${GRADE_MAX}`);
        }
      }
    }
  }
  const evidence = value.evidence;
  if (grades === undefined) {
    if (evidence !== undefined) {
      errors.push(`${at}.evidence says where grades come from, and the family has none`);
    }
  } else if (typeof evidence === "string") {
    checkOneOf(evidence, GRADE_EVIDENCE, `${at}.evidence`, errors);
  } else if (isObject(evidence)) {
    const named = Object.keys(evidence);
    if (named.length !== present.length || !present.every((name) => named.includes(name))) {
      errors.push(`${at}.evidence must name exactly its grades (${present.join(", ")}), or be one value for all`);
    }
    for (const [name, kind] of Object.entries(evidence)) {
      checkOneOf(kind, GRADE_EVIDENCE, `${at}.evidence.${name}`, errors);
    }
  } else {
    errors.push(`${at}.evidence must be ${GRADE_EVIDENCE.join(" or ")}, or one of them per grade`);
  }
  if (value.reference !== undefined && !(typeof value.reference === "string" && ROW_REF.test(value.reference))) {
    errors.push(`${at}.reference must be <provider>/<id>`);
  }
  if (value.listPrice !== undefined) {
    const price = value.listPrice;
    if (!isObject(price)) {
      errors.push(`${at}.listPrice must be an object of input, output and cacheRead`);
    } else {
      checkKeys(price, LIST_PRICE_FIELDS, LIST_PRICE_FIELDS, `${at}.listPrice`, errors);
      for (const field of LIST_PRICE_FIELDS) {
        if (!(typeof price[field] === "number" && Number.isFinite(price[field]) && price[field] >= 0)) {
          errors.push(`${at}.listPrice.${field} must be a number of at least 0 (USD per 1M tokens)`);
        }
      }
      if (blendedPricePerMillion(price as { input: number; output: number; cacheRead: number }) <= 0) {
        errors.push(`${at}.listPrice is $0; leave it out`);
      }
    }
  }
  return errors;
}

/**
 * `newsHistory`, when present: at most NEWS_HISTORY_CAP items, newest first
 * with each revision once, none above the index's own revision, every text
 * non-empty Markdown. An item for the index's own revision is its news, so the
 * two may not differ.
 */
function checkNewsHistory(raw: Record<string, unknown>, errors: string[]): void {
  const history = raw.newsHistory;
  if (history === undefined) {
    return;
  }
  if (!Array.isArray(history)) {
    errors.push("index: newsHistory must be an array of { revision, text } items");
    return;
  }
  if (history.length > NEWS_HISTORY_CAP) {
    errors.push(`index: newsHistory holds at most ${NEWS_HISTORY_CAP} items, not ${history.length}`);
  }
  let newer: number | undefined;
  history.forEach((item, i) => {
    const at = `index.newsHistory[${i}]`;
    if (!isObject(item)) {
      errors.push(`${at} is not an object`);
      return;
    }
    checkKeys(item, NEWS_ITEM_FIELDS, NEWS_ITEM_FIELDS, at, errors);
    if (!isPositiveInteger(item.revision)) {
      errors.push(`${at}.revision must be a whole number of at least 1, not ${JSON.stringify(item.revision)}`);
    } else {
      if (isPositiveInteger(raw.revision) && item.revision > raw.revision) {
        errors.push(`${at}.revision ${item.revision} is above the index's revision ${raw.revision}`);
      }
      if (newer !== undefined && item.revision >= newer) {
        errors.push(
          `${at}.revision ${item.revision} follows ${newer}: newsHistory is newest first, each revision once`,
        );
      }
      newer = item.revision;
    }
    if (!isNonEmptyString(item.text)) {
      errors.push(`${at}.text must be a non-empty Markdown string`);
    } else if (item.revision === raw.revision && item.text !== raw.news) {
      errors.push(`${at} is this revision's item, so its text must be this revision's news`);
    }
  });
}

function checkProviderIds(ids: unknown[], errors: string[]): void {
  if (ids.length === 0) {
    errors.push("index: providers must name at least one provider");
  }
  const seen = new Set<unknown>();
  for (const id of ids) {
    if (typeof id !== "string" || !PROVIDER_ID.test(id)) {
      errors.push(`index: provider ${JSON.stringify(id)} is not a provider id`);
    } else if (id === "index") {
      // Provider files sit beside index.json(c), named by provider.
      errors.push('index: "index" cannot be a provider id');
    }
    if (seen.has(id)) {
      errors.push(`index: provider ${JSON.stringify(id)} is listed twice`);
    }
    seen.add(id);
  }
}

/** Reads the source index, `models/index.jsonc`. */
export function readIndexSource(raw: unknown): FormatResult<IndexSource> {
  const errors: string[] = [];
  if (!isObject(raw)) {
    return { ok: false, errors: ["index: not an object"] };
  }
  checkKeys(raw, INDEX_FIELDS, INDEX_REQUIRED_FIELDS, "index", errors);
  checkIndexHead(raw, errors);
  if (Array.isArray(raw.newsHistory) && raw.newsHistory.length > NEWS_HISTORY_KEEP) {
    errors.push(
      `index: newsHistory keeps at most ${NEWS_HISTORY_KEEP} items, not ${raw.newsHistory.length}; trim the oldest (docs/technical/subsystems/models.md)`,
    );
  }
  if (!Array.isArray(raw.providers)) {
    errors.push("index: providers must be an array of provider ids");
  } else {
    checkProviderIds(raw.providers, errors);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: raw as unknown as IndexSource };
}

/**
 * Reads a published index, `models/index.json`. With `lenient`, fields this
 * runtime does not know (at the top or on a provider entry) are set aside and
 * named in `ignored`.
 */
export function readPublishedIndex(input: unknown, options: { lenient?: boolean } = {}): LenientResult<PublishedIndex> {
  const errors: string[] = [];
  if (!isObject(input)) {
    return { ok: false, errors: ["index: not an object"] };
  }
  const ignored: string[] = [];
  const raw = options.lenient ? relaxPublishedIndex(input, ignored) : input;
  checkKeys(raw, INDEX_FIELDS, INDEX_REQUIRED_FIELDS, "index", errors);
  checkIndexHead(raw, errors);
  if (!Array.isArray(raw.providers)) {
    errors.push("index: providers must be an array");
  } else {
    raw.providers.forEach((entry, i) => {
      const at = `index.providers[${i}]`;
      if (!isObject(entry)) {
        errors.push(`${at} is not an object`);
        return;
      }
      checkKeys(entry, INDEX_ENTRY_FIELDS, INDEX_ENTRY_FIELDS, at, errors);
      if (typeof entry.sha256 !== "string" || !SHA256_HEX.test(entry.sha256)) {
        errors.push(`${at}.sha256 must be 64 lowercase hex characters`);
      } else if (typeof entry.id === "string" && entry.url !== publishedProviderFileName(entry.id, entry.sha256)) {
        errors.push(`${at}.url must be ${publishedProviderFileName(entry.id, entry.sha256)}`);
      }
    });
    checkProviderIds(
      raw.providers.map((entry) => (isObject(entry) ? entry.id : entry)),
      errors,
    );
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: raw as unknown as PublishedIndex, ignored };
}

// ── The lenient read ────────────────────────────────────────────────────────
// A runtime reading a hosted or cached catalogue may be older than the
// catalogue. What it does not understand is set aside in the smallest unit,
// never a reason to refuse the whole catalogue (which would freeze it on its
// last good one until it is upgraded):
//
//   - a field it does not know, anywhere it reads fields (the index and its
//     provider entries, a provider file's top level, its links block and
//     models endpoint, and its account block, a row, a row's cost,
//     capabilities, effort, effort toggles, fast and compat, a row's harness
//     names, image geometry and grades, a removed entry, a kind block, a kind
//     row and its price): the field is dropped. A kind block this runtime does
//     not know is such a field, so its rows never reach it. A links or account
//     block left with nothing it knows is left out;
//   - a row's grades it cannot use (not whole numbers from 0 to 10, or a
//     published cost grade that is not the one its own `costGrade` gives): the
//     grades go, not the row, because grades are optional;
//   - a member it does not know in a list it knows (a row's `input`,
//     `defaultFor` or `effort.levels`, a kind row's `defaultFor`, an embedding
//     row's `input`, a speech row's `sockets` and `voiceSettings`): the member
//     is dropped;
//   - a value it does not know in a field it knows that takes one of a fixed
//     set (a row's `api`, a capability grade, `effort.native` or
//     `effort.default`, `fast.kind` or `fast.tier`,
//     `compat.openAiPayloadNormalization`): the ROW is dropped, as
//     minRuntimeVersion drops one, because it cannot be used as written. A
//     superseded entry whose successor went with it is dropped too, and a
//     provider whose recommended row went has none, so every reader takes its
//     first row. A kind row goes the same way when its price names no rate
//     this runtime knows, or an embedding row embeds no input it knows. A
//     models endpoint whose `auth` it does not know is dropped whole, and the
//     provider keeps its rows.
//
// Everything left is validated exactly as a strict read validates it. A change
// an older runtime must understand to stay correct goes through
// minRuntimeVersion on the row (with the runtime shipped first), or a
// schemaVersion bump, which keeps the last good catalogue.

type Json = Record<string, unknown>;

/** Drops each key of `value` not in `allowed`, naming it under `where`. */
function dropUnknownFields(value: Json, allowed: readonly string[], where: string, prefix: string, ignored: string[]) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      delete value[key];
      ignored.push(`${where}: unknown field ${prefix}${key}`);
    }
  }
}

/** Drops each string member of `list` not in `allowed`, naming it; other members are left for the schema. */
function dropUnknownMembers(
  list: unknown[],
  allowed: readonly string[],
  where: string,
  field: string,
  ignored: string[],
) {
  return list.filter((member) => {
    if (typeof member === "string" && !allowed.includes(member)) {
      ignored.push(`${where}: unknown ${field} member ${JSON.stringify(member)}`);
      return false;
    }
    return true;
  });
}

/** A string that is not one of `allowed` (anything else is left for the schema to judge). */
const isUnknownValue = (value: unknown, allowed: readonly string[]): value is string =>
  typeof value === "string" && !allowed.includes(value);

/** Why a row must be dropped: a known single-value field holds a value this runtime does not know. */
function unknownValueIn(row: Json): string | undefined {
  if (isUnknownValue(row.api, CURATED_MODEL_APIS)) {
    return `api ${JSON.stringify(row.api)}`;
  }
  if (isObject(row.capabilities)) {
    for (const [role, grade] of Object.entries(row.capabilities)) {
      if (isUnknownValue(grade, CAPABILITY_GRADES)) {
        return `capabilities.${role} ${JSON.stringify(grade)}`;
      }
    }
  }
  if (isObject(row.effort)) {
    for (const field of ["native", "default"] as const) {
      if (isUnknownValue(row.effort[field], EFFORT_LEVELS)) {
        return `effort.${field} ${JSON.stringify(row.effort[field])}`;
      }
    }
  }
  if (isObject(row.fast)) {
    if (isUnknownValue(row.fast.kind, FAST_KINDS)) {
      return `fast.kind ${JSON.stringify(row.fast.kind)}`;
    }
    if (row.fast.kind === "service-tier" && isUnknownValue(row.fast.tier, FAST_SERVICE_TIERS)) {
      return `fast.tier ${JSON.stringify(row.fast.tier)}`;
    }
  }
  if (isObject(row.compat) && isUnknownValue(row.compat.openAiPayloadNormalization, OPENAI_PAYLOAD_NORMALIZATIONS)) {
    return `compat.openAiPayloadNormalization ${JSON.stringify(row.compat.openAiPayloadNormalization)}`;
  }
  // A runtime that kept a row whose reasoning mechanism it cannot send would
  // dispatch every level the same, with no reasoning field at all.
  if (isObject(row.compat) && isUnknownValue(row.compat.bedrockReasoning, BEDROCK_REASONING_MECHANISMS)) {
    return `compat.bedrockReasoning ${JSON.stringify(row.compat.bedrockReasoning)}`;
  }
  return undefined;
}

/**
 * The lenient read of a row's grades, in place. Grades are optional, so what
 * this runtime cannot use goes without the row: an unknown grade is dropped, a
 * malformed `grades` is set aside whole, and a published cost grade that is not
 * the one this runtime computes from the row's cost is dropped (the runtime
 * computes its own from the price in hand).
 */
function relaxGrades(row: Json, where: string, ignored: string[]): void {
  if (row.grades === undefined) {
    return;
  }
  if (!isObject(row.grades)) {
    delete row.grades;
    ignored.push(`${where}: grades set aside, because they are not an object`);
    return;
  }
  const grades = row.grades;
  dropUnknownFields(grades, GRADE_FIELDS, where, "grades.", ignored);
  if (!REQUIRED_GRADE_FIELDS.every((field) => isGrade(grades[field]))) {
    delete row.grades;
    ignored.push(
      `${where}: grades set aside, because power and speed are not both whole numbers from 0 to ${GRADE_MAX}`,
    );
    return;
  }
  if (grades.powerOff !== undefined && !isGrade(grades.powerOff)) {
    delete grades.powerOff;
    ignored.push(`${where}: grades.powerOff dropped, because it is not a whole number from 0 to ${GRADE_MAX}`);
  }
  if (grades.cost !== undefined && !(isCompleteCost(row.cost) && grades.cost === costGrade(row.cost))) {
    delete grades.cost;
    ignored.push(
      `${where}: grades.cost dropped, because it is not the grade this runtime computes from the row's cost`,
    );
  }
  // The optional facts go one by one: a speed fact or basis it cannot read is
  // simply not known.
  const dropGrade = (field: string, why: string) => {
    delete grades[field];
    ignored.push(`${where}: grades.${field} dropped, because ${why}`);
  };
  for (const field of ["tokensPerSecond", "timeToFirstToken"] as const) {
    if (grades[field] !== undefined && !isPositiveNumber(grades[field])) {
      dropGrade(field, "it is not a number above 0");
    }
  }
  if (grades.speedBasis !== undefined && !SPEED_BASES.includes(grades.speedBasis as SpeedBasis)) {
    dropGrade("speedBasis", `${JSON.stringify(grades.speedBasis)} is not a basis this runtime knows`);
  }
  if (grades.onPlan !== undefined) {
    if (isObject(grades.onPlan)) {
      dropUnknownFields(grades.onPlan, ON_PLAN_FIELDS, where, "grades.onPlan.", ignored);
    }
    const onPlan = grades.onPlan;
    if (
      !isObject(onPlan) ||
      Object.keys(onPlan).length === 0 ||
      !Object.values(onPlan).every((grade) => isGrade(grade))
    ) {
      dropGrade("onPlan", "it holds no power or speed this runtime can read");
    }
  }
}

/**
 * A row's effort without `off` and `minimal`, in place: the levels this runtime
 * would send through an off setting it cannot write. A default or native level
 * that was one of them moves up to the lowest level left. Returns why the row
 * must be dropped when no level is left, else undefined.
 */
function withoutOffLevels(row: Json): string | undefined {
  if (!isObject(row.effort) || !Array.isArray(row.effort.levels)) {
    return undefined;
  }
  const effort = row.effort;
  const left = (effort.levels as unknown[]).filter((level) => level !== "off" && level !== "minimal");
  if (left.length === 0) {
    return "no effort level is left once off and minimal go with its unreadable thinkingOff";
  }
  const lowest = EFFORT_LEVEL_ORDER.find((level) => left.includes(level)) ?? left[0];
  effort.levels = left;
  for (const field of ["default", "native"] as const) {
    if (effort[field] === "off" || effort[field] === "minimal") {
      effort[field] = lowest;
    }
  }
  return undefined;
}

/**
 * The lenient read of a row's request-shape fields, in place. A refused
 * parameter or tool type this runtime does not know goes from its list, a list
 * left empty goes, and a binding or client version it cannot read goes: each is
 * then read as absent, which is what a runtime without the field does anyway.
 *
 * An off setting this runtime cannot write (an unknown type or ceiling) goes
 * together with the `off` and `minimal` levels it would serve, so the runtime
 * never sends an off it does not understand and the model stays available at
 * its thinking levels. Returns why the row must be dropped, else undefined.
 */
function relaxRequestShape(row: Json, where: string, ignored: string[]): string | undefined {
  if (isObject(row.thinkingOff)) {
    const off = row.thinkingOff;
    dropUnknownFields(off, THINKING_OFF_FIELDS, where, "thinkingOff.", ignored);
    const unknown = isUnknownValue(off.type, THINKING_OFF_TYPES)
      ? `type ${JSON.stringify(off.type)}`
      : isUnknownValue(off.maxEffort, EFFORT_LEVELS)
        ? `maxEffort ${JSON.stringify(off.maxEffort)}`
        : undefined;
    if (unknown !== undefined) {
      delete row.thinkingOff;
      const dropRow = withoutOffLevels(row);
      if (dropRow !== undefined) {
        return dropRow;
      }
      ignored.push(
        `${where}: thinkingOff dropped with the off and minimal levels, because its ${unknown} is not a value this runtime knows`,
      );
    }
  }
  if (Array.isArray(row.refusedParams)) {
    const kept = dropUnknownMembers(row.refusedParams, REFUSABLE_REQUEST_PARAMS, where, "refusedParams", ignored);
    if (kept.length === 0) {
      delete row.refusedParams;
    } else {
      row.refusedParams = kept;
    }
  }
  if (Array.isArray(row.refusedToolTypes)) {
    const kept = row.refusedToolTypes.filter((member) => {
      if (typeof member === "string" && !VERSIONED_TOOL_TYPE.test(member)) {
        ignored.push(`${where}: unknown refusedToolTypes member ${JSON.stringify(member)}`);
        return false;
      }
      return true;
    });
    if (kept.length === 0) {
      delete row.refusedToolTypes;
    } else {
      row.refusedToolTypes = kept;
    }
  }
  if (isUnknownValue(row.thinkingBinding, THINKING_BINDINGS)) {
    ignored.push(`${where}: unknown thinkingBinding ${JSON.stringify(row.thinkingBinding)}`);
    delete row.thinkingBinding;
  }
  if (
    row.signInClientVersion !== undefined &&
    !(typeof row.signInClientVersion === "string" && SIGN_IN_CLIENT_VERSION.test(row.signInClientVersion))
  ) {
    ignored.push(`${where}: signInClientVersion dropped, because it is not a release version`);
    delete row.signInClientVersion;
  }
  return undefined;
}

/**
 * Sets aside what this runtime does not know in one row, in place. Returns why
 * the row must be dropped, or undefined to keep it.
 */
function relaxRow(row: Json, where: string, ignored: string[]): string | undefined {
  dropUnknownFields(row, ROW_FIELDS, where, "", ignored);
  if (
    row.inheritsFrom !== undefined &&
    !(typeof row.inheritsFrom === "string" && INHERITS_FROM_REF.test(row.inheritsFrom))
  ) {
    return `inheritsFrom ${JSON.stringify(row.inheritsFrom)} is not a canonical <provider>/<modelId> reference`;
  }
  if (row.family !== undefined && !(typeof row.family === "string" && FAMILY_ID.test(row.family))) {
    delete row.family;
    ignored.push(`${where}: family dropped, because it is not a family id`);
  }
  if (isObject(row.cost)) {
    dropUnknownFields(row.cost, COST_FIELDS, where, "cost.", ignored);
  }
  if (isObject(row.capabilities)) {
    dropUnknownFields(row.capabilities, MODEL_ROLES, where, "capabilities.", ignored);
  }
  if (isObject(row.effort)) {
    dropUnknownFields(row.effort, EFFORT_FIELDS, where, "effort.", ignored);
    if (isObject(row.effort.toggles)) {
      dropUnknownFields(row.effort.toggles, EFFORT_TOGGLE_FIELDS, where, "effort.toggles.", ignored);
    }
  }
  if (isObject(row.fast) && row.fast.kind === "service-tier") {
    dropUnknownFields(row.fast, ["kind", "tier"], where, "fast.", ignored);
  } else if (isObject(row.fast) && row.fast.kind === "model-id") {
    dropUnknownFields(row.fast, ["kind", "id"], where, "fast.", ignored);
  }
  if (isObject(row.compat)) {
    dropUnknownFields(row.compat, COMPAT_FIELDS, where, "compat.", ignored);
  }
  if (row.defaultFrom !== undefined) {
    if (isObject(row.defaultFrom)) {
      dropUnknownFields(row.defaultFrom, DEFAULT_FROM_FIELDS, where, "defaultFrom.", ignored);
      if (isObject(row.defaultFrom.harnessNames)) {
        dropUnknownFields(row.defaultFrom.harnessNames, HARNESS_NAME_KEYS, where, "defaultFrom.harnessNames.", ignored);
      }
    }
    const problems: string[] = [];
    checkDefaultFromBlock(row.defaultFrom, where, problems);
    if (problems.length > 0) {
      delete row.defaultFrom;
      ignored.push(`${where}: defaultFrom set aside, because ${problems[0]}`);
    }
  }
  if (isObject(row.harnessNames)) {
    dropUnknownFields(row.harnessNames, HARNESS_NAME_KEYS, where, "harnessNames.", ignored);
    if (Object.keys(row.harnessNames).length === 0) {
      delete row.harnessNames;
    }
  }
  if (isObject(row.imageGeometry)) {
    dropUnknownFields(row.imageGeometry, IMAGE_GEOMETRY_FIELDS, where, "imageGeometry.", ignored);
    if (Object.keys(row.imageGeometry).length === 0) {
      delete row.imageGeometry;
    }
  }
  if (isObject(row.judgementLimits)) {
    dropUnknownFields(row.judgementLimits, JUDGEMENT_LIMIT_FIELDS, where, "judgementLimits.", ignored);
  }
  if (row.judgementLimits !== undefined) {
    // Limits this runtime cannot read go, and the row is planned against the default: the tightest known.
    const problems: string[] = [];
    checkJudgementLimits(row, where, problems);
    if (problems.length > 0) {
      delete row.judgementLimits;
      ignored.push(`${where}: judgementLimits set aside, because ${problems[0]}`);
    }
  }
  relaxGrades(row, where, ignored);
  const shapeDrop = relaxRequestShape(row, where, ignored);
  if (shapeDrop !== undefined) {
    return shapeDrop;
  }
  const unknown = unknownValueIn(row);
  if (unknown !== undefined) {
    return `${unknown} is not a value this runtime knows`;
  }
  if (Array.isArray(row.input)) {
    const input = dropUnknownMembers(row.input, INPUT_KINDS, where, "input", ignored);
    row.input = input;
    if (input.length === 0) {
      return "it takes no input this runtime knows";
    }
  }
  if (Array.isArray(row.defaultFor)) {
    const defaultFor = dropUnknownMembers(row.defaultFor, DEFAULT_PURPOSES, where, "defaultFor", ignored);
    row.defaultFor = defaultFor;
    if (defaultFor.length === 0) {
      delete row.defaultFor;
    }
  }
  if (isObject(row.effort) && Array.isArray(row.effort.levels)) {
    row.effort.levels = dropUnknownMembers(row.effort.levels, EFFORT_LEVELS, where, "effort.levels", ignored);
  }
  return undefined;
}

/**
 * The lenient half of readProviderFile: a copy of `input` with what this
 * runtime does not know set aside, each part named in `ignored`. Rows an older
 * runtime drops by version (`keep`) are dropped first, so a gated row's new
 * fields are never reported.
 */
function relaxProviderFile(
  input: Json,
  provider: string,
  keep: (row: unknown) => boolean,
): { raw: Json; ignored: string[]; droppedRecommended: boolean; droppedJudgementApi: boolean } {
  const raw = structuredClone(input);
  const ignored: string[] = [];
  let droppedRecommended = false;
  dropUnknownFields(raw, PROVIDER_FILE_FIELDS, provider, "", ignored);
  // A wire this runtime does not speak (a newer one), or a path it cannot read, is set aside with the other: the
  // provider's decision rows stay listed, and the judge has no adapter for them, as before the provider had any. A
  // wire on a path this runtime cannot read must never be called at the wire's own path instead.
  const unknownWire = isUnknownValue(raw.judgementApi, JUDGEMENT_APIS);
  const unreadablePath = raw.judgementPath !== undefined && !isJudgementPath(raw.judgementPath);
  const droppedJudgementApi = raw.judgementApi !== undefined && (unknownWire || unreadablePath);
  if (droppedJudgementApi) {
    ignored.push(
      unknownWire
        ? `${provider}: unknown judgementApi ${JSON.stringify(raw.judgementApi)}, so its decision rows have no adapter`
        : `${provider}: judgementPath ${JSON.stringify(raw.judgementPath)} is not one this runtime reads, so its decision rows have no adapter`,
    );
    delete raw.judgementApi;
    delete raw.judgementPath;
  }
  if (isObject(raw.links)) {
    const links = raw.links;
    dropUnknownFields(links, LINK_FIELDS, provider, "links.", ignored);
    if (isObject(links.modelsEndpoint)) {
      dropUnknownFields(links.modelsEndpoint, MODELS_ENDPOINT_FIELDS, provider, "links.modelsEndpoint.", ignored);
      const auth = links.modelsEndpoint.auth;
      if (isUnknownValue(auth, MODELS_ENDPOINT_AUTHS)) {
        delete links.modelsEndpoint;
        ignored.push(
          `${provider}: links.modelsEndpoint dropped, because auth ${JSON.stringify(auth)} is not a value this runtime knows`,
        );
      }
    }
  }
  if (isObject(raw.account)) {
    dropUnknownFields(raw.account, ACCOUNT_FIELDS, provider, "account.", ignored);
    // A scope this runtime does not know drops the whole warning: shown to the wrong accounts, it would mislead.
    if (isUnknownValue(raw.account.arcUseWarningAppliesTo, CATALOGUE_ARC_USE_WARNING_APPLIES_TO)) {
      ignored.push(
        `${provider}: unknown account.arcUseWarningAppliesTo ${JSON.stringify(raw.account.arcUseWarningAppliesTo)}`,
      );
      delete raw.account.arcUseWarningAppliesTo;
      delete raw.account.arcUseWarning;
      delete raw.account.arcUseWarningLinks;
    }
    // Words only: a set this runtime cannot read whole is dropped, and the screens' own are shown.
    if (raw.account.planWords !== undefined) {
      if (isObject(raw.account.planWords)) {
        dropUnknownFields(raw.account.planWords, PLAN_WORDS_FIELDS, provider, "account.planWords.", ignored);
      }
      const problems: string[] = [];
      checkPlanWords(raw.account.planWords, `${provider}.account.planWords`, problems);
      if (problems.length > 0) {
        delete raw.account.planWords;
        ignored.push(`${provider}: account.planWords set aside, because ${problems[0]}`);
      }
    }
    // The training facts are display only: what this runtime cannot read in them is dropped, never the file.
    const training = raw.account.training;
    if (isObject(training)) {
      dropUnknownFields(training, TRAINING_FIELDS, provider, "account.training.", ignored);
      for (const kind of TRAINING_FIELDS) {
        const entry = training[kind];
        if (isObject(entry)) {
          dropUnknownFields(entry, TRAINING_ENTRY_FIELDS, provider, `account.training.${kind}.`, ignored);
          if (isUnknownValue(entry.trains, CATALOGUE_TRAINING_ANSWERS)) {
            ignored.push(`${provider}: unknown account.training.${kind}.trains ${JSON.stringify(entry.trains)}`);
            entry.trains = "unknown";
          }
        }
      }
    }
    // A plan kind this runtime does not know is dropped, so the provider reads
    // as per token: an unknown plan must never price a turn at zero.
    if (isUnknownValue(raw.account.plan, PROVIDER_PLANS)) {
      ignored.push(`${provider}: unknown account.plan ${JSON.stringify(raw.account.plan)}`);
      delete raw.account.plan;
      // It qualifies the plan just dropped, so it goes with it.
      delete raw.account.planUnlessDeclined;
      if (raw.account.accountPlan !== true) {
        delete raw.account.planWords;
      }
    }
  }
  // Billing and the speed source describe the provider; one this runtime cannot
  // read is set aside, and the provider's rows keep everything else.
  if (isObject(raw.billing)) {
    dropUnknownFields(raw.billing, BILLING_FIELDS, provider, "billing.", ignored);
    if (isUnknownValue(raw.billing.overage, BILLING_OVERAGES)) {
      ignored.push(`${provider}: unknown billing.overage ${JSON.stringify(raw.billing.overage)}`);
      delete raw.billing.overage;
    }
  }
  if (isObject(raw.speedSource)) {
    dropUnknownFields(raw.speedSource, SPEED_SOURCE_FIELDS, provider, "speedSource.", ignored);
  }
  // A sign-in claim this runtime cannot read is set aside: the runtime then
  // claims its own compiled-in version, never nothing.
  if (isObject(raw.signIn)) {
    dropUnknownFields(raw.signIn, SIGN_IN_FIELDS, provider, "signIn.", ignored);
  }
  for (const [field, check] of [
    ["billing", checkBilling],
    ["speedSource", checkSpeedSource],
    ["signIn", checkSignIn],
  ] as const) {
    if (raw[field] !== undefined) {
      const problems: string[] = [];
      check(raw[field], `${provider}.${field}`, problems);
      if (problems.length > 0) {
        delete raw[field];
        ignored.push(`${provider}: ${field} set aside, because ${problems[0]}`);
      }
    }
  }
  // A block that held only what this runtime does not know is left out, as an
  // author would leave it out, rather than refused as empty.
  for (const block of ["links", "account"] as const) {
    const value = raw[block];
    if (isObject(value) && Object.keys(value).length === 0) {
      delete raw[block];
    }
  }
  const dropped = new Set<string>();
  for (const field of ["models", "disabled"] as const) {
    const list = raw[field];
    if (!Array.isArray(list)) {
      continue;
    }
    raw[field] = list.filter((row) => {
      if (!isObject(row) || !keep(row)) {
        return true;
      }
      const where = typeof row.id === "string" ? `${provider}/${row.id}` : `${provider}.${field}`;
      const reason = relaxRow(row, where, ignored);
      if (reason === undefined) {
        return true;
      }
      ignored.push(`${where}: row dropped, because ${reason}`);
      if (typeof row.id === "string" && field === "models") {
        dropped.add(row.id);
      }
      if (field === "models" && row.recommended === true) {
        droppedRecommended = true;
      }
      return false;
    });
  }
  if (isObject(raw.superseded)) {
    for (const [id, successor] of Object.entries(raw.superseded)) {
      if (typeof successor === "string" && dropped.has(successor)) {
        delete raw.superseded[id];
        ignored.push(`${provider}: superseded ${id} dropped with its successor ${successor}`);
      }
    }
  }
  if (Array.isArray(raw.removed)) {
    raw.removed.forEach((entry, i) => {
      if (isObject(entry)) {
        dropUnknownFields(entry, REMOVED_FIELDS, `${provider}.removed[${i}]`, "", ignored);
      }
    });
  }
  for (const kind of MODEL_KINDS) {
    const block = raw[kind];
    if (isObject(block)) {
      relaxKindBlock(kind, block, provider, keep, ignored);
    }
  }
  return { raw, ignored, droppedRecommended, droppedJudgementApi };
}

/**
 * The lenient read of one kind block, in place, by the same rules as the chat
 * half: unknown fields and list members go, and a row that cannot be used as
 * written (no rate or no input this runtime knows) goes with the superseded
 * entries that pointed at it.
 */
function relaxKindBlock(
  kind: ModelKind,
  block: Json,
  provider: string,
  keep: (row: unknown) => boolean,
  ignored: string[],
): void {
  const at = `${provider}.${kind}`;
  dropUnknownFields(block, KIND_BLOCK_FIELDS, at, "", ignored);
  const dropped = new Set<string>();
  for (const field of ["models", "disabled"] as const) {
    const list = block[field];
    if (!Array.isArray(list)) {
      continue;
    }
    block[field] = list.filter((row) => {
      if (!isObject(row) || !keep(row)) {
        return true;
      }
      const where = typeof row.id === "string" ? `${at}/${row.id}` : `${at}.${field}`;
      const reason = relaxKindRow(kind, row, where, ignored);
      if (reason === undefined) {
        return true;
      }
      ignored.push(`${where}: row dropped, because ${reason}`);
      if (typeof row.id === "string" && field === "models") {
        dropped.add(row.id);
      }
      return false;
    });
  }
  if (isObject(block.superseded)) {
    for (const [id, successor] of Object.entries(block.superseded)) {
      if (typeof successor === "string" && dropped.has(successor)) {
        delete block.superseded[id];
        ignored.push(`${at}: superseded ${id} dropped with its successor ${successor}`);
      }
    }
  }
  if (Array.isArray(block.removed)) {
    block.removed.forEach((entry, i) => {
      if (isObject(entry)) {
        dropUnknownFields(entry, REMOVED_FIELDS, `${at}.removed[${i}]`, "", ignored);
      }
    });
  }
}

/** Sets aside what this runtime does not know in one kind row, in place. Returns why the row must go, or undefined. */
function relaxKindRow(kind: ModelKind, row: Json, where: string, ignored: string[]): string | undefined {
  dropUnknownFields(row, KIND_ROW_FIELDS[kind], where, "", ignored);
  if (isObject(row.price)) {
    const rates = Object.keys(row.price).length;
    dropUnknownFields(row.price, PRICE_FIELDS, where, "price.", ignored);
    if (rates > 0 && Object.keys(row.price).length === 0) {
      return "its price names no rate this runtime knows";
    }
  }
  if (Array.isArray(row.defaultFor)) {
    const defaultFor = dropUnknownMembers(row.defaultFor, KIND_PURPOSES[kind], where, "defaultFor", ignored);
    row.defaultFor = defaultFor;
    if (defaultFor.length === 0) {
      delete row.defaultFor;
    }
  }
  // A voice's facts are labels: one this runtime cannot read is set aside
  // alone, never the voice's other facts or the row (which would lose a model).
  if ((kind === "speech" || kind === "realtime") && isObject(row.voiceDetails)) {
    for (const [voice, detail] of Object.entries(row.voiceDetails)) {
      if (!isObject(detail)) {
        continue;
      }
      dropUnknownFields(detail, VOICE_DETAIL_FIELDS, where, `voiceDetails.${voice}.`, ignored);
      if (typeof detail.gender === "string" && !(VOICE_GENDERS as readonly string[]).includes(detail.gender)) {
        ignored.push(`${where}: unknown voiceDetails.${voice}.gender ${JSON.stringify(detail.gender)}`);
        delete detail.gender;
      }
      if (Object.keys(detail).length === 0) {
        delete row.voiceDetails[voice];
      }
    }
    if (Object.keys(row.voiceDetails).length === 0) {
      delete row.voiceDetails;
    }
  }
  // A socket or a voice setting this runtime does not know is one it cannot
  // use, so it goes alone. The list stays, even emptied: an empty list is a
  // fact (no socket it can speak, no setting it can send), while an absent one
  // is unknown and sends as before.
  if (kind === "speech") {
    for (const [field, allowed] of [
      ["sockets", SPEECH_SOCKETS],
      ["voiceSettings", SPEECH_VOICE_SETTINGS],
    ] as const) {
      const list = row[field];
      if (Array.isArray(list)) {
        row[field] = dropUnknownMembers(list, allowed, where, field, ignored);
      }
    }
  }
  if (kind === "embedding" && Array.isArray(row.input)) {
    const input = dropUnknownMembers(row.input, EMBEDDING_INPUT_KINDS, where, "input", ignored);
    row.input = input;
    if (input.length === 0) {
      return "it embeds no input this runtime knows";
    }
  }
  return undefined;
}

/** The lenient half of readPublishedIndex: a copy with unknown fields set aside and named. */
function relaxPublishedIndex(input: Json, ignored: string[]): Json {
  const raw = structuredClone(input);
  dropUnknownFields(raw, INDEX_FIELDS, "index", "", ignored);
  if (Array.isArray(raw.newsHistory)) {
    raw.newsHistory.forEach((item, i) => {
      if (isObject(item)) {
        dropUnknownFields(item, NEWS_ITEM_FIELDS, `index.newsHistory[${i}]`, "", ignored);
      }
    });
  }
  if (Array.isArray(raw.providers)) {
    raw.providers.forEach((entry, i) => {
      if (isObject(entry)) {
        dropUnknownFields(entry, INDEX_ENTRY_FIELDS, `index.providers[${i}]`, "", ignored);
      }
    });
  }
  relaxRankingSources(raw, ignored);
  relaxFamilies(raw, ignored);
  return raw;
}

/**
 * The lenient read of `rankingSources`, in place: unknown fields and `covers`
 * members go, and an entry this runtime still cannot read is set aside, not
 * the index. They only credit, so nothing else depends on one.
 */
function relaxRankingSources(raw: Json, ignored: string[]): void {
  if (raw.rankingSources === undefined) {
    return;
  }
  if (!Array.isArray(raw.rankingSources)) {
    delete raw.rankingSources;
    ignored.push("index: rankingSources set aside, because it is not an array");
    return;
  }
  raw.rankingSources = raw.rankingSources.filter((source, i) => {
    const at = `index.rankingSources[${i}]`;
    if (isObject(source)) {
      dropUnknownFields(source, RANKING_SOURCE_FIELDS, at, "", ignored);
      if (Array.isArray(source.covers)) {
        source.covers = dropUnknownMembers(source.covers, RANKING_SOURCE_COVERS, at, "covers", ignored);
      }
    }
    const problems = rankingSourceErrors(source, at);
    if (problems.length > 0) {
      ignored.push(`${at} set aside, because ${problems[0]}`);
      return false;
    }
    return true;
  });
  if ((raw.rankingSources as unknown[]).length === 0) {
    delete raw.rankingSources;
  }
}

/**
 * The lenient read of `families`, in place: unknown fields and grade names go,
 * and a family this runtime still cannot read is set aside whole. Its rows keep
 * their provider grades and read as having no global grades, as a row that
 * names no family does.
 */
function relaxFamilies(raw: Json, ignored: string[]): void {
  if (raw.families === undefined) {
    return;
  }
  if (!isObject(raw.families)) {
    delete raw.families;
    ignored.push("index: families set aside, because they are not an object");
    return;
  }
  for (const [id, family] of Object.entries(raw.families)) {
    const at = `index.families.${id}`;
    if (isObject(family)) {
      dropUnknownFields(family, FAMILY_FIELDS, at, "", ignored);
      if (isObject(family.grades)) {
        dropUnknownFields(family.grades, GLOBAL_GRADE_FIELDS, at, "grades.", ignored);
        if (isObject(family.evidence)) {
          for (const name of Object.keys(family.evidence)) {
            if (!(name in family.grades)) {
              delete family.evidence[name];
            }
          }
        }
        if (Object.keys(family.grades).length === 0) {
          delete family.grades;
          delete family.evidence;
        }
      }
      if (isObject(family.listPrice)) {
        dropUnknownFields(family.listPrice, LIST_PRICE_FIELDS, at, "listPrice.", ignored);
      }
    }
    const problems = familyErrors(id, family);
    if (problems.length > 0) {
      delete raw.families[id];
      ignored.push(`${at} set aside, because ${problems[0]}`);
    }
  }
}

// ── Published layout ────────────────────────────────────────────────────────

export interface PublishedCatalogue {
  index: PublishedIndex;
  /** The index's exact bytes: what is signed, and what the runtime compares. */
  indexBytes: string;
  providers: Array<{ id: string; bytes: string; sha256: string; url: string }>;
}

// ── Relative cost ───────────────────────────────────────────────────────────
// How much a model costs to run against its provider's other models, 0 to 10:
// one point per doubling of the blended price (the cost grade's 7:2:1 blend)
// from the provider's cheapest graded row. On a plan, where a row is priced at
// $0, the price is the model's list price on its maker's own API (its family's
// reference row, else the family's `listPrice`), which stands in for how fast
// each call draws the plan's quota; failing both, the median of the model's
// priced rows on other providers. It reads other providers' prices, so it is
// never written into a provider file (one provider's price would then change
// another's published bytes): the runtime computes it from the catalogue in
// hand (curated-models.ts).

/** A row's relative cost, as the runtime computes it. */
export interface RelativeCost {
  relativeCost: number;
  relativeCostBasis: RelativeCostBasis;
}

/** The slice of a row relative cost reads. */
export interface RelativeCostRow {
  id: string;
  family?: string;
  cost?: { input: number; output: number; cacheRead: number };
  grades?: unknown;
}

/** What `relativeCostsForCatalogue` reads: the families and each provider's billing and rows. */
export interface RelativeCostInput {
  families?: Readonly<Record<string, Pick<ModelFamily, "reference" | "listPrice">>>;
  providers: ReadonlyArray<{
    id: string;
    billing?: Pick<ProviderBilling, "perToken" | "plan">;
    models: readonly RelativeCostRow[];
    disabled: readonly RelativeCostRow[];
  }>;
}

const medianOf = (values: readonly number[]): number | undefined => {
  if (values.length === 0) {
    return undefined;
  }
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/**
 * Every graded row's relative cost, keyed `<provider>/<id>`, current and
 * disabled. A row with no price to go on (no price, no maker price, no other
 * provider's price) has none. The cheapest is taken over the provider's
 * current rows that have a price to go on.
 */
export function relativeCostsForCatalogue(input: RelativeCostInput): Map<string, RelativeCost> {
  const priced = (row: RelativeCostRow | undefined): number | undefined => {
    if (!row || !isCompleteCost(row.cost)) {
      return undefined;
    }
    const blended = blendedPricePerMillion(row.cost);
    return blended > 0 ? blended : undefined;
  };
  const byRef = new Map<string, RelativeCostRow>();
  const pricedByFamily = new Map<string, Array<{ provider: string; blended: number }>>();
  for (const provider of input.providers) {
    for (const row of [...provider.models, ...provider.disabled]) {
      byRef.set(`${provider.id}/${row.id}`, row);
    }
    for (const row of provider.models) {
      const blended = priced(row);
      if (row.family !== undefined && blended !== undefined) {
        pricedByFamily.set(row.family, [...(pricedByFamily.get(row.family) ?? []), { provider: provider.id, blended }]);
      }
    }
  }
  const priceOf = (provider: (typeof input.providers)[number], row: RelativeCostRow) => {
    const own = priced(row);
    if (own !== undefined) {
      const planOnly = provider.billing?.plan === true && provider.billing.perToken === false;
      return { blended: own, basis: (planOnly ? "plan-rate" : "price") as RelativeCostBasis };
    }
    const family = row.family !== undefined ? input.families?.[row.family] : undefined;
    const maker = priced(family?.reference !== undefined ? byRef.get(family.reference) : undefined);
    if (maker !== undefined) {
      return { blended: maker, basis: "maker-price" as const };
    }
    if (family?.listPrice !== undefined) {
      const listed = blendedPricePerMillion(family.listPrice);
      if (listed > 0) {
        return { blended: listed, basis: "maker-price" as const };
      }
    }
    const elsewhere = medianOf(
      (row.family !== undefined ? (pricedByFamily.get(row.family) ?? []) : [])
        .filter((entry) => entry.provider !== provider.id)
        .map((entry) => entry.blended),
    );
    return elsewhere !== undefined ? { blended: elsewhere, basis: "estimate" as const } : undefined;
  };
  const out = new Map<string, RelativeCost>();
  for (const provider of input.providers) {
    const graded = (rows: readonly RelativeCostRow[]) =>
      rows.filter((row) => isObject(row.grades)).map((row) => ({ row, price: priceOf(provider, row) }));
    const current = graded(provider.models);
    const all = [...current, ...graded(provider.disabled)];
    const cheapest = Math.min(
      ...current.flatMap(({ price }) => (price ? [price.blended] : [])),
      ...(current.some(({ price }) => price) ? [] : all.flatMap(({ price }) => (price ? [price.blended] : []))),
    );
    for (const { row, price } of all) {
      if (price === undefined || !Number.isFinite(cheapest)) {
        continue;
      }
      const points = Math.round(Math.log2(price.blended / cheapest));
      out.set(`${provider.id}/${row.id}`, {
        relativeCost: Math.min(GRADE_MAX, Math.max(0, points)),
        relativeCostBasis: price.basis,
      });
    }
  }
  return out;
}

/** The families' and rows' slice of a parsed source catalogue, as relative cost and the family rules read it. */
export function relativeCostInputFromSources(
  index: IndexSource,
  files: ReadonlyMap<string, unknown>,
): RelativeCostInput {
  const rowsOf = (list: unknown): RelativeCostRow[] =>
    Array.isArray(list)
      ? list
          .filter((row): row is Json => isObject(row) && typeof row.id === "string")
          .map((row) => ({
            id: row.id as string,
            ...(typeof row.family === "string" ? { family: row.family } : {}),
            ...(isCompleteCost(row.cost) ? { cost: row.cost } : {}),
            ...(row.grades !== undefined ? { grades: row.grades } : {}),
          }))
      : [];
  return {
    ...(index.families !== undefined ? { families: index.families } : {}),
    providers: index.providers.map((id) => {
      const raw = files.get(id);
      const billing = isObject(raw) && isObject(raw.billing) ? raw.billing : undefined;
      return {
        id,
        ...(billing && typeof billing.perToken === "boolean" && typeof billing.plan === "boolean"
          ? { billing: { perToken: billing.perToken, plan: billing.plan } }
          : {}),
        models: rowsOf(isObject(raw) ? raw.models : undefined),
        disabled: rowsOf(isObject(raw) ? raw.disabled : undefined),
      };
    }),
  };
}

/**
 * The rules between the index's families and the provider files, for the
 * publish gate, the lock and the build (a runtime never refuses a catalogue
 * over them: a row whose family it cannot read has no global grades): every
 * row's `family` is in `families`; every family is some row's; a family's
 * `reference` is one of its own rows; and a family whose reference row has a
 * price carries no `listPrice`, so the maker's price is written once.
 */
export function checkFamilyRules(input: RelativeCostInput): string[] {
  const errors: string[] = [];
  const families = input.families ?? {};
  const named = new Set<string>();
  const rows = new Map<string, RelativeCostRow>();
  for (const provider of input.providers) {
    for (const row of [...provider.models, ...provider.disabled]) {
      rows.set(`${provider.id}/${row.id}`, row);
      if (row.family === undefined) {
        continue;
      }
      named.add(row.family);
      if (!(row.family in families)) {
        errors.push(
          `${provider.id}/${row.id} names family ${JSON.stringify(row.family)}, which the index does not have`,
        );
      }
    }
  }
  for (const [id, family] of Object.entries(families)) {
    if (!named.has(id)) {
      errors.push(`index.families.${id}: no row names it; remove it or name it on its rows`);
    }
    if (family.reference === undefined) {
      continue;
    }
    const row = rows.get(family.reference);
    if (row === undefined) {
      errors.push(`index.families.${id}.reference ${family.reference} is not a row of the catalogue`);
    } else if (row.family !== id) {
      errors.push(`index.families.${id}.reference ${family.reference} is not a row of this family`);
    } else if (family.listPrice !== undefined && isCompleteCost(row.cost) && blendedPricePerMillion(row.cost) > 0) {
      errors.push(`index.families.${id}.listPrice repeats the price its reference row ${family.reference} carries`);
    }
  }
  return errors;
}

/**
 * A provider file as it is published: every row that carries grades and a
 * cost gains its cost grade, so a reader of the published file (the runtime,
 * the public models page) sees the number `costGrade` gives. A file already in
 * the published form comes out unchanged. Anything else is left for the schema
 * to judge.
 */
export function publishedProviderFile(raw: unknown): unknown {
  if (!isObject(raw)) {
    return raw;
  }
  const withCost = (rows: unknown): unknown =>
    Array.isArray(rows)
      ? rows.map((row) =>
          isObject(row) && isObject(row.grades) && isCompleteCost(row.cost)
            ? { ...row, grades: { ...row.grades, cost: costGrade(row.cost) } }
            : row,
        )
      : rows;
  return { ...raw, models: withCost(raw.models), disabled: withCost(raw.disabled) };
}

/**
 * Builds the published form of a catalogue from its parsed source files: each
 * provider file's canonical bytes and hash, and the index that names them. The
 * signer publishes exactly this, and the runtime builds the same thing from its
 * bundled copy, so an unchanged provider has the same hash in both places.
 */
export function buildPublishedCatalogue(index: IndexSource, files: ReadonlyMap<string, unknown>): PublishedCatalogue {
  const providers = index.providers.map((id) => {
    const raw = files.get(id);
    if (raw === undefined) {
      throw new Error(`index names provider ${id}, which has no file`);
    }
    const bytes = canonicalJson(publishedProviderFile(raw));
    const sha256 = sha256Hex(bytes);
    return { id, bytes, sha256, url: publishedProviderFileName(id, sha256) };
  });
  const published: PublishedIndex = {
    schemaVersion: index.schemaVersion,
    revision: index.revision,
    news: index.news,
    // Only when present, so an index without history publishes the bytes it always did.
    ...(index.newsHistory !== undefined
      ? { newsHistory: index.newsHistory.map(({ revision, text }) => ({ revision, text })) }
      : {}),
    providers: providers.map(({ id, sha256, url }) => ({ id, sha256, url })),
    // Only when present, as newsHistory.
    ...(index.rankingSources !== undefined ? { rankingSources: index.rankingSources } : {}),
    ...(index.families !== undefined ? { families: index.families } : {}),
  };
  return { index: published, indexBytes: canonicalJson(published), providers };
}

// ── Retirement dates at publish ─────────────────────────────────────────────

/**
 * The publish gate's retirement rule, run only when the gate is given a date
 * (`check.mjs --as-of`): a current row, chat or kind, whose `retiresOn` is on
 * or before `asOf` is a retired model still listed as current, so it is a
 * problem; one that retires within `noticeDays` after `asOf` is a notice. It
 * never runs where no date is given (the unit tests, the build), so nothing
 * turns red on a calendar day with no change. Throws on an `asOf` that is not
 * a calendar date.
 */
export function checkRetirements(
  files: Iterable<Pick<ProviderFile, "provider" | "models" | ModelKind>>,
  asOf: string,
  noticeDays = 30,
): { problems: string[]; notices: string[] } {
  if (!isCalendarDate(asOf)) {
    throw new Error(`the as-of date must be a calendar date YYYY-MM-DD, not ${JSON.stringify(asOf)}`);
  }
  const horizon = new Date(Date.parse(`${asOf}T00:00:00Z`) + noticeDays * 86_400_000).toISOString().slice(0, 10);
  const problems: string[] = [];
  const notices: string[] = [];
  for (const file of files) {
    const rows: Array<{ at: string; row: { id: string; retiresOn?: string } }> = [
      ...file.models.map((row) => ({ at: file.provider, row })),
      ...MODEL_KINDS.flatMap((kind) => {
        const block: KindBlock | undefined = file[kind];
        return (block?.models ?? []).map((row) => ({ at: `${file.provider}.${kind}`, row }));
      }),
    ];
    for (const { at, row } of rows) {
      if (row.retiresOn === undefined) {
        continue;
      }
      if (row.retiresOn <= asOf) {
        problems.push(
          `${at}/${row.id} retires on ${row.retiresOn}, on or before ${asOf}, and is still a current row: supersede, remove or disable it`,
        );
      } else if (row.retiresOn <= horizon) {
        notices.push(`${at}/${row.id} retires on ${row.retiresOn}`);
      }
    }
  }
  return { problems, notices };
}

// ── News history across publishes ───────────────────────────────────────────

/**
 * The publish gate's news history rule, given what is published now. Every
 * item published so far (the published history, and the published revision's
 * own news when that history does not carry it) stays in the new history with
 * its text unchanged, so an instance that skips revisions still shows it. The
 * one exception is the cap: once the new history holds NEWS_HISTORY_KEEP items, an item older than
 * every item it holds may be trimmed off the end.
 */
export function checkNewsHistoryKept(
  previous: { revision: number; news: string | null; newsHistory?: readonly NewsItem[] },
  next: { newsHistory?: readonly NewsItem[] },
): string[] {
  const published = [...(previous.newsHistory ?? [])];
  if (typeof previous.news === "string" && !published.some((item) => item.revision === previous.revision)) {
    published.push({ revision: previous.revision, text: previous.news });
  }
  const kept = next.newsHistory ?? [];
  const full = kept.length >= NEWS_HISTORY_KEEP;
  const oldestKept = Math.min(...kept.map((item) => item.revision));
  const errors: string[] = [];
  for (const item of published) {
    const now = kept.find((candidate) => candidate.revision === item.revision);
    if (now === undefined) {
      if (!(full && item.revision < oldestKept)) {
        errors.push(`newsHistory drops the published news item of revision ${item.revision}; keep it`);
      }
    } else if (now.text !== item.text) {
      errors.push(
        `newsHistory changes the published news item of revision ${item.revision}; it must stay as published`,
      );
    }
  }
  return errors;
}

// ── The revision lock ───────────────────────────────────────────────────────
// `models/revision-lock.jsonc` records the revision and a hash of everything
// else the catalogue publishes. When the content changes, the revision must
// change with it, and the lock is rewritten in the same edit
// (scripts/models-catalogue/lock.mjs). A test and the publish gate both hold it.

/** The lock file's name, beside index.jsonc. */
export const REVISION_LOCK_FILE = "revision-lock.jsonc";

export interface RevisionLock {
  revision: number;
  /** SHA-256 of the published index without its revision. That index names every provider file's hash, so it covers them all. */
  contentSha256: string;
}

/**
 * The hash the lock records: the published index without its revision. It
 * covers the schema version, the news, the provider order and every provider
 * file's published bytes (through their hashes), and nothing else, so a
 * comment-only edit (comments are not published) changes nothing.
 */
export function catalogueContentSha256(index: IndexSource, files: ReadonlyMap<string, unknown>): string {
  const { revision: _revision, ...content } = buildPublishedCatalogue(index, files).index;
  return sha256Hex(canonicalJson(content));
}

export function readRevisionLock(raw: unknown): FormatResult<RevisionLock> {
  const errors: string[] = [];
  if (!isObject(raw)) {
    return { ok: false, errors: ["revision lock: not an object"] };
  }
  checkKeys(raw, ["revision", "contentSha256"], ["revision", "contentSha256"], "revision lock", errors);
  if (!isPositiveInteger(raw.revision)) {
    errors.push("revision lock: revision must be a whole number of at least 1");
  }
  if (typeof raw.contentSha256 !== "string" || !SHA256_HEX.test(raw.contentSha256)) {
    errors.push("revision lock: contentSha256 must be 64 lowercase hex characters");
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: raw as unknown as RevisionLock };
}

const LOCK_RECIPE =
  "raise `revision` in index.jsonc, then run `node scripts/models-catalogue/lock.mjs src/catalog/models --write`";

/** What is wrong with the catalogue against its lock; empty when they agree. */
export function checkRevisionLock(lock: RevisionLock, revision: number, contentSha256: string): string[] {
  if (revision < lock.revision) {
    return [`the revision went down, from ${lock.revision} to ${revision}; it only ever goes up`];
  }
  if (revision === lock.revision && contentSha256 !== lock.contentSha256) {
    return [`the catalogue changed but its revision is still ${revision}: ${LOCK_RECIPE}`];
  }
  if (revision > lock.revision) {
    return [
      `the revision is ${revision} but ${REVISION_LOCK_FILE} still records ${lock.revision}: run \`node scripts/models-catalogue/lock.mjs src/catalog/models --write\``,
    ];
  }
  return [];
}

/** The lock file's text for `lock`, with its header. */
export function revisionLockText(lock: RevisionLock): string {
  return [
    "// The revision lock: the catalogue's revision and a SHA-256 of everything else it publishes (the index without its",
    "// revision, which names every provider file's hash). A test and the publish gate fail when the content changes and",
    "// the revision does not. After an edit, raise `revision` in index.jsonc, then rewrite this file with",
    "//   node scripts/models-catalogue/lock.mjs src/catalog/models --write",
    "{",
    `  "revision": ${lock.revision},`,
    `  "contentSha256": ${JSON.stringify(lock.contentSha256)},`,
    "}",
    "",
  ].join("\n");
}

// ── The bundled module ──────────────────────────────────────────────────────
// The runtime reads the catalogue it ships from a generated TypeScript module
// holding the published bytes, never from the JSONC files at run time. A file
// beside the code exists only where a build step copied it, and a bundle can
// be made without that step (a test's own tsdown build, an extension's bundle,
// a standalone script); compiled-in bytes travel with the code. The JSONC stays
// the only thing anyone edits: `lock.mjs --write` regenerates the module, and
// the sync test, the publish gate and the build's validation step fail when it
// is not what the JSONC generates.

/** The generated module's name, beside the `models/` source directory. */
export const BUNDLED_CATALOGUE_MODULE_FILE = "bundled-catalogue.generated.ts";

/** The public key's name, beside the `models/` source directory. */
export const CATALOGUE_PUBLIC_KEY_FILE = "public-key.pem";

/** The command that regenerates the bundled module, run from runtime/. */
export const REGENERATE_BUNDLED_CATALOGUE = "node scripts/models-catalogue/lock.mjs src/catalog/models --write";

/** Where a source directory's generated module lives: beside the directory. */
export function bundledCatalogueModulePath(sourceDir: string): string {
  return join(dirname(resolve(sourceDir)), BUNDLED_CATALOGUE_MODULE_FILE);
}

/** Where a source directory's public key lives: beside the directory. */
export function cataloguePublicKeySourcePath(sourceDir: string): string {
  return join(dirname(resolve(sourceDir)), CATALOGUE_PUBLIC_KEY_FILE);
}

/**
 * Reads a catalogue source directory: its index and the parsed provider files
 * it names, each held to the rules of an authored file
 * (`checkSourceProviderFile`; `requireGrades` for the catalogue the runtime
 * ships), and with `familyRules` (the catalogue the runtime ships) the rules
 * between the index's families and the rows (`checkFamilyRules`). A test
 * fixture is held to neither: its families may name rows in files its index
 * does not list.
 */
export function readCatalogueSourceDir(
  dir: string,
  options: { requireGrades?: boolean; familyRules?: boolean } = {},
): FormatResult<{ index: IndexSource; files: Map<string, unknown> }> {
  const index = readIndexSource(parseJsonc(readFileSync(join(dir, "index.jsonc"), "utf8")));
  if (!index.ok) {
    return { ok: false, errors: index.errors.map((error) => `${dir}: ${error}`) };
  }
  const files = new Map<string, unknown>();
  const errors: string[] = [];
  for (const provider of index.value.providers) {
    const raw = parseJsonc(readFileSync(join(dir, `${provider}.jsonc`), "utf8"));
    errors.push(...checkSourceProviderFile(provider, raw, options).map((error) => `${dir}: ${error}`));
    files.set(provider, raw);
  }
  if (options.familyRules) {
    errors.push(
      ...checkFamilyRules(relativeCostInputFromSources(index.value, files)).map((error) => `${dir}: ${error}`),
    );
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: { index: index.value, files } };
}

/**
 * `text` as a template literal holding exactly its characters. A template
 * literal, not a quoted string, because the formatter leaves its contents
 * alone (a quoted string full of double quotes is requoted), so the generated
 * module is already formatted and stays byte for byte what this writes.
 */
function templateLiteral(text: string): string {
  return `\`${text.replaceAll("\\", "\\\\").replaceAll("`", "\\`").replaceAll("${", "\\${")}\``;
}

/** A provider id as an object key: bare when it is an identifier, quoted otherwise (as the formatter writes it). */
function objectKey(id: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(id) ? id : JSON.stringify(id);
}

/** The generated module's text for a published catalogue and the public key. */
export function bundledCatalogueModuleText(published: PublishedCatalogue, publicKeyPem: string): string {
  return [
    "// GENERATED FILE. DO NOT EDIT.",
    "//",
    "// The model catalogue this build ships, as its published bytes: the index, each",
    "// provider file, and the public key a downloaded catalogue must be signed with.",
    "// It is generated from the JSONC in src/catalog/models/ and src/catalog/public-key.pem.",
    "// Edit those, then regenerate this file from runtime/ with",
    "//",
    `//   ${REGENERATE_BUNDLED_CATALOGUE}`,
    "//",
    "// The sync test, the publish gate and the build fail when it is out of date.",
    "",
    `export const BUNDLED_CATALOGUE_INDEX_BYTES = ${templateLiteral(published.indexBytes)};`,
    "",
    "export const BUNDLED_CATALOGUE_PROVIDER_BYTES: Readonly<Record<string, string>> = {",
    ...published.providers.map((provider) => `  ${objectKey(provider.id)}: ${templateLiteral(provider.bytes)},`),
    "};",
    "",
    `export const BUNDLED_CATALOGUE_PUBLIC_KEY_PEM = ${templateLiteral(publicKeyPem)};`,
    "",
  ].join("\n");
}

/** The generated module's text for a source directory: what `lock.mjs --write` writes. */
export function generateBundledCatalogueModule(sourceDir: string): FormatResult<string> {
  // Only the shipped catalogue is bundled, so it is held to every authored rule.
  const sources = readCatalogueSourceDir(sourceDir, { requireGrades: true, familyRules: true });
  if (!sources.ok) {
    return sources;
  }
  const published = buildPublishedCatalogue(sources.value.index, sources.value.files);
  const publicKeyPem = readFileSync(cataloguePublicKeySourcePath(sourceDir), "utf8");
  return { ok: true, value: bundledCatalogueModuleText(published, publicKeyPem) };
}

/** Problems when a source directory's generated module is missing or is not what its JSONC generates. */
export function checkBundledCatalogueModule(sourceDir: string): string[] {
  const expected = generateBundledCatalogueModule(sourceDir);
  if (!expected.ok) {
    return expected.errors;
  }
  const file = bundledCatalogueModulePath(sourceDir);
  let actual: string | undefined;
  try {
    actual = readFileSync(file, "utf8");
  } catch {
    actual = undefined;
  }
  if (actual === expected.value) {
    return [];
  }
  return [
    `${file} ${actual === undefined ? "is missing" : "is out of date: it is not what the JSONC generates"}. ` +
      `Regenerate it from runtime/ with \`${REGENERATE_BUNDLED_CATALOGUE}\` (after raising the revision, if the content changed).`,
  ];
}
