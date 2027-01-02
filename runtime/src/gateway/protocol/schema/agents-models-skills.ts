import { Type } from "@sinclair/typebox";
import { ACCOUNT_YES_VIAS } from "../../../canon/account-routability.js";
import { AGENT_EXECUTION_KINDS, type AgentExecutionKind } from "../../../canon/agent-execution-kind.js";
import { AVAILABILITY_REASON_CODES, type AvailabilityReasonCode } from "../../../canon/availability-verdict.js";
import { BILLING_PHRASES, type BillingPhrase } from "../../../canon/billing-phrase.js";
import { DECIDING_LEVELS, type DecidingLevel } from "../../../canon/model-routability.js";
import { ROUTING_KINDS, type RoutingKind } from "../../../canon/routing-kinds.js";
import { NonEmptyString } from "./primitives.js";

/**
 * The execution-kind vocabulary on the wire, built FROM the canon list rather
 * than restated beside it. `Type.Unsafe` is what keeps both halves true at
 * once: the runtime schema is generated from the canon array, and the static
 * type the client reads is the canon union instead of the bare `string` a
 * mapped `Type.Union` would infer. `agent-execution-kind.protocol-parity.test.ts`
 * beside the canon module fails if this ever drifts back into a literal list.
 */
const AgentExecutionKindSchema = Type.Unsafe<AgentExecutionKind>(
  Type.Union(AGENT_EXECUTION_KINDS.map((kind) => Type.Literal(kind))),
);

/**
 * The routing experience's vocabularies on the wire (section 05), built from
 * their canon lists as the execution kinds above are: the kinds an account's
 * place and a model's switch are kept for, how a row bills, and the level that
 * decided a row. The UI keeps copies pinned by the parity tests of the lanes
 * that draw them.
 */
export const RoutingKindSchema = Type.Unsafe<RoutingKind>(Type.Union(ROUTING_KINDS.map((kind) => Type.Literal(kind))));
export const BillingPhraseSchema = Type.Unsafe<BillingPhrase>(
  Type.Union(BILLING_PHRASES.map((phrase) => Type.Literal(phrase))),
);
export const DecidingLevelSchema = Type.Unsafe<DecidingLevel>(
  Type.Union(DECIDING_LEVELS.map((level) => Type.Literal(level))),
);
export const AccountPlaceSchema = Type.Union([Type.Literal("routable"), Type.Literal("not_routable")]);
export const AvailabilityReasonCodeSchema = Type.Unsafe<AvailabilityReasonCode>(
  Type.Union(AVAILABILITY_REASON_CODES.map((code) => Type.Literal(code))),
);
export const ModelChoiceVerdictSchema = Type.Object(
  {
    automatic: Type.Boolean(),
    pickable: Type.Boolean(),
    enabled: Type.Boolean(),
    canBill: Type.Boolean(),
    billingPhrase: BillingPhraseSchema,
    reason: AvailabilityReasonCodeSchema,
    explanation: Type.String(),
    retryAt: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
export const ModelChoiceServedBySchema = Type.Object(
  {
    profileId: NonEmptyString,
    label: NonEmptyString,
    billing: BillingPhraseSchema,
    /** The plan that serves the model, by name, when its provider or its router says which. */
    plan: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);
export const ModelChoiceServingRefusalSchema = Type.Object(
  {
    code: Type.Literal("only_when_picked"),
    message: NonEmptyString,
    placedLabel: Type.Optional(NonEmptyString),
    keptOutLabel: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

/** One grade: a whole number from 0 to 10. */
const GradeSchema = Type.Integer({ minimum: 0, maximum: 10 });
/** Where a global grade comes from. */
const GradeEvidenceSchema = Type.Union([Type.Literal("independent"), Type.Literal("maker-reported")]);

export const ModelChoiceSchema = Type.Object(
  {
    id: NonEmptyString,
    name: NonEmptyString,
    provider: NonEmptyString,
    contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
    reasoning: Type.Optional(Type.Boolean()),
    maxTokens: Type.Optional(Type.Integer({ minimum: 1 })),
    input: Type.Optional(Type.Array(Type.String())),
    /** Role suitability grades (Model Router roles) -- drives picker badges/red warnings. */
    capabilities: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Union([Type.Literal("native"), Type.Literal("limited"), Type.Literal("unsupported")]),
      ),
    ),
    /** Display metadata from the curated catalogue (single source of truth). */
    releasedAt: Type.Optional(Type.String()),
    tagline: Type.Optional(Type.String()),
    description: Type.Optional(Type.String()),
    /** The provider's default pick; shown as "Recommended" and leads implicit routing. */
    recommended: Type.Optional(Type.Boolean()),
    /** Knowledge cutoff as the provider publishes it: YYYY-MM or YYYY-MM-DD. */
    knowledgeCutoff: Type.Optional(Type.String()),
    /** The provider's announced shutdown date, YYYY-MM-DD. */
    retiresOn: Type.Optional(Type.String()),
    /** The model's own page (https): the picker's "Learn more". */
    docs: Type.Optional(Type.String()),
    /**
     * The curated catalogue's grades, 0 to 10 on one scale, in two groups.
     * `global`: the model itself across every provider (overall, reasoning,
     * coding, agent, and the reference speed on its maker's own API), with the
     * evidence for each grade. `provider`: the model on this provider (power at
     * the default effort, cost from the list price, speed at the model's
     * quickest setting, relative cost against the provider's other models) and
     * any speed facts. A group the catalogue does not have is absent.
     */
    grades: Type.Optional(
      Type.Object(
        {
          global: Type.Optional(
            Type.Object(
              {
                family: NonEmptyString,
                name: NonEmptyString,
                overall: Type.Optional(GradeSchema),
                reasoning: Type.Optional(GradeSchema),
                coding: Type.Optional(GradeSchema),
                agent: Type.Optional(GradeSchema),
                speed: Type.Optional(GradeSchema),
                evidence: Type.Object(
                  {
                    overall: Type.Optional(GradeEvidenceSchema),
                    reasoning: Type.Optional(GradeEvidenceSchema),
                    coding: Type.Optional(GradeEvidenceSchema),
                    agent: Type.Optional(GradeEvidenceSchema),
                  },
                  { additionalProperties: false },
                ),
                reference: Type.Optional(NonEmptyString),
              },
              { additionalProperties: false },
            ),
          ),
          provider: Type.Optional(
            Type.Object(
              {
                power: GradeSchema,
                cost: Type.Optional(GradeSchema),
                speed: GradeSchema,
                relativeCost: Type.Optional(GradeSchema),
                relativeCostBasis: Type.Optional(
                  Type.Union([
                    Type.Literal("price"),
                    Type.Literal("plan-rate"),
                    Type.Literal("maker-price"),
                    Type.Literal("estimate"),
                  ]),
                ),
                tokensPerSecond: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
                timeToFirstToken: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
                speedBasis: Type.Optional(
                  Type.Union([
                    Type.Literal("measured"),
                    Type.Literal("claim"),
                    Type.Literal("borrowed"),
                    Type.Literal("estimate"),
                  ]),
                ),
              },
              { additionalProperties: false },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    /** Provider auth is available, including enabled keyless runtime providers. */
    connected: Type.Optional(Type.Boolean()),
    /** How the row bills, in one of the five phrases (canon `billing-phrase.ts`). */
    billing: Type.Optional(BillingPhraseSchema),
    /** The level that decided whether Player One may use the row by itself: off, allowed, the account, blocked, or nothing above. */
    decidedBy: Type.Optional(DecidingLevelSchema),
    /** The catalogue marks the row, or the catalogue row a router row matches, by hand only: picked by name, never by Auto. */
    manualOnly: Type.Optional(Type.Boolean()),
    /** Whether the row is a chat model; the catalogue grades image generators, decision models and other specialists out of chat. */
    chatCapable: Type.Optional(Type.Boolean()),
    /** A router row's canonical `<provider>/<modelId>` in the signed catalogue, when it maps to one. */
    canonicalRef: Type.Optional(NonEmptyString),
    /** Display-only canonical maker provider id for an unmapped router row (from `/v1/models` `owned_by`). */
    maker: Type.Optional(NonEmptyString),
    /**
     * The "via" tag: the one service behind a router that serves this row, when the router names its plan and it
     * is not the maker's own company (Antigravity serving Claude). `kind` carries the upstream's id in `routers`.
     */
    upstream: Type.Optional(
      Type.Object({ kind: NonEmptyString, label: NonEmptyString }, { additionalProperties: false }),
    ),
    /** Ids of the router's upstreams that serve this row, into the reply's `routers` block. */
    upstreams: Type.Optional(Type.Array(NonEmptyString)),
    /** Unified availability verdict from `evaluateAvailability` (D-1203 shared wire contract). */
    verdict: Type.Optional(ModelChoiceVerdictSchema),
    /** True whenever `!verdict.enabled` (D-1203 shared wire contract). */
    off: Type.Optional(Type.Boolean()),
    /** Which account will answer this model in this chat, from the #1049 order and partition (T-1207). */
    servedBy: Type.Optional(ModelChoiceServedBySchema),
    /** Refusal when the placed account cannot serve and only kept-out accounts remain (T-1207). */
    servingRefusal: Type.Optional(ModelChoiceServingRefusalSchema),
    /** Option A effort-to-id dispatch map when effort-suffixed variants fold into one row. */
    effortVariants: Type.Optional(Type.Record(NonEmptyString, NonEmptyString)),
    /** Underlying sibling model ids folded into this display row (includes `id`). */
    foldedIds: Type.Optional(Type.Array(NonEmptyString)),
  },
  { additionalProperties: false },
);

export const AgentSummarySchema = Type.Object(
  {
    id: NonEmptyString,
    name: Type.Optional(NonEmptyString),
    identity: Type.Optional(
      Type.Object(
        {
          name: Type.Optional(NonEmptyString),
          theme: Type.Optional(NonEmptyString),
          emoji: Type.Optional(NonEmptyString),
          avatar: Type.Optional(NonEmptyString),
          avatarUrl: Type.Optional(NonEmptyString),
        },
        { additionalProperties: false },
      ),
    ),
    /**
     * What executes this agent's turns, as `listAgentsForGateway` resolved it.
     *
     * Optional because ABSENT IS A REAL ANSWER and the consequential one: the
     * gateway leaves it off an id it cannot classify, and a client must then
     * withhold whatever it would only offer a local agent. It is not a hint the
     * client may default -- the field decides the roster's shared badge, the
     * controls a shared agent's page hides, and whether the composer says a
     * message leaves this instance.
     */
    executionKind: Type.Optional(AgentExecutionKindSchema),
    /** A harness agent's harness and its settings; absent for every other agent. */
    harness: Type.Optional(
      Type.Object(
        {
          id: NonEmptyString,
          /** The harness's name as the pages say it, from its definition. */
          displayName: NonEmptyString,
          /** Where the UI serves the harness's mark from; absent for a harness with none. */
          logo: Type.Optional(NonEmptyString),
          /** The colour its composed picture is drawn on; absent for a harness whose picture is not composed from a mark. */
          avatarTint: Type.Optional(NonEmptyString),
          /** One of the two agents every installation has, which cannot be deleted. */
          seeded: Type.Boolean(),
          machine: Type.Union([NonEmptyString, Type.Null()]),
          /** Its home on this installation, absolute; absent when it runs on a paired computer. */
          home: Type.Optional(NonEmptyString),
          /** What it may change, as `agent-harness/scope.ts` reads the two columns below. */
          mayChange: Type.Union([Type.Literal("nothing"), Type.Literal("folder"), Type.Literal("anything")]),
          reach: Type.Union([Type.Literal("folder"), Type.Literal("computer")]),
          readOnly: Type.Boolean(),
          model: Type.Union([NonEmptyString, Type.Null()]),
          models: Type.Array(NonEmptyString),
          mcpServers: Type.Array(NonEmptyString),
          /** Its default effort, in its harness's own words, or null for its harness's own (`rosterHarnessOf`). */
          effort: Type.Union([NonEmptyString, Type.Null()]),
          /** Its routing profile, or null for its harness's built-in one (`builtInRoutingProfile`). */
          routingProfile: Type.Union([NonEmptyString, Type.Null()]),
          builtInRoutingProfile: NonEmptyString,
          /** Shared machine-seat lock held by each live session process, or null when unset. */
          seat: Type.Optional(
            Type.Union([
              Type.Object(
                {
                  resource: NonEmptyString,
                  seats: Type.Integer({ minimum: 1, maximum: 1000 }),
                  onFull: Type.Union([Type.Literal("queue"), Type.Literal("refuse")]),
                  waitMinutes: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 1440 })),
                },
                { additionalProperties: false },
              ),
              Type.Null(),
            ]),
          ),
          /** A harness on the person's own sign-in on its computer, which takes no routing profile; absent for any other. */
          ownSignIn: Type.Optional(Type.Literal(true)),
          /**
           * For a harness on its own sign-in: the folder under its computer account's home its CLI runs in, so its
           * sign-in is its own; absent for that account's own home.
           */
          signInHome: Type.Optional(NonEmptyString),
        },
        { additionalProperties: false },
      ),
    ),
    /** Plain notice for an agent whose stored harness this image no longer runs; absent for every other agent. */
    unavailableHarnessNotice: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const AgentsListParamsSchema = Type.Object({}, { additionalProperties: false });

export const AgentsListResultSchema = Type.Object(
  {
    defaultId: NonEmptyString,
    mainKey: NonEmptyString,
    scope: Type.Union([Type.Literal("per-sender"), Type.Literal("global")]),
    agents: Type.Array(AgentSummarySchema),
  },
  { additionalProperties: false },
);

export const AgentsCreateParamsSchema = Type.Object(
  {
    name: NonEmptyString,
    workspace: NonEmptyString,
    emoji: Type.Optional(Type.String()),
    avatar: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const AgentsCreateResultSchema = Type.Object(
  {
    ok: Type.Literal(true),
    agentId: NonEmptyString,
    name: NonEmptyString,
    workspace: NonEmptyString,
  },
  { additionalProperties: false },
);

export const AgentsUpdateParamsSchema = Type.Object(
  {
    agentId: NonEmptyString,
    name: Type.Optional(NonEmptyString),
    workspace: Type.Optional(NonEmptyString),
    model: Type.Optional(NonEmptyString),
    avatar: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const AgentsUpdateResultSchema = Type.Object(
  {
    ok: Type.Literal(true),
    agentId: NonEmptyString,
  },
  { additionalProperties: false },
);

export const AgentsDeleteParamsSchema = Type.Object(
  {
    agentId: NonEmptyString,
    deleteFiles: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const AgentsDeleteResultSchema = Type.Object(
  {
    ok: Type.Literal(true),
    agentId: NonEmptyString,
    removedBindings: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export const AgentsFileEntrySchema = Type.Object(
  {
    name: NonEmptyString,
    path: NonEmptyString,
    missing: Type.Boolean(),
    size: Type.Optional(Type.Integer({ minimum: 0 })),
    updatedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
    content: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const AgentsFilesListParamsSchema = Type.Object(
  {
    agentId: NonEmptyString,
  },
  { additionalProperties: false },
);

export const AgentsFilesListResultSchema = Type.Object(
  {
    agentId: NonEmptyString,
    workspace: NonEmptyString,
    files: Type.Array(AgentsFileEntrySchema),
  },
  { additionalProperties: false },
);

export const AgentsFilesGetParamsSchema = Type.Object(
  {
    agentId: NonEmptyString,
    name: NonEmptyString,
  },
  { additionalProperties: false },
);

export const AgentsFilesGetResultSchema = Type.Object(
  {
    agentId: NonEmptyString,
    workspace: NonEmptyString,
    file: AgentsFileEntrySchema,
  },
  { additionalProperties: false },
);

export const AgentsFilesSetParamsSchema = Type.Object(
  {
    agentId: NonEmptyString,
    name: NonEmptyString,
    content: Type.String(),
  },
  { additionalProperties: false },
);

export const AgentsFilesSetResultSchema = Type.Object(
  {
    ok: Type.Literal(true),
    agentId: NonEmptyString,
    workspace: NonEmptyString,
    file: AgentsFileEntrySchema,
  },
  { additionalProperties: false },
);

export const ModelsListParamsSchema = Type.Object(
  {
    poolId: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

// ── Model Router (routing.*) ───────────────────────────────────────────────
// Wire shapes stay permissive (Type.Unknown) for the routing table / chain
// payloads; the handlers validate those precisely with the Zod write-boundary
// schemas (zod-schema.model-routing.ts) before any store write, so error
// messages come from one source of truth.

export const RoutingGetParamsSchema = Type.Object({}, { additionalProperties: false });

export const RoutingEligibleHarnessesParamsSchema = Type.Object(
  {
    entry: Type.Optional(NonEmptyString),
    agentId: Type.Optional(NonEmptyString),
    projectId: Type.Optional(NonEmptyString),
    poolId: Type.Optional(NonEmptyString),
    requestedFrom: Type.Optional(NonEmptyString),
    requestedRunId: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const RoutingSetParamsSchema = Type.Object(
  {
    table: Type.Unknown(),
  },
  { additionalProperties: false },
);

export const RoutingModelSetIgnoredParamsSchema = Type.Object(
  {
    modelKey: NonEmptyString,
    ignored: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const RoutingModelSetNotRoutableParamsSchema = Type.Object(
  {
    modelKey: NonEmptyString,
    notRoutable: Type.Boolean(),
  },
  { additionalProperties: false },
);

/** A kind's two lists, as the page writes them: row keys in order. Only the kinds with lists are accepted by the handler. */
export const RoutingKindSetParamsSchema = Type.Object(
  {
    kind: NonEmptyString,
    routable: Type.Array(NonEmptyString, { maxItems: 500 }),
    notRoutable: Type.Array(NonEmptyString, { maxItems: 500 }),
  },
  { additionalProperties: false },
);

/**
 * A kind's ORDER, written apart from its models' switches (routing experience):
 * the rows in the order the operator drew them, first to last. It sets no
 * switch, so a drag never marks a row as placed. Only the kinds with a list are
 * accepted by the handler.
 */
export const RoutingKindOrderSetParamsSchema = Type.Object(
  {
    kind: RoutingKindSchema,
    order: Type.Array(NonEmptyString, { maxItems: 500 }),
  },
  { additionalProperties: false },
);

/**
 * One model's switch for one kind: "always" allows it (used automatically even
 * when its account is kept out for the kind), "never" blocks it, "off" turns it
 * off for the kind (it serves nothing there, named or not; every kind but
 * chat), null takes the switch away so it follows its account. The operator's
 * call to allow one that can bill or to turn one back on (the handler asks the
 * caller to be the operator), free to block or turn off.
 */
export const RoutingModelSetSwitchParamsSchema = Type.Object(
  {
    kind: RoutingKindSchema,
    modelKey: NonEmptyString,
    switch: Type.Union([Type.Literal("always"), Type.Literal("never"), Type.Literal("off"), Type.Null()]),
    /**
     * With "always", for a model that bills and waits for its own yes: the accounts the page's question was about, as the
     * row's `allowAccounts` gave them. The yes is recorded on these alone: one that changed since is left out, and with none left nothing is written.
     */
    accounts: Type.Optional(
      Type.Array(
        Type.Object({ id: NonEmptyString, setAt: Type.Optional(NonEmptyString) }, { additionalProperties: false }),
      ),
    ),
  },
  { additionalProperties: false },
);
/**
 * The instance switch "Agents can ask to use models outside routing"
 * (canon/agent-model-choice.ts). Only the operator turns it on; an agent's call
 * may turn it off, and is refused turning it on.
 */
export const RoutingAgentsMayAskSetParamsSchema = Type.Object(
  {
    on: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const RoutingKindWriteResultSchema = Type.Object(
  {
    ok: Type.Literal(true),
    kind: RoutingKindSchema,
    changed: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const RoutingKindResetParamsSchema = Type.Object(
  {
    kind: NonEmptyString,
  },
  { additionalProperties: false },
);

export const RoutingTestParamsSchema = Type.Object(
  {
    context: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: false },
);

export const RoutingProvidersParamsSchema = Type.Object({}, { additionalProperties: false });

export const RoutingFlagshipsParamsSchema = Type.Object({}, { additionalProperties: false });

export const RoutingSessionGetParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
  },
  { additionalProperties: false },
);

export const RoutingSessionSetParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
    /** A ListRef ({list} | {models}) to set, or null/absent to clear. */
    use: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: false },
);

export const RoutingActivateParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
    use: Type.Unknown(),
    owner: NonEmptyString,
    role: Type.Optional(NonEmptyString),
    ttlMs: Type.Optional(Type.Integer({ minimum: 1 })),
    reason: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const RoutingDeactivateParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
    owner: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

// ── Providers store (providers.*) ──────────────────────────────────────────
// Connection-only provider records live in the runtime SQLite store
// (src/agents/providers/store.ts), never in config and never with credentials.
// The record payload stays permissive (Type.Unknown) on the wire; the handler
// validates it precisely with the Zod write-boundary schema
// (agents/providers/schema.ts) and rejects any credential-ish field before any
// store write.

export const ProvidersListParamsSchema = Type.Object({}, { additionalProperties: false });

export const ProvidersGetParamsSchema = Type.Object(
  {
    id: NonEmptyString,
  },
  { additionalProperties: false },
);

export const ProvidersSetParamsSchema = Type.Object(
  {
    provider: Type.Unknown(),
  },
  { additionalProperties: false },
);

export const ProvidersDeleteParamsSchema = Type.Object(
  {
    id: NonEmptyString,
    /**
     * The fingerprint a `references_left` answer gave: disconnect although harness agents, cron jobs, chats, routing
     * or settings still name the connection. Taken only while that exact list stands.
     */
    acknowledgeReferences: Type.Optional(NonEmptyString),
    /**
     * Remove Player One AI's plan accounts with it (A-1201-11). Without it, a provider holding a plan account answers
     * `player_one_plan_remove_confirm` and removes nothing: Player One AI may be the only AI.
     */
    confirmPlayerOnePlanRemove: Type.Optional(Type.Boolean()),
    /**
     * Pool ids the caller confirms disconnecting this provider's accounts from (D-1207 / T-1208). Must match the live
     * pools in `routing.db` at delete time, or the call refuses with `pool_disconnect_confirm`.
     */
    confirmPoolIds: Type.Optional(Type.Array(NonEmptyString)),
    /**
     * Exact `1p.json` entry paths (`models.providers.<id>`, `auth.profiles.*`, `auth.order.*`) the caller confirms
     * removing with this disconnect (T-1209). Must match the live entries in `1p.json`, or the call refuses with
     * `config_entries_remove_confirm`.
     */
    confirmConfigEntries: Type.Optional(Type.Array(NonEmptyString)),
  },
  { additionalProperties: false },
);

export const ProvidersSetEnabledParamsSchema = Type.Object(
  {
    id: NonEmptyString,
    enabled: Type.Boolean(),
  },
  { additionalProperties: false },
);

// Per-provider ACCOUNT (auth-profile) failover order: `order` is the ordered
// list of profile ids (e.g. ["anthropic:default", "anthropic:work"]) for one
// provider. Drives resolveAuthProfileOrder -> the model-fallback engine's
// credential rotation. An empty `order` clears the explicit order (back to the
// default round-robin). The provider-level order is the routing store's `providerOrder`.
export const ProvidersSetAccountOrderParamsSchema = Type.Object(
  {
    provider: NonEmptyString,
    order: Type.Array(NonEmptyString),
  },
  { additionalProperties: false },
);

/** Operator-defined display name for one provider account. Null clears it. */
export const ProvidersSetAccountNameParamsSchema = Type.Object(
  {
    profileId: NonEmptyString,
    name: Type.Union([Type.String({ maxLength: 64 }), Type.Null()]),
  },
  { additionalProperties: false },
);

/** Operator disable for one provider account: inactive for a duration or,
 * with durationMs omitted, permanently until re-enabled (canon availability,
 * rulings 19/21). Distinct from failure cooldowns and from fault injection. */
export const ProvidersSetAccountDisabledParamsSchema = Type.Object(
  {
    profileId: NonEmptyString,
    /** Milliseconds from now (1 minute to 1 year); omitted = permanent. */
    durationMs: Type.Optional(Type.Number({ minimum: 60_000, maximum: 31_536_000_000 })),
    note: Type.Optional(Type.String({ maxLength: 200 })),
  },
  { additionalProperties: false },
);

export const ProvidersClearAccountDisabledParamsSchema = Type.Object(
  {
    profileId: NonEmptyString,
  },
  { additionalProperties: false },
);

/**
 * Where the operator places one account: `routable` is picked by Player One by
 * itself and used as failover, `not_routable` only when chosen on purpose, and
 * null takes the account back to the default (canon/account-routability.ts).
 */
export const ProvidersSetAccountPlaceParamsSchema = Type.Object(
  {
    profileId: NonEmptyString,
    /** The kind the place is for; chat when left out (the one place there was before). */
    kind: Type.Optional(RoutingKindSchema),
    place: Type.Union([Type.Literal("routable"), Type.Literal("not_routable"), Type.Null()]),
    /**
     * How the use billed as the page showed it when the operator confirmed, or `"not_asked"` when
     * the page asked no question. Checked on moves up when the use can add to a bill.
     */
    shown: Type.Optional(Type.Union([BillingPhraseSchema, Type.Literal("not_asked")])),
  },
  { additionalProperties: false },
);

/**
 * What a place write answers: the place now standing for the kind, and, when
 * switching the provider's last account off for the kind also switched off the
 * models allowed one by one, which ones ("the page says how many").
 */
export const ProvidersSetAccountPlaceResultSchema = Type.Object(
  {
    ok: Type.Literal(true),
    profileId: NonEmptyString,
    kind: RoutingKindSchema,
    place: Type.Union([AccountPlaceSchema, Type.Null()]),
    clearedAllowed: Type.Array(NonEmptyString),
  },
  { additionalProperties: false },
);

/** One row of an account's Used for answer: a kind it serves, its place, and how the use bills. */
export const AccountUsedForRowSchema = Type.Object(
  {
    kind: RoutingKindSchema,
    place: AccountPlaceSchema,
    /** Used automatically for the kind (the place is routable). */
    routable: Type.Boolean(),
    phrase: BillingPhraseSchema,
    /** The phrase can add to a bill: switching it on asks once. */
    canBill: Type.Boolean(),
    /** Models of the account set to Pay per use start with the use, so switching it on is the operator's. */
    startsPerUseModels: Type.Optional(Type.Literal(true)),
    /** What the default proposes, while the last step of adding the account is open. */
    proposed: Type.Optional(AccountPlaceSchema),
    /** The use bills and is held off until the last step confirms it. */
    held: Type.Optional(Type.Literal(true)),
    /** The last step is open beside the free trial, which ends once this account is on for chat. */
    endsTrial: Type.Optional(Type.Literal(true)),
    reason: Type.Optional(Type.Literal("placed_not_routable")),
    /** The provider's models the operator turned off for the kind, on the kind's page: they serve nothing there. */
    turnedOff: Type.Optional(Type.Array(NonEmptyString)),
    /** The level of the rule that decided the row: the account's place, or nothing above it. */
    decidedBy: Type.Optional(DecidingLevelSchema),
    /**
     * Why a use is off: the last step holds it, it can bill and waits for the operator's OK (no recorded yes), a plan
     * covers the kind, it was placed off, or the account is switched off in Arc (used for nothing).
     */
    why: Type.Optional(
      Type.Union([
        Type.Literal("held"),
        Type.Literal("needs_ok"),
        Type.Literal("plan_covers"),
        Type.Literal("placed_off"),
        Type.Literal("not_used_in_arc"),
      ]),
    ),
    /** The operator's yes to this use, when one is recorded (canon `AccountYes`). */
    allowed: Type.Optional(
      Type.Object(
        {
          by: Type.Union([Type.Literal("operator"), Type.Literal("upgrade")]),
          at: Type.Number(),
          via: Type.Union(ACCOUNT_YES_VIAS.map((via) => Type.Literal(via))),
          phrase: BillingPhraseSchema,
        },
        { additionalProperties: false },
      ),
    ),
    /** The plan accounts that cover the kind, when `why` is `plan_covers` (profile ids). */
    coveredBy: Type.Optional(Type.Array(NonEmptyString)),
    /** A plan whose models run on this key and are used automatically, while its per-use models wait for a yes. */
    planInUse: Type.Optional(
      Type.Object({ provider: NonEmptyString, label: NonEmptyString }, { additionalProperties: false }),
    ),
    /** The key is stored as this plan's and its per-use models have no yes: switching the use on asks about them apart. */
    perUseAsk: Type.Optional(Type.Object({ plan: NonEmptyString }, { additionalProperties: false })),
    /** Where the account's provider comes in the kind's order of providers, 1 first, while the use is on. */
    position: Type.Optional(Type.Integer({ minimum: 1 })),
    /** The use is on, but the operator's switches leave none of the provider's models used automatically for it. */
    modelsOff: Type.Optional(Type.Literal(true)),
    /** The use can't add to a bill, but these models of the account, set to Pay per use, are used automatically for it. */
    billingModels: Type.Optional(Type.Array(NonEmptyString)),
    /** On chat's row, whatever its place: a coding harness uses the account in a way that can add to a bill. */
    harnessBills: Type.Optional(Type.Literal(true)),
    /** On chat's row: a coding harness may pay with the account, but its or a project's pools can't be read. */
    harnessUnread: Type.Optional(Type.Literal(true)),
    /** The use is on and in the plan, whose provider charges for use beyond what the plan includes. */
    chargesPastPlan: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: false },
);

/** A provider's own words for the plan question (its catalogue entry's `account.planWords`): all of them or none. */
const PlanWordsSchema = Type.Object(
  {
    label: NonEmptyString,
    on: NonEmptyString,
    off: NonEmptyString,
    fact: NonEmptyString,
    answeredOn: NonEmptyString,
    answeredOff: NonEmptyString,
    asks: NonEmptyString,
  },
  { additionalProperties: false },
);

/** The Used for answer for one account: a row for each kind it serves. The page draws it and derives none of it. */
export const ProvidersUsedForParamsSchema = Type.Object({ profileId: NonEmptyString }, { additionalProperties: false });
export const ProvidersUsedForResultSchema = Type.Object(
  {
    ok: Type.Literal(true),
    profileId: NonEmptyString,
    /** The last step of adding the account is still open: its uses that can bill are held off. */
    stepOpen: Type.Boolean(),
    /**
     * The operator has still to say whether the account is on a plan: how its uses bill, and which start on, with
     * either answer. Not on a plan, a use another plan covers starts off: `coveredBy` names those accounts, by kind.
     */
    planQuestion: Type.Optional(
      Type.Object(
        {
          on: NonEmptyString,
          off: NonEmptyString,
          onKinds: Type.Array(NonEmptyString),
          offKinds: Type.Array(NonEmptyString),
          coveredBy: Type.Optional(Type.Record(NonEmptyString, Type.Array(NonEmptyString))),
          words: Type.Optional(PlanWordsSchema),
        },
        { additionalProperties: false },
      ),
    ),
    /**
     * The saved answer to that question, for an account that is asked about it and has one, so the operator can correct
     * it (`providers.confirmPlaces` with `accountPlanWas`): how its uses bill with either answer, and by kind the plan
     * accounts that cover a use when it is not on one. Never with `planQuestion`.
     */
    planAnswer: Type.Optional(
      Type.Object(
        {
          onPlan: Type.Boolean(),
          /** Whether anyone said so: false for an account that only counts as on a plan. */
          answered: Type.Boolean(),
          on: NonEmptyString,
          off: NonEmptyString,
          coveredBy: Type.Optional(Type.Record(NonEmptyString, Type.Array(NonEmptyString))),
          words: Type.Optional(PlanWordsSchema),
        },
        { additionalProperties: false },
      ),
    ),
    /** Switching the account on for chat ends the free trial, whether or not the last step is open. */
    chatEndsTrial: Type.Optional(Type.Literal(true)),
    rows: Type.Array(AccountUsedForRowSchema),
    /**
     * A sign-in held on a computer (credential type `machine`): the one harness whose agents use it (`antigravity`).
     * Its `rows` are empty, since it serves no kind of Arc's; the page draws one row for that harness instead.
     */
    onlyHarness: Type.Optional(NonEmptyString),
    /** The account's key was linked without a check when it was connected (canon `account-key-check.ts`). */
    keyUnchecked: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: false },
);

/**
 * Sets one sign-in account's "Let my agents use it" switch from Accounts (A-1127-11, canon `agent-use.ts`): the
 * operator's own connection alone, recorded as set by the operator.
 */
export const ProvidersSetAgentUseParamsSchema = Type.Object(
  {
    profileId: NonEmptyString,
    allowed: Type.Boolean(),
  },
  { additionalProperties: false },
);

/**
 * Sets one of an account's use switches from Accounts (Use in Arc, T-1206, canon `account-use.ts`): "Use in Arc"
 * (`arc`), "Let my agents use it" (`agents`), "Unattended work" (`unattended`) or "Other people's use" (`others`). The
 * operator's own connection alone, recorded as set by the operator.
 */
export const ProvidersSetAccountUseParamsSchema = Type.Object(
  {
    profileId: NonEmptyString,
    kind: Type.Union([Type.Literal("arc"), Type.Literal("agents"), Type.Literal("unattended"), Type.Literal("others")]),
    allowed: Type.Boolean(),
  },
  { additionalProperties: false },
);

/**
 * Uses one of the limit resets a provider granted an account, which can't be undone. The operator's own connection
 * alone, after a confirm. The caller makes `attemptId` and sends the same one to repeat an unconfirmed attempt.
 */
export const ProvidersUseLimitResetParamsSchema = Type.Object(
  {
    profileId: NonEmptyString,
    resetId: Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" }),
    attemptId: Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" }),
  },
  { additionalProperties: false },
);

/**
 * Pauses or resumes one router account in its router, for every app on that router (Use in Arc, T-1206, step 4). The
 * operator's own connection alone, after a confirm.
 */
export const ProvidersPauseInRouterParamsSchema = Type.Object(
  {
    profileId: NonEmptyString,
    paused: Type.Boolean(),
  },
  { additionalProperties: false },
);

/**
 * Moves every place that names one provider connection onto another (router plan B-7, `agents/providers/retarget/`).
 * Without `fingerprint` it is the dry run and changes nothing; with the fingerprint a dry run returned it applies
 * exactly that plan. `from` may name a connection that is already removed.
 */
export const ProvidersRetargetParamsSchema = Type.Object(
  {
    from: NonEmptyString,
    to: NonEmptyString,
    fingerprint: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

const OwnerBillingModeSchema = Type.Union([
  Type.Literal("pay_per_use"),
  Type.Literal("flat_rate"),
  Type.Literal("free"),
]);

/**
 * Sets or clears the connection-wide default billing mode on a router or custom
 * connection from Admin -> Accounts (A-1129-01, D-1130). Strictly operator-only.
 */
export const ProvidersSetBillingParamsSchema = Type.Object(
  {
    profileId: NonEmptyString,
    mode: Type.Optional(Type.Union([OwnerBillingModeSchema, Type.Null()])),
    clearModelOverrides: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

/**
 * Sets or clears one per-model billing override on a router or custom
 * connection from Admin -> Accounts (A-1129-01, D-1130). Strictly operator-only.
 */
export const ProvidersSetModelBillingParamsSchema = Type.Object(
  {
    profileId: NonEmptyString,
    modelId: NonEmptyString,
    mode: Type.Union([OwnerBillingModeSchema, Type.Null()]),
  },
  { additionalProperties: false },
);

/**
 * Confirms the last step of adding an account: the places the person set for
 * the kinds it serves are stored, a held use not switched on stays off, and the
 * step closes. The operator's alone: an account an agent connected stays held,
 * with the step offered again, until they confirm it.
 */
export const ProvidersConfirmPlacesParamsSchema = Type.Object(
  {
    profileId: NonEmptyString,
    places: Type.Array(
      Type.Object({ kind: RoutingKindSchema, place: AccountPlaceSchema }, { additionalProperties: false }),
      {
        maxItems: 16,
      },
    ),
    /** The answer to `planQuestion` (`providers.usedFor`), needed while it is asked. */
    accountPlan: Type.Optional(Type.Boolean()),
    /** The saved answer the page showed (`planAnswer`), with the corrected one in `accountPlan`. */
    accountPlanWas: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export const ProvidersConfirmPlacesResultSchema = Type.Object(
  {
    ok: Type.Literal(true),
    profileId: NonEmptyString,
    closed: Type.Boolean(),
    /** The models allowed one by one that a corrected plan answer switched off, with a use it leaves off. */
    clearedAllowed: Type.Optional(Type.Array(NonEmptyString)),
    rows: Type.Array(AccountUsedForRowSchema),
  },
  { additionalProperties: false },
);

/**
 * Makes one account routable on the strength of a grant the routable-keys
 * notice minted, held only by the chat its button opened. The `providers`
 * tool's set_place is the caller: an agent may not move a key up on its own.
 */
export const ProvidersRedeemPlaceGrantParamsSchema = Type.Object(
  {
    profileId: NonEmptyString,
    grant: NonEmptyString,
  },
  { additionalProperties: false },
);

export const ProvidersTestParamsSchema = Type.Object(
  {
    /** Probe a stored provider by id, or pass an unsaved `provider` to test. */
    id: Type.Optional(NonEmptyString),
    provider: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: false },
);

export const ProvidersDiscoverParamsSchema = Type.Object(
  {
    /** Discover a stored provider's models by id, or pass an unsaved `provider`. */
    id: Type.Optional(NonEmptyString),
    provider: Type.Optional(Type.Unknown()),
    /**
     * A just-entered key for the pre-save confirm step. Used ONLY for this
     * discovery fetch and NEVER persisted -- the store credential-gate still
     * rejects any key inside `provider`. Omit it to discover a stored provider
     * with its auth-profiles key.
     */
    apiKey: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const ProvidersConnectParamsSchema = Type.Object(
  {
    /** Connection to save (no credential inside -- the store rejects keys). */
    provider: Type.Unknown(),
    /**
     * The API key for this provider. Stored as an `api_key` auth-profile via the
     * fail-safe locked writer; NEVER written into the connection/config. This is
     * the one place a credential is accepted on the providers surface, so the
     * method is admin-scoped.
     */
    apiKey: NonEmptyString,
    /**
     * Optional account label for the auth profile id (`<provider>:<label>`,
     * default "default"). A distinct label adds a SECOND account for the same
     * provider rather than overwriting the first -- the multi-instance path. The
     * provider id stays canonical, so the real provider extension's hooks apply
     * to every account.
     */
    profileLabel: Type.Optional(NonEmptyString),
    /**
     * A NEW key's uses that can bill start off until the last step of adding
     * confirms them (`providers.confirmPlaces`). The Add provider dialog and an
     * agent's connect pass it; without it the key takes the default at once, as
     * the command line does.
     */
    holdBillingUses: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const RouterUpstreamAccountStatusSchema = Type.Union([
  Type.Literal("active"),
  Type.Literal("cooling"),
  Type.Literal("blocked"),
  Type.Literal("needs-sign-in"),
  Type.Literal("disabled"),
  Type.Literal("error"),
]);

/**
 * One company and plan behind a router, with the router model ids it serves (plan-v2 B0), as `models.list` carries
 * it: how many accounts it has and the worst state among them, never the accounts (their labels are emails).
 */
export const RouterUpstreamSchema = Type.Object(
  {
    id: NonEmptyString,
    company: NonEmptyString,
    kind: Type.Union([
      Type.Literal("subscription"),
      Type.Literal("api"),
      Type.Literal("included"),
      Type.Literal("unknown"),
    ]),
    label: NonEmptyString,
    plan: Type.Optional(NonEmptyString),
    accountCount: Type.Integer({ minimum: 0 }),
    worstStatus: Type.Optional(RouterUpstreamAccountStatusSchema),
    models: Type.Array(NonEmptyString),
    source: Type.Union([Type.Literal("management"), Type.Literal("model-list"), Type.Literal("declared")]),
  },
  { additionalProperties: false },
);

export const ModelsListResultSchema = Type.Object(
  {
    models: Type.Array(ModelChoiceSchema),
    /** What is behind each router the list has rows from; a row names its upstreams by id. */
    routers: Type.Optional(
      Type.Array(
        Type.Object(
          { provider: NonEmptyString, upstreams: Type.Array(RouterUpstreamSchema) },
          { additionalProperties: false },
        ),
      ),
    ),
  },
  { additionalProperties: false },
);

export const SkillsStatusParamsSchema = Type.Object(
  {
    agentId: Type.Optional(NonEmptyString),
    projectId: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const SkillsBinsParamsSchema = Type.Object({}, { additionalProperties: false });

export const SkillsBinsResultSchema = Type.Object(
  {
    bins: Type.Array(NonEmptyString),
  },
  { additionalProperties: false },
);

export const SkillsInstallParamsSchema = Type.Union([
  Type.Object(
    {
      name: NonEmptyString,
      installId: NonEmptyString,
      timeoutMs: Type.Optional(Type.Integer({ minimum: 1000 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      source: Type.Literal("clawhub"),
      slug: NonEmptyString,
      version: Type.Optional(NonEmptyString),
      force: Type.Optional(Type.Boolean()),
      timeoutMs: Type.Optional(Type.Integer({ minimum: 1000 })),
    },
    { additionalProperties: false },
  ),
]);

export const SkillsUpdateParamsSchema = Type.Union([
  Type.Object(
    {
      skillKey: NonEmptyString,
      enabled: Type.Optional(Type.Boolean()),
      apiKey: Type.Optional(Type.String()),
      env: Type.Optional(Type.Record(NonEmptyString, Type.String())),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      source: Type.Literal("clawhub"),
      slug: Type.Optional(NonEmptyString),
      all: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
]);

export const ToolsCatalogParamsSchema = Type.Object(
  {
    agentId: Type.Optional(NonEmptyString),
    includePlugins: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const ToolCatalogProfileSchema = Type.Object(
  {
    id: Type.Union([Type.Literal("minimal"), Type.Literal("coding"), Type.Literal("messaging"), Type.Literal("full")]),
    label: NonEmptyString,
  },
  { additionalProperties: false },
);

export const ToolCatalogEntrySchema = Type.Object(
  {
    id: NonEmptyString,
    label: NonEmptyString,
    description: Type.String(),
    source: Type.Union([Type.Literal("core"), Type.Literal("plugin")]),
    pluginId: Type.Optional(NonEmptyString),
    optional: Type.Optional(Type.Boolean()),
    defaultProfiles: Type.Array(
      Type.Union([Type.Literal("minimal"), Type.Literal("coding"), Type.Literal("messaging"), Type.Literal("full")]),
    ),
  },
  { additionalProperties: false },
);

export const ToolCatalogGroupSchema = Type.Object(
  {
    id: NonEmptyString,
    label: NonEmptyString,
    source: Type.Union([Type.Literal("core"), Type.Literal("plugin")]),
    pluginId: Type.Optional(NonEmptyString),
    tools: Type.Array(ToolCatalogEntrySchema),
  },
  { additionalProperties: false },
);

export const ToolsCatalogResultSchema = Type.Object(
  {
    agentId: NonEmptyString,
    profiles: Type.Array(ToolCatalogProfileSchema),
    groups: Type.Array(ToolCatalogGroupSchema),
  },
  { additionalProperties: false },
);
