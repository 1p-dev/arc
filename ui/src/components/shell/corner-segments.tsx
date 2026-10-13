/**
 * The status corner's text readouts (planning/ui-shell, rulings 9 and 10,
 * B16, B32): the segments of its one pill, and the classes every readout host
 * shares. Kept apart from the registry so that file exports only data (fast
 * refresh). Each built-in segment is a button that opens the page its figure
 * comes from.
 *
 * The geometry is the mock's .seg and .pill. The pill is one h-8 stadium on
 * the raised tier; it owns the hairline between its children and the rounding
 * of its two ends, and it sets --seg-pl / --seg-pr on its first and last child
 * so the end segments take 13px where the others take 11px. Each built-in
 * segment's button is a direct child of the pill. A readout that has to wrap
 * its trigger keeps the wrapper there, so it gets the same edges, and its
 * inner trigger inherits the padding through the variables and the rounding
 * through rounded-[inherit].
 */
import type { CSSProperties, ReactNode } from "react";
import { Briefcase, Clock } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { CORNER_POPOVER_SIDE_OFFSET } from "@/lib/header-popover";
import { cn } from "@/lib/utils";
import { formatTokenCount } from "./provider-status/header-chips";

/** Where the running count opens, the same page as the resources panel's row. */
export const ACTIVE_AGENTS_ROUTE = "/manage/active-agents/by-project?scope=all";
/** Where the token figure opens. */
export const USAGE_ROUTE = "/admin/usage";
/** Where the jobs count opens, the resources panel's Jobs row. */
export const ACTIVE_JOBS_ROUTE = "/jobs/view/active?scope=all";
/** Where the scheduled count opens, the resources panel's Scheduled tasks row. */
export const SCHEDULED_ROUTE = "/cron?scope=all";

/** A glyph inside a segment is the mock's svg.i: 16px at a 1.75 stroke. */
export const SEGMENT_ICON_CLASS = "h-4 w-4 shrink-0";
export const SEGMENT_ICON_STROKE = 1.75;

/**
 * One text segment of the pill (the mock's .seg): full height, a 7px gap,
 * 11px side padding unless the pill says otherwise, 12px medium tabular text,
 * the hover tone, and the same tone while the segment's own panel is open.
 * Normal tracking, as the mock's buttons have it (the browser's own button
 * style; Tailwind's preflight would hand them the body's tighter tracking).
 * No rounding of its own: the pill rounds its end children, and a trigger
 * nested inside a wrapper adds rounded-[inherit].
 */
export const CORNER_SEGMENT_CLASS =
  "flex h-full items-center gap-[7px] whitespace-nowrap pl-[var(--seg-pl,11px)] pr-[var(--seg-pr,11px)] text-xs font-medium tabular-nums tracking-normal text-foreground transition-colors hover:bg-accent data-[state=open]:bg-accent";

/**
 * The pill (the mock's .pill plus the .seg edge rules): the floating row's one
 * surface (.shell-float in index.css, B34: h-8, rounded-full with round ends,
 * opaque bg-card on the raised tier with the inset square backing, ruling 4,
 * B22), hidden while empty so it never floats on its own. The Hairline
 * (border-input, the mock's --hair) between children, the end rounding and the
 * 13px end padding are set here, on the children, so a bare button and a
 * wrapped trigger read the same. Everything inside is round as the pill is,
 * so an end segment's hover fill follows the pill's curve instead of a
 * squircle's, and a badge or dot stays a circle.
 */
export const CORNER_PILL_CLASS =
  "shell-float flex items-stretch text-xs font-medium tabular-nums text-foreground empty:hidden [&>*+*]:border-l [&>*+*]:border-input [&>:first-child]:rounded-l-full [&>:last-child]:rounded-r-full [&>:first-child]:[--seg-pl:13px] [&>:last-child]:[--seg-pr:13px] [&_*]:[corner-shape:round]";

/**
 * Where every popup that opens from the corner hangs (B45): the provider
 * status, resources, notes and notifications panels and the chevron's menu.
 * All four corners keep the popup's 14px radius, and the shared nub of
 * PopoverContent and DropdownMenuContent (`arrow`) points at the trigger.
 *
 * - The nub's tip is CORNER_POPOVER_SIDE_OFFSET (8px, the mock's .menu gap)
 *   under the floating row, and the panel the nub's height below that. Radix
 *   adds the nub's measured box to `sideOffset`; the shared svg stands 1px
 *   beyond that box (its -my-px), hence the one extra pixel. The chevron, 4px
 *   shorter than the row at each end, adds that inset (ShellCorner).
 * - The panel's right edge sits 8px past its trigger's (`align` end with
 *   `alignOffset` -8) and stays 8px inside the window (`collisionPadding`),
 *   so a nub centred on a trigger at the corner's right end lands on the
 *   panel's flat top edge rather than its rounded corner. `arrowPadding` 6
 *   keeps the nub centred on the chevron, the rightmost trigger, where the
 *   window's edge pushes the menu back; Radix hides a nub it cannot centre.
 */
// eslint-disable-next-line react-refresh/only-export-components -- shared placement, read by every corner popup.
export const CORNER_POPUP_PLACEMENT = {
  side: "bottom",
  align: "end",
  alignOffset: -8,
  sideOffset: CORNER_POPOVER_SIDE_OFFSET + 1,
  collisionPadding: 8,
  arrow: true,
  arrowPadding: 6,
} as const;

/**
 * The finger's reach around a 32px round control of the floating row: on a
 * touch screen an invisible layer takes the press 6px beyond it on every side,
 * about the 44px dev-skills/ui-responsive asks of compact controls, while the
 * control keeps the mock's size. Goes inside the (positioned) button.
 */
export function ShellTouchReach({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-shell-touch-reach
      className={cn("absolute -inset-1.5 hidden [@media(pointer:coarse)]:block", className)}
    />
  );
}

/**
 * A muted suffix ("tok", "ok", "34%"): regular weight in the muted tone, and
 * gone from sight under 900px as the mock's .dim is, where the pill needs the
 * room. Visually hidden there (sr-only), never display: none, so the readout
 * keeps its whole name ("3 jobs", not a bare "3"; dev-skills/accessibility).
 * The leading space keeps the words apart in that name; on screen it is
 * whitespace at the start of the suffix's own box, so it draws nothing.
 */
export function SegmentDim({ className, children }: { className?: string; children: ReactNode }) {
  return <span className={cn("font-normal text-muted-foreground max-[900px]:sr-only", className)}>{" "}{children}</span>;
}

function CornerSegment({ to, title, children }: { to: string; title: string; children: ReactNode }) {
  const navigate = useNavigate();
  return (
    <button type="button" title={title} onClick={() => navigate(to)} className={CORNER_SEGMENT_CLASS}>
      {children}
    </button>
  );
}

export function RunningSegment({ count }: { count: number }) {
  return (
    <CornerSegment to={ACTIVE_AGENTS_ROUTE} title="Running agents">
      {/* The 7px status dot in the success tone with its 3px soft ring at 18%;
          a circle, so it opts out of the global squircle (dev-skills/ui-surfaces). */}
      <span
        aria-hidden="true"
        className="h-[7px] w-[7px] shrink-0 rounded-full bg-success shadow-[0_0_0_3px_hsl(var(--success)_/_0.18)] [corner-shape:round]"
      />
      {count} running
    </CornerSegment>
  );
}

export function TokensSegment({ tokens }: { tokens: number }) {
  return (
    <CornerSegment to={USAGE_ROUTE} title="Tokens used today">
      {formatTokenCount(tokens)}
      <SegmentDim>tok</SegmentDim>
    </CornerSegment>
  );
}

/** The count's ring: the primary tone, a 1.5px band standing 1.5px off the pill. */
const ACTIVE_JOBS_GLOW = {
  "--spin-glow": "var(--primary)",
  "--spin-glow-offset": "1.5px",
  "--spin-glow-width": "1.5px",
} as CSSProperties;

/**
 * The running-jobs count (B67): a 16px primary pill with 10px semibold
 * digits, ringed by the compositor-only .spin-glow-ring (index.css), which
 * stands still under prefers-reduced-motion. It was the resources control's
 * badge until the jobs segment took it as its value, so this is its one
 * definition. 16px is the line of the segment's 12px text, so the segment
 * keeps its height. The exact count, no 9+ cap: inline, the pill grows with
 * its digits. The digits sit on the pill's opaque fill and the band stands
 * outside it (ruling 4). The digits are plain flow content, so they paint in
 * the base layer beneath the z-index 0 ring. Do not lift them to z-[1] as
 * the .spin-glow-ring contract suggests: above the turning ring Chrome gives
 * them a layer of their own, that layer is not opaque, and the digits go
 * greyscale beside a sharp suffix. Nothing here has to cover the band's
 * inner edge, as the mask keeps the band outside the pill. The ring is drawn
 * only above zero, so nothing turns at rest (B50), though the jobs segment
 * is not shown at zero anyway (B43).
 * A pill and a circle, so round rather than squircle (dev-skills/ui-surfaces).
 */
export function ActiveJobsCount({ count }: { count: number }) {
  return (
    <span
      data-active-jobs-count=""
      className="relative flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold leading-4 text-primary-foreground shadow-sm [corner-shape:round]"
      style={ACTIVE_JOBS_GLOW}
    >
      {count > 0 ? <span aria-hidden="true" className="spin-glow-ring" /> : null}
      {count}
    </span>
  );
}

/**
 * The jobs readout: the briefcase, the spinning count (B67) and the muted
 * "job"/"jobs". "active" is there for a screen reader only, so the segment's
 * name is "3 active jobs" at every width; sr-only takes it out of the flex
 * row, so it adds no gap.
 */
export function JobsSegment({ count }: { count: number }) {
  return (
    <CornerSegment to={ACTIVE_JOBS_ROUTE} title="Active jobs">
      <Briefcase className={SEGMENT_ICON_CLASS} strokeWidth={SEGMENT_ICON_STROKE} aria-hidden="true" />
      <ActiveJobsCount count={count} />
      <span className="sr-only"> active</span>
      <SegmentDim>{count === 1 ? "job" : "jobs"}</SegmentDim>
    </CornerSegment>
  );
}

/**
 * The jobs widget's round form (B68), for the corner's round row on a phone,
 * where the pill is left out. A 32px circle on the floating row's surface
 * (.shell-float, B34), as provider status and resources are there, holding
 * the briefcase, with the spinning count as a badge on its top right corner.
 * The badge is ActiveJobsCount as the segment draws it, placed where the
 * mock's .badge sits on the bell: 3px above the circle and 3px past it. Its
 * ring's outer edge is 1.5px beyond the pill, so it reaches 4.5px past the
 * circle and stays inside the row's 8px gap. The whole circle is the one control and
 * opens the active jobs, as the segment does; the badge is part of it, not a
 * button of its own. Its name is the segment's, "3 active jobs". The digits
 * stay plain flow content beneath the ring, as ActiveJobsCount says, and the
 * finger's reach comes before the badge, so nothing paints above the turning
 * ring. The corner shows it only while jobs run (B43).
 */
export function JobsRound({ count }: { count: number }) {
  const navigate = useNavigate();
  return (
    <button
      type="button"
      data-shell-corner-round="jobs"
      title="Active jobs"
      aria-label={`${count} active ${count === 1 ? "job" : "jobs"}`}
      onClick={() => navigate(ACTIVE_JOBS_ROUTE)}
      className={cn(
        "relative flex shrink-0 items-center justify-center text-foreground transition-colors hover:bg-accent",
        // The floating row's surface (.shell-float, B34) as a 32px circle.
        "shell-float w-8",
      )}
    >
      <Briefcase className={SEGMENT_ICON_CLASS} strokeWidth={SEGMENT_ICON_STROKE} aria-hidden="true" />
      {/* On a phone, where this round form stands in for the segment, a
          finger gets about 44px (dev-skills/ui-responsive). */}
      <ShellTouchReach />
      <span aria-hidden="true" data-shell-corner-round-badge="" className="absolute -right-[3px] -top-[3px] flex">
        <ActiveJobsCount count={count} />
      </span>
    </button>
  );
}

export function ScheduledSegment({ count }: { count: number }) {
  return (
    <CornerSegment to={SCHEDULED_ROUTE} title="Scheduled tasks">
      <Clock className={SEGMENT_ICON_CLASS} strokeWidth={SEGMENT_ICON_STROKE} aria-hidden="true" />
      {count}
      <SegmentDim>scheduled</SegmentDim>
    </CornerSegment>
  );
}
