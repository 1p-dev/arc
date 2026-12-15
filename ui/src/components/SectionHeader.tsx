import type { ReactNode } from "react";

/**
 * A section's rows: one surface with a hairline between them, never a box per
 * row and never a box around this one (ui-surfaces, lists of rows).
 */
export const SECTION_LIST_CLASS = "rounded-xl bg-card shadow-surface divide-y divide-border";

/**
 * The one header a section inside a page or tab carries (ui-design, the
 * agent page's Projects tab is the reference; operator, 2026-11-11): a real
 * heading with a short count beside it and one line of explanation under it,
 * on the page's own paint, with no band or panel behind it. The section's
 * search and filter follow it, then its content.
 *
 * `actions` sits at the heading row's right end, for a section-wide button
 * such as Reset; most sections have none.
 */
export function SectionHeader({
  headingId,
  title,
  count,
  description,
  actions,
  testId = "section-header",
}: {
  headingId?: string;
  title: ReactNode;
  /** Left out where a count says nothing. `SectionCount` gives the house form. */
  count?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  testId?: string;
}) {
  return (
    <header data-testid={testId} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
      <div className={description ? "min-w-0 flex-1 basis-64 space-y-1" : "min-w-0 flex-1 space-y-1"}>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 id={headingId} className="text-xl font-semibold leading-tight text-foreground">
            {title}
          </h2>
          {count !== undefined && count !== null ? (
            <p aria-live="polite" data-section-count className="text-sm tabular-nums text-muted-foreground">
              {count}
            </p>
          ) : null}
        </div>
        {description ? <p className="max-w-2xl text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {actions ? <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

/**
 * The count's house form: the number in the foreground's weight, then what it
 * counts, as "37 of 210 assigned" or "12 skills".
 */
export function SectionCount({ value, total, label }: { value: number; total?: number; label: string }) {
  return (
    <>
      <span className="font-semibold text-foreground">{value}</span>
      {total !== undefined ? ` of ${total}` : ""} {label}
    </>
  );
}

/**
 * A group's heading inside a section (Memory's sources, Permissions' programs
 * and site default): an h3 with a short muted note or count beside it, one
 * line under it, and its action at the right. Like the section's header it
 * draws nothing behind it; the group's rows carry the only surface.
 */
export function SubsectionHeader({
  headingId,
  title,
  note,
  description,
  action,
}: {
  headingId?: string;
  title: ReactNode;
  /** A count (`SectionCount`) or a few muted words. */
  note?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0 space-y-0.5">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <h3 id={headingId} className="text-base font-semibold text-foreground">{title}</h3>
          {note !== undefined && note !== null ? (
            <span className="text-sm tabular-nums text-muted-foreground">{note}</span>
          ) : null}
        </div>
        {description ? <p className="max-w-2xl text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {action}
    </div>
  );
}
