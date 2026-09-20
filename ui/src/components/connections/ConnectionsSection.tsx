import { useId, type ReactNode } from "react";

import { cn } from "@/lib/utils";

/**
 * One block of the Connections page: a heading, a line saying what it is for,
 * and its rows.
 *
 * Shared so the four blocks cannot drift apart in spacing or in how they are
 * named to a screen reader -- the heading is the section's accessible name
 * through `aria-labelledby`, which is a relationship each block would otherwise
 * have to remember to build for itself.
 */
export function ConnectionsSection({
  title,
  description,
  actions,
  className,
  children,
}: {
  title: string;
  description: string;
  actions?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={cn("space-y-3", className)}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id={headingId} className="text-sm font-semibold text-foreground">
            {title}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
        </div>
        {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

/** The house empty state for a block that has nothing in it yet. */
export function ConnectionsEmpty({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-lg border border-border p-5 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}
