import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { VirtualAccountFailureTrace } from "./virtual-account-adapter.js";

const log = createSubsystemLogger("outbound-transport");

const MAX_UPSTREAM_ERROR_CHARS = 240;
const MAX_TRACE_ID_CHARS = 160;
const MAX_RETAINED_PROFILES = 64;

type FailureTraceStore = {
  byProfile: Map<string, VirtualAccountFailureTrace>;
  recent: VirtualAccountFailureTrace[];
};

const TRACE_STORE_KEY = Symbol.for("player-one.virtualAccountFailureTraces");

function traceStore(): FailureTraceStore {
  return resolveGlobalSingleton<FailureTraceStore>(TRACE_STORE_KEY, () => ({
    byProfile: new Map<string, VirtualAccountFailureTrace>(),
    recent: [],
  }));
}

/**
 * Strip API keys, bearer credentials, org/project ids, emails, and any known
 * runtime secret strings from an error text fragment before retaining it in
 * structured gateway logs or turn error metadata.
 */
export function sanitizeFailureTraceText(
  raw: string | undefined,
  secrets?: readonly (string | undefined)[],
): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  let text = raw;
  if (secrets) {
    for (const secret of secrets) {
      const trimmed = secret?.trim();
      if (trimmed && trimmed.length >= 4) {
        text = text.split(trimmed).join("[redacted-secret]");
      }
    }
  }
  const cleaned = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/giu, "Bearer [redacted-secret]")
    .replace(/(?<![A-Za-z0-9])(?:sk-|sk_|pk_|rk_|ek_|ghp_|AIza)[A-Za-z0-9_\-*.]{4,}/gu, "[redacted-key]")
    .replace(/(?<![A-Za-z0-9])org-[A-Za-z0-9]+/gu, "org-[redacted]")
    .replace(/(?<![A-Za-z0-9])proj_[A-Za-z0-9]+/gu, "proj_[redacted]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, "[redacted-email]")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) {
    return undefined;
  }
  return cleaned.length > MAX_UPSTREAM_ERROR_CHARS ? cleaned.slice(0, MAX_UPSTREAM_ERROR_CHARS) : cleaned;
}

function sanitizeIdentifier(raw: string | undefined, maxLen: number): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const scrubbed = trimmed.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, "[redacted-email]");
  return scrubbed.length > maxLen ? scrubbed.slice(0, maxLen) : scrubbed;
}

/**
 * Sanitize every string field on a `VirtualAccountFailureTrace` so neither
 * gateway logs nor turn error metadata ever retain credentials or emails.
 */
export function sanitizeFailureTrace(
  trace: VirtualAccountFailureTrace,
  secrets?: readonly (string | undefined)[],
): VirtualAccountFailureTrace {
  const traceId = sanitizeIdentifier(trace.traceId, MAX_TRACE_ID_CHARS);
  const connectionProfileId = sanitizeIdentifier(trace.connectionProfileId, 128) ?? "unknown";
  const profileId = sanitizeIdentifier(trace.profileId, 160);
  const viaRef = sanitizeIdentifier(trace.viaRef, 128);
  const modelId = sanitizeIdentifier(trace.modelId, 160);
  const upstreamError = sanitizeFailureTraceText(trace.upstreamError, secrets);
  const status = typeof trace.status === "number" && Number.isFinite(trace.status) ? Math.trunc(trace.status) : undefined;
  const retryAfterSec =
    typeof trace.retryAfterSec === "number" && Number.isFinite(trace.retryAfterSec) && trace.retryAfterSec > 0
      ? Math.ceil(trace.retryAfterSec)
      : undefined;
  return {
    ...(traceId ? { traceId } : {}),
    connectionProfileId,
    ...(profileId ? { profileId } : {}),
    ...(viaRef ? { viaRef } : {}),
    ...(modelId ? { modelId } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(upstreamError ? { upstreamError } : {}),
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
  };
}

/**
 * Format a sanitized failure trace as a single structured gateway log line.
 * Never includes credentials, operator emails, or prompt content.
 */
export function formatVirtualAccountFailureLogLine(trace: VirtualAccountFailureTrace): string {
  const parts: string[] = [
    "evt=virtual_account_failure",
    `connectionProfileId=${trace.connectionProfileId}`,
  ];
  if (trace.profileId) {
    parts.push(`profileId=${trace.profileId}`);
  }
  if (trace.viaRef) {
    parts.push(`viaRef=${trace.viaRef}`);
  }
  if (trace.modelId) {
    parts.push(`modelId=${trace.modelId}`);
  }
  if (trace.status !== undefined) {
    parts.push(`status=${trace.status}`);
  }
  if (trace.traceId) {
    parts.push(`traceId=${trace.traceId}`);
  }
  if (trace.retryAfterSec !== undefined) {
    parts.push(`retryAfterSec=${trace.retryAfterSec}`);
  }
  if (trace.upstreamError) {
    parts.push(`upstreamError=${JSON.stringify(trace.upstreamError)}`);
  }
  return parts.join(" ");
}

/**
 * Sanitize, log to the structured gateway logger, and retain (bounded) one
 * virtual-account failure trace for turn error metadata and diagnostics.
 */
export function recordVirtualAccountFailureTrace(
  trace: VirtualAccountFailureTrace,
  options?: {
    secrets?: readonly (string | undefined)[];
    logWarn?: (line: string) => void;
  },
): VirtualAccountFailureTrace {
  const clean = sanitizeFailureTrace(trace, options?.secrets);
  const line = formatVirtualAccountFailureLogLine(clean);
  if (options?.logWarn) {
    options.logWarn(line);
  } else {
    log.warn(line);
  }
  const store = traceStore();
  if (clean.profileId) {
    store.byProfile.delete(clean.profileId);
    store.byProfile.set(clean.profileId, clean);
    if (store.byProfile.size > MAX_RETAINED_PROFILES) {
      const oldest = store.byProfile.keys().next().value;
      if (oldest !== undefined) {
        store.byProfile.delete(oldest);
      }
    }
  }
  store.recent.push(clean);
  if (store.recent.length > MAX_RETAINED_PROFILES) {
    store.recent.splice(0, store.recent.length - MAX_RETAINED_PROFILES);
  }
  return clean;
}

/** Read the most recent retained failure trace for `profileId`, if any. */
export function getLastVirtualAccountFailureTrace(profileId: string): VirtualAccountFailureTrace | undefined {
  const key = profileId.trim();
  return key ? traceStore().byProfile.get(key) : undefined;
}

/** Read recent retained virtual-account failure traces (newest last, bounded to 64). */
export function listRecentVirtualAccountFailureTraces(): readonly VirtualAccountFailureTrace[] {
  return [...traceStore().recent];
}

/** Test isolation only. */
export function clearVirtualAccountFailureTracesForTests(): void {
  const store = traceStore();
  store.byProfile.clear();
  store.recent.length = 0;
}
