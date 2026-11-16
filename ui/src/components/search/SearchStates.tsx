import type { ReactNode } from "react";
import { Loader2, Search } from "lucide-react";
import EmptyState from "@/components/EmptyState";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * What the Search page says while it waits and when it has nothing, one set for every tab (All, Chats, Jobs, Agents,
 * Files) so none of them can answer differently. Frank's rule for search loading (2026-11-16): the last results stay
 * while the next query runs, an answer within `LOADER_DELAY_MS` (300 ms) replaces them straight away, and past that the
 * old results go and "Searching..." with the skeleton takes their place until the answer comes. The page decides when
 * the wait is slow (`useDelayedTrue(loading, LOADER_DELAY_MS)`), once, and hands the same answer to both of these and
 * to its rows, so they cannot disagree by a frame.
 */

/**
 * "Searching..." for a search that is taking a while. The region is always mounted and says nothing at first, so a
 * screen reader hears the words when they arrive (accessibility, "Treat live-region timing as behaviour"), and the
 * row it sits in does not move when they do.
 */
export function SearchingStatus({ shown }: { shown: boolean }) {
  return (
    <div role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
      {shown && (
        <>
          <Loader2 aria-hidden className="h-3 w-3 animate-spin motion-reduce:animate-none" />
          Searching...
        </>
      )}
    </div>
  );
}

/** The shape of a list of results, in the place of the old ones, while a slow search runs. */
export function SearchResultsSkeleton({ shown }: { shown: boolean }) {
  if (!shown) return null;
  return (
    <div aria-hidden className="divide-y divide-border">
      {Array.from({ length: 5 }).map((_, i) => (
        <div key={i} className="space-y-2 py-4">
          <div className="flex items-center gap-2 pl-5">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="ml-auto h-4 w-12 rounded-full" />
          </div>
          <div className="space-y-2 pl-5">
            <Skeleton className="h-3 w-1/3" />
            <Skeleton className="h-3 w-full" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** A search the index could not answer: said on its own, never over the hits of an earlier query. */
export function SearchError({ message }: { message: string }) {
  return (
    <div className="py-12 text-center">
      <Search className="mx-auto mb-3 h-10 w-10 text-destructive/40" />
      <p className="text-sm text-destructive">{message}</p>
      <p className="mt-1 text-xs text-muted-foreground">
        The search indexer may be offline. Check the service status in Admin → Chat Index.
      </p>
    </div>
  );
}

/**
 * "No results" for the query the index last answered, on every tab. `detail` says what was narrower than the operator
 * may have meant (the project, an agent, the chat filters) and `action` the way out of it.
 */
export function SearchNoResults({
  query,
  detail,
  action,
}: {
  query: string;
  detail?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <EmptyState
      size="lg"
      icon={Search}
      title={`No results for “${query}”`}
      description={detail ?? "Try a different search term."}
      action={action}
    />
  );
}
