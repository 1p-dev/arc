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
 * Effort travels with the model on every one of those tiers, with the same
 * shape: a session-level level beats the spawn's, and absent both, nothing is
 * pinned and the thinking ladder (`canon/thinking-precedence.ts`) decides.
 * That ladder already owns its own order and is not restated here -- this
 * module answers only "did somebody name one, and which".
 *
 * The refusal is strict and by name. A model outside the catalogue, or outside
 * the instance's allowlist, is refused with the model spelled back; nothing
 * silently substitutes. The catalogue itself is not re-described --
 * `getModelRefStatus` over `buildModelAliasIndex` is what runs, the same pair
 * `resolveAllowedModelRef` runs for `gateway/sessions-patch.ts` when the pin
 * is written -- so a tool's pre-flight and the gateway's write read the same
 * catalogue. What this module adds is the sentence, so every surface says it
 * the same way.
 *
 * Pure and catalogue-free except where a caller hands one in: no I/O, no
 * clock, no store. A caller that only needs the ORDER (the spawn deciding what
 * to pin) never loads a catalogue; a caller that is about to refuse by name
 * passes the one it already holds.
 */
import { normalizeThinkLevel, type ThinkLevel } from "../auto-reply/thinking.shared.js";
import type { EasyConfig } from "../config/config.js";
import type { ModelCatalogEntry } from "./model-catalog.js";
import {
  buildModelAliasIndex,
  getModelRefStatus,
  normalizeModelSelection,
  resolveModelRefFromString,
  resolveSubagentConfiguredModelSelection,
} from "./model-selection.js";

/** Which tier answered for the model. `chain` means nothing did. */
export type SessionModelSource = "session-pin" | "spawn" | "role-default" | "chain";

/** Which tier answered for the effort. `ladder` means nothing did. */
export type SessionEffortSource = "session-pin" | "spawn" | "ladder";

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
  const effort = pinnedEffort
    ? { effort: pinnedEffort, effortSource: "session-pin" as const }
    : spawnEffort
      ? { effort: spawnEffort, effortSource: "spawn" as const }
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
 * The catalogue check, and the one sentence every surface says when it fails.
 *
 * Reads the same status `resolveAllowedModelRef` reads (`getModelRefStatus`,
 * over the same alias index), but is deliberately STRICTER on one arm: the
 * operator's ruling is "any model IN THE CATALOGUE may be named", so a
 * reference the catalogue does not carry is refused here even on an instance
 * with no allowlist, where `allowAny` lets `resolveAllowedModelRef` through.
 * That extra strictness is agent-facing only -- it guards the model an agent
 * names for itself or for what it spawns. The dashboard's own write keeps its
 * existing latitude, because narrowing what an operator may pin is not this
 * work.
 *
 * The three arms are the three an agent can hit: a string that is not a model
 * reference at all, a reference this instance has never heard of, and a
 * reference the instance knows but has narrowed away.
 */
export function resolveNamedModelChoice(params: {
  cfg: EasyConfig;
  catalog: ModelCatalogEntry[];
  raw: string;
  defaultProvider: string;
  defaultModel?: string;
}): { ok: true; provider: string; model: string; key: string } | { ok: false; refusal: ModelChoiceRefusal } {
  const candidate = params.raw.trim();
  if (!candidate) {
    return { ok: false, refusal: modelRefusalFromResolverError("invalid model: empty", candidate) };
  }
  const resolved = resolveModelRefFromString({
    raw: candidate,
    defaultProvider: params.defaultProvider,
    aliasIndex: buildModelAliasIndex({ cfg: params.cfg, defaultProvider: params.defaultProvider }),
  });
  if (!resolved) {
    return { ok: false, refusal: modelRefusalFromResolverError(`invalid model: ${candidate}`, candidate) };
  }
  const status = getModelRefStatus({
    cfg: params.cfg,
    catalog: params.catalog,
    ref: resolved.ref,
    defaultProvider: params.defaultProvider,
    defaultModel: params.defaultModel,
  });
  if (!status.inCatalog) {
    return {
      ok: false,
      refusal: {
        code: "model_unknown",
        candidate: status.key,
        message: `Model "${status.key}" is not in this instance's model catalogue. Use models(action=list) to pick one; nothing was substituted.`,
      },
    };
  }
  // A guard, not a live path today: `buildAllowedModelSet` only ever EXTENDS
  // the catalogue (`agents.defaults.models` carries aliases and effort
  // settings, and its docstring forbids narrowing), so nothing in the current
  // config can make a catalogued model disallowed. Kept because `allowed` is
  // the field that would go false if that ever changed, and admitting a
  // disallowed model silently is the failure this whole module exists to stop.
  if (!status.allowed) {
    return { ok: false, refusal: modelRefusalFromResolverError(`model not allowed: ${status.key}`, candidate) };
  }
  return { ok: true, provider: resolved.ref.provider, model: resolved.ref.model, key: status.key };
}

/**
 * Turn `resolveAllowedModelRef`'s error into the named refusal. Exported so a
 * caller that gets the same string back from the gateway (the spawn path
 * surfaces `sessions.patch`'s error verbatim) can say the same sentence
 * instead of relaying a bare `model not allowed: x`.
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
        message: `Model "${candidate}" is not in the model catalogue. Use models(action=list) to pick one; nothing was substituted.`,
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
