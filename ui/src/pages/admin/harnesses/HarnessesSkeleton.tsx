import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Skeleton } from "@/components/ui/skeleton";

/** The page's shape while the first read is out, shown only once it has lasted 300 ms (ui-design). */
export function HarnessesSkeleton() {
  return (
    <div className="space-y-10" aria-busy="true" aria-label="Loading harness" data-harnesses-skeleton>
      {[2, 1, 3].map((rows, section) => (
        <div key={section} className="space-y-4">
          <Skeleton className="h-6 w-28 rounded-md" />
          <div className={SECTION_LIST_CLASS}>
            {Array.from({ length: rows }, (_, row) => (
              <div key={row} className="flex items-center gap-3 px-4 py-4 sm:px-5">
                <Skeleton className="size-8 rounded-lg" />
                <div className="min-w-0 flex-1 space-y-2">
                  <Skeleton className="h-4 w-44 rounded-md" />
                  <Skeleton className="h-3 w-64 max-w-full rounded-md" />
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
