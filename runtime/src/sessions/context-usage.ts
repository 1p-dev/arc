/**
 * Shared "what is this thread's current context usage" lookup.
 *
 * Reads:
 *   - `session_index` row for the per-turn + cumulative token figures
 *     (lastTurnPromptTokens, inputTokens).
 *   - the session store entry for the active model id, provider, and its
 *     legacy `contextTokens` fallback.
 *   - the runner's generation-scoped compaction policy, whose
 *     `contextWindowTokens` is the uncapped provider-surface window.
 *
 * Picks the "effective prompt size" the model picker (UI) and the LLM
 * (via `oc_context_usage`) should compare against the model window:
 *
 *   - Prefer `lastTurnPromptTokens` -- the actual outgoing prompt size from
 *     the most recent `llm_output` (or `after_compaction` event).
 *   - If that value is missing OR clearly stale (more than the window can
 *     physically hold -- happens on sessions written by older plugin builds
 *     that didn't track per-turn size), fall back to the cumulative
 *     `inputTokens` capped at the model window. The cumulative figure can't
 *     exceed the window either, since the model would have refused the
 *     request.
 *   - When neither is usable returns null.
 *
 * NO WebSocket; this is an in-process call. The plugin shares a process
 * with the runtime so all data is locally readable.
 */

import { harnessTurnModel } from "../agents/harness-chat-model/chat-models.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { splitTrailingThinkingLevel } from "../canon/chain-entry.js";
import {
  SESSION_USAGE_SCHEMA_VERSION,
  sessionIndexGetUsage,
  type SessionIndexUsageRow,
} from "../chat-catalog/session-index.js";
import { loadConfig } from "../config/config.js";
import { shownChatFastMode } from "../config/sessions/chat-fast-mode.js";
import type { SessionAcpMeta, SessionEntry } from "../config/sessions/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { type HarnessContextReport, readHarnessContextReport } from "./harness-context-report.js";
import { loadSessionMeta } from "./session-files.js";

export type CompactionPolicySuppression = "openai_server";

export type RecordSessionCompactionPolicyParams = {
  sessionKey: string;
  sessionId: string;
  provider?: string;
  model?: string;
  contextWindowTokens?: number;
  contextWindowEstimated?: boolean;
  warningBoundaryTokens?: number;
  compactionTriggerTokens?: number;
  suppression?: CompactionPolicySuppression;
};

type StoredSessionCompactionPolicy = {
  sessionId: string;
  provider?: string;
  model?: string;
  contextWindowTokens: number;
  contextWindowEstimated?: boolean;
  warningBoundaryTokens: number;
  compactionTriggerTokens: number;
  suppression?: CompactionPolicySuppression;
};

const MAX_SESSION_COMPACTION_POLICIES = 512;
const MAX_MODELS_PER_SESSION_POLICY = 4;
// Written by the llm_output hook and attempt/compact paths in this graph, read
// by the models and whoami tools through the plugin-sdk seam, which outside a
// dist runtime is a second evaluation of this module: one map per process, not
// per graph. Keyed per sessionKey -> per (provider, model) so a mid-turn model
// switch never overwrites the previously measured model's policy slot.
const sessionCompactionPolicies = resolveGlobalSingleton(
  Symbol.for("player-one.sessions.compaction-policies"),
  () => new Map<string, Map<string, StoredSessionCompactionPolicy>>(),
);

function normalizeBoundaryTokens(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.floor(value);
}

function normalizeContextWindowTokens(value: unknown): number | undefined {
  const normalized = normalizeBoundaryTokens(value);
  return normalized !== undefined && normalized > 0 ? normalized : undefined;
}

function normalizeOptionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stripProfileSuffix(value: string): string {
  const bare = splitTrailingAuthProfile(value).model.trim();
  if (!bare.includes("@")) {
    return bare;
  }
  let cursor = bare.startsWith("@") ? 1 : 0;
  while (cursor < bare.length) {
    const at = bare.indexOf("@", cursor);
    if (at <= 0 || at >= bare.length - 1) {
      break;
    }
    if (bare[at - 1] === "/") {
      const nextSlash = bare.indexOf("/", at + 1);
      if (nextSlash > at + 1 && !bare.slice(at + 1, nextSlash).includes(":")) {
        cursor = nextSlash + 1;
        continue;
      }
    }
    if (/^\d{8}(?:@|$)/.test(bare.slice(at + 1))) {
      cursor = at + 9;
      continue;
    }
    const before = bare.slice(0, at).trim();
    if (before && !before.endsWith("/")) {
      return before;
    }
    break;
  }
  return bare;
}

function stripContextModelProfile(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.includes("@")) {
    return trimmed;
  }
  const parsed = splitTrailingThinkingLevel(trimmed);
  const bracket = parsed.ref !== trimmed ? trimmed.slice(parsed.ref.length).trim() : "";
  if (
    bracket.slice(1, -1).trim().length > 0 &&
    parsed.invalidThinking === undefined &&
    parsed.invalidHarness === undefined
  ) {
    const strippedBase = stripProfileSuffix(parsed.ref);
    if (strippedBase !== parsed.ref) {
      return `${strippedBase}${bracket}`;
    }
  }
  return stripProfileSuffix(trimmed);
}

function normalizeContextModelId(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const stripped = stripContextModelProfile(value);
  return stripped || null;
}

function policyModelKey(provider?: string | null, model?: string | null): string {
  const p = normalizeOptionalText(provider)?.toLowerCase() ?? "";
  const m = normalizeContextModelId(model)?.toLowerCase() ?? "";
  return `${p}\0${m}`;
}

function sameOptionalRef(stored: string | undefined, wanted: string | null): boolean {
  if (!stored) {
    return true;
  }
  const normalizedWanted = normalizeOptionalText(wanted);
  return Boolean(normalizedWanted && stored.toLowerCase() === normalizedWanted.toLowerCase());
}

/**
 * Keep the resolved runner policy beside the current prompt estimate without
 * re-deriving it in the plugin. This is an optional, bounded runtime cache:
 * older runtimes and the first read after a restart simply return the legacy
 * context-usage shape until a completed turn or compaction publishes fresh
 * policy values.
 */
export function recordSessionCompactionPolicy(params: RecordSessionCompactionPolicyParams): void {
  const sessionKey = params.sessionKey.trim();
  const sessionId = params.sessionId.trim();
  if (!sessionKey) {
    return;
  }

  const contextWindowTokens = normalizeContextWindowTokens(params.contextWindowTokens); // secret-scan-ok -- token count
  const warningBoundaryTokens = normalizeBoundaryTokens(params.warningBoundaryTokens); // secret-scan-ok -- token count
  const compactionTriggerTokens = normalizeBoundaryTokens(params.compactionTriggerTokens); // secret-scan-ok -- token count
  if (
    !sessionId ||
    contextWindowTokens === undefined ||
    warningBoundaryTokens === undefined ||
    compactionTriggerTokens === undefined
  ) {
    sessionCompactionPolicies.delete(sessionKey);
    return;
  }
  const provider = normalizeOptionalText(params.provider);
  const model = normalizeContextModelId(params.model) ?? undefined;
  const modelKey = policyModelKey(provider, model);

  const existing = sessionCompactionPolicies.get(sessionKey);
  const perSession = new Map<string, StoredSessionCompactionPolicy>();
  if (existing) {
    for (const [key, entry] of existing.entries()) {
      if (entry.sessionId === sessionId && key !== modelKey) {
        perSession.set(key, entry);
      }
    }
  }
  perSession.set(modelKey, {
    sessionId,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    contextWindowTokens,
    ...(params.contextWindowEstimated === true ? { contextWindowEstimated: true } : {}),
    warningBoundaryTokens,
    compactionTriggerTokens,
    ...(params.suppression === "openai_server" ? { suppression: params.suppression } : {}),
  });
  while (perSession.size > MAX_MODELS_PER_SESSION_POLICY) {
    const oldestModelKey = perSession.keys().next().value;
    if (typeof oldestModelKey === "string") {
      perSession.delete(oldestModelKey);
    } else {
      break;
    }
  }

  sessionCompactionPolicies.delete(sessionKey);
  sessionCompactionPolicies.set(sessionKey, perSession);

  if (sessionCompactionPolicies.size <= MAX_SESSION_COMPACTION_POLICIES) {
    return;
  }
  const oldestSessionKey = sessionCompactionPolicies.keys().next().value;
  if (typeof oldestSessionKey === "string") {
    sessionCompactionPolicies.delete(oldestSessionKey);
  }
}

function readSessionCompactionPolicy(params: {
  sessionKey: string;
  sessionId?: string;
  provider: string | null;
  model: string | null;
}): StoredSessionCompactionPolicy | undefined {
  const perSession = sessionCompactionPolicies.get(params.sessionKey);
  if (!perSession || perSession.size === 0) {
    return undefined;
  }
  const normalizedModel = normalizeContextModelId(params.model);
  const matches = (entry: StoredSessionCompactionPolicy): boolean => {
    if (params.sessionId && entry.sessionId !== params.sessionId) {
      return false;
    }
    return sameOptionalRef(entry.provider, params.provider) && sameOptionalRef(entry.model, normalizedModel);
  };
  const exactKey = policyModelKey(params.provider, normalizedModel);
  const exact = perSession.get(exactKey);
  let matched: StoredSessionCompactionPolicy | undefined = exact && matches(exact) ? exact : undefined;
  if (!matched) {
    for (const entry of perSession.values()) {
      if (matches(entry)) {
        matched = entry;
      }
    }
  }
  if (!matched) {
    return undefined;
  }

  sessionCompactionPolicies.delete(params.sessionKey);
  sessionCompactionPolicies.set(params.sessionKey, perSession);
  return matched;
}

export function readSessionModelCompactionPolicy(params: {
  sessionKey: string;
  sessionId?: string;
  provider: string | null;
  model: string | null;
}): { contextWindowTokens: number; contextWindowEstimated?: boolean } | undefined {
  const key = params.sessionKey.trim();
  if (!key) {
    return undefined;
  }
  const policy = readSessionCompactionPolicy({
    sessionKey: key,
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    provider: params.provider,
    model: params.model,
  });
  if (!policy) {
    return undefined;
  }
  return {
    contextWindowTokens: policy.contextWindowTokens, // secret-scan-ok -- token count
    ...(policy.contextWindowEstimated ? { contextWindowEstimated: true } : {}),
  };
}

export interface TokenUsageTotals {
  /** Uncached input reported by the provider across the relevant model calls. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Full processed prompt: input + cacheRead + cacheWrite. */
  prompt: number;
  /** Full processed prompt + output. */
  total: number;
}

export type TokenUsageTracking =
  | {
      supported: false;
      schemaVersion: number;
    }
  | {
      supported: true;
      schemaVersion: typeof SESSION_USAGE_SCHEMA_VERSION;
      /** Last completed reply: prompt-side figures (input/cacheRead/cacheWrite) are the FINAL sub-call only (context truth); output is summed across the turn (generation truth). */
      lastTurn: TokenUsageTotals;
      /** Provider totals accumulated since the most recent compaction hook. */
      sinceCompaction: TokenUsageTotals & { turnCount: number };
    };

export interface SessionContextUsage {
  sessionKey: string;
  /** Model id reported by the session store entry (the bare id, `<model>`). */
  model: string | null;
  /** Provider reported by the session store entry (e.g. `anthropic`, `xai`, `openai-codex`). */
  modelProvider: string | null;
  /**
   * Per-session model override (bare model id). Set the instant the operator
   * switches model (`/model` directive or sessions.patch) -- BEFORE any turn
   * runs on it, whereas `model` above only catches up after the next completed
   * turn. "What is this session running on" should prefer this when present.
   */
  modelOverride: string | null;
  /** Per-session provider override, set alongside `modelOverride`. */
  providerOverride: string | null;
  /**
   * The auth-profile id (e.g. `anthropic:default`) this session resolved to --
   * `sessionEntry.authProfileOverride`, set by resolveSessionAuthProfileOverride
   * when the session picks an account. For a provider with multiple accounts this
   * is the one THIS session is on, so whoami can name the live account rather than
   * guessing the first-listed one. `null` for single-account providers / sessions
   * that have not resolved an account yet.
   */
  authProfileId: string | null;
  /**
   * The session's effort (thinking) level — `sessionEntry.thinkingLevel`, set
   * by the composer chip / sessions.patch / directives. `null` when the
   * session runs on the agent default (no per-session override recorded).
   */
  thinkingLevel: string | null;
  /** The session's fast-mode toggle; `null` when never set. */
  fastMode: boolean | null;
  /**
   * The model that PRODUCED the count (session entry `usageModel` /
   * `usageModelProvider`, stamped with the usage snapshot). Distinct from the
   * dispatch model above: the two diverge the moment a switch lands without a
   * completed turn. `null` on older entries without provenance.
   */
  usageModel: string | null;
  usageModelProvider: string | null;
  /**
   * Whether the measured pair equals the effective dispatch pair
   * (`modelOverride ?? model` / `providerOverride ?? modelProvider`).
   * `false` = they disagree: the count and the dispatch model's window are not
   * comparable (tokenizer families differ), so no ratio should be rendered
   * against the dispatch model. `null` = no provenance on the entry.
   */
  measuredOnEffective: boolean | null;
  /**
   * The window used as the denominator below: the MEASURED model's window --
   * its recorded runner policy when it matches that pair, else the session's
   * recorded `contextTokens` (written with the same snapshot). Only entries
   * without provenance fall back to the dispatch model's window (operator's
   * tenant-1a2b3c4e bug, 2026-08-21: a count measured on Opus 5 was divided by the
   * override model's window and showed 100%).
   */
  contextWindow: number | null;
  /** True when the active model's context window is an estimated default rather than a known limit. */
  contextWindowEstimated?: boolean;
  /** Which window became the denominator. */
  contextWindowSource:
    | "usage-model-policy"
    | "usage-model-recorded"
    | "dispatch-model-policy"
    | "session-recorded"
    | "harness"
    | "none";
  /** A coding-harness session's own report, the only source of its context figures; absent for any other session. */
  harnessContext?: HarnessContextReport;
  /** Runner-resolved window for the effective/dispatch model when a policy is recorded. */
  dispatchContextWindow?: number;
  /** True when the effective/dispatch model's window is an estimated default. */
  dispatchContextWindowEstimated?: boolean;
  /** Runner-resolved boundary for the one-per-generation warning. */
  warningBoundaryTokens?: number;
  /** Runner-resolved point at which Player One starts automatic compaction. */
  compactionTriggerTokens?: number;
  /** Provider mechanism that owns compaction instead of the Player One trigger. */
  suppression?: CompactionPolicySuppression;
  /** Size of the most recent outgoing prompt (input + cacheRead + cacheWrite). */
  lastTurnPromptTokens: number;
  /** Cumulative input tokens across every turn of the session. */
  inputTokens: number;
  /** Version-gated provider usage for the last reply and current compaction segment. */
  tokenUsage: TokenUsageTracking;
  /**
   * The "current prompt size" we recommend any fit / capacity check uses
   * (see the docstring above for the picking logic).
   */
  effective: number;
  /**
   * `effective / contextWindow * 100`, rounded to one decimal. `null` when
   * we couldn't compute it (missing window).
   */
  pct: number | null;
  /**
   * Short label classifying the % bucket. Useful for the LLM tool: lets
   * the model phrase its self-check without doing the maths.
   *   - "ok": below 50%
   *   - "filling": 50%–79%
   *   - "near-compact": 80%–94%
   *   - "very-full": 95%+
   *   - "unknown": pct could not be computed
   */
  bucket: "ok" | "filling" | "near-compact" | "very-full" | "unknown";
  /** Which field was used to compute `effective` (for diagnostics + tooltip). */
  source: "last-turn" | "cumulative-capped" | "cumulative" | "harness" | "none";
}

/**
 * Canonical empty context-usage snapshot for a valid session key that has no
 * `session_index` row or session store entry yet (for example an unsaved side
 * chat or brand-new chat before its first turn).
 */
export function emptySessionContextUsage(sessionKey: string): SessionContextUsage {
  return {
    sessionKey,
    model: null,
    modelProvider: null,
    modelOverride: null,
    providerOverride: null,
    authProfileId: null,
    thinkingLevel: null,
    fastMode: null,
    usageModel: null,
    usageModelProvider: null,
    measuredOnEffective: null,
    contextWindow: null,
    contextWindowSource: "none",
    lastTurnPromptTokens: 0,
    inputTokens: 0,
    tokenUsage: { supported: false, schemaVersion: 0 },
    effective: 0,
    pct: null,
    bucket: "unknown",
    source: "none",
  };
}

export async function getSessionContextUsage(sessionKey: string): Promise<SessionContextUsage | null> {
  if (!sessionKey) {
    return null;
  }
  const row = sessionIndexGetUsage(sessionKey);

  let model: string | null = null;
  let modelProvider: string | null = null;
  let modelOverride: string | null = null;
  let providerOverride: string | null = null;
  let authProfileId: string | null = null;
  let thinkingLevel: string | null = null;
  let fastMode: boolean | null = null;
  let usageModel: string | null = null;
  let usageModelProvider: string | null = null;
  let recordedContextTokens: number | null = null;
  let harnessContext: HarnessContextReport | undefined;
  let hasSessionEntry = false;
  try {
    const meta = await loadSessionMeta(sessionKey);
    if (meta) {
      hasSessionEntry = true;
      model = normalizeContextModelId(meta.model);
      modelProvider = typeof meta.modelProvider === "string" ? meta.modelProvider : null;
      modelOverride = normalizeContextModelId(meta.modelOverride);
      providerOverride =
        typeof meta.providerOverride === "string" && meta.providerOverride ? meta.providerOverride : null;
      authProfileId =
        typeof meta.authProfileOverride === "string" && meta.authProfileOverride ? meta.authProfileOverride : null;
      thinkingLevel = typeof meta.thinkingLevel === "string" && meta.thinkingLevel ? meta.thinkingLevel : null;
      fastMode = shownChatFastMode(meta) ?? null;
      usageModel = normalizeContextModelId(meta.usageModel);
      usageModelProvider =
        typeof meta.usageModelProvider === "string" && meta.usageModelProvider.trim()
          ? meta.usageModelProvider.trim()
          : null;
      const hasResolvedModelIdentity = Boolean(modelOverride ?? providerOverride ?? model ?? modelProvider);
      if (hasResolvedModelIdentity && typeof meta.contextTokens === "number" && meta.contextTokens > 0) {
        recordedContextTokens = meta.contextTokens;
      }
      harnessContext = readHarnessContextReport(sessionKey, meta as Pick<SessionEntry, "acp" | "harnessContextFill">);
      // A harness chat's turns write no model on its row: its ACP record and its open session say what it runs.
      if (meta.acp && !model) {
        const ran = await harnessTurnModel({ cfg: loadConfig(), sessionKey, meta: meta.acp as SessionAcpMeta });
        model = normalizeContextModelId(ran?.model);
        modelProvider = ran?.provider ?? modelProvider;
      }
    }
  } catch {
    // Best-effort -- the index row is still useful without the model info.
  }

  // A session that exists in the session store but has no index row yet (brand-new
  // chat, or the first turn after a model switch hasn't completed) still has
  // useful model/override info -- return it with zeroed token figures rather
  // than nothing.
  if (!row && !hasSessionEntry) {
    return null;
  }

  // The dispatch model's runner policy still owns the boundaries (warning,
  // compaction trigger, suppression): those describe the model the NEXT turn
  // runs on.
  const effectiveProvider = providerOverride ?? modelProvider;
  const effectiveModel = modelOverride ?? model;
  const compactionPolicy = row
    ? readSessionCompactionPolicy({
        sessionKey,
        sessionId: row.sessionId,
        provider: effectiveProvider,
        model: effectiveModel,
      })
    : undefined;

  // ONE owner for "which model's window is the denominator": the model that
  // produced the count. A count measured on one tokenizer family cannot be
  // read against another family's window, so when provenance exists only the
  // measured model's window is a denominator; the dispatch model's window is
  // the fallback for entries that predate provenance.
  const hasMeasuredProvenance = Boolean(usageModel && usageModelProvider);
  const sameRef = (a: string | null, b: string | null): boolean =>
    Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
  const measuredOnEffective: boolean | null = hasMeasuredProvenance
    ? sameRef(usageModelProvider, effectiveProvider) && sameRef(usageModel, effectiveModel)
    : null;
  let contextWindow: number | null = null;
  let contextWindowEstimated = false;
  let contextWindowSource: SessionContextUsage["contextWindowSource"] = "none";
  // After compaction rewrites lastTurnPromptTokens in the compacting (effective)
  // model's basis, align the denominator with the effective model's live policy
  // rather than a stale pre-switch usageModel window.
  if (harnessContext) {
    contextWindow = harnessContext.size ?? null;
    contextWindowSource = harnessContext.size !== undefined ? "harness" : "none";
  } else if (row?.contextProjectionSource === "compaction" && compactionPolicy) {
    contextWindow = compactionPolicy.contextWindowTokens;
    contextWindowEstimated = compactionPolicy.contextWindowEstimated === true;
    contextWindowSource = "dispatch-model-policy";
  } else if (hasMeasuredProvenance) {
    const usagePolicy = row
      ? readSessionCompactionPolicy({
          sessionKey,
          sessionId: row.sessionId,
          provider: usageModelProvider,
          model: usageModel,
        })
      : undefined;
    if (usagePolicy) {
      contextWindow = usagePolicy.contextWindowTokens;
      contextWindowEstimated = usagePolicy.contextWindowEstimated === true;
      contextWindowSource = "usage-model-policy";
    } else if (recordedContextTokens) {
      contextWindow = recordedContextTokens;
      contextWindowSource = "usage-model-recorded";
    }
  } else if (compactionPolicy) {
    contextWindow = compactionPolicy.contextWindowTokens;
    contextWindowEstimated = compactionPolicy.contextWindowEstimated === true;
    contextWindowSource = "dispatch-model-policy";
  } else if (recordedContextTokens) {
    contextWindow = recordedContextTokens;
    contextWindowSource = "session-recorded";
  }

  const lastTurn = row?.lastTurnPromptTokens || 0;
  // Current OCCUPANCY is the last outgoing prompt plus that call's reply. The
  // stored prompt necessarily predates the completion it produced, which is
  // why the gauge sat a turn behind and walls were hit with no warning. Only
  // the FINAL sub-call's output is added -- every earlier reply in a tool loop
  // is already inside that prompt. Reported separately from lastTurn so the
  // response field keeps meaning exactly what its name says.
  const lastTurnOccupancy = lastTurn > 0 ? lastTurn + (row?.lastTurnOutputTokens || 0) : 0;
  const cumulative = row?.inputTokens || 0;
  const hasAuthoritativeProjection =
    row?.contextProjectionSource === "transcript-path" || row?.contextProjectionSource === "compaction";

  let effective = 0;
  let source: SessionContextUsage["source"] = "none";
  if (harnessContext) {
    if (harnessContext.used !== undefined) {
      effective = harnessContext.used;
      source = "harness";
    }
  } else if (hasAuthoritativeProjection) {
    // Transcript rewrites and completed compactions explicitly measure the
    // active path. Zero is therefore known-empty rather than a reason to use
    // lifetime input, and an over-window path is a real model-fit condition.
    effective = lastTurnOccupancy;
    source = "last-turn";
  } else if (lastTurn > 0) {
    // We HAVE a per-turn figure. Use it when it physically fits the window
    // (+5% slack for system-prompt/overhead drift). If it EXCEEDS the window it
    // is stale or wrong (a row from an older build, or a pre-fix cache-summed
    // value), so the honest answer is "unknown" -- fall through to source
    // "none". We deliberately do NOT substitute the cumulative figure here:
    // cumulative `inputTokens` is a per-session running total that answers a
    // different question and, capped at the window, would falsely pin the gauge
    // to 100%. (The value self-heals on the next turn's llm_output.)
    if (!contextWindow || lastTurn <= contextWindow * 1.05) {
      effective = lastTurnOccupancy;
      source = "last-turn";
    }
  } else if (cumulative > 0) {
    // No per-turn figure at all (brand-new session, or a row written before
    // per-turn tracking existed). Cumulative input is the only signal we have;
    // cap it at the window so the gauge still shows something sensible.
    effective = contextWindow ? Math.min(cumulative, contextWindow) : cumulative;
    source = contextWindow ? "cumulative-capped" : "cumulative";
  }

  // pct is null (=> bucket "unknown") when there is no usable figure or no
  // window. An authoritative zero is a usable 0%, not an unknown value.
  const pct = contextWindow && source !== "none" ? Math.min(100, (effective / contextWindow) * 100) : null;
  const bucket: SessionContextUsage["bucket"] =
    pct == null ? "unknown" : pct >= 95 ? "very-full" : pct >= 80 ? "near-compact" : pct >= 50 ? "filling" : "ok";
  const tokenUsage = buildTokenUsage(row);

  return {
    sessionKey,
    model,
    modelProvider,
    modelOverride,
    providerOverride,
    authProfileId,
    thinkingLevel,
    fastMode,
    usageModel,
    usageModelProvider,
    measuredOnEffective,
    contextWindow,
    ...(contextWindowEstimated ? { contextWindowEstimated: true } : {}),
    contextWindowSource,
    ...(harnessContext ? { harnessContext } : {}),
    ...(compactionPolicy
      ? {
          dispatchContextWindow: compactionPolicy.contextWindowTokens,
          ...(compactionPolicy.contextWindowEstimated ? { dispatchContextWindowEstimated: true } : {}),
          warningBoundaryTokens: compactionPolicy.warningBoundaryTokens, // secret-scan-ok -- token count
          compactionTriggerTokens: compactionPolicy.compactionTriggerTokens, // secret-scan-ok -- token count
          ...(compactionPolicy.suppression ? { suppression: compactionPolicy.suppression } : {}),
        }
      : {}),
    lastTurnPromptTokens: lastTurn,
    inputTokens: cumulative,
    tokenUsage,
    effective,
    pct: pct == null ? null : Math.round(pct * 10) / 10,
    bucket,
    source,
  };
}

function usageTotals(input: number, output: number, cacheRead: number, cacheWrite: number): TokenUsageTotals {
  const prompt = input + cacheRead + cacheWrite;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    prompt,
    total: prompt + output,
  };
}

function buildTokenUsage(row: SessionIndexUsageRow | null): TokenUsageTracking {
  const schemaVersion = row?.usageSchemaVersion ?? 0;
  if (schemaVersion !== SESSION_USAGE_SCHEMA_VERSION || !row) {
    return { supported: false, schemaVersion };
  }
  return {
    supported: true,
    schemaVersion: SESSION_USAGE_SCHEMA_VERSION,
    lastTurn: usageTotals(
      row.lastTurnInputTokens,
      row.lastTurnOutputTokens,
      row.lastTurnCacheReadTokens,
      row.lastTurnCacheWriteTokens,
    ),
    sinceCompaction: {
      ...usageTotals(
        row.sinceCompactionInputTokens,
        row.sinceCompactionOutputTokens,
        row.sinceCompactionCacheReadTokens,
        row.sinceCompactionCacheWriteTokens,
      ),
      turnCount: row.sinceCompactionTurnCount,
    },
  };
}
