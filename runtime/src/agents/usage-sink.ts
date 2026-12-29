// A seam for reporting model calls the system makes outside an agent turn.
//
// Compaction, and anything like it, calls a model and bills for it, but writes
// no assistant message to a transcript -- so it was invisible in every usage
// figure the platform showed. That spend is real and belongs in the totals.
//
// This module deliberately imports nothing. The usage store lives under
// `runtime/`, and importing it from `agents/` would drag the whole storage
// stack into every code path that compacts a thread; the runtime installs the
// real sink at start-up instead. Anywhere the sink is not installed -- tests,
// the CLI, a plugin host -- reporting is a no-op rather than an error.

export type SystemUsageReport = {
  /** What the call was for, as an operator would name it: "compaction", "reading PDFs". */
  purpose: string;
  /** Model id, spelled as the transcript path spells it (bare, not qualified). */
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  /** The session the call was made for, so it counts in that chat's usage; omitted for a call made for none. */
  sessionKey?: string;
  /** The auth profile id of the account that served the call, when known. The store keeps it hashed only. */
  accountProfileId?: string;
  /** Which account behind a CLIProxyAPI router served the call (`X-CPA-TRACE-ID`), when known. */
  routerTrace?: { authIndex: string; requestId: string };
  /** The provider (router connection) the call went through, recorded beside `routerTrace`. */
  routerProvider?: string;
};

let sink: ((report: SystemUsageReport) => void) | null = null;

/** Installed once by the runtime. Passing null restores the no-op default. */
export function setSystemUsageSink(next: ((report: SystemUsageReport) => void) | null): void {
  sink = next;
}

/**
 * Report one system model call. Best-effort by contract, like every other
 * accounting path here: a metering fault must never fail the work it meters,
 * and compaction failing because a counter threw would be a far worse bug than
 * an under-reported figure.
 */
export function reportSystemUsage(report: SystemUsageReport): void {
  if (!sink) {
    return;
  }
  try {
    sink(report);
  } catch {
    // Swallowed on purpose: see above.
  }
}
