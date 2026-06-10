export interface AutoContinuationPending {
  kind: string;
  scheduledAt?: number;
  expiresAt?: number;
}

type AutoContinuationGlobal = typeof globalThis & {
  __g1_peekAutoContinuationPending?: (sessionKey: string) => unknown;
  __g1_clearAutoContinuationPending?: (sessionKey: string) => void;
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
  if (expiresAt !== undefined && Date.now() > expiresAt) return null;
  return {
    kind,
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

export function clearAutoContinuationPending(sessionKey: string): void {
  const fn = (globalThis as AutoContinuationGlobal).__g1_clearAutoContinuationPending;
  if (typeof fn !== "function") return;
  try {
    fn(sessionKey);
  } catch {
    // Best-effort bridge to plugin-owned state.
  }
}
