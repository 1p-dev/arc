/**
 * The head of a Projects tab, in the page's own section style: what the tab
 * is, how many projects are ticked out of how many there are, and one line of
 * explanation. It sits on the page's paint like every other tab's first
 * heading, with no band or panel of its own behind it.
 */
export function EntityProjectsHeader({
  headingId,
  title,
  description,
  count,
}: {
  headingId: string;
  title: string;
  description: string;
  /** Left out where a count says nothing: a thing with exactly one project, or one that follows its owner. */
  count?: { assigned: number | null; total: number };
}) {
  return (
    <header data-testid="entity-projects-header" className="space-y-1">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id={headingId} className="text-xl font-semibold leading-tight text-foreground">
          {title}
        </h2>
        {count ? (
          <p aria-live="polite" className="text-sm tabular-nums text-muted-foreground">
            {count.assigned === null ? (
              "Loading assignments"
            ) : (
              <>
                <span className="font-semibold text-foreground">{count.assigned}</span> of {count.total} assigned
              </>
            )}
          </p>
        ) : null}
      </div>
      <p className="max-w-2xl text-sm text-muted-foreground">{description}</p>
    </header>
  );
}
