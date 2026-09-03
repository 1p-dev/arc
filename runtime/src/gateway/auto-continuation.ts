import {
  clearAutoContinuationPending as clearPendingContinuation,
  peekAutoContinuationPending as peekPendingContinuation,
} from "../agents/announce-suppression/auto-bump.js";
import { normalizeInputProvenance } from "../sessions/input-provenance.js";

export interface AutoContinuationPending {
  kind: string;
  continuationId?: string;
  scheduledAt?: number;
  expiresAt?: number;
}

/**
 * The pending auto-continuation for a session, or null.
 *
 * The marker is owned by `agents/announce-suppression/auto-bump.ts`, which
 * drops it once its two-minute window has passed. This used to reach it
 * through a `globalThis` function the plugin installed, with a normaliser
 * here because the value crossed an untyped boundary; the module is runtime
 * code now and the boundary is gone. The try/catch stays: a reader on the
 * per-turn path must not throw out of a chat turn over a missing marker.
 */
export function peekAutoContinuationPending(sessionKey: string): AutoContinuationPending | null {
  try {
    return peekPendingContinuation(sessionKey);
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
  if (!provenance.continuationId) {
    return "unknown";
  }
  const pending = peekAutoContinuationPending(sessionKey);
  if (!pending?.continuationId) {
    return "unknown";
  }
  return pending.continuationId === provenance.continuationId ? "current" : "superseded";
}

export function clearAutoContinuationPending(sessionKey: string, continuationId: string): void {
  try {
    clearPendingContinuation(sessionKey, continuationId);
  } catch {
    // Best effort: clearing a marker is never worth failing a turn for.
  }
}
