import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * The shape of a section that is still loading: its heading, its line of
 * explanation and a few rows on the section's one surface. Shown only once a
 * load has lasted 300 ms (`useDelayedTrue` with `LOADER_DELAY_MS`), so a quick
 * answer never flashes it.
 */
export function SectionSkeleton({ label, rows = 3 }: { label: string; rows?: number }) {
  return (
    <div className="space-y-5" aria-busy="true" aria-label={label}>
      <div className="space-y-2">
        <Skeleton className="h-6 w-28 rounded-md" />
        <Skeleton className="h-4 w-80 max-w-full rounded-md" />
      </div>
      <div className={SECTION_LIST_CLASS}>
        {Array.from({ length: rows }, (_, row) => (
          <div key={row} className="grid gap-3 px-4 py-4 sm:px-5 lg:grid-cols-[minmax(0,1fr)_auto] lg:gap-6">
            <div className="space-y-2">
              <Skeleton className="h-4 w-48 rounded-md" />
              <Skeleton className="h-3 w-72 max-w-full rounded-md" />
              <Skeleton className="h-3 w-56 max-w-full rounded-md" />
            </div>
            <Skeleton className="h-8 w-24 rounded-md" />
          </div>
        ))}
      </div>
    </div>
  );
}
