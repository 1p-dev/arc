import type { RankedModelNeed } from "../../catalog/curated-models.js";
import type { SessionPoolAssignedBy } from "../../config/sessions/types.js";
import type { RoutingListRef, RoutingPredicate } from "../../config/types.model-routing.js";
import { type ModelRole, roleForSurface } from "./roles.js";
import type { ResolvedPoolRef } from "./session-pool-rule.js";

/**
 * Everything the Model Router may match on for one run. Assembled at each
 * entry point (chat command, auto-reply, OpenAI-compat HTTP, voice, job/flow
 * spawns) from values those paths already hold -- assembling a context must
 * never add I/O to the hot path.
 *
 * Subagent spawns inherit the parent's surface unless the spawn pins one, so
 * voice/fold scoping doesn't leak into tool subagents.
 */
export type RoutingContext = {
  agentId?: string;
  sessionId?: string;
  /** Calling surface: "ui" | "fold" | "cli" | "voice" | "extension" | "messaging" | "api" | raw client tag. */
  surface?: string;
  /** True while the session is on a live voice call. */
  voiceMode?: boolean;
  /** Orchestration context: "job" | "flow" | "run". */
  taskKind?: string;
  jobId?: string;
  flowId?: string;
  /** Message channel id (telegram, whatsapp, webchat, ...). */
  messageChannel?: string;
  /**
   * The run's session-key scope -- the third segment of structured
   * `agent:<id>:<scope>:<rest>` keys. Distinguishes WHAT KIND of run this is
   * when the agent alone is too broad (the passthrough agent serves chat
   * titles, provider tests, and more): "auto-title" = chat-title generation,
   * "test" = provider connectivity probe, "aa" = web chat, "subagent",
   * "flow-runtime", "voice", ...
   */
  scope?: string;
  /**
   * Per-chat route stored on the session record (NOT a rule -- rules would
   * grow with session count). Loaded with the session entry the run path
   * already reads, so it costs nothing extra.
   */
  sessionRouting?: RoutingListRef;
  /**
   * What a job that is not the chat itself needs from its model: `fast` or
   * `cheap` (catalog/curated-models.ts, MODEL_NEEDS). Absent is the chat's
   * own need, `default`. With no operator rule matching, the router answers
   * the need from the connected providers' graded rows (the need tier).
   */
  need?: RankedModelNeed;
  /**
   * The account a job by need runs on, and the session's own model on it: a
   * pick by need ranks this provider's rows only, carries its auth profile,
   * and falls back to `model` (at `thinking`) when the provider has nothing
   * for the need (agents/model-picks.ts). Absent: the provider of the route
   * the context gets without its need.
   */
  account?: { provider: string; profileId?: string; model?: string; thinking?: string };
  /**
   * The account the chat is on, picked or placed (`sessionRowAccountInput`). A new default gives way where taking it
   * would move the chat from this one to an account that adds more to a bill. It never chooses the turn's account.
   */
  chatAccount?: string;
  /** Active account pool id for pool-aware routing and strategy lookup. */
  poolId?: string;
  /** Internal-only already-resolved pool for this turn/run; never accepted from outside input. */
  resolvedPool?: ResolvedPoolRef;
  /**
   * Who assigned the chat's `poolId` (`SessionEntry.poolAssignedBy`). It only names the tier the pool came from
   * (`ResolvedRoute.poolSource`: `inherited` reads as `session_inherited`); it never changes which pool wins.
   */
  sessionPoolAssignedBy?: SessionPoolAssignedBy;
  /** Internal provenance flag carried from `SessionEntry.poolInheritedFromOperator`. */
  sessionPoolInheritedFromOperator?: true;
  /** The live rows that would prove that flag couldn't be read (`sessionRowRoutingPoolInput`). */
  sessionPoolProofUnreadable?: true;
  /** Active project id for project-scoped routing rules. */
  projectId?: string;
  /**
   * For a new chat whose place isn't settled: the rule that settles it (`startRuleNamingHarness`). Its models set to a
   * coding harness count too, which a turn on Arc leaves out (`entries-on-arc.ts`).
   */
  placeOpenRuleId?: string;
  /**
   * A job inside a chat the operator is using (a title, search ranking), as
   * opposed to one no person watches (Fold). An unattended job never falls
   * onto an account whose terms rule out background use. Absent: the built-in
   * table's answer for the job, else unattended.
   */
  attended?: boolean;
};

/**
 * A predicate provider is a ROW, not a module: which context key it reads and
 * how the rule editor should present it. Matching itself is the single
 * `matchesPredicate` below -- providers never implement matching logic.
 * Adding a dimension = one row here + one optional field on RoutingContext.
 */
export type PredicateProvider = {
  label: string;
  description: string;
  get: (ctx: RoutingContext) => string | undefined;
  /** UI hint for the value editor: where to offer options from. */
  options?: "agents" | "surfaces" | "boolean" | "taskKinds" | "channels" | "flows" | "jobs";
  /** Complete runtime value set when this dimension is finite. */
  finiteValues?: readonly string[];
  /** Role implied when a matched rule doesn't declare one. */
  defaultRole?: (value: string) => ModelRole | undefined;
};

export const ROUTING_PREDICATE_PROVIDERS: Record<string, PredicateProvider> = {
  agent: {
    label: "Agent",
    description: "The agent handling the run.",
    get: (ctx) => ctx.agentId,
    options: "agents",
  },
  surface: {
    label: "Surface",
    description: "Where the request came from (ui, fold, cli, voice, extension, messaging, api).",
    get: (ctx) => ctx.surface,
    options: "surfaces",
    defaultRole: (value) => roleForSurface(value),
  },
  voice: {
    label: "Voice",
    description: "Whether the session is on a live voice call (on/off).",
    get: (ctx) => (ctx.voiceMode === undefined ? undefined : ctx.voiceMode ? "on" : "off"),
    options: "boolean",
    finiteValues: ["on", "off"],
  },
  task: {
    label: "Task",
    description: "Orchestration context of the run (job, flow, run).",
    get: (ctx) => ctx.taskKind,
    options: "taskKinds",
    finiteValues: ["job", "flow", "run"],
  },
  job: {
    label: "Job",
    description: "The orchestration job id the worker is running.",
    get: (ctx) => ctx.jobId,
    options: "jobs",
  },
  flow: {
    label: "Flow",
    description: "The Flowdown flow id the run belongs to.",
    get: (ctx) => ctx.flowId,
    options: "flows",
  },
  channel: {
    label: "Channel",
    description: "The message channel the run is replying on.",
    get: (ctx) => ctx.messageChannel,
    options: "channels",
  },
  scope: {
    label: "Run scope",
    description:
      "What kind of run this is: from the session key's scope segment OR a routingScope the caller declares on the run. Values: auto-title (chat-title generation), test (provider connectivity probe), aa (web chat), subagent, flow-runtime, voice, coding (code workers/inline coding runs), reasoning (research/analysis runs), flowdown-lint (Flowdown's semantic lint), cron (every scheduled job, with its agent). Use it when the agent alone is too broad -- e.g. the passthrough agent serves titles AND tests. coding/reasoning also drive a built-in capability fallback (route to that role's agentic models) when no rule matches.",
    get: (ctx) => ctx.scope,
  },
  pool: {
    label: "Pool",
    description: "The active account pool id (e.g. default, studio-pool).",
    get: (ctx) => ctx.poolId,
  },
  project: {
    label: "Project",
    description: "The active project id for this chat or run.",
    get: (ctx) => ctx.projectId,
  },
};

/**
 * Derive stable run context from the platform's structured session keys, so
 * spawn paths (job workers, flow runtime calls, generic subagents) route
 * correctly without threading new fields through the RPC protocol.
 *
 * A `:voice:` key identifies where a call was created, not whether that call
 * is still active. Live voice callers must pass `surface: "voice"` and
 * `voiceMode: true` explicitly; deriving either from the permanent key would
 * keep voice routing active after hangup.
 *
 * Conventions (all producers live in the orchestration plugin):
 *   agent:<id>:subagent:job-<jobId>-<runId>  -> job worker
 *   agent:<id>:flow-runtime:<runId>:<callId> -> flow runtime call
 *   agent:<id>:subagent:<uuid>               -> generic spawned run
 * Explicitly provided context always wins over the derived values.
 */
export function deriveRoutingContextFromSessionKey(
  sessionKey: string | undefined,
): Pick<RoutingContext, "taskKind" | "jobId" | "flowId" | "voiceMode" | "surface" | "scope"> {
  const key = sessionKey?.trim() ?? "";
  if (!key.startsWith("agent:")) {
    return {};
  }
  // The scope segment of agent:<id>:<scope>:<rest> keys -- only when a <rest>
  // exists (a bare 3-segment key's tail is an id, not a scope). This is what
  // lets a rule single out e.g. the auto-titler's runs on the otherwise very
  // shared passthrough agent.
  const segments = key.split(":");
  const scope = segments.length >= 4 && segments[2] ? { scope: segments[2] } : {};
  const flowMatch = key.match(/:flow-runtime:([^:]+):/);
  if (flowMatch) {
    return { ...scope, taskKind: "flow", flowId: flowMatch[1] };
  }
  const jobMatch = key.match(/:subagent:job-([A-Za-z0-9_-]+?)-[^-]*$/);
  if (jobMatch) {
    return { ...scope, taskKind: "job", jobId: jobMatch[1] };
  }
  if (key.includes(":subagent:")) {
    return { ...scope, taskKind: "run" };
  }
  return scope;
}

export type CompiledPredicate = {
  provider: string;
  op: "eq" | "in" | "matches";
  /** Lowercased for eq/in; source string for matches. */
  values: string[];
  /** Pre-compiled for op "matches"; null when the pattern failed to compile. */
  regex: RegExp | null;
};

/**
 * Compile a config predicate once (per CompiledRoutes build). Unknown provider
 * ids and invalid regexes compile to never-matching predicates -- the compiler
 * reports them; matching stays silent and fast.
 */
export function compilePredicate(pred: RoutingPredicate): {
  compiled: CompiledPredicate;
  problem?: string;
} {
  const op = pred.op ?? "eq";
  const values = (Array.isArray(pred.value) ? pred.value : [pred.value]).map((v) => (v ?? "").trim());
  let regex: RegExp | null = null;
  let problem: string | undefined;
  if (!(pred.provider in ROUTING_PREDICATE_PROVIDERS)) {
    problem = `unknown predicate provider "${pred.provider}"`;
  } else if (op === "matches") {
    try {
      regex = new RegExp(values[0] ?? "");
    } catch {
      problem = `invalid pattern ${JSON.stringify(values[0] ?? "")} for provider "${pred.provider}"`;
    }
  }
  return {
    compiled: {
      provider: pred.provider,
      op,
      values: op === "matches" ? values : values.map((v) => v.toLowerCase()),
      regex,
    },
    problem,
  };
}

/**
 * THE matcher -- the only place predicate semantics live. An absent context
 * value never matches; comparisons are case-insensitive for eq/in.
 */
export function matchesPredicate(pred: CompiledPredicate, ctx: RoutingContext): boolean {
  const provider = ROUTING_PREDICATE_PROVIDERS[pred.provider];
  const raw = provider?.get(ctx)?.trim();
  if (!raw) {
    return false;
  }
  switch (pred.op) {
    case "eq":
      return raw.toLowerCase() === pred.values[0];
    case "in":
      return pred.values.includes(raw.toLowerCase());
    case "matches":
      return pred.regex !== null && pred.regex.test(raw);
  }
}
