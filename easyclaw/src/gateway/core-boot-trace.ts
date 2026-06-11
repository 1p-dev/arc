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
    console.log(`[core-boot] +${ms}ms ${phase}`);
  } catch {
    /* never throw from a trace */
  }
}
