/**
 * Per-component render-count tracer.
 *
 * Off by default. Toggle from the browser console with:
 *
 *   localStorage.setItem("oc_debug_renders", "1"); location.reload();
 *
 * When enabled, every component that calls `bumpRender("Name")` increments
 * a counter; once per second the totals flush to console as a single
 * collapsed group. This is what we use to verify that "only the streaming
 * message re-renders" is actually true -- expect to see `AssistantMessage`
 * climb and the rest sit at 0.
 *
 * Turn off with:
 *
 *   localStorage.removeItem("oc_debug_renders"); location.reload();
 */

const DEBUG_FLAG_KEY = "oc_debug_renders";

let enabled = false;
try {
  if (typeof localStorage !== "undefined") {
    enabled = localStorage.getItem(DEBUG_FLAG_KEY) === "1";
  }
} catch { /* SSR / sandboxed iframe -- silently off */ }

const counts = new Map<string, number>();
let flushTimer: ReturnType<typeof setInterval> | null = null;

function ensureFlushScheduled() {
  if (!enabled || flushTimer || typeof window === "undefined") return;
  flushTimer = setInterval(() => {
    if (counts.size === 0) return;
    const entries = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
    const total = entries.reduce((s, [, n]) => s + n, 0);
    const breakdown = entries.map(([name, count]) => `${name}=${count}`).join(" ");
    // Single-line summary so the breakdown is visible without expanding.
    // eslint-disable-next-line no-console
    console.log(`[oc-renders 1s] total=${total} ${breakdown}`);
    counts.clear();
  }, 1000);
}

/** Call at the top of a component's render to count it. No-op unless the
 *  localStorage flag is set, so safe to leave in production code. */
export function bumpRender(name: string): void {
  if (!enabled) return;
  counts.set(name, (counts.get(name) ?? 0) + 1);
  ensureFlushScheduled();
}

/** True if the localStorage flag is set. Components can use this to gate
 *  heavier per-render diagnostics. */
export function isRenderDebugEnabled(): boolean {
  return enabled;
}
