/**
 * Tracks consecutive "Tool X not found" failures per session so the prompt
 * builder can break the agent out of a retry loop with a strong warning.
 *
 * Why: when the in-memory promotion store dies (gateway restart, etc.) and
 * disk persistence + history self-healing both miss, the agent reads its
 * own transcript saying "I loaded these tools" and tries to call them. The
 * runtime returns "Tool X not found". Without intervention the agent often
 * retries the same call repeatedly. This tracker counts consecutive
 * failures of the same tool per session; the prompt builder reads the
 * count and injects a warning that tells the agent to stop and re-load.
 */

interface NotFoundEntry {
  toolName: string;
  consecutive: number;
  /** Timestamp of the most recent failure (ms epoch). Used to expire stale
   *  entries so an old "not found" from earlier in the session doesn't
   *  trigger the warning forever. */
  updatedAt: number;
}

interface NotFoundStore {
  /** Map<sessionKey, NotFoundEntry> -- tracks just the most-recent
   *  consecutive run; resets to a different tool or to a successful call. */
  map: Map<string, NotFoundEntry>;
}

const store: NotFoundStore = ((globalThis as any).__toolNotFoundTracker ??= { map: new Map() });

/**
 * Threshold at which the prompt builder injects the warning. After 2
 * consecutive failures of the same tool, the next prompt build adds the
 * warning. We don't act on the first failure because a single "not found"
 * is sometimes legitimate (typo, agent guessing). Two in a row almost
 * always means the agent is convinced the tool exists when it doesn't.
 */
export const NOT_FOUND_WARN_THRESHOLD = 2;

/** Stale-entry expiry. Don't keep a "not found" warning state alive forever
 *  if the agent has clearly moved on (no more failures of that tool). */
const STALE_AFTER_MS = 5 * 60 * 1000;

const NOT_FOUND_REGEX = /Tool\s+([A-Za-z0-9_:.-]+)\s+not found/i;

/**
 * Inspect a tool result. If it's a "Tool X not found" error, increment the
 * consecutive counter for X on this session. If it's anything else, reset
 * the counter. Caller passes both the toolName from the runtime and the
 * raw result text (the regex covers cases where the runtime did not
 * surface the toolName field).
 */
export function recordToolCallOutcome(params: {
  sessionKey: string;
  toolName?: string;
  isError: boolean;
  resultText?: string;
}): void {
  const { sessionKey } = params;
  if (!sessionKey) return;

  const text = params.resultText ?? "";
  const match = params.isError ? text.match(NOT_FOUND_REGEX) : null;

  if (!match) {
    // Successful call (or any error that wasn't "not found") clears the
    // tracker -- the agent has progressed past the loop.
    store.map.delete(sessionKey);
    return;
  }

  const failedTool = (params.toolName && params.toolName.trim()) || match[1];
  const existing = store.map.get(sessionKey);
  if (existing && existing.toolName === failedTool) {
    existing.consecutive += 1;
    existing.updatedAt = Date.now();
  } else {
    store.map.set(sessionKey, {
      toolName: failedTool,
      consecutive: 1,
      updatedAt: Date.now(),
    });
  }
}

/**
 * Return the warning text to inject into the next prompt build, or null
 * if the session isn't currently in a not-found loop. Stale entries
 * (older than STALE_AFTER_MS) are silently expired.
 */
export function consumeNotFoundWarning(sessionKey: string): string | null {
  if (!sessionKey) return null;
  const entry = store.map.get(sessionKey);
  if (!entry) return null;
  if (Date.now() - entry.updatedAt > STALE_AFTER_MS) {
    store.map.delete(sessionKey);
    return null;
  }
  if (entry.consecutive < NOT_FOUND_WARN_THRESHOLD) return null;
  return [
    `## ⚠️ Tool "${entry.toolName}" not found (${entry.consecutive}x in a row)`,
    "",
    "STOP retrying. Your tool was loaded earlier but its registration was lost (most likely the gateway restarted between turns). The session transcript still shows it as loaded -- that's stale.",
    "",
    `To recover: call \`tools_load({ tools: ["${entry.toolName}"] })\` (or pass the appropriate \`toolsets\`). The runtime will re-register the schema and the next turn will fire automatically.`,
    "",
    "Do NOT call the missing tool again before re-loading.",
  ].join("\n");
}

/** Clear tracker for a session (e.g. on session reset). */
export function clearNotFoundTracker(sessionKey: string): void {
  store.map.delete(sessionKey);
}
