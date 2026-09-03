import { createSubsystemLogger } from "../logging/subsystem.js";

/**
 * Process-level record of why the runtime booted in a *degraded* state -- it
 * came up and can serve, but something non-fatal was tolerated rather than
 * bricking boot (a config that had to be sanitized, a channel secret that could
 * not be resolved, etc.). Each entry is logged as a single `[STARTUP_DEGRADED]`
 * line and exposed on the health surface, so the control plane can tell
 * "up but degraded" apart from "crash-looping" and stop re-rolling the pod.
 *
 * This is intentionally a small in-process singleton: it is cleared and
 * recomputed at the start of every runtime boot (including in-process restarts).
 */

const log = createSubsystemLogger("startup");

export type StartupDegradedCode =
  | "CONFIG_SANITIZED"
  | "NATIVE_VAULT_REF_UNRESOLVED"
  | "CHANNEL_SECRET_UNRESOLVED"
  | "MODEL_PROVIDER_SECRET_UNRESOLVED"
  | "WEB_SEARCH_SECRET_UNRESOLVED"
  | "WEB_FETCH_SECRET_UNRESOLVED"
  | "CREDENTIAL_UNRESOLVED"
  // Boot could not rehydrate the in-flight flow runs. The runtime serves, but
  // suspended campaigns (quorum waits, approval waits, deadline timers) did not
  // come back -- and a tenant that had none looks identical from outside, which
  // is exactly what this surface exists to separate.
  | "FLOW_RUN_REHYDRATION_FAILED";

export type StartupDegradedEntry = {
  code: StartupDegradedCode;
  message: string;
  /** Optional structured detail, e.g. the config paths that were dropped. */
  detail?: string[];
};

const entries: StartupDegradedEntry[] = [];
const seen = new Set<string>();

export function markStartupDegraded(entry: StartupDegradedEntry): void {
  const dedupeKey = `${entry.code}:${entry.message}`;
  if (seen.has(dedupeKey)) {
    return;
  }
  seen.add(dedupeKey);
  entries.push(entry);
  const detailSuffix =
    entry.detail && entry.detail.length > 0 ? ` [${entry.detail.join(", ")}]` : "";
  log.warn(`[STARTUP_DEGRADED] ${entry.code}: ${entry.message}${detailSuffix}`);
}

export type StartupDegradedState = {
  active: boolean;
  entries: StartupDegradedEntry[];
};

export function getStartupDegradedState(): StartupDegradedState {
  return {
    active: entries.length > 0,
    entries: entries.map((entry) => ({
      ...entry,
      detail: entry.detail ? [...entry.detail] : undefined,
    })),
  };
}

/** Reset between boots (and for test isolation). */
export function clearStartupDegraded(): void {
  entries.length = 0;
  seen.clear();
}
