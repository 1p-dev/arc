import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

import { EmptyState } from "@/components/EmptyState";
import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

import { SHARING_SECTION_CLASS, SHARING_TAB_CLASS } from "./sharing-page-classes";

/**
 * One block of the Sharing page: the house section header (a real heading,
 * a short count beside it, one line under it; dev-skills ui-design), then its
 * rows or its form.
 *
 * The heading is the section's accessible name through `aria-labelledby`, so
 * a screen reader can reach each block by name, and it is where focus goes
 * when a row's own control removes the row (`refocusSection`): a request
 * answered or a link closed takes the focused button with it, and a keyboard
 * user would otherwise land at the top of the document.
 */
export function ConnectionsSection({
  headingId,
  title,
  count,
  description,
  actions,
  className,
  children,
  ...rest
}: {
  /** From the caller's `useId`, so it can send focus back here. */
  headingId: string;
  title: string;
  count?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
  children: ReactNode;
} & Record<`data-${string}`, string | undefined>) {
  return (
    <section aria-labelledby={headingId} className={cn(SHARING_SECTION_CLASS, className)} {...rest}>
      <SectionHeader headingId={headingId} title={title} count={count} description={description} actions={actions} />
      {children}
    </section>
  );
}

/** A section's rows: one surface with a hairline between them (ui-surfaces). */
export function ConnectionsList({
  label,
  className,
  children,
}: {
  /** What the list is, for a screen reader; the section heading names the block. */
  label?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <ul className={cn(SECTION_LIST_CLASS, className)} aria-label={label}>
      {children}
    </ul>
  );
}

/**
 * The house empty state, saying what the block is for and what to do next
 * rather than only what is absent.
 */
export function ConnectionsEmpty({
  icon,
  title,
  children,
  action,
  size = "md",
}: {
  icon: LucideIcon;
  title: string;
  /** What the person can do about it. */
  children?: ReactNode;
  action?: ReactNode;
  /** `lg` when the whole tab is empty. */
  size?: "md" | "lg";
}) {
  return <EmptyState icon={icon} title={title} description={children} action={action} size={size} />;
}

export type SharingTone = "success" | "info" | "warning" | "danger" | "neutral";

/** Opaque tints of the status tones, so the badge's words never sit on a see-through fill (ui-tokens). */
const TONE_CLASSES: Record<SharingTone, string> = {
  success:
    "bg-[color-mix(in_srgb,hsl(var(--tone-success))_14%,hsl(var(--card)))] text-[hsl(var(--tone-success-fg))]",
  info: "bg-[color-mix(in_srgb,hsl(var(--tone-info))_14%,hsl(var(--card)))] text-[hsl(var(--tone-info-fg))]",
  warning:
    "bg-[color-mix(in_srgb,hsl(var(--tone-warning))_16%,hsl(var(--card)))] text-[hsl(var(--tone-warning-fg))]",
  danger: "bg-[color-mix(in_srgb,hsl(var(--tone-danger))_14%,hsl(var(--card)))] text-[hsl(var(--tone-danger-fg))]",
  neutral: "bg-[color-mix(in_srgb,hsl(var(--muted-foreground))_14%,hsl(var(--card)))] text-muted-foreground",
};

/** Where a share, link or approval stands, in words with a tone that carries meaning (a dot and the word). */
export function SharingStateBadge({
  tone,
  children,
  className,
  ...rest
}: {
  tone: SharingTone;
  children: ReactNode;
  className?: string;
} & Record<`data-${string}`, string | undefined>) {
  return (
    <Badge
      variant="outline"
      className={cn("gap-1.5 whitespace-nowrap border-transparent font-medium", TONE_CLASSES[tone], className)}
      {...rest}
    >
      <span className="h-1.5 w-1.5 rounded-full bg-current [corner-shape:round]" aria-hidden="true" />
      {children}
    </Badge>
  );
}

/** A row's kind, for a share that has no face of its own (files, a chat invite). */
export function SharingKindIcon({ icon: Icon }: { icon: LucideIcon }) {
  return (
    <span
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground [corner-shape:round]"
      aria-hidden="true"
    >
      <Icon className="h-4 w-4" />
    </span>
  );
}

/** The first read is out and has taken 300 ms: the shape of what is coming (ui-design). */
export function ConnectionsLoading() {
  return (
    <div className={SHARING_TAB_CLASS} aria-busy="true" aria-label="Loading sharing" role="status">
      {[3, 2].map((rows, section) => (
        <div key={section} className={SHARING_SECTION_CLASS}>
          <div className="space-y-2">
            <Skeleton className="h-6 w-40 rounded-md" />
            <Skeleton className="h-4 w-80 max-w-full rounded-md" />
          </div>
          <div className={SECTION_LIST_CLASS}>
            {Array.from({ length: rows }, (_, row) => (
              <div key={row} className="flex items-start gap-3 px-4 py-4 sm:px-5">
                <Skeleton className="h-9 w-9 shrink-0 rounded-full" />
                <div className="min-w-0 flex-1 space-y-2">
                  <Skeleton className="h-4 w-48 max-w-full rounded-md" />
                  <Skeleton className="h-3 w-72 max-w-full rounded-md" />
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
