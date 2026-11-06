/**
 * The status corner's widget registry (private-repo/1p/plans/ui-shell/, rulings 9 and 10,
 * B16, B31, B33, B35, B43, B44). A widget is one of two kinds: a `readout` is a text
 * segment inside the corner's one pill, an `icon` is a 32px round button
 * after it. Each declares its key, label, kind, icon, how it renders and an
 * optional short preview for the chevron menu. The stored layout is a list of
 * keys ({ items: string[] }, B18), so an agent can register a widget of its
 * own later (registerCornerWidget) without a change to the corner or the
 * storage shape; the built-ins are CORNER_WIDGETS, in the mock's order, which
 * is also the menu's order.
 *
 * The notifications bell is not a widget (B35): it is always on, fixed at the
 * right end of the corner before the chevron, absent from the menu, and the
 * one thing shown away from chat. ShellCorner renders it itself.
 *
 * A widget can show only while it has something to say (B43): it declares
 * `isActive(ctx)` and a default `visibility` of "always" or "whenActive".
 * Running agents and jobs are "whenActive": absent from the corner while
 * nothing runs, still listed and tickable in the chevron menu, which says
 * "Shows while active" where their preview would be. The rule is a display
 * rule, like the route rule (B33): the stored layout keeps its { items }
 * shape, and a per-widget override, if one is added later, sits beside it.
 *
 * The readouts reuse data the shell already has. `running` is the resources
 * monitor's agentsRunning, the figure the resources panel's "Agents running"
 * row shows. `tokens` is today's instance total from usage.summary through
 * useUsageData, the hook Admin > Usage reads; ShellCorner fetches it only
 * while the widget is shown. `jobs` and `scheduled` are the job stats Layout
 * already fetches for the resources panel. `providers` and `resources` are
 * the existing status controls in their `readout` variant, so their panels
 * open from the segment as they did from the round button. None of the
 * figures renders before it exists, so the pill never shows a dash.
 *
 * The icon widgets are 32px round controls, opaque bg-card on the raised tier
 * with the inset square backing and popovers 8px below (rulings 4 and 22,
 * B21), at every width. On a phone the corner leaves the pill out (B1 as
 * overturned, ShellCorner): a readout that declares `renderRound` shows that
 * round control instead, so provider status and resources keep their panels
 * and their alerts there (the verify:audit finding A6), and jobs keeps its
 * running count (B68: the briefcase in a circle with the spinning count as
 * its badge, shown only while jobs run, as the segment is). The other
 * readouts stay on the desktop.
 *
 * Provider status always comes first (B74): in the corner's row, the pill on
 * a desktop and the round forms on a phone, and in the chevron menu, whatever
 * order the layout was stored in. orderCornerWidgets applies the shared rule
 * (lib/providers-first); every other widget keeps its stored or registry
 * order. Like B33 and B43 it is a display rule: the stored layout keeps the
 * order it was written in.
 */
import type { ReactNode } from "react";
import { Activity, Briefcase, Clock, Coins, Cpu, Plug, StickyNote, type LucideIcon } from "lucide-react";
import { NotesButton } from "@/components/notes/NotesButton";
import { providersFirst } from "@/lib/providers-first";
import { SystemResourcesChip, segmentBytes } from "@/components/system-resources/SystemResourcesChip";
import { ProviderStatusIndicator } from "./provider-status/ProviderStatusIndicator";
import { formatTokenCount } from "./provider-status/header-chips";
import { JobsRound, JobsSegment, RunningSegment, ScheduledSegment, TokensSegment } from "./corner-segments";

export { ACTIVE_AGENTS_ROUTE, ACTIVE_JOBS_ROUTE, SCHEDULED_ROUTE, USAGE_ROUTE } from "./corner-segments";

export type CornerWidgetKind = "icon" | "readout";
export type CornerWidgetOrigin = "builtin" | "agent";
/** "always" shows a chosen widget whatever its state; "whenActive" only while isActive says so (B43). */
export type CornerWidgetVisibility = "always" | "whenActive";

/** What ShellCorner hands every widget; the readouts and the previews read from it. */
export interface CornerWidgetContext {
  /** Agents with an in-flight run, from the resources monitor; null while it has no answer. */
  agentsRunning: number | null;
  /** Today's instance token total from usage.summary; null until it answers. */
  tokensToday: number | null;
  /** The resources monitor's memory reading, for the menu's preview; null while it has none. */
  memory: { workingSetBytes: number; percent: number | null } | null;
  activeJobs: number;
  scheduledTasks: number;
}

export interface CornerWidget {
  /** The stored key; stable, since layouts are saved as lists of keys. */
  key: string;
  label: string;
  kind: CornerWidgetKind;
  icon: LucideIcon;
  /** An icon widget returns its round control; a readout returns the segment's content. */
  render: (ctx: CornerWidgetContext) => ReactNode;
  /**
   * A readout's round control, for a phone, where the pill is left out. A
   * readout without one is not shown there; an icon widget never needs it.
   */
  renderRound?: (ctx: CornerWidgetContext) => ReactNode;
  /** The short muted text the menu shows beside the row, such as "3 running"; null when unknown. */
  preview?: (ctx: CornerWidgetContext) => string | null;
  /** Whether the widget has something to show now; a "whenActive" widget is absent while it says no. */
  isActive?: (ctx: CornerWidgetContext) => boolean;
  /** The default display rule (B43); "always" when left out. "whenActive" needs isActive. */
  visibility?: CornerWidgetVisibility;
  origin: CornerWidgetOrigin;
}

/** The provider status widget's key: the corner's one provider item, which goes first (B74). */
export const PROVIDER_STATUS_WIDGET_KEY = "providers";

/** The built-ins, in the mock's order; the menu lists them so, provider status first (B74). */
export const CORNER_WIDGETS: readonly CornerWidget[] = [
  {
    key: "running",
    label: "Running agents",
    kind: "readout",
    icon: Activity,
    origin: "builtin",
    render: ({ agentsRunning }) => (agentsRunning === null ? null : <RunningSegment count={agentsRunning} />),
    preview: ({ agentsRunning }) => (agentsRunning === null ? null : `${agentsRunning} running`),
    visibility: "whenActive",
    isActive: ({ agentsRunning }) => agentsRunning !== null && agentsRunning > 0,
  },
  {
    key: "tokens",
    label: "Token usage",
    kind: "readout",
    icon: Coins,
    origin: "builtin",
    render: ({ tokensToday }) => (tokensToday === null ? null : <TokensSegment tokens={tokensToday} />),
    preview: ({ tokensToday }) => (tokensToday === null ? null : `${formatTokenCount(tokensToday)} tok`),
  },
  {
    key: PROVIDER_STATUS_WIDGET_KEY,
    label: "Provider status",
    kind: "readout",
    icon: Plug,
    origin: "builtin",
    render: () => <ProviderStatusIndicator variant="readout" />,
    renderRound: () => <ProviderStatusIndicator variant="corner" />,
  },
  {
    key: "resources",
    label: "Resources",
    kind: "readout",
    icon: Cpu,
    origin: "builtin",
    render: ({ activeJobs, scheduledTasks }) => (
      <SystemResourcesChip variant="readout" activeJobs={activeJobs} scheduledTasks={scheduledTasks} />
    ),
    renderRound: ({ activeJobs, scheduledTasks }) => (
      <SystemResourcesChip variant="corner" activeJobs={activeJobs} scheduledTasks={scheduledTasks} />
    ),
    preview: ({ memory }) => (memory === null ? null : segmentBytes(memory.workingSetBytes)),
  },
  {
    key: "jobs",
    label: "Jobs",
    kind: "readout",
    icon: Briefcase,
    origin: "builtin",
    render: ({ activeJobs }) => <JobsSegment count={activeJobs} />,
    renderRound: ({ activeJobs }) => <JobsRound count={activeJobs} />,
    preview: ({ activeJobs }) => `${activeJobs} active`,
    visibility: "whenActive",
    isActive: ({ activeJobs }) => activeJobs > 0,
  },
  {
    key: "scheduled",
    label: "Scheduled",
    kind: "readout",
    icon: Clock,
    origin: "builtin",
    render: ({ scheduledTasks }) => <ScheduledSegment count={scheduledTasks} />,
    preview: ({ scheduledTasks }) => `${scheduledTasks} scheduled`,
  },
  {
    key: "notes",
    label: "Notes",
    kind: "icon",
    icon: StickyNote,
    origin: "builtin",
    render: () => <NotesButton />,
  },
];

/**
 * On by default (B44, superseding B16's list): running agents, provider
 * status, resources and jobs; running agents and jobs show only while active
 * (B43). Token usage, scheduled and notes are off. Notifications is not here
 * because it is not a choice (B35).
 */
export const DEFAULT_ITEMS: readonly string[] = ["running", "providers", "resources", "jobs"];

/** The hint the chevron menu shows in place of the preview for a "whenActive" widget at rest. */
export const SHOWS_WHILE_ACTIVE_HINT = "Shows while active";

/** True when a "whenActive" widget is idle: chosen or not, the corner leaves it out (B43). */
export function isCornerWidgetDormant(widget: CornerWidget, ctx: CornerWidgetContext): boolean {
  if (widget.visibility !== "whenActive") return false;
  try {
    return !widget.isActive?.(ctx);
  } catch {
    // An agent's widget that throws reads as idle rather than taking the corner down.
    return true;
  }
}

/**
 * The order the corner shows widgets in, its row and its menu alike: provider
 * status first, every other widget where it was (B74).
 */
export function orderCornerWidgets(widgets: readonly CornerWidget[]): CornerWidget[] {
  return providersFirst(widgets, (widget) => widget.key === PROVIDER_STATUS_WIDGET_KEY);
}

// The live registry: the built-ins plus whatever has been registered since.
// `listing` is a fresh array on every change so useSyncExternalStore sees it.
const registry: CornerWidget[] = [...CORNER_WIDGETS];
let listing: readonly CornerWidget[] = registry.slice();
const listeners = new Set<() => void>();

function publish(): void {
  listing = registry.slice();
  for (const listener of listeners) listener();
}

/** Every widget the corner can show, built-ins first, in registration order. */
export function listCornerWidgets(): readonly CornerWidget[] {
  return listing;
}

export function findCornerWidget(key: string): CornerWidget | undefined {
  return listing.find((widget) => widget.key === key);
}

export function isCornerWidgetKey(value: unknown): value is string {
  return typeof value === "string" && listing.some((widget) => widget.key === value);
}

/**
 * Adds a widget (an agent's, later) to the registry; a widget registered
 * again under the same key replaces the earlier one in place. A built-in's
 * key is refused, and so is a "whenActive" widget without isActive (B43).
 * Returns the function that removes it again.
 */
export function registerCornerWidget(widget: CornerWidget): () => void {
  if (typeof widget.key !== "string" || widget.key.trim() === "") {
    throw new Error("A corner widget needs a key");
  }
  if (widget.visibility !== undefined && widget.visibility !== "always" && widget.visibility !== "whenActive") {
    throw new Error(`"${widget.key}" has an unknown visibility`);
  }
  if (widget.visibility === "whenActive" && typeof widget.isActive !== "function") {
    throw new Error(`"${widget.key}" shows only while active, so it needs isActive`);
  }
  const index = registry.findIndex((existing) => existing.key === widget.key);
  if (index !== -1 && registry[index].origin === "builtin") {
    throw new Error(`"${widget.key}" is a built-in corner widget`);
  }
  if (index === -1) registry.push(widget);
  else registry[index] = widget;
  publish();
  return () => {
    const at = registry.indexOf(widget);
    if (at === -1) return;
    registry.splice(at, 1);
    publish();
  };
}

/** Called on every registration and removal; the corner re-renders from it. */
export function subscribeCornerWidgets(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
