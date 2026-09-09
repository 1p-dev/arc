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
 * (planning/agent-model-choice/INVENTORY.md).
 *
 * The order, highest first (operator's rulings, 2026-09-08):
 *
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
 * `openai-codex/gpt-5.6-terra` and walked [terra, sol] instead of the compiler
 * rule's [opus-5, sol, terra], dying on its first model call for as long as
 * codex was rate-limited. `routeRole`'s docstring and the 2026-07-31
 * capability-scope ruling say the same thing: a routed spawn "does not pin a
 * concrete provider or model". The fallback chain is unchanged by this module
 * and must stay that way.
 *
 * Effort travels the same four tiers, from the same places: the session's own
 * level, the level on the spawn, `subagents.thinking`, then nothing. Nothing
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
import type { EasyConfig } from "../config/config.js";
import type { ModelCatalogEntry } from "./model-catalog.js";
import { modelKey } from "./model-key.js";
import {
  normalizeModelSelection,
  resolveSubagentConfiguredEffortSelection,
  resolveSubagentConfiguredModelSelection,
} from "./model-selection.js";

/** Which tier answered for the model. `chain` means nothing did. */
export type SessionModelSource = "session-pin" | "spawn" | "role-default" | "chain";

/** Which tier answered for the effort. `ladder` means nothing did. */
export type SessionEffortSource = "session-pin" | "spawn" | "role-default" | "ladder";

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
 * The order, and only the order. No catalogue, so this cannot refuse -- a
 * caller that must refuse by name passes the winner to
 * `resolveNamedModelChoice` next.
 *
 * `roleDefault` is read from config when the caller does not supply one, so a
 * spawn path gets `subagents.model` without repeating the two-level lookup.
 */
export function resolveSessionModelChoice(params: {
  cfg: EasyConfig;
  /** The agent the session runs as, for the role default. */
  agentId?: string;
  sessionPin?: SessionModelPin;
  spawn?: SpawnModelChoice;
  /** Overrides the configured role default; pass `null` to suppress it entirely. */
  roleDefault?: string | null;
  /** The effort twin of `roleDefault`, with the same override and `null` rules. */
  roleDefaultEffort?: string | null;
}): SessionModelChoice {
  const pinnedModel = trimmed(params.sessionPin?.model);
  const spawnModel = normalizeModelSelection(params.spawn?.model);
  const roleDefault =
    params.roleDefault === null
      ? undefined
      : (normalizeModelSelection(params.roleDefault) ??
        (params.agentId
          ? resolveSubagentConfiguredModelSelection({ cfg: params.cfg, agentId: params.agentId })
          : undefined));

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
  const effort = pinnedEffort
    ? { effort: pinnedEffort, effortSource: "session-pin" as const }
    : spawnEffort
      ? { effort: spawnEffort, effortSource: "spawn" as const }
      : roleDefaultEffort
        ? { effort: roleDefaultEffort, effortSource: "role-default" as const }
        : { effortSource: "ladder" as const };

  if (pinnedModel) {
    return {
      model: pinnedModel,
      ...(trimmed(params.sessionPin?.provider) ? { provider: trimmed(params.sessionPin?.provider) } : {}),
      source: "session-pin",
      ...effort,
    };
  }
  if (spawnModel) {
    return { model: spawnModel, source: "spawn", ...effort };
  }
  if (roleDefault) {
    return { model: roleDefault, source: "role-default", ...effort };
  }
  return { source: "chain", ...effort };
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
export type AgentModelNotInCatalogueRefusal = {
  kind: "MODEL_NOT_IN_CATALOGUE";
  /** Provider-qualified model id. */
  candidate: string;
  message: string;
};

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
