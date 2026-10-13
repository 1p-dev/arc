// Words, tones and the status of a flow, shared by the Flows pages. Kept
// apart from the components so a page module exports components only.

import { AlertTriangle, Check, CircleAlert, CircleDot, Hourglass, Pause, Play, X, type LucideIcon } from "lucide-react";
import type { FlowHealth } from "./flow-model";

/** "3m ago", "in 2h", "just now". */
export function relativeTime(msValue: number | null | undefined, nowMs: number = Date.now()): string {
  if (!msValue) return "";
  const diff = nowMs - msValue;
  const future = diff < 0;
  const secs = Math.floor(Math.abs(diff) / 1000);
  if (secs < 60) return future ? "in under a minute" : "just now";
  const mins = Math.floor(secs / 60);
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  const amount = mins < 60 ? `${mins}m` : hours < 24 ? `${hours}h` : `${days}d`;
  return future ? `in ${amount}` : `${amount} ago`;
}

export function fullTime(msValue: number | string | null | undefined): string | undefined {
  if (msValue == null || msValue === "") return undefined;
  const date = new Date(msValue);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : undefined;
}

export type GlyphTone = "danger" | "warning" | "running" | "done" | "muted";

/**
 * Soft tints mixed into the card's own colour, so the result is opaque and
 * text on it keeps ClearType (ruling 4: no translucent fill under text).
 */
export const TONE_FILL = {
  danger: "bg-[color-mix(in_srgb,hsl(var(--tone-danger))_12%,hsl(var(--card)))]",
  warning: "bg-[color-mix(in_srgb,hsl(var(--tone-warning))_16%,hsl(var(--card)))]",
  running: "bg-[color-mix(in_srgb,hsl(var(--status-running))_12%,hsl(var(--card)))]",
  done: "bg-[color-mix(in_srgb,hsl(var(--tone-success))_14%,hsl(var(--card)))]",
  muted: "bg-muted",
} as const;

export const STATUS_TEXT: Record<GlyphTone, string> = {
  danger: "text-[hsl(var(--tone-danger-fg))]",
  warning: "text-[hsl(var(--tone-warning-fg))]",
  running: "text-foreground",
  done: "text-[hsl(var(--tone-success-fg))]",
  muted: "text-muted-foreground",
};

/** What a flow's health looks like at a glance: a word, a tone and a glyph. */
export function flowStatus(health: FlowHealth): { tone: GlyphTone; icon: LucideIcon; word: string } {
  if (health.group === "unaccepted") return { tone: "muted", icon: Hourglass, word: "Not accepted yet" };
  const first = health.reasons.find((reason) => reason.kind !== "not-accepted") ?? health.reasons[0];
  if (first) {
    if (first.kind === "waiting") return { tone: "warning", icon: CircleAlert, word: first.label };
    if (first.kind === "not-accepted" || first.kind === "unregistered") return { tone: "warning", icon: Hourglass, word: first.label };
    if (first.kind === "failing") return { tone: "danger", icon: X, word: first.label };
    return { tone: "danger", icon: AlertTriangle, word: first.label };
  }
  if (health.group === "running") return { tone: "running", icon: CircleDot, word: "Running" };
  if (health.group === "off") return { tone: "muted", icon: Pause, word: "Off" };
  if (health.lastRun) {
    return health.lastRun.status === "cancelled"
      ? { tone: "muted", icon: Pause, word: "Last run stopped" }
      : { tone: "done", icon: Check, word: "Last run done" };
  }
  return { tone: "muted", icon: Play, word: "Ready" };
}

