/**
 * The thinking level for ONE attempt at ONE model.
 *
 * The order of the sources is the canon's (`canon/thinking-precedence.ts`);
 * this module gathers the inputs that need the config, the catalogue and the
 * resolved route, and applies the model clamp last. Every path that runs a
 * model asks here for each candidate it is about to try (the main runner, the
 * messaging reply path, cron, the coding harnesses), and so does the session
 * state behind the composer chip and the routing simulator, which runs the same
 * code with the session inputs left empty. One function, so the simulator
 * cannot disagree with the runner.
 *
 * Per attempt, not per turn: since 2026-09-03 a chain entry carries its own
 * level (`provider/model[level]`, `canon/chain-entry.ts`), so the primary and
 * the fallback that replaces it may legitimately run at different levels. The
 * lookup is by the attempted model's key, which is what makes the level
 * survive fallback and sticky promotion, and what makes a model that is not in
 * the chain (a `/model` pin) fall through to the defaults. For the same
 * reason, since 2026-09-15 the chat's OWN level (`session`) is gated on
 * `requestedModel`: a candidate serving in place of the model the chat asked
 * for resolves its effort from its own entry and defaults, never from a pin
 * chosen against a different provider's vocabulary.
 *
 * This reports and never throws. Whether an explicit level the model cannot
 * express is an error (the interactive CLI) or a clamp with a notice (every
 * other caller) is the caller's decision, made once against the primary before
 * the fallback walk, exactly where it is made today.
 */
import { reconcileThinkLevel, resolveThinkingDefaultForModel } from "../auto-reply/thinking.js";
import { isChainEntryThinkingLevel, splitTrailingThinkingLevel } from "../canon/chain-entry.js";
import { resolveThinkingPrecedence, type ThinkingSource } from "../canon/thinking-precedence.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelCatalogEntry } from "./model-catalog.js";
import { modelKey } from "./model-key.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { configuredThinkingDefaultForModel, type ThinkLevel } from "./model-selection.js";

/**
 * The slice of a resolved route this needs: the per-entry levels keyed by
 * normalised model key, and where the route came from, for the report.
 */
export type AttemptThinkingRoute = {
  source: string;
  matchedRuleId?: string;
  thinking?: Readonly<Record<string, ThinkLevel>>;
  /** The level written on the route's first entry, for the model the route put in its place. */
  standInThinking?: ThinkLevel;
};

export type AttemptThinkingParams = {
  cfg: PlayerOneConfig;
  provider: string;
  model: string;
  catalog?: ModelCatalogEntry[];
  route?: AttemptThinkingRoute;
  agentId?: string;
  /** A one-off level on the command. */
  once?: ThinkLevel;
  /** The level on the command itself. */
  explicit?: ThinkLevel;
  /** The chat's own level. */
  session?: ThinkLevel;
  /**
   * The model the turn ASKED for, when this attempt may be serving another
   * one. The chat's own level was chosen against that model, and providers do
   * not share an effort vocabulary (operator, 2026-09-15: "the model default
   * should be followed, but not the session pinned one -- as providers have
   * different model effort levels"), so `session` applies only while the
   * attempted model IS the requested one. A level typed on THIS turn (`once`,
   * `explicit`) is a live instruction and rides along to whichever candidate
   * answers, clamped to what that model supports.
   *
   * Omit it on a path that never falls back (the composer chip's read-back,
   * the routing simulator): the attempt is the request there by definition.
   */
  requestedModel?: { provider: string; model: string };
  /** This attempt's model stands in for the one the turn asked for, so the level written for that one is this one's. */
  standIn?: boolean;
  /** The model the turn asked for stands in for the route's first entry, whose own model was refused before the turn. */
  startsOnStandIn?: boolean;
  /**
   * What the asked model starts at when nobody set a level, read with the model list in hand: a caller that carries the
   * inputs on has no list, and a model the catalogue doesn't know has its default only there. For the asked model alone.
   */
  askedModelDefault?: ThinkLevel;
};

/**
 * The inputs that do not depend on the model being attempted: what a caller
 * gathers once per turn and hands to every attempt (the messaging path
 * carries them on its queued run object).
 */
export type AttemptThinkingInputs = Pick<
  AttemptThinkingParams,
  "route" | "agentId" | "once" | "explicit" | "session" | "requestedModel" | "startsOnStandIn" | "askedModelDefault"
>;

export type AttemptThinking = {
  /** The level to dispatch, after the clamp. */
  level: ThinkLevel;
  source: ThinkingSource;
  /** When the level came from a chain entry: the tier the route resolved at. */
  routeSource?: string;
  /** When the level came from a chain entry on a rule: that rule. */
  ruleId?: string;
  /** The level the winning source asked for, present only when the clamp changed it. */
  requested?: ThinkLevel;
  /** What this model supports, for the notice. */
  allowed: ThinkLevel[];
  /**
   * True when this attempt is serving a model other than the requested one, so
   * the chat's own level was left out of the ladder. Reported, not acted on.
   */
  displacedFromRequested?: true;
};

function agentThinkingDefault(cfg: PlayerOneConfig, agentId: string | undefined): ThinkLevel | undefined {
  if (!agentId) {
    return undefined;
  }
  const list = cfg.agents?.list;
  if (!Array.isArray(list)) {
    return undefined;
  }
  const entry = list.find((agent) => agent?.id === agentId);
  const level = entry?.thinkingDefault;
  return typeof level === "string" && isChainEntryThinkingLevel(level) ? level : undefined;
}

function globalThinkingDefault(cfg: PlayerOneConfig): ThinkLevel | undefined {
  const level = cfg.agents?.defaults?.thinkingDefault;
  return typeof level === "string" && isChainEntryThinkingLevel(level) ? level : undefined;
}

export function resolveAttemptThinking(params: AttemptThinkingParams): AttemptThinking {
  const bareModel = splitTrailingAuthProfile(splitTrailingThinkingLevel(params.model).ref).model;
  const key = modelKey(params.provider, bareModel);
  // A fallback candidate is resolved exactly as it would have been had IT been
  // the requested model: its own chain entry, then the defaults. The chat's
  // pinned level belongs to the model it was pinned against and does not cross
  // a model or provider boundary.
  const requestedBareModel = params.requestedModel
    ? splitTrailingAuthProfile(splitTrailingThinkingLevel(params.requestedModel.model).ref).model
    : undefined;
  const requestedKey = params.requestedModel
    ? modelKey(params.requestedModel.provider, requestedBareModel ?? params.requestedModel.model)
    : key;
  const servesRequestedModel = requestedKey === key;
  // An entry of its own further down the list says its own level.
  const entry =
    params.route?.thinking?.[key] ??
    (params.standIn || servesRequestedModel
      ? (params.route?.thinking?.[requestedKey] ?? (params.startsOnStandIn ? params.route?.standInThinking : undefined))
      : undefined);
  const chosen = resolveThinkingPrecedence({
    once: params.once,
    explicit: params.explicit,
    // One that stands in for the asked model answers at the level the chat has for it.
    session: servesRequestedModel || params.standIn ? params.session : undefined,
    entry,
    agentDefault: agentThinkingDefault(params.cfg, params.agentId),
    modelDefault: configuredThinkingDefaultForModel(params.cfg, params.provider, bareModel),
    globalDefault: globalThinkingDefault(params.cfg),
    catalogue:
      (servesRequestedModel ? params.askedModelDefault : undefined) ??
      resolveThinkingDefaultForModel({
        provider: params.provider,
        model: bareModel,
        cfg: params.cfg,
        // Callers hand over whatever catalogue they hold; only a real list can
        // answer the uncurated-model question, anything else is "no catalogue".
        catalog: Array.isArray(params.catalog) ? params.catalog : undefined,
      }),
  });
  const reconciled = reconcileThinkLevel({
    level: chosen.level,
    provider: params.provider,
    model: bareModel,
    cfg: params.cfg,
  });
  return {
    level: reconciled.level,
    source: chosen.source,
    ...(chosen.source === "entry" && params.route
      ? {
          routeSource: params.route.source,
          ...(params.route.source === "rule" && params.route.matchedRuleId
            ? { ruleId: params.route.matchedRuleId }
            : {}),
        }
      : {}),
    ...(reconciled.changed ? { requested: chosen.level } : {}),
    allowed: reconciled.allowed,
    ...(servesRequestedModel ? {} : { displacedFromRequested: true as const }),
  };
}
