import { useState, type ReactNode } from "react";
import { AlertCircle, ChevronRight, RefreshCw, SearchX, type LucideIcon } from "lucide-react";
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

/** The list's last row: opens the revoked keys under it. They stay on record, so the row says how many there are. */
function RevokedKeys({ rows }: { rows: ReactNode[] }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className="px-4 py-2.5 sm:px-5" data-revoked-keys>
        <button
          type="button"
          onClick={() => setOpen((on) => !on)}
          aria-expanded={open}
          className="inline-flex min-h-8 items-center gap-2 rounded-md text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
        >
          <ChevronRight className={cn("h-4 w-4 shrink-0 transition-transform", open && "rotate-90")} aria-hidden="true" />
          {open ? "Hide" : "Show"} revoked ({rows.length})
        </button>
      </div>
      {open ? rows : null}
    </>
  );
}

/**
 * A key list's body in each of its states: a skeleton after the loader's
 * delay, a failed read with Try again, nothing yet, nothing matching the
 * filter, or the rows on one surface with hairlines between them, the revoked
 * ones behind Show revoked. `total` and `shown` count revoked keys too, so a
 * list or a filter with only revoked keys left never reads as empty.
 */
export function KeyListBody({
  read,
  total,
  shown,
  empty,
  revoked,
  children,
}: {
  read: KeysReadState;
  total: number;
  shown: number;
  empty: { icon: LucideIcon; title: string; description: ReactNode };
  /** The rows of the revoked keys the filter lets through. */
  revoked: ReactNode[];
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
  return (
    <div className={SECTION_LIST_CLASS}>
      {children}
      {revoked.length > 0 ? <RevokedKeys rows={revoked} /> : null}
    </div>
  );
}
