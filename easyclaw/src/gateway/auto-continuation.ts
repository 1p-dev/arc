import { normalizeInputProvenance } from "../sessions/input-provenance.js";

export interface AutoContinuationPending {
  kind: string;
  continuationId?: string;
  scheduledAt?: number;
  expiresAt?: number;
}

type AutoContinuationGlobal = typeof globalThis & {
  __g1_peekAutoContinuationPending?: (sessionKey: string) => unknown;
  __g1_clearAutoContinuationPending?: (sessionKey: string, continuationId: string) => void;
};

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeAutoContinuationPending(raw: unknown): AutoContinuationPending | null {
  if (!raw || typeof raw !== "object") return null;
  const entry = raw as Record<string, unknown>;
  const kind = typeof entry.kind === "string" && entry.kind.trim() ? entry.kind.trim() : "";
  if (!kind) return null;
  const scheduledAt = finiteNumber(entry.scheduledAt);
  const expiresAt = finiteNumber(entry.expiresAt);
  const continuationId =
    typeof entry.continuationId === "string" && entry.continuationId.trim()
      ? entry.continuationId.trim()
      : undefined;
  if (expiresAt !== undefined && Date.now() > expiresAt) return null;
  return {
    kind,
    ...(continuationId ? { continuationId } : {}),
    ...(scheduledAt !== undefined ? { scheduledAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

export function peekAutoContinuationPending(sessionKey: string): AutoContinuationPending | null {
  const fn = (globalThis as AutoContinuationGlobal).__g1_peekAutoContinuationPending;
  if (typeof fn !== "function") return null;
  try {
    return normalizeAutoContinuationPending(fn(sessionKey));
  } catch {
    return null;
  }
}

export type ToolsLoadContinuationMatch = "not_tools_load" | "unknown" | "current" | "superseded";

export function classifyToolsLoadContinuation(
  sessionKey: string,
  inputProvenance: unknown,
): ToolsLoadContinuationMatch {
  const provenance = normalizeInputProvenance(inputProvenance);
  if (provenance?.kind !== "internal_system" || provenance.sourceTool !== "tools_load") {
    return "not_tools_load";
  }
  // Missing or legacy state must run normally; only an exact mismatch proves
  // that a continuation has been superseded.
  if (!provenance.continuationId) return "unknown";
  const pending = peekAutoContinuationPending(sessionKey);
  if (!pending?.continuationId) return "unknown";
  return pending.continuationId === provenance.continuationId ? "current" : "superseded";
}

export function clearAutoContinuationPending(sessionKey: string, continuationId: string): void {
  const fn = (globalThis as AutoContinuationGlobal).__g1_clearAutoContinuationPending;
  if (typeof fn !== "function") return;
  try {
    fn(sessionKey, continuationId);
  } catch {
    // Best-effort bridge to plugin-owned state.
  }
}
