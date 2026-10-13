// The Scheduled pages' shared class names and state maps, apart from the
// components so the component files stay fast-refresh friendly. The tones
// and words follow the Dashboard's list (components/dashboard/RunTable.tsx).

import { Check, CircleAlert, Minus, Pause, X, type LucideIcon } from "lucide-react";

import type { RunTone } from "@/components/dashboard/run-rows";
import { RUN_TABLE_HEADER_FILL, RUN_TABLE_ROW_HOVER } from "@/components/dashboard/run-table-grid";

/** The surface card every Scheduled table sits on: the Dashboard's, no border, the surface tier. */
export const SCHEDULED_CARD = "overflow-hidden rounded-2xl bg-card shadow-surface";

/** A table's heading row, as the Dashboard's: an opaque muted fill, quiet words. */
export const SCHEDULED_HEADER_ROW = `${RUN_TABLE_HEADER_FILL} hidden border-b border-border px-4 py-2 text-xs font-medium text-muted-foreground md:grid`;

/** A row of a Scheduled table: the Dashboard's divider, padding and opaque hover. */
export const SCHEDULED_ROW = `${RUN_TABLE_ROW_HOVER} relative border-t border-border px-4 py-3 transition-colors first:border-t-0`;

/** The opaque hover of a row whose cells sit in an inner grid (a run that opens in place). */
export const SCHEDULED_ROW_HOVER = RUN_TABLE_ROW_HOVER;

/** A group's label row, and an open run's fill: the heading row's opaque muted. */
export const SCHEDULED_GROUP_FILL = RUN_TABLE_HEADER_FILL;

/** A table's footer (Show more, Load more). */
export const SCHEDULED_FOOTER = "flex justify-center border-t border-border";

/** A quiet control on the page: an opaque chip on the surface tier, no border. */
export const SOFT_BUTTON =
  "h-8 gap-1.5 rounded-full bg-card px-3 text-xs font-medium text-foreground shadow-surface hover:bg-accent hover:text-foreground";

/** The bar's colour by state; the row sets it and the bar reads it. */
export const BAR_TONE: Record<RunTone, string> = {
  running: "[--run-bar-tone:var(--status-running)]",
  waiting: "[--run-bar-tone:var(--status-warn)]",
  paused: "[--run-bar-tone:var(--muted-foreground)]",
  queued: "[--run-bar-tone:var(--muted-foreground)]",
  done: "[--run-bar-tone:var(--status-done)]",
  failed: "[--run-bar-tone:var(--tone-danger)]",
  stopped: "[--run-bar-tone:var(--muted-foreground)]",
  skipped: "[--run-bar-tone:var(--muted-foreground)]",
};

export const STATUS_TEXT: Record<RunTone, string> = {
  running: "text-foreground",
  waiting: "text-[hsl(var(--tone-warning-fg))]",
  paused: "text-muted-foreground",
  queued: "text-muted-foreground",
  done: "text-[hsl(var(--tone-success-fg))]",
  failed: "text-destructive",
  stopped: "text-muted-foreground",
  skipped: "text-muted-foreground",
};

export const STATUS_ICON: Partial<Record<RunTone, LucideIcon>> = {
  waiting: CircleAlert,
  paused: Pause,
  done: Check,
  failed: X,
  skipped: Minus,
};

/**
 * The columns of a job row and of the header above it: the tile, the name and
 * schedule, the last result over the strip of recent runs, the next run, and
 * the actions. Below `md` the row folds to the name and next run over a
 * full-width strip, and its switch and Run now move into the menu.
 */
export const JOB_GRID =
  "grid grid-cols-[2rem_minmax(0,1fr)_auto_2rem] items-center gap-x-3 gap-y-2.5 md:grid-cols-[2rem_minmax(10rem,1.2fr)_minmax(12rem,2fr)_6.5rem_7.25rem] md:gap-x-4";
