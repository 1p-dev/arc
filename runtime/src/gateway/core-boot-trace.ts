// Lightweight, always-on tracer for the PRE-plugin runtime boot phases.
//
// The boot profiler (src/infra/boot-profiler.ts) can only see time AFTER the
// plugin module that first calls it loads -- it records everything before that
// as a single `core-before-plugin` anchor, ~90s on a heavy tenant (#89). That
// window is otherwise silent (the "6-minute log gap"): the runtime emits no
// logs between process start and plugin init, so we cannot tell where the time
// goes. These marks fill that gap.
//
// Each mark logs ms-since-process-start, so the delta between consecutive marks
// localises the cost. Console (not a subsystem logger) because it must work
// before logging is configured; the runtime sets a console timestamp prefix at
// startup so these still carry a wall-clock time. Wrapped so a trace can never
// throw during boot.

import { recordCoreBootMark, takeCoreBootWindowLine } from "../infra/core-boot-marks.js";

let lastMarkMs: number | null = null;

/**
 * The switch. The marks are a boot instrument, not a log the platform needs
 * every day: thirty lines per boot on every tenant for ever is the wrong
 * default (operator ruling 2026-09-18), so they print only when the process
 * is started with `PLAYER_ONE_BOOT_MARKS=1` (also `true`, `yes`, `on`). Its own
 * switch, not `PLAYER_ONE_BOOT_TRACE`: that one is the per-module load firehose in
 * infra/boot-module-trace.ts, and the marks are readable without it. The entry
 * file checks the same variable inline because it must not import this chunk.
 * Read once: the variable is set by the environment that starts the gateway,
 * never changed underneath a running process.
 */
const BOOT_TRACE_ENABLED = /^(1|true|yes|on)$/i.test((process.env.PLAYER_ONE_BOOT_MARKS ?? "").trim());

export function isCoreBootTraceEnabled(): boolean {
  return BOOT_TRACE_ENABLED;
}

export function coreBootMark(phase: string): void {
  // Recorded on every boot for the boot timing summary, which prints them as
  // one line; printed one per line only with the switch (infra/core-boot-marks.ts).
  recordCoreBootMark(phase);
  if (!BOOT_TRACE_ENABLED) {
    return;
  }
  try {
    const ms = Math.round(process.uptime() * 1000);
    // The delta since the previous mark is the span's own cost, printed so a
    // reader of one boot log does not have to subtract by hand across lines.
    const since = lastMarkMs === null ? "" : ` (+${ms - lastMarkMs}ms)`;
    lastMarkMs = ms;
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
      `[core-boot] +${ms}ms ${phase}${since} rss=${mb(m.rss)}M heapUsed=${mb(m.heapUsed)}M external=${mb(m.external)}M`,
    );
  } catch {
    /* never throw from a trace */
  }
}

/**
 * The boot's pre-plugin windows, each printed as one `[core-boot]` line the
 * moment it closes, on every boot, switch or no switch.
 *
 * `pre-main` closes at `cli-entry`: process start to the gateway command
 * running, the stretch in which nothing logs (about 13 s on a fresh
 * tenant-1a2b3c4e pod at 0.3.269, 11.8 s of it `cli-subcli(gateway)`, the gateway's
 * module graph loading). `core` closes at `before-plugins`: config, vault,
 * secrets, auth and migrations. Two lines per boot, not one per mark, and
 * written as the window closes, so a boot that stalls before its summary
 * still says where its start went. Once per process: an in-process restart's
 * marks go to the summary only.
 *
 * Called on the line after the window's closing `coreBootMark`, not in its
 * place: `coreBootMark("before-plugins")` is the boot's plugin anchor, and
 * source pins (`vault/migration/registry.boot.test.ts`,
 * `gateway/player-one-rename-171-jump.test.ts`) find it by that text.
 */
const CORE_BOOT_WINDOWS: Record<string, { label: string; start: string | null; note?: string }> = {
  "cli-entry": { label: "pre-main", start: null, note: "nothing logs in it" },
  "before-plugins": { label: "core", start: "cli-entry" },
};

export function printCoreBootWindow(phase: "cli-entry" | "before-plugins"): void {
  try {
    const window = CORE_BOOT_WINDOWS[phase];
    const line = takeCoreBootWindowLine(window.label, window.start, phase, window.note);
    if (line !== null) {
      console.log(line);
    }
  } catch {
    /* never throw from a trace */
  }
}
