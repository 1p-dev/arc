/**
 * Rate limit for the `provider_access_refused_for_turn` log line. A refusal is asked again by every model-page read and
 * every turn of a loop, so one account refused for one kind of use would otherwise fill the file log. One line per
 * distinct refusal per window, carrying how many repeats it stood for. In memory only: a restart may log again.
 */
const REFUSAL_LOG_WINDOW_MS = 10 * 60_000;
const REFUSAL_LOG_MAX_KEYS = 256;

type Entry = { loggedAt: number; suppressed: number };
const entries = new Map<string, Entry>();

/** `null` when this refusal was logged inside the window; else how many repeats the line should report. */
export function refusalLogDue(key: string, now: number): { suppressed: number } | null {
  const entry = entries.get(key);
  if (entry && now >= entry.loggedAt && now - entry.loggedAt < REFUSAL_LOG_WINDOW_MS) {
    entry.suppressed += 1;
    return null;
  }
  entries.delete(key);
  entries.set(key, { loggedAt: now, suppressed: 0 });
  if (entries.size > REFUSAL_LOG_MAX_KEYS) {
    for (const [key, held] of entries) {
      if (now - held.loggedAt >= REFUSAL_LOG_WINDOW_MS) {
        entries.delete(key);
      }
    }
  }
  if (entries.size > REFUSAL_LOG_MAX_KEYS) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) {
      entries.delete(oldest);
    }
  }
  return { suppressed: entry?.suppressed ?? 0 };
}

export function resetRefusalLogForTests(): void {
  entries.clear();
}
