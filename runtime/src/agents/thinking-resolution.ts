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
 * the chain (a `/model` pin, telephony's cheapest-model pick) fall through to
 * the defaults.
 *
 * This reports and never throws. Whether an explicit level the model cannot
 * express is an error (the interactive CLI) or a clamp with a notice (every
 * other caller) is the caller's decision, made once against the primary before
 * the fallback walk, exactly where it is made today.
 */
import { reconcileThinkLevel, resolveThinkingDefaultForModel } from "../auto-reply/thinking.js";
import { isChainEntryThinkingLevel } from "../canon/chain-entry.js";
import { resolveThinkingPrecedence, type ThinkingSource } from "../canon/thinking-precedence.js";
import type { EasyConfig } from "../config/config.js";
import type { ModelCatalogEntry } from "./model-catalog.js";
import { modelKey } from "./model-key.js";
import { configuredThinkingDefaultForModel, type ThinkLevel } from "./model-selection.js";

/**
 * The slice of a resolved route this needs: the per-entry levels keyed by
 * normalised model key, and where the route came from, for the report.
 */
export type AttemptThinkingRoute = {
  source: string;
  matchedRuleId?: string;
  thinking?: Readonly<Record<string, ThinkLevel>>;
};

export type AttemptThinkingParams = {
  cfg: EasyConfig;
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
  /** The phone turn's forced level. */
  telephony?: ThinkLevel;
};

/**
 * The inputs that do not depend on the model being attempted: what a caller
 * gathers once per turn and hands to every attempt (the messaging path
 * carries them on its queued run object).
 */
export type AttemptThinkingInputs = Pick<
  AttemptThinkingParams,
  "route" | "agentId" | "once" | "explicit" | "session" | "telephony"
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
};

function agentThinkingDefault(cfg: EasyConfig, agentId: string | undefined): ThinkLevel | undefined {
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

function globalThinkingDefault(cfg: EasyConfig): ThinkLevel | undefined {
  const level = cfg.agents?.defaults?.thinkingDefault;
  return typeof level === "string" && isChainEntryThinkingLevel(level) ? level : undefined;
}

export function resolveAttemptThinking(params: AttemptThinkingParams): AttemptThinking {
  const key = modelKey(params.provider, params.model);
  const entry = params.route?.thinking?.[key];
  const chosen = resolveThinkingPrecedence({
    once: params.once,
    explicit: params.explicit,
    telephony: params.telephony,
    session: params.session,
    entry,
    agentDefault: agentThinkingDefault(params.cfg, params.agentId),
    modelDefault: configuredThinkingDefaultForModel(params.cfg, params.provider, params.model),
    globalDefault: globalThinkingDefault(params.cfg),
    catalogue: resolveThinkingDefaultForModel({
      provider: params.provider,
      model: params.model,
      // Callers hand over whatever catalogue they hold; only a real list can
      // answer the uncurated-model question, anything else is "no catalogue".
      catalog: Array.isArray(params.catalog) ? params.catalog : undefined,
    }),
  });
  const reconciled = reconcileThinkLevel({ level: chosen.level, provider: params.provider, model: params.model });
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
  };
}
