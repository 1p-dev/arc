/**
 * The small readers every sharing wire reader is built from: a value from the
 * runtime is `unknown` until one of these has read it, and a value of the
 * wrong shape reads as its safe default rather than as a crash or a guess.
 */

export type Row = Record<string, unknown>;

export function asRow(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : null;
}

export function readString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function readStringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** A non-empty string id, or null. */
export function readId(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function readFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** A finite count at least zero, else zero. */
export function readCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

export function readBoolean(value: unknown): boolean {
  return value === true;
}

export function readOneOf<T extends string>(list: readonly T[], value: unknown): T | null {
  return typeof value === "string" && (list as readonly string[]).includes(value) ? (value as T) : null;
}

export function readArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Read each row, dropping those the reader refuses. */
export function readRows<T>(value: unknown, read: (row: Row) => T | null): T[] {
  const out: T[] = [];
  for (const item of readArray(value)) {
    const row = asRow(item);
    const read1 = row ? read(row) : null;
    if (read1 !== null) out.push(read1);
  }
  return out;
}
