/**
 * Tracks consecutive tool-call *failures* per session so the failing tool
 * result itself can carry a STOP directive that breaks the agent out of a
 * retry loop — within the SAME run.
 *
 * Why this lives on the tool-result channel (not the system prompt):
 * a tool-call loop happens inside ONE run, where the system prompt is built
 * once and frozen for every model call (Anthropic prompt cache). A warning
 * injected at prompt-build time therefore can never appear mid-loop. The only
 * thing that updates each iteration is the message history — i.e. the tool
 * result — so that is where the loop-break has to ride. (Live incident: a
 * `sysadmin` agent called an unloaded `process` tool 440x in a single run;
 * the prompt-build not-found warning could never fire because the run's
 * system prompt was fixed before the first failure. See
 * plugin/src/hooks/assistant-images.ts for the injection site.)
 *
 * Two failure shapes are tracked:
 *   - "not_found"  — `Tool X not found` / `is not available`. Deterministically
 *     unrecoverable by retry; STOP after NOT_FOUND_THRESHOLD (the model should
 *     stop calling it / re-load it via tools_load, not keep trying).
 *   - "generic"    — the SAME tool returning the SAME error repeatedly. STOP
 *     after REPEATED_FAILURE_THRESHOLD (more lenient — legitimate retries with
 *     backoff are normal up to a point).
 *
 * Counter lifecycle (a streak, NOT a capped log — so it can climb past the
 * STOP threshold to the openclaw abort backstop):
 *   - increments on a failure whose fingerprint matches the last one
 *   - resets to 1 on a failure with a DIFFERENT fingerprint
 *   - resets to 0 (entry deleted) on any SUCCESS, on a USER message, or on
 *     session reset — all of which mean "the agent has moved on"
 *
 * Memory: gateways run for weeks, so the per-session Map is bounded by a hard
 * size cap (oldest-evicted) AND a stale-entry TTL. Entries are also deleted
 * eagerly on success / user-message / reset, so in practice only sessions with
 * an in-flight failing run hold an entry.
 */

type FailureKind = "not_found" | "generic";

interface FailureLoopEntry {
  /** Stable key for the current failure: `nf:<tool>` or `err:<tool>:<errHash>`. */
  fingerprint: string;
  toolName: string;
  kind: FailureKind;
  /** Consecutive failures with this exact fingerprint. */
  consecutive: number;
  /** Timestamp of the most recent failure (ms epoch). Drives TTL expiry. */
  updatedAt: number;
}

interface FailureLoopStore {
  /** Map<sessionKey, FailureLoopEntry>. Insertion-ordered, so the first key is
   *  the oldest for cap eviction. */
  map: Map<string, FailureLoopEntry>;
}

const store: FailureLoopStore = ((globalThis as any).__toolFailureLoopTracker ??= {
  map: new Map(),
});

/**
 * After this many consecutive `not found` failures of the same tool, the tool
 * result carries the STOP directive. Two-in-a-row almost always means the agent
 * is convinced a tool exists when it does not; a single one can be an honest
 * typo it self-corrects.
 */
export const NOT_FOUND_THRESHOLD = 2;

/**
 * After this many consecutive IDENTICAL failures of a real tool (same tool,
 * same error), inject the STOP directive. Higher than not-found because real
 * tools legitimately fail-and-retry (rate limits, transient I/O) — we only want
 * to intervene once it is clearly not making progress.
 */
export const REPEATED_FAILURE_THRESHOLD = 8;

/** Stale-entry expiry — drop a streak the agent has clearly moved on from. */
const STALE_AFTER_MS = 5 * 60 * 1000;

/** Hard cap on tracked sessions. Backstop against unbounded growth on a
 *  long-lived gateway even if some reset path is ever missed. Oldest evicted. */
const MAX_TRACKED_SESSIONS = 1000;

/** Back-compat alias for the original export name (imported by prompt-builder). */
export const NOT_FOUND_WARN_THRESHOLD = NOT_FOUND_THRESHOLD;

const NOT_FOUND_REGEX = /Tool\s+([A-Za-z0-9_:.-]+)\s+(?:not found|is not available)/i;

/** djb2 — small, dependency-free, good enough to dedupe error strings. */
function hashShort(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i += 1) {
    h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

/** Drop stale entries, then evict oldest until under the size cap. */
function pruneAndCap(now: number): void {
  for (const [key, entry] of store.map) {
    if (now - entry.updatedAt > STALE_AFTER_MS) {
      store.map.delete(key);
    }
  }
  while (store.map.size > MAX_TRACKED_SESSIONS) {
    const oldest = store.map.keys().next().value;
    if (oldest === undefined) break;
    store.map.delete(oldest);
  }
}

/**
 * Inspect a tool result and update the per-session failure streak.
 *
 * Call this exactly once per tool-result write (from before_message_write, so
 * counting and the inline STOP decision happen in order, synchronously).
 * `resultText` should be the tool result body and/or the runtime error string —
 * the not-found regex matches either.
 */
export function recordToolCallOutcome(params: {
  sessionKey: string;
  toolName?: string;
  isError: boolean;
  resultText?: string;
}): void {
  const { sessionKey } = params;
  if (!sessionKey) return;

  const now = Date.now();

  // A successful (or non-error) result means the agent made progress — forget
  // any streak so a fresh loop has to build up again from scratch.
  if (!params.isError) {
    store.map.delete(sessionKey);
    return;
  }

  const text = params.resultText ?? "";
  const notFound = text.match(NOT_FOUND_REGEX);
  const toolName =
    (params.toolName && params.toolName.trim()) || (notFound ? notFound[1] : "") || "tool";

  const kind: FailureKind = notFound ? "not_found" : "generic";
  const fingerprint =
    kind === "not_found" ? `nf:${toolName}` : `err:${toolName}:${hashShort(text.slice(0, 400))}`;

  const existing = store.map.get(sessionKey);
  if (existing && existing.fingerprint === fingerprint) {
    existing.consecutive += 1;
    existing.updatedAt = now;
    // Touch recency for cap ordering: re-insert at the tail.
    store.map.delete(sessionKey);
    store.map.set(sessionKey, existing);
  } else {
    store.map.set(sessionKey, { fingerprint, toolName, kind, consecutive: 1, updatedAt: now });
  }

  pruneAndCap(now);
}

/**
 * Inline STOP directive for the failing tool result, or null if this session
 * is not (yet) in a loop. Rides the tool result so the model sees it on the
 * very next iteration of the SAME run. Non-consuming: keeps returning while the
 * streak stays over threshold, so the model is told every iteration until it
 * stops or the openclaw abort backstop fires.
 */
export function getInlineLoopStop(sessionKey: string): string | null {
  if (!sessionKey) return null;
  const entry = store.map.get(sessionKey);
  if (!entry) return null;
  if (Date.now() - entry.updatedAt > STALE_AFTER_MS) {
    store.map.delete(sessionKey);
    return null;
  }

  if (entry.kind === "not_found") {
    if (entry.consecutive < NOT_FOUND_THRESHOLD) return null;
    return [
      `⚠ **STOP. Tool \`${entry.toolName}\` is not available (failed ${entry.consecutive}x in a row).**`,
      "",
      `Calling it again will fail again — it is not loaded in this session. Do NOT call \`${entry.toolName}\` again. Either:`,
      `  • load it first with \`tools_load({ tools: ["${entry.toolName}"] })\`, then retry once, or`,
      "  • achieve the goal a different way with the tools you already have, or",
      "  • stop and tell the user you cannot do this without that tool.",
      "",
      "---",
    ].join("\n");
  }

  if (entry.consecutive < REPEATED_FAILURE_THRESHOLD) return null;
  return [
    `⚠ **STOP. \`${entry.toolName}\` has failed with the same error ${entry.consecutive}x in a row.**`,
    "",
    "Retrying the identical call will not help. Change approach, or stop and report the failure to the user. Do NOT repeat this call unchanged.",
    "",
    "---",
  ].join("\n");
}

/**
 * Cross-run system-prompt warning (legacy). Kept for the case where a loop
 * spans turns; within a single run the inline STOP above is what actually
 * fires. Returns null unless a not-found streak is over threshold.
 */
export function consumeNotFoundWarning(sessionKey: string): string | null {
  if (!sessionKey) return null;
  const entry = store.map.get(sessionKey);
  if (!entry || entry.kind !== "not_found") return null;
  if (Date.now() - entry.updatedAt > STALE_AFTER_MS) {
    store.map.delete(sessionKey);
    return null;
  }
  if (entry.consecutive < NOT_FOUND_THRESHOLD) return null;
  return [
    `## ⚠️ Tool "${entry.toolName}" not found (${entry.consecutive}x in a row)`,
    "",
    "STOP retrying. The tool is not loaded in this session (its registration was likely lost between turns, or it was never loaded).",
    "",
    `To recover: call \`tools_load({ tools: ["${entry.toolName}"] })\`. The runtime re-registers the schema and the next turn fires automatically.`,
    "",
    "Do NOT call the missing tool again before re-loading.",
  ].join("\n");
}

/**
 * Reset the failure streak for a session. Called when the USER writes a message
 * (genuine new direction) and on session reset. A user turn always clears the
 * loop state so an old failure can never haunt a fresh request.
 */
export function resetFailureLoop(sessionKey: string): void {
  if (!sessionKey) return;
  store.map.delete(sessionKey);
}

/** Back-compat alias (imported elsewhere as the session-reset clear). */
export const clearNotFoundTracker = resetFailureLoop;

/** Test/diagnostic helper. */
export function __getFailureLoopEntry(sessionKey: string): FailureLoopEntry | undefined {
  return store.map.get(sessionKey);
}
