import { type CompactionSettings, readCompactionSettings } from "../config/compaction-settings.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry, SessionLastRequest } from "../config/sessions/types.js";
import { resolveCompactionBoundaries } from "./compaction-boundaries.js";
import {
  type IdleLastCheck,
  type IdleNextCheck,
  type IdleNotApplicableReason,
  IDLE_MINIMUM_CACHE_LIFETIME_MS,
  resolveIdleApplicability,
} from "./compaction-idle.js";
import { type EffectiveCompactionSettings, resolveCompactionSettings } from "./compaction-settings.js";
import { type CompactionSummarySize, resolveCompactionSummarySize } from "./compaction-summary-size.js";
import {
  compactionThresholdTokens,
  DEFAULT_COMPACTION_BASE_PROMPT_TOKENS,
  resolveCompactionTriggerTokens,
} from "./compaction-threshold.js";
import type { PromptCacheLifetime } from "./pi-embedded-runner/prompt-cache-lifetime.js";

// The one read of a session's compaction settings and what they come to
// (private-repo/1p/plans/session-compaction-strategies/sections/02-settings.md#clamped-not-refused,
// sections/08-the-session-modal.md#the-compaction-tab). The chat settings
// modal reads it through `sessions.compaction.get`, and the agent's tool is to
// read the same. This file is the pure part: every fact it needs is handed in
// (gateway/session-compaction-read.ts gathers them), and it computes the
// figures with the helpers the turn itself uses, so the read and the turn
// cannot disagree on a sum.

/** Why the settings do not decide when this session compacts. */
export type CompactionSettingsNotApplicableReason =
  /** An Engram session: the memory system's own, compacted by nothing here. */
  | "memory_session"
  /** The provider compacts on its own server. */
  | "server_compaction"
  /** The configuration's compaction mode is Pi's own (`default`), which compacts at its reserve and not at these settings. */
  | "native_mode";

export type CompactionTriggerFigures = {
  /** The trigger setting on this window, counted above the base, before the clamp. Absent for "full". */
  requestedTokens?: number;
  /** Where the session compacts after the clamp; the window for "full". */
  effectiveTokens: number;
  /** Why the effective figure differs from the requested one. */
  clamp?: "raised_to_floor" | "lowered_to_window";
  /** The lowest trigger that still frees something: the base, the kept part, the summary and the minimum saving. */
  floorTokens?: number;
  /** Where the pre-compaction warning comes: 3% of the trigger before the trigger (`COMPACTION_WARNING_LEAD_RATIO`). */
  warningTokens: number;
  /** The base prompt alone fills the window: no compaction can make the session fit this model. */
  impossible?: "base_prompt_exceeds_model_window";
  /** The boundary resolver's own reasons, for diagnostics. */
  reasons: string[];
};

/** What the settings come to in tokens on the session's current model. */
export type CompactionFiguresOnModel = {
  provider: string;
  model: string;
  /** The window the model is given, after any cap the operator set. */
  contextWindowTokens: number;
  /** The model's output limit from its row; absent where the row gives none. */
  maxOutputTokens?: number;
  /** The base prompt the percentages count above: the session's measured one, else 20,000. */
  basePromptTokens: number;
  basePromptMeasured: boolean;
  trigger: CompactionTriggerFigures;
  /** The size the summary is asked to be and the reply room, after the output limit. */
  summary: CompactionSummarySize;
  /** The size past which an idle session is compacted. */
  idleThresholdTokens: number;
};

/**
 * Why idle does not apply. Besides the setting and the cache
 * (`IdleNotApplicableReason`): an Engram session; Pi's own compaction mode,
 * where a run that only compacts makes no call (run/compact-only.ts,
 * "unavailable"); and a channel history limit, where the run is shown less
 * than the whole history and makes none either ("history_limited").
 */
export type CompactionIdleReason = IdleNotApplicableReason | "memory_session" | "native_mode" | "history_limited";

export type CompactionIdleRead = {
  applies: boolean;
  /** The first reason it does not apply. */
  reason?: CompactionIdleReason;
  /** The route idle would compact on: the last request's, else the current model's. Absent with no model. */
  route?: { provider: string; model: string; api?: string; source: "last_request" | "current_model" };
  /** That route's cache lifetime in milliseconds, or "unknown" or "none". */
  cacheLifetime: PromptCacheLifetime;
  minimumCacheLifetimeMs: number;
  /**
   * The size past which the session is compacted while idle, on that route's
   * window and base: the last request was measured there and idle compacts
   * there. The same as `onModel.idleThresholdTokens` unless the model was
   * changed after the last request. Absent with no route.
   */
  thresholdTokens?: number;
  /** The session's last measured request as its row stores it; absent before the first, or after a reset. */
  lastRequest?: Pick<SessionLastRequest, "startedAt" | "provider" | "model" | "promptTokens">;
  /** When the idle timer checks the session next (gateway/idle-compaction.ts); absent with no check armed. */
  nextCheck?: IdleNextCheck;
  /** The timer's last check of the session since the gateway started, and what became of it. */
  lastCheck?: IdleLastCheck;
};

export type CompactionSettingsRead = {
  /** The session's own record, as `sessions.patch` wrote it; absent when it sets none. */
  stored?: CompactionSettings;
  /** What each field is when the session sets none: the configuration's default (source "config"), else the built-in one ("default"). */
  defaults: EffectiveCompactionSettings;
  /** The values in force, each with its source: "session", "config" or "default". */
  effective: EffectiveCompactionSettings;
  /** Whether the trigger and summary settings decide when and how the session compacts. Idle has its own answer. */
  applies: boolean;
  notApplicableReason?: CompactionSettingsNotApplicableReason;
  /** Absent when no model resolves for the session (no provider connected). */
  onModel?: CompactionFiguresOnModel;
  idle: CompactionIdleRead;
};

export type CompactionSettingsReadInputs = {
  config: PlayerOneConfig | undefined;
  sessionKey: string;
  entry: SessionEntry | undefined;
  model?: {
    provider: string;
    model: string;
    /** After the operator's cap. */
    contextWindowTokens: number;
    /** Before the cap, as the model's row gives it. */
    modelContextWindowTokens?: number;
    maxOutputTokens?: number;
  };
  /** The session's measured base, in the current model's tokens; absent where none is measured. */
  measuredBasePromptTokens?: number;
  managed: boolean;
  memorySession: boolean;
  serverCompaction: boolean;
  /** A channel history limit is set for the session's key (agents/pi-embedded-runner/history.ts). */
  historyLimited?: boolean;
  keepRecentTokens: number;
  reserveTokens: number;
  idleRoute?: CompactionIdleRead["route"];
  /** The idle route's window after the operator's cap, and the measured base in its tokens (absent where none is measured). */
  idleRouteContextWindowTokens?: number;
  idleRouteBasePromptTokens?: number;
  idleCacheLifetime: PromptCacheLifetime;
  lastRequest?: SessionLastRequest;
};

function notApplicableReason(inputs: CompactionSettingsReadInputs): CompactionSettingsNotApplicableReason | undefined {
  if (inputs.memorySession) {
    return "memory_session";
  }
  if (inputs.serverCompaction) {
    return "server_compaction";
  }
  return inputs.managed ? undefined : "native_mode";
}

function figuresOnModel(
  inputs: CompactionSettingsReadInputs & { model: NonNullable<CompactionSettingsReadInputs["model"]> },
  effective: EffectiveCompactionSettings,
): CompactionFiguresOnModel {
  const { model } = inputs;
  const window = model.contextWindowTokens;
  const base = inputs.measuredBasePromptTokens;
  const summary = resolveCompactionSummarySize({
    summary: effective.summary,
    contextWindowTokens: window, // secret-scan-ok -- token count
    maxOutputTokens: model.maxOutputTokens, // secret-scan-ok -- token count
  });
  const requestedTokens = /* secret-scan-ok -- token count */ resolveCompactionTriggerTokens({
    trigger: effective.trigger,
    contextWindowTokens: window, // secret-scan-ok -- token count
    basePromptTokens: base, // secret-scan-ok -- token count
  });
  const basePromptTokens = base ?? DEFAULT_COMPACTION_BASE_PROMPT_TOKENS; // secret-scan-ok -- token count
  // As the attempt resolves them (run/attempt.ts), with the measured base
  // standing in for the attempt's estimate of its own prompt and tools.
  const boundaries = resolveCompactionBoundaries({
    cfg: inputs.config,
    provider: model.provider,
    model: model.model,
    modelContextWindow: model.modelContextWindowTokens,
    effectiveContextWindowTokens: window,
    compactionReserveTokens: inputs.reserveTokens, // secret-scan-ok -- token count
    managedCompaction: inputs.managed,
    ...(inputs.managed
      ? {
          estimatedImmutablePromptTokens: basePromptTokens, // secret-scan-ok -- token count
          compactionKeepRecentTokens: inputs.keepRecentTokens, // secret-scan-ok -- token count
          checkpointOutputAllowanceTokens: summary.targetTokens, // secret-scan-ok -- token count
          compactionTriggerTokens: requestedTokens, // secret-scan-ok -- token count
        }
      : {}),
    automaticCompactionEnabled: true,
    openAIResponsesServerCompactionEnabled: inputs.serverCompaction,
  });
  const effectiveTokens = boundaries.compactionTriggerTokens; // secret-scan-ok -- token count
  const diagnostics = boundaries.diagnostics;
  const clamp =
    requestedTokens === undefined || !inputs.managed || requestedTokens === effectiveTokens
      ? undefined
      : effectiveTokens > requestedTokens
        ? ("raised_to_floor" as const)
        : ("lowered_to_window" as const);
  return {
    provider: model.provider,
    model: model.model,
    contextWindowTokens: window, // secret-scan-ok -- token count
    ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}), // secret-scan-ok -- token count
    basePromptTokens,
    basePromptMeasured: base !== undefined,
    trigger: {
      ...(requestedTokens !== undefined && inputs.managed ? { requestedTokens } : {}),
      effectiveTokens,
      ...(clamp ? { clamp } : {}),
      ...(inputs.managed && diagnostics
        ? {
            floorTokens:
              diagnostics.estimatedImmutablePromptTokens +
              diagnostics.retainedHistoryTargetTokens +
              diagnostics.checkpointAllowanceTokens +
              diagnostics.minimumSavingsTokens,
          }
        : {}),
      warningTokens: boundaries.warningBoundaryTokens, // secret-scan-ok -- token count
      ...(boundaries.impossibleFitReason ? { impossible: boundaries.impossibleFitReason } : {}),
      reasons: boundaries.reasons,
    },
    summary,
    idleThresholdTokens: /* secret-scan-ok -- token count */ compactionThresholdTokens({
      percent: effective.idle.percent,
      contextWindowTokens: window, // secret-scan-ok -- token count
      basePromptTokens: base, // secret-scan-ok -- token count
    }),
  };
}

/** Pure. A session's settings, their defaults, the values in force and what they come to on its model. */
export function describeCompactionSettings(inputs: CompactionSettingsReadInputs): CompactionSettingsRead {
  const entry = inputs.entry;
  const effective = resolveCompactionSettings({ config: inputs.config, sessionKey: inputs.sessionKey, entry });
  const defaults = resolveCompactionSettings({
    config: inputs.config,
    sessionKey: inputs.sessionKey,
    entry: entry ? { ...entry, compaction: undefined } : undefined,
  });
  const notApplicable = notApplicableReason(inputs);
  const idle = resolveIdleApplicability({
    enabled: effective.idle.enabled,
    enabledSource: effective.source.idleEnabled,
    serverCompaction: inputs.serverCompaction,
    cacheLifetime: inputs.idleCacheLifetime,
  });
  const lastRequest = inputs.lastRequest;
  // What the row stores, as the resolver reads it: each field checked, and
  // nothing the row holds besides the three settings.
  const stored = readCompactionSettings(entry?.compaction);
  // Idle compacts only by a run that only compacts, which makes no call in
  // Pi's own mode or for a run shown less than the whole history, so those
  // keep it off as surely as its own setting or the cache, and the timer
  // never opens an episode only for it to be declined.
  const idleReason: CompactionIdleReason | undefined = inputs.memorySession
    ? "memory_session"
    : inputs.serverCompaction
      ? "server_compaction"
      : !inputs.managed
        ? "native_mode"
        : inputs.historyLimited
          ? "history_limited"
          : idle.applies
            ? undefined
            : idle.reason;
  return {
    ...(stored ? { stored } : {}),
    defaults,
    effective,
    applies: notApplicable === undefined,
    ...(notApplicable ? { notApplicableReason: notApplicable } : {}),
    ...(inputs.model ? { onModel: figuresOnModel({ ...inputs, model: inputs.model }, effective) } : {}),
    idle: {
      ...(idleReason ? { applies: false, reason: idleReason } : { applies: true }),
      ...(inputs.idleRoute ? { route: inputs.idleRoute } : {}),
      cacheLifetime: inputs.idleCacheLifetime,
      minimumCacheLifetimeMs: IDLE_MINIMUM_CACHE_LIFETIME_MS,
      ...(inputs.idleRouteContextWindowTokens !== undefined
        ? {
            thresholdTokens: /* secret-scan-ok -- token count */ compactionThresholdTokens({
              percent: effective.idle.percent,
              contextWindowTokens: inputs.idleRouteContextWindowTokens, // secret-scan-ok -- token count
              basePromptTokens: inputs.idleRouteBasePromptTokens, // secret-scan-ok -- token count
            }),
          }
        : {}),
      ...(lastRequest
        ? {
            lastRequest: {
              startedAt: lastRequest.startedAt,
              provider: lastRequest.provider,
              model: lastRequest.model,
              promptTokens: lastRequest.promptTokens, // secret-scan-ok -- token count
            },
          }
        : {}),
    },
  };
}
