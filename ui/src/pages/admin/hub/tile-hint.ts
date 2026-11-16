import type { PressureState } from "@/monitors/system-resources";
import type { CountRead } from "./use-gateway-count";

/** A tile's live hint: one short state in words, and the tone its dot and text wear. */
export type TileHint = { tone: "ok" | "warn" | "bad" | "unknown"; text: string };

export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * A waiting count's hint: the count when something waits, nothing when nothing
 * does or the answer has not come, and a quiet line when it could not be read.
 */
export function countHint(read: CountRead, words: (count: number) => string, failed: string): TileHint | null {
  if (read.kind === "error") return { tone: "unknown", text: failed };
  if (read.kind !== "ready" || read.count === 0) return null;
  return { tone: "warn", text: words(read.count) };
}

/** The runtime's pressure verdict in words; the UI never re-derives it from the numbers. */
export const PRESSURE_HINT: Record<PressureState, TileHint> = {
  ok: { tone: "ok", text: "Healthy" },
  elevated: { tone: "warn", text: "Under some pressure" },
  high: { tone: "bad", text: "Under high pressure" },
  critical: { tone: "bad", text: "Critical pressure" },
};
