import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/**
 * In dark the skeleton's `--muted` is one step from the card and vanished on
 * it, so a bar on the section's surface takes a tint of the muted text, as the
 * neutral chip does.
 */
const ON_CARD = "dark:bg-[color-mix(in_srgb,hsl(var(--muted-foreground))_16%,hsl(var(--card)))]";

/**
 * The shape of a section that is still loading: a few rows on the section's
 * one surface, under its heading and line of explanation when the section
 * does not draw its own (`heading`). Shown only once a load has lasted 300 ms
 * (`useDelayedTrue` with `LOADER_DELAY_MS`), so a quick answer never flashes it.
 */
export function SectionSkeleton({ label, rows = 3, heading = true }: { label: string; rows?: number; heading?: boolean }) {
  return (
    <div className="space-y-5" aria-busy="true" aria-label={label}>
      {heading ? (
        <div className="space-y-2">
          <Skeleton className="h-6 w-28 rounded-md" />
          <Skeleton className="h-4 w-80 max-w-full rounded-md" />
        </div>
      ) : null}
      <div className={SECTION_LIST_CLASS}>
        {Array.from({ length: rows }, (_, row) => (
          <div key={row} className="grid gap-3 px-4 py-4 sm:px-5 lg:grid-cols-[minmax(0,1fr)_auto] lg:gap-6">
            <div className="space-y-2">
              <Skeleton className={cn("h-4 w-48 rounded-md", ON_CARD)} />
              <Skeleton className={cn("h-3 w-72 max-w-full rounded-md", ON_CARD)} />
              <Skeleton className={cn("h-3 w-56 max-w-full rounded-md", ON_CARD)} />
            </div>
            <Skeleton className={cn("h-8 w-24 rounded-md", ON_CARD)} />
          </div>
        ))}
      </div>
    </div>
  );
}
