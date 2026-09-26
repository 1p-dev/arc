/**
 * The `[core-boot]` marks, recorded on EVERY boot and carried by the boot
 * timing summary.
 *
 * The marks split the window between the process starting and the first
 * plugin loading, which nothing else logs: `entry`, `cli-import`,
 * `cli-loaded`, the CLI steps up to `cli-entry`, and the server's own steps up
 * to `before-plugins`. Since 2026-09-18 they print as lines only with
 * `EASY_BOOT_MARKS=1` (thirty lines on every boot of every tenant was the
 * wrong default), and nothing else carried them, so from 0.3.253 no boot said
 * where its first ten seconds went (an unattributed ~11 s on ai.host.example.com at
 * 0.3.258). Recording them here costs a clock read and a memory read per
 * mark; the boot profiler prints them as one line of its summary.
 *
 * No imports, so the entry file can record its own marks without pulling any
 * other chunk into its own. A `Symbol.for` slot, so the entry's marks, the
 * CLI's and the server's land in one list whatever module graph records them.
 */

export type CoreBootMarkRecord = {
  phase: string;
  /** Milliseconds since the process started. */
  ms: number;
  rssMb: number;
  heapUsedMb: number;
};

const MARKS_KEY = Symbol.for("easy.infra.core-boot-marks");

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
  let previous: number | null = null;
  const parts = records.map((mark) => {
    const delta = previous === null ? "" : ` (+${mark.ms - previous})`;
    previous = mark.ms;
    return `${mark.phase} +${mark.ms}${delta}`;
  });
  return `[boot] core marks (ms since process start): ${parts.join(", ")}`;
}
