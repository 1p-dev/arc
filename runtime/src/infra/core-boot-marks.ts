/**
 * The `[core-boot]` marks, recorded on EVERY boot and carried by the boot
 * timing summary.
 *
 * The marks split the window between the process starting and the first
 * plugin loading, which nothing else logs: `entry`, `cli-import`,
 * `cli-loaded`, the CLI steps up to `cli-entry`, and the server's own steps up
 * to `before-plugins`; then `after-plugins`, `before-sidecars`, and the
 * warm-up's `catalogue-loaded` and `ready`, so the list runs from process
 * start to the readiness marker and the summary's phases (infra/boot-profiler.ts)
 * are cut from it.
 *
 * What prints, on every boot:
 *   - two window lines, each the moment its window closes (`printCoreBootWindow` in
 *     gateway/core-boot-trace.ts): `pre-main` at `cli-entry`, the ~13 s at the
 *     start of a tenant boot in which nothing logs, and `core` at
 *     `before-plugins`. They are the first lines a boot writes about its own
 *     start, and they survive a boot that never reaches the summary.
 *   - one `[core-boot] marks` line in the boot timing summary, every mark.
 * One line per mark prints only with `PLAYER_ONE_BOOT_MARKS=1` (thirty lines on
 * every boot of every tenant was the wrong default, 2026-09-18).
 *
 * History: from 0.3.253 the marks printed only with that switch and nothing
 * else carried them, so no boot said where its first ten seconds went (an
 * unattributed ~11 s on tenant-1a2b3c4e at 0.3.258). 0.3.259 put them in the
 * summary under a `[boot] core marks` prefix, which a reader counting
 * `[core-boot]` lines still read as none. They carry `[core-boot]` again.
 *
 * Recording costs a clock read and a memory read per mark. No imports, so the
 * entry file can record its own marks without pulling any other chunk into
 * its own. `Symbol.for` slots, so the entry's marks, the CLI's and the
 * server's land in one list whatever module graph records them.
 */

export type CoreBootMarkRecord = {
  phase: string;
  /** Milliseconds since the process started. */
  ms: number;
  rssMb: number;
  heapUsedMb: number;
};

const MARKS_KEY = Symbol.for("player-one.infra.core-boot-marks");

/** Enough for every mark of a boot and an in-process restart or two; boot marks do not fire later. */
const MAX_MARKS = 200;

function marks(): CoreBootMarkRecord[] {
  const store = globalThis as Record<PropertyKey, unknown>;
  const existing = store[MARKS_KEY];
  if (Array.isArray(existing)) {
    return existing as CoreBootMarkRecord[];
  }
  const created: CoreBootMarkRecord[] = [];
  store[MARKS_KEY] = created;
  return created;
}

/** Record a mark; never throws. Null when the list is full or the read failed. */
export function recordCoreBootMark(phase: string): CoreBootMarkRecord | null {
  try {
    const list = marks();
    if (list.length >= MAX_MARKS) {
      return null;
    }
    const memory = process.memoryUsage();
    const record: CoreBootMarkRecord = {
      phase,
      ms: Math.round(process.uptime() * 1000),
      rssMb: Math.round(memory.rss / (1024 * 1024)),
      heapUsedMb: Math.round(memory.heapUsed / (1024 * 1024)),
    };
    list.push(record);
    return record;
  } catch {
    return null;
  }
}

/** Every mark recorded in this process, oldest first. */
export function coreBootMarks(): readonly CoreBootMarkRecord[] {
  return marks();
}

/**
 * The marks as one summary line: `phase +ms (+delta)` in order, so the window
 * between two marks reads straight off it.
 */
export function formatCoreBootMarks(records: readonly CoreBootMarkRecord[]): string {
  return `[core-boot] marks (ms since process start): ${formatMarkList(records, null)}`;
}

function formatMarkList(records: readonly CoreBootMarkRecord[], startMs: number | null): string {
  let previous = startMs;
  const parts = records.map((mark) => {
    const delta = previous === null ? "" : ` (+${mark.ms - previous})`;
    previous = mark.ms;
    return `${mark.phase} +${mark.ms}${delta}`;
  });
  return parts.join(", ");
}

/**
 * One window of the pre-plugin boot as a line: the marks after `startPhase`
 * (process start when null) up to and including `endPhase`, first occurrences,
 * with the memory at the window's end.
 *
 *   [core-boot] pre-main 0 -> +13085ms (13085ms, nothing logs in it): entry +338, cli-import +343 (+5), ..., cli-entry +13085 (+675); rss=412M heapUsed=198M
 *   [core-boot] core +13085 -> +21705ms (8620ms): config-loaded +13206 (+121), ..., before-plugins +21705 (+0); rss=648M heapUsed=301M
 *
 * Null when `endPhase` has not been recorded, or `startPhase` is named and has
 * not been.
 */
export function formatCoreBootWindow(
  records: readonly CoreBootMarkRecord[],
  label: string,
  startPhase: string | null,
  endPhase: string,
  note?: string,
): string | null {
  const endIndex = records.findIndex((mark) => mark.phase === endPhase);
  if (endIndex === -1) {
    return null;
  }
  const startIndex = startPhase === null ? -1 : records.findIndex((mark) => mark.phase === startPhase);
  if (startPhase !== null && (startIndex === -1 || startIndex > endIndex)) {
    return null;
  }
  const startMs = startIndex === -1 ? 0 : records[startIndex].ms;
  const end = records[endIndex];
  const inside = records.slice(startIndex + 1, endIndex + 1);
  const from = startIndex === -1 ? "0" : `+${startMs}`;
  const detail = note ? `, ${note}` : "";
  return (
    `[core-boot] ${label} ${from} -> +${end.ms}ms (${end.ms - startMs}ms${detail}): ` +
    `${formatMarkList(inside, startIndex === -1 ? null : startMs)}; rss=${end.rssMb}M heapUsed=${end.heapUsedMb}M`
  );
}

const WINDOWS_KEY = Symbol.for("player-one.infra.core-boot-marks.windows-printed");

/**
 * The window line the first time `label` closes in this process, null after.
 * An in-process restart runs the server's marks again; its window is not the
 * boot's, and the summary carries every mark anyway.
 */
export function takeCoreBootWindowLine(
  label: string,
  startPhase: string | null,
  endPhase: string,
  note?: string,
): string | null {
  try {
    const store = globalThis as Record<PropertyKey, unknown>;
    let printed = store[WINDOWS_KEY] as Set<string> | undefined;
    if (!(printed instanceof Set)) {
      printed = new Set<string>();
      store[WINDOWS_KEY] = printed;
    }
    if (printed.has(label)) {
      return null;
    }
    const line = formatCoreBootWindow(marks(), label, startPhase, endPhase, note);
    if (line !== null) {
      printed.add(label);
    }
    return line;
  } catch {
    return null;
  }
}
