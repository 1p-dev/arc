import type { ReactNode } from "react";
import { AlertCircle, RefreshCw, SearchX, type LucideIcon } from "lucide-react";
import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { KEYS_ACTION_BUTTON_CLASS } from "@/components/api-keys/page-classes";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/** Where the page's one read of the keys stands, as every key list on it needs to know. */
export type KeysReadState = {
  /** The first read has answered. */
  loaded: boolean;
  /** Why the first read failed, when it did and nothing is on screen. */
  failedWith: string | null;
  /** The read has run past the loader's delay with nothing to show yet. */
  showSkeleton: boolean;
  /** A read is running (Try again is busy). */
  reading: boolean;
  onRetry: () => void;
  /** The header filter's text, trimmed. */
  query: string;
};

function KeysSkeleton() {
  return (
    <div className={SECTION_LIST_CLASS} aria-busy="true" aria-label="Loading keys">
      {[0, 1, 2].map((row) => (
        <div key={row} className="space-y-2 px-4 py-4 sm:px-5">
          <Skeleton className="h-4 w-48 rounded-md" />
          <Skeleton className="h-3 w-80 max-w-full rounded-md" />
        </div>
      ))}
    </div>
  );
}

/**
 * A key list's body in each of its states: a skeleton after the loader's
 * delay, a failed read with Try again, nothing yet, nothing matching the
 * filter, or the rows on one surface with hairlines between them.
 */
export function KeyListBody({
  read,
  total,
  shown,
  empty,
  children,
}: {
  read: KeysReadState;
  total: number;
  shown: number;
  empty: { icon: LucideIcon; title: string; description: ReactNode };
  children: ReactNode;
}) {
  if (!read.loaded && read.failedWith !== null) {
    return (
      <EmptyState
        icon={AlertCircle}
        title="Couldn't read the keys"
        description={read.failedWith}
        action={
          <Button type="button" variant="outline" size="sm" className={KEYS_ACTION_BUTTON_CLASS} disabled={read.reading} onClick={read.onRetry}>
            <RefreshCw className={cn("h-4 w-4", read.reading && "animate-spin")} aria-hidden="true" />
            Try again
          </Button>
        }
      />
    );
  }
  if (!read.loaded) return read.showSkeleton ? <KeysSkeleton /> : null;
  if (total === 0) return <EmptyState icon={empty.icon} title={empty.title} description={empty.description} />;
  if (shown === 0) {
    return (
      <EmptyState
        icon={SearchX}
        title={`No keys match “${read.query}”`}
        description="Try a name, the start of a key such as ek_ab, or what a key may do."
      />
    );
  }
  return <div className={SECTION_LIST_CLASS}>{children}</div>;
}
