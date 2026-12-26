/**
 * One resolver: which model and which effort run a session.
 *
 * Beside `exec-elevation-owner.ts` and `session-owner-authority.ts`, and for
 * the same reason. Until 0.3.209 every path that could name a model wrote its
 * own ladder, because the Model Router deliberately does not read the session's
 * pin -- `resolveRoute`'s own docstring says the session override is "applied
 * by the CALLER on top of the resolved route". So the last step, "the pin
 * first, else the route", was written five times: the chat turn
 * (auto-reply/reply/model-selection.ts), the subagent spawn
 * (agents/model-selection.ts `resolveSubagentSpawnModelSelection`), cron
 * (cron/isolated-agent/model-selection.ts), the dashboard patch
 * (gateway/sessions-patch.ts) and the agent's own switch (tools/models.ts).
 * Two of them disagreed about the order and two about the refusal wording, and
 * a spawned teammate or job worker could name no model at all
 * (private-repo/1p/plans/agent-model-choice/details/model-selection-inventory.md).
 *
 * The order, highest first (operator's rulings, 2026-09-08 and 2026-09-09):
 *
 *   run            a model named for the RUN BEING STARTED, for that run only
 *                  and without writing anything to the session. Cron is the
 *                  path that needs it: a job's payload model is a spawn event
 *                  the operator configured deliberately, and it fires into a
 *                  long-lived session again and again, so "write it at
 *                  creation and let the pin govern after" would honour it on
 *                  the first fire and silently ignore it ever after. It sits
 *                  ABOVE the pin on purpose -- if somebody repinned the target
 *                  chat, the next fire reasserts the job's own model (the
 *                  operator's cron ruling, 2026-09-09). The one-shot spawns
 *                  below do not use this tier: they create a fresh session and
 *                  never fire again, so writing the model once as a pin says
 *                  the same thing.
 *   session-pin    an explicit pin on the session, whoever set it -- the
 *                  operator from the dashboard or the agent from a turn. Both
 *                  write the same field (`modelOverride`/`providerOverride`),
 *                  so both are one tier: an agent's choice pins EXACTLY as the
 *                  operator's does.
 *   spawn          the model named on the call that created this session
 *                  (`teammate action=start`, `task_spawn_worker`,
 *                  `sessions_spawn`). Written to the new session as a pin, so
 *                  it becomes the tier above on every later turn.
 *   role-default   the configured default for this KIND of session --
 *                  `agents.<id>.subagents.model`, else
 *                  `agents.defaults.subagents.model`.
 *   chain          nothing named a model, so nothing is pinned and the Model
 *                  Router answers with the full context the run holds by then
 *                  (agent, taskKind from the session key, capability scope).
 *
 * The chain tier is deliberately an ABSENCE, not an answer, and this is the
 * one rule in the module with a scar behind it. There used to be a rung below
 * `role-default`: the agent's routed default, resolved from an
 * `{agentId}`-only context. It looked harmless and was the D1 defect of
 * 2026-08-31 -- an absent context value never matches a predicate, so every
 * task/scope rule was skipped and the DEFAULT chain's head came back; pinning
 * it then REPLACED the primary of the richer run-time resolution while that
 * resolution's fallbacks were still used. On mai every job worker was pinned
 * to a Codex model and walked only the Codex rows instead of the compiled
 * rule's chain, which led with Anthropic, dying on its first model call for
 * as long as codex was rate-limited. `routeRole`'s docstring and the 2026-07-31
 * capability-scope ruling say the same thing: a routed spawn "does not pin a
 * concrete provider or model". The fallback chain is unchanged by this module
 * and must stay that way.
 *
 * Effort travels the same tiers, from the same places: the level named for the
 * run, the session's own level, the level on the spawn, `subagents.thinking`,
 * then nothing. Nothing
 * means nothing is pinned and the thinking ladder
 * (`canon/thinking-precedence.ts`) decides, which it already does for every
 * attempt -- that ladder owns its own order and is not restated here. This
 * module answers only "did somebody name a level, and which".
 *
 * The refusal is strict and by name, and it is raised where the pin is
 * WRITTEN rather than ahead of it. `gateway/sessions-patch.ts` is the one
 * writer for every path here -- the dashboard picker, `models(action=switch)`,
 * a teammate start, a spawned worker -- and it already holds the catalogue it
 * resolved the reference against, so the arms below cost nothing there and no
 * surface can report done about a pin the write would refuse. This module owns
 * the sentences; the write raises them.
 *
 * Pure: no I/O, no clock, no store. The catalogue arrives as an argument from
 * the one caller that has one.
 */
import { normalizeThinkLevel, type ThinkLevel } from "../auto-reply/thinking.shared.js";
import type { AvailabilityVerdict } from "../canon/availability-verdict.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveAuthProfileOrder } from "./auth-profiles/order.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import type { ModelCatalogEntry } from "./model-catalog.js";
import { modelKey } from "./model-key.js";
import {
  normalizeModelSelection,
  resolveSubagentConfiguredEffortSelection,
  resolveSubagentConfiguredModelSelection,
} from "./model-selection.js";

/** Which tier answered for the model. `chain` means nothing did. */
export type SessionModelSource = "run" | "session-pin" | "spawn" | "role-default" | "chain";

/** Which tier answered for the effort. `ladder` means nothing did. */
export type SessionEffortSource = "run" | "session-pin" | "spawn" | "role-default" | "ladder";

export type SessionModelChoice = {
  /**
   * The model to pin, as written by whoever named it (`provider/model`, a bare
   * id or an alias -- `resolveNamedModelChoice` is what turns it into a ref).
   * Absent when the answer is `chain`.
   */
  model?: string;
  /** The provider a session pin recorded beside its model, when it had one. */
  provider?: string;
  source: SessionModelSource;
  /** The level to pin. Absent when the answer is `ladder`. */
  effort?: ThinkLevel;
  effortSource: SessionEffortSource;
};

export type ModelChoiceRefusal = {
  code: "model_unknown" | "model_not_allowed" | "effort_unknown";
  /** The model or level exactly as the caller wrote it. */
  candidate: string;
  message: string;
};

/** What a session pin holds, as the session entry spells it. */
export type SessionModelPin = {
  model?: string;
  provider?: string;
  effort?: string;
};

/** What the call that created the session named. */
export type SpawnModelChoice = {
  model?: string;
  effort?: string;
};

/**
 * What the event STARTING this run named, for this run and nothing else.
 *
 * Distinct from `SpawnModelChoice` in exactly one way, and it is the whole
 * reason the tier exists: a spawn happens once, at the birth of a session, and
 * writes its answer as a pin; a run-level name applies to one run of a session
 * that already exists and may run many more times. Nothing here is written to
 * the session -- the run is a fact, the pin is a wish.
 */
export type RunModelChoice = {
  model?: string;
  effort?: string;
};

/** One tier that named a model, spelled the way that tier spells it. */
export type SessionModelCandidate = {
  /** As written by whoever named it: `provider/model`, a bare id or an alias. */
  model: string;
  /** The provider a session pin recorded beside its model, when it had one. */
  provider?: string;
  source: Exclude<SessionModelSource, "chain">;
};

export type SessionModelChoiceParams = {
  cfg: PlayerOneConfig;
  /** The agent the session runs as, for the role default. */
  agentId?: string;
  /** Named for THIS run only; above the pin, and never written to the session. */
  run?: RunModelChoice;
  sessionPin?: SessionModelPin;
  spawn?: SpawnModelChoice;
  /** Overrides the configured role default; pass `null` to suppress it entirely. */
  roleDefault?: string | null;
  /** The effort twin of `roleDefault`, with the same override and `null` rules. */
  roleDefaultEffort?: string | null;
};

function trimmed(value: string | undefined): string | undefined {
  const next = value?.trim();
  return next ? next : undefined;
}

/**
 * Does this session carry an explicit pin?
 *
 * The one test for "somebody named this model on purpose", exported so the
 * WRITERS agree with the resolver above about what a pin is. `modelOverride`
 * alone answers it, because that is the field the resolver reads
 * (`resolveSessionModelChoice`, tier `session-pin`) and the field every pin
 * writer sets -- the operator's dashboard picker and the agent's own
 * `models(action=switch)` both land there.
 *
 * Deliberately NOT keyed on `modelInitiatedBy` (#715). A pin set by the
 * operator and a pin set by an agent are both explicit and both protected; the
 * stamp says WHO chose, which is a different question from WHETHER anyone did,
 * and an operator's pin carries no stamp at all.
 */
export function hasExplicitSessionModelPin(pin: SessionModelPin | undefined): boolean {
  return trimmed(pin?.model) !== undefined;
}

/**
 * True when a session row holds a deliberate model pick (set by a person or an agent),
 * rather than a choice made by Auto (`modelInitiatedBy === "auto"`) or a sticky fallback
 * previously promoted onto the row (`modelPromotedFrom`).
 * Used by sticky fallback promotion so Auto choices and promoted fallbacks can settle on
 * a working model on durable failure, while a person's or agent's pick is never overwritten.
 */
export function hasPickedSessionModelPin(
  entry:
    | {
        modelOverride?: string;
        providerOverride?: string;
        modelPromotedFrom?: string;
        modelInitiatedBy?: string;
      }
    | undefined,
): boolean {
  if (!entry) {
    return false;
  }
  if (trimmed(entry.modelPromotedFrom) !== undefined) {
    return false;
  }
  if (entry.modelInitiatedBy === "auto") {
    return false;
  }
  return hasExplicitSessionModelPin({
    model: entry.modelOverride,
    provider: entry.providerOverride,
  });
}

/**
 * Every tier that named a model, highest first. The order, and only the order:
 * no catalogue, so this cannot refuse -- a caller that must refuse by name
 * passes a candidate to `resolveNamedModelChoice` next.
 *
 * A LIST rather than a single answer because a caller that resolves each
 * candidate against a catalogue has to know what to try when the winner does
 * not resolve. Cron is that caller: a session pin naming a model this instance
 * no longer admits has always fallen through to the role default and then to
 * the chain rather than failing the run, and the list is what keeps that true
 * with the order owned here. A caller that only wants the winner asks
 * `resolveSessionModelChoice`, which is this function's head.
 *
 * `roleDefault` is read from config when the caller does not supply one, so a
 * spawn path gets `subagents.model` without repeating the two-level lookup.
 */
export function resolveSessionModelLadder(params: SessionModelChoiceParams): SessionModelCandidate[] {
  const candidates: SessionModelCandidate[] = [];
  const runModel = normalizeModelSelection(params.run?.model);
  if (runModel) {
    candidates.push({ model: runModel, source: "run" });
  }
  const pinnedModel = trimmed(params.sessionPin?.model);
  if (pinnedModel) {
    const pinnedProvider = trimmed(params.sessionPin?.provider);
    candidates.push({
      model: pinnedModel,
      ...(pinnedProvider ? { provider: pinnedProvider } : {}),
      source: "session-pin",
    });
  }
  const spawnModel = normalizeModelSelection(params.spawn?.model);
  if (spawnModel) {
    candidates.push({ model: spawnModel, source: "spawn" });
  }
  const roleDefault =
    params.roleDefault === null
      ? undefined
      : (normalizeModelSelection(params.roleDefault) ??
        (params.agentId
          ? resolveSubagentConfiguredModelSelection({ cfg: params.cfg, agentId: params.agentId })
          : undefined));
  if (roleDefault) {
    candidates.push({ model: roleDefault, source: "role-default" });
  }
  return candidates;
}

/**
 * The winner, and the effort beside it. The head of the ladder above; `chain`
 * when the ladder is empty.
 */
export function resolveSessionModelChoice(params: SessionModelChoiceParams): SessionModelChoice {
  const runEffort = normalizeThinkLevel(params.run?.effort);
  const pinnedEffort = normalizeThinkLevel(params.sessionPin?.effort);
  const spawnEffort = normalizeThinkLevel(params.spawn?.effort);
  const roleDefaultEffort =
    params.roleDefaultEffort === null
      ? undefined
      : normalizeThinkLevel(
          params.roleDefaultEffort ??
            (params.agentId
              ? resolveSubagentConfiguredEffortSelection({ cfg: params.cfg, agentId: params.agentId })
              : undefined),
        );
  const effort = runEffort
    ? { effort: runEffort, effortSource: "run" as const }
    : pinnedEffort
      ? { effort: pinnedEffort, effortSource: "session-pin" as const }
      : spawnEffort
        ? { effort: spawnEffort, effortSource: "spawn" as const }
        : roleDefaultEffort
          ? { effort: roleDefaultEffort, effortSource: "role-default" as const }
          : { effortSource: "ladder" as const };

  const [winner] = resolveSessionModelLadder(params);
  return winner ? { ...winner, ...effort } : { source: "chain", ...effort };
}

/**
 * The refusal an AGENT's pin gets when this instance's catalogue does not
 * carry the model it named.
 *
 * A third arm beside `resolveModelPinRefusal`'s two, and raised in the same
 * place they are -- `gateway/sessions-patch.ts`, on the catalogue it has
 * already loaded to resolve the reference. Two consequences follow from that
 * placement, and both are deliberate.
 *
 * It costs nothing. The catalogue is in hand at the moment of the check, so no
 * path pays a load for it, and no path can disagree with another about what is
 * pickable.
 *
 * And it is AGENT-ONLY, gated on the patch's `initiatedBy`. An operator may
 * pin ahead of a stale catalogue -- `buildAllowedModelSet` says explicit
 * config entries "are always trusted, even when bundled catalog data is stale"
 * -- and narrowing what an operator may pin is not this work. An agent naming
 * a model it invented is the case the operator's ruling is about: strict, by
 * name, nothing substituted.
 *
 * Fails OPEN on an empty catalogue. Nothing to check against is "we do not
 * know", not "not in the catalogue", and refusing there would break every
 * spawn on an instance whose catalogue has not built yet.
 */
export type AgentModelNotInCatalogueRefusal =
  | {
      kind: "MODEL_NOT_IN_CATALOGUE";
      /** Provider-qualified model id. */
      candidate: string;
      message: string;
    }
  | {
      /** The catalogue carries the row, but nobody has connected its provider here. */
      kind: "PROVIDER_NOT_CONNECTED";
      candidate: string;
      message: string;
    }
  | {
      /** The operator keeps the model out of automatic use, and has not yet said yes to an agent pinning it. */
      kind: "MODEL_NOT_ROUTABLE";
      candidate: string;
      message: string;
    };

/**
 * The refusal an AGENT's pin gets when every eligible account for the chosen
 * model in the active pool (or the explicitly named `@account`) is cooling down.
 * Pure over the canonical `AvailabilityVerdict`; never runs for an
 * operator's own pin.
 */
export type AgentModelCooldownRefusal = {
  kind: "ACCOUNT_COOLING";
  /** Provider-qualified model id. */
  candidate: string;
  reason: "cooldown_account" | "cooldown_account_model";
  canBill?: boolean;
  retryAt?: number;
  message: string;
};

/** Same 32-day display cap as `model-fallback-failure.ts` so sentinel windows never print as a real reset clock. */
const MAX_COOLDOWN_REFUSAL_DISPLAY_MS = 32 * 24 * 60 * 60 * 1000;

export function formatAgentModelCooldownRefusal(params: {
  candidate: string;
  reason: "cooldown_account" | "cooldown_account_model";
  coolingCount: number;
  retryAt?: number;
  now: number;
}): string {
  const hasFutureReset =
    typeof params.retryAt === "number" &&
    Number.isFinite(params.retryAt) &&
    params.retryAt > params.now &&
    params.retryAt - params.now <= MAX_COOLDOWN_REFUSAL_DISPLAY_MS &&
    !Number.isNaN(new Date(params.retryAt).getTime());
  const untilIso = hasFutureReset ? new Date(params.retryAt as number).toISOString() : undefined;
  const multiple = params.coolingCount > 1;
  if (untilIso) {
    if (params.reason === "cooldown_account_model") {
      return multiple
        ? `All accounts for ${params.candidate} are cooling for this model until ${untilIso}. Pick another model or wait until one resets.`
        : `${params.candidate}'s account is cooling for this model until ${untilIso}. Pick another model or wait until it resets.`;
    }
    return multiple
      ? `All accounts for ${params.candidate} are cooling until ${untilIso}. Pick another model or wait until one resets.`
      : `${params.candidate}'s account is cooling until ${untilIso}. Pick another model or wait until it resets.`;
  }
  return multiple
    ? `All accounts for ${params.candidate} are cooling down right now. Pick another model or try again later.`
    : `${params.candidate}'s account is cooling down right now. Pick another model or try again later.`;
}

export function resolveAgentModelCooldownRefusal(params: {
  candidate: string;
  verdict: Pick<AvailabilityVerdict, "reason" | "retryAt" | "canBill" | "accounts">;
  now?: number;
}): AgentModelCooldownRefusal | null {
  const { verdict } = params;
  if (verdict.reason !== "cooldown_account" && verdict.reason !== "cooldown_account_model") {
    return null;
  }
  const now = params.now ?? Date.now();
  const coolingCount = verdict.accounts.filter(
    (account) => account.status === "cooldown_account" || account.status === "cooldown_account_model",
  ).length;
  const hasFutureReset =
    typeof verdict.retryAt === "number" &&
    Number.isFinite(verdict.retryAt) &&
    verdict.retryAt > now &&
    verdict.retryAt - now <= MAX_COOLDOWN_REFUSAL_DISPLAY_MS;
  return {
    kind: "ACCOUNT_COOLING",
    candidate: params.candidate,
    reason: verdict.reason,
    canBill: verdict.canBill,
    ...(hasFutureReset ? { retryAt: verdict.retryAt } : {}),
    message: formatAgentModelCooldownRefusal({
      candidate: params.candidate,
      reason: verdict.reason,
      coolingCount,
      ...(hasFutureReset ? { retryAt: verdict.retryAt } : {}),
      now,
    }),
  };
}

/** The sentence for a provider with no account behind it, in the same voice. */
export function formatProviderNotConnectedRefusal(provider: string, candidate: string): string {
  return `Model "${candidate}" belongs to ${provider}, which has no account connected on this instance, so the agent's pin was refused rather than written. Use models(action=list) to pick a model whose provider is connected.`;
}

/**
 * The fourth arm, beside the catalogue one: an AGENT's pin to a catalogue row
 * whose provider has no account at all. The catalogue lists what the platform
 * knows, not what this instance can reach, so a row of a provider nobody has
 * connected passed the catalogue check and the pin was written; every run
 * after it then walked the chain and answered on something else, with the
 * card saying so (tenant-1a2b3c4e 0.3.219 shakedown, A3). Agent-only for the
 * same reason as the catalogue arm: an operator may pin ahead of connecting.
 * Fails OPEN when the account order cannot be read.
 */
export function resolveAgentProviderConnectedRefusal(params: {
  cfg: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  model: string;
}): AgentModelNotInCatalogueRefusal | null {
  // An instance with nothing connected at all cannot be judged, the same way
  // an empty catalogue cannot: "we do not know" is not "not connected".
  if (Object.keys(params.store.profiles ?? {}).length === 0) {
    return null;
  }
  let order: string[];
  try {
    order = resolveAuthProfileOrder({ cfg: params.cfg, store: params.store, provider: params.provider });
  } catch {
    return null;
  }
  if (order.length > 0) {
    return null;
  }
  const candidate = modelKey(params.provider, params.model);
  return {
    kind: "PROVIDER_NOT_CONNECTED",
    candidate,
    message: formatProviderNotConnectedRefusal(params.provider, candidate),
  };
}

/** The one calm sentence, in the voice the other pin refusals use. */
export function formatModelNotInCatalogueRefusal(candidate: string): string {
  return `Model "${candidate}" is not in this instance's model catalogue, so the agent's pin was refused rather than substituted. Use models(action=list) to pick one that is.`;
}

export function resolveAgentModelCatalogueRefusal(params: {
  catalog: ModelCatalogEntry[];
  provider: string;
  model: string;
}): AgentModelNotInCatalogueRefusal | null {
  if (params.catalog.length === 0) {
    return null;
  }
  const candidate = modelKey(params.provider, params.model);
  const known = params.catalog.some((entry) => modelKey(entry.provider, entry.id) === candidate);
  return known
    ? null
    : { kind: "MODEL_NOT_IN_CATALOGUE", candidate, message: formatModelNotInCatalogueRefusal(candidate) };
}

/**
 * Turn `resolveAllowedModelRef`'s error into a named refusal, for a caller
 * that gets the string back from the gateway rather than running the check
 * itself -- the spawn paths surface `sessions.patch`'s error verbatim, and a
 * bare `model not allowed: x` is not a sentence to hand an agent.
 */
export function modelRefusalFromResolverError(error: string, candidate: string): ModelChoiceRefusal {
  const notAllowed = error.startsWith("model not allowed:");
  const named = notAllowed ? error.slice("model not allowed:".length).trim() || candidate : candidate;
  return notAllowed
    ? {
        code: "model_not_allowed",
        candidate: named,
        message: `Model "${named}" is not available on this instance. Check models(action=list) for what can be picked; nothing was substituted.`,
      }
    : {
        code: "model_unknown",
        candidate,
        message: `Model "${candidate}" is not a model this instance can resolve. Use models(action=list) to pick one; nothing was substituted.`,
      };
}

/**
 * The effort vocabulary, refused by name. `normalizeThinkLevel` is generous on
 * input (auto, extrahigh, ultrathink); anything it cannot read is a refusal
 * rather than a silent drop to the ladder, because a caller that named a level
 * meant to change one.
 */
export function resolveNamedEffortChoice(
  raw: string,
): { ok: true; effort: ThinkLevel } | { ok: false; refusal: ModelChoiceRefusal } {
  const candidate = raw.trim();
  const level = normalizeThinkLevel(candidate);
  if (!level) {
    return {
      ok: false,
      refusal: {
        code: "effort_unknown",
        candidate,
        message: `Effort level "${candidate}" is not a level. Use one of: off, minimal, low, medium, high, xhigh, max, adaptive.`,
      },
    };
  }
  return { ok: true, effort: level };
}
