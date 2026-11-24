/**
 * A measured time in milliseconds, at the precision it earns: "0.4 ms",
 * "3.2 ms", "12 ms", "2.5 s", "14 s", "4.2 min", "1.5 h". For timings (a
 * handler, a queue wait, an event-loop block), not for countdowns or "ago"
 * labels, which belong to `lib/duration.ts`.
 */
export function formatLatencyMs(ms: number): string {
  const v = Number.isFinite(ms) && ms > 0 ? ms : 0;
  if (v === 0) return "0 ms";
  if (v < 10) return `${trim(v.toFixed(1))} ms`;
  if (v < 999.5) return `${Math.round(v)} ms`;
  if (v < 10_000) return `${trim((v / 1_000).toFixed(1))} s`;
  if (v < 60_000) return `${Math.round(v / 1_000)} s`;
  if (v < 3_600_000) return `${trim((v / 60_000).toFixed(1))} min`;
  return `${trim((v / 3_600_000).toFixed(1))} h`;
}

/** "3.0" reads as "3". */
function trim(fixed: string): string {
  return fixed.endsWith(".0") ? fixed.slice(0, -2) : fixed;
}
