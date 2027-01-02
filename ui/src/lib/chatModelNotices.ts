/**
 * Pure wire readers and display helpers for chat model routing decisions,
 * per-turn temporary fallbacks, one-time repin notices, and sessions.patch
 * soft refusals (Unified Routing Phase 2 — additive wire contract with
 * graceful fallback for older runtimes).
 */
import { displayModelName } from "@/components/modelProviders";
import { splitTrailingThinkingLevel } from "@/lib/chainEntry";
import { splitEntryProfile } from "@/lib/providerAccountKind";

export const ROUTE_DECISION_SOURCES = [
  "session_pin",
  "chat_route",
  "rule",
  "pool_strategy",
  "default_list",
  "auto",
  "account_order",
] as const;

export type RouteDecisionSource = (typeof ROUTE_DECISION_SOURCES)[number];

export interface RouteDecisionEffectiveModel {
  provider: string;
  model: string;
  label?: string;
  effort?: string;
}

export interface RouteDecisionInfo {
  source: RouteDecisionSource;
  label: string;
  effectiveModel?: RouteDecisionEffectiveModel;
}

export interface TemporaryFallbackNotice {
  active: boolean;
  pinnedModel: string;
  fallbackModel: string;
  reason: string;
  retryAt?: number;
  pinGone?: true;
}

/** Single home for gone-pin words (button, tooltip, banner, and picker bottom bar). */
export function gonePinWords(fallback: {
  pinnedLabel: string;
  fallbackLabel: string;
  billing?: string;
}): { buttonModel: string; tooltip: string; banner: string; bar: string } {
  const { pinnedLabel, fallbackLabel, billing } = fallback;
  if (fallbackLabel) {
    const bill = billing ? ` (${billing})` : "";
    const gone = `${pinnedLabel} is no longer on this install; your pick is kept in case it comes back.`;
    return {
      buttonModel: fallbackLabel,
      tooltip: `${fallbackLabel} answers now. ${gone}`,
      banner: `${fallbackLabel} answers now${bill}. ${gone} Pick a model to switch for good.`,
      bar: `${fallbackLabel} answers in this chat now.`,
    };
  }
  const gone = `${pinnedLabel} is no longer on this install. Pick another model.`;
  return { buttonModel: "Select a model", tooltip: gone, banner: gone, bar: "Choose a model for this chat." };
}

export interface RepinNotice {
  oldModel: string;
  newModel: string;
  reason: string;
  at: number;
  /** Only the picked account was cleared: the model stays, and `reason` says it all. */
  accountOnly?: true;
}

export interface ModelRefusalNotice {
  kind?: string;
  reason?: string;
  canBill?: boolean;
  message: string;
  requestedModel?: string | null;
}

const INTERNAL_VIA_ID_PATTERN = /\s*\(\s*:?via:[a-z0-9_-]+(?::[a-z0-9_-]+)+\s*\)|(?:\s+|:|\b)via:[a-z0-9_-]+(?::[a-z0-9_-]+)+/gi;

/**
 * Strip accidental internal transport/profile suffixes such as
 * `via:cliproxy:a1` or `:via:cliproxy:a1` from operator-facing text so raw
 * internal IDs never render in UI copy.
 */
export function sanitizeUiModelLabel(text: string): string {
  return text.replace(INTERNAL_VIA_ID_PATTERN, "").replace(/\s{2,}/g, " ").trim();
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = sanitizeUiModelLabel(value);
  return trimmed.length > 0 ? trimmed : undefined;
}

function rawNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function finitePositiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function isRouteDecisionSource(value: unknown): value is RouteDecisionSource {
  return typeof value === "string" && (ROUTE_DECISION_SOURCES as readonly string[]).includes(value);
}

/** Read an additive `routeDecision` payload from `chat.activity` or `routing.test`. */
export function readRouteDecision(value: unknown): RouteDecisionInfo | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!isRouteDecisionSource(record.source)) return null;
  const label = nonEmptyString(record.label);
  if (!label) return null;
  let effectiveModel: RouteDecisionEffectiveModel | undefined;
  if (
    record.effectiveModel &&
    typeof record.effectiveModel === "object" &&
    !Array.isArray(record.effectiveModel)
  ) {
    const eff = record.effectiveModel as Record<string, unknown>;
    const provider = rawNonEmptyString(eff.provider);
    const model = rawNonEmptyString(eff.model);
    if (provider && model) {
      const effLabel = nonEmptyString(eff.label);
      const effort = rawNonEmptyString(eff.effort);
      effectiveModel = {
        provider,
        model,
        ...(effLabel ? { label: effLabel } : {}),
        ...(effort ? { effort } : {}),
      };
    }
  }
  return {
    source: record.source,
    label,
    ...(effectiveModel ? { effectiveModel } : {}),
  };
}

/** Read an additive `temporaryFallback` payload from `chat.activity`. */
export function readTemporaryFallback(value: unknown): TemporaryFallbackNotice | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.active !== true) return null;
  const pinGone = record.pinGone === true;
  const pinnedModel = rawNonEmptyString(record.pinnedModel);
  const fallbackModel = rawNonEmptyString(record.fallbackModel) ?? "";
  if (!pinnedModel || (!fallbackModel && !pinGone)) return null;
  const reason = nonEmptyString(record.reason) ?? "Temporary limit on the pinned model";
  const retryAt = pinGone ? undefined : finitePositiveNumber(record.retryAt);
  return {
    active: true,
    pinnedModel,
    fallbackModel,
    reason,
    ...(retryAt !== undefined ? { retryAt } : {}),
    ...(pinGone ? { pinGone: true as const } : {}),
  };
}

/** Read an additive `repinNotice` payload from `chat.activity`. */
export function readRepinNotice(value: unknown): RepinNotice | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const oldModel = rawNonEmptyString(record.oldModel);
  const newModel = rawNonEmptyString(record.newModel);
  const at = finitePositiveNumber(record.at);
  if (!oldModel || !newModel || at === undefined) return null;
  const reason = nonEmptyString(record.reason) ?? "No longer enabled for this chat";
  return { oldModel, newModel, reason, at, ...(record.accountOnly === true ? { accountOnly: true } : {}) };
}

/** Read a `sessions.patch` soft-refusal object (`payload.modelRefused`). */
export function readModelRefusal(
  value: unknown,
  requestedModel?: string | null,
): ModelRefusalNotice | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const message =
    nonEmptyString(record.operatorMessage) ??
    nonEmptyString(record.message) ??
    "That model could not be applied to this chat.";
  const kind = rawNonEmptyString(record.kind);
  const reason = rawNonEmptyString(record.reason);
  const canBill = typeof record.canBill === "boolean" ? record.canBill : undefined;
  return {
    ...(kind ? { kind } : {}),
    ...(reason ? { reason } : {}),
    ...(canBill !== undefined ? { canBill } : {}),
    message,
    ...(requestedModel !== undefined ? { requestedModel } : {}),
  };
}

export function sameRouteDecision(
  a: RouteDecisionInfo | null,
  b: RouteDecisionInfo | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.source === b.source &&
    a.label === b.label &&
    a.effectiveModel?.provider === b.effectiveModel?.provider &&
    a.effectiveModel?.model === b.effectiveModel?.model &&
    a.effectiveModel?.label === b.effectiveModel?.label &&
    a.effectiveModel?.effort === b.effectiveModel?.effort
  );
}

export function sameTemporaryFallback(
  a: TemporaryFallbackNotice | null,
  b: TemporaryFallbackNotice | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.active === b.active &&
    a.pinnedModel === b.pinnedModel &&
    a.fallbackModel === b.fallbackModel &&
    a.reason === b.reason &&
    a.retryAt === b.retryAt &&
    a.pinGone === b.pinGone
  );
}

export function sameRepinNotice(a: RepinNotice | null, b: RepinNotice | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.oldModel === b.oldModel &&
    a.newModel === b.newModel &&
    a.reason === b.reason &&
    a.accountOnly === b.accountOnly &&
    a.at === b.at
  );
}

/** Human-readable display label for a `provider/model` ref, stripping any pinned account, effort suffix, or internal transport IDs. */
export function formatModelRefLabel(ref: string): string {
  const bareModel = splitEntryProfile(splitTrailingThinkingLevel(ref).ref).model;
  const cleaned = sanitizeUiModelLabel(bareModel);
  const slash = cleaned.indexOf("/");
  if (slash <= 0) return displayModelName({ id: cleaned });
  return displayModelName({
    provider: cleaned.slice(0, slash),
    id: cleaned.slice(slash + 1),
  });
}
