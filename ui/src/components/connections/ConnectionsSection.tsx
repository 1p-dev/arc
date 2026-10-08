import { useId, type ReactNode, type Ref } from "react";
import { Loader2, type LucideIcon } from "lucide-react";

import { EmptyState } from "@/components/EmptyState";
import { cn } from "@/lib/utils";
import { noticeClassName } from "@/components/ui/notice";

/**
 * One block of the Connections page: a heading, a line saying what it is for,
 * and its rows.
 *
 * Shared so the blocks cannot drift apart in spacing or in how they are named
 * to a screen reader -- the heading is the section's accessible name through
 * `aria-labelledby`, which is a relationship each block would otherwise have to
 * remember to build for itself.
 *
 * A tab with a single block passes `headingHidden`: the page header already
 * names the tab, and the same words twice in a row is noise. The heading stays
 * in the tree, so the region keeps its name and a block can still send focus to
 * it.
 *
 * THE HEADING TAKES FOCUS. When a row's own control removes the row -- a request
 * approved, a link closed -- the focused element is gone and a keyboard or
 * screen-reader user is dropped at the top of the document. The block sends
 * focus to its heading instead (`headingRef`), which is where the person was.
 */
export function ConnectionsSection({
  title,
  description,
  actions,
  headingHidden = false,
  headingRef,
  className,
  children,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
  headingHidden?: boolean;
  headingRef?: Ref<HTMLHeadingElement>;
  className?: string;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={cn("space-y-3", className)}>
      <div className={cn("flex items-start justify-between gap-3", headingHidden && !actions && "sr-only")}>
        <div className={cn("min-w-0", headingHidden && "sr-only")}>
          <h2
            id={headingId}
            ref={headingRef}
            tabIndex={-1}
            className="text-sm font-semibold text-foreground outline-none focus-visible:underline"
          >
            {title}
          </h2>
          {description ? <p className="mt-0.5 text-xs text-muted-foreground">{description}</p> : null}
        </div>
        {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

/**
 * The house empty state, saying what to do next rather than only what is absent.
 *
 * Boxed, unlike the bare `EmptyState`, because every block here is a list of
 * bordered rows and an unboxed one made the block look unfinished beside its
 * neighbours.
 */
export function ConnectionsEmpty({
  icon,
  title,
  children,
  action,
}: {
  icon: LucideIcon;
  title: string;
  /** What the person can do about it. */
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className={noticeClassName({}, false)}>
      <EmptyState icon={icon} title={title} description={children} action={action} className="py-6" />
    </div>
  );
}

/** The first read is out. Said, because an empty state drawn meanwhile would be a lie. */
export function ConnectionsLoading() {
  return (
    <div role="status" className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
      Loading connections…
    </div>
  );
}
