import { Skeleton } from "@/components/ui/skeleton";

/**
 * PARKED 2026-09-03 -- not mounted anywhere. See README.md in this directory.
 *
 * Reserved the quick-switch agent row's height on the new-chat skeleton so the
 * hand-off to the real row did not shift the hero. Lifted out of
 * NewChatPageSkeleton.tsx verbatim.
 */

const AGENT_CARD_COUNT = 3;

export function NewChatAgentStripSkeleton() {
  return (
    <div
      data-skeleton="agent-strip"
      className="mx-auto flex min-h-[56px] w-full max-w-[795px] items-center px-3"
      aria-hidden="true"
    >
      <div className="flex w-full gap-2">
        {Array.from({ length: AGENT_CARD_COUNT }, (_, index) => (
          <div
            key={index}
            data-skeleton="agent-card"
            className="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2"
          >
            <Skeleton className="h-9 w-9 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className="h-3 w-2/3 rounded-md" />
              <Skeleton className="h-2.5 w-full rounded-md" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
