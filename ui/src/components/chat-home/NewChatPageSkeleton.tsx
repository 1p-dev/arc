import { Skeleton } from "@/components/ui/skeleton";
import { ExamplePromptBoxSkeleton } from "@/components/chat-home/ExamplePromptBoxSkeleton";

const AGENT_CARD_COUNT = 3;
const QUICK_ACTION_COUNT = 3;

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

export function NewChatQuickActionsSkeleton() {
  return (
    <div
      data-skeleton="mobile-quick-actions"
      className="mb-9 flex items-start justify-center gap-7 md:hidden"
      aria-hidden="true"
    >
      {Array.from({ length: QUICK_ACTION_COUNT }, (_, index) => (
        <div key={index} className="flex flex-col items-center gap-2">
          <Skeleton className="h-[68px] w-[68px] rounded-full" />
          <Skeleton className="h-2.5 w-12 rounded-md" />
        </div>
      ))}
    </div>
  );
}

export function NewChatComposerSkeleton() {
  return (
    <div
      data-skeleton="composer"
      className="relative z-30 w-full md:mx-auto md:max-w-[795px] md:px-3 md:pb-8"
      aria-hidden="true"
    >
      <div
        data-skeleton="composer-shell"
        className="flex min-h-[84px] w-full border-t border-border bg-card md:min-h-[118px] md:rounded-[40px] md:border md:border-border/80 md:shadow-[0_2px_8px_-2px_rgba(13,13,18,0.06)]"
      >
        <div className="flex min-w-0 flex-1 flex-col gap-1 px-3 pb-2 pt-2.5">
          <div className="px-2 py-1">
            <Skeleton className="h-4 w-40 rounded-md sm:w-48" />
          </div>
          <div className="min-h-0 flex-1" />
          <div className="flex min-w-0 items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
              <Skeleton className="h-9 w-9 shrink-0 rounded-full" />
              <Skeleton
                data-skeleton="composer-model"
                className="h-10 w-24 shrink-0 rounded-xl sm:w-[132px]"
              />
              <div className="h-4 w-px shrink-0 bg-border/60" />
              <Skeleton
                data-skeleton="composer-effort"
                className="h-10 w-14 shrink-0 rounded-xl sm:w-[72px]"
              />
              <Skeleton className="ml-1 h-8 w-8 shrink-0 rounded-full" />
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Skeleton className="h-7 w-7 rounded-full" />
              <Skeleton className="h-8 w-8 rounded-full" />
              <Skeleton className="h-8 w-8 rounded-full bg-primary/30" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function NewChatPageSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading new chat"
      className="flex min-h-0 flex-1 flex-col md:justify-center"
    >
      <span className="sr-only">Loading new chat</span>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-none md:overflow-visible">
        <div className="w-full space-y-10 pb-10 pt-[15vh] md:pt-0">
          <NewChatAgentStripSkeleton />
          <div
            data-layout-reservation="hero-copy"
            className="h-[75px] w-full sm:h-[89px]"
            aria-hidden="true"
          />
        </div>
      </div>
      <NewChatQuickActionsSkeleton />
      <NewChatComposerSkeleton />
      <ExamplePromptBoxSkeleton />
    </div>
  );
}
