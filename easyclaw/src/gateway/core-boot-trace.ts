// Lightweight, always-on tracer for the PRE-plugin gateway boot phases.
//
// The plugin-side boot profiler (plugin/src/boot/boot-profiler.ts) can only see
// time AFTER our plugin module first loads -- it records everything before that
// as a single `core-before-plugin` anchor, ~90s on a heavy tenant (#89). That
// window is otherwise silent (the "6-minute log gap"): the gateway emits no
// logs between process start and plugin init, so we cannot tell where the time
// goes. These marks fill that gap.
//
// Each mark logs ms-since-process-start, so the delta between consecutive marks
// localises the cost. Console (not a subsystem logger) because it must work
// before logging is configured; the gateway sets a console timestamp prefix at
// startup so these still carry a wall-clock time. Wrapped so a trace can never
// throw during boot.

export function coreBootMark(phase: string): void {
  try {
    const ms = Math.round(process.uptime() * 1000);
    const m = process.memoryUsage();
    const mb = (n: number) => Math.round(n / (1024 * 1024));
    // Log rss AND heapUsed/external, not rss alone. The gap (rss minus
    // heapUsed+external) is native / glibc-arena memory invisible to V8 -- the
    // discriminator for boot-RSS regressions. The +100MB 0.3.10->0.3.11 step was
    // misattributed to "providers-store data structures" precisely because the
    // boot trace was RSS-only; an adversarial pass proved the retained heap there
    // is <~12MB, so the step is allocator high-water (see MALLOC_ARENA_MAX in the
    // Dockerfile). Keep this split so the next such regression is attributable.
    console.log(
      `[core-boot] +${ms}ms ${phase} rss=${mb(m.rss)}M heapUsed=${mb(m.heapUsed)}M external=${mb(m.external)}M`,
    );
  } catch {
    /* never throw from a trace */
  }
}
