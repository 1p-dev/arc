import { Skeleton } from "@/components/ui/skeleton";
import { ExamplePromptBoxSkeleton } from "@/components/chat-home/ExamplePromptBoxSkeleton";

const QUICK_ACTION_COUNT = 3;

export function NewChatQuickActionsSkeleton() {
  return (
    <div
      data-skeleton="mobile-quick-actions"
      className="flex items-start justify-center gap-7 pb-2 md:hidden"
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
        <div className="flex min-w-0 flex-1 items-end justify-between gap-2 px-3 pb-2 pt-2.5">
          <Skeleton data-skeleton="composer-avatar" className="h-9 w-9 shrink-0 rounded-full" />
          <div className="flex shrink-0 items-center gap-1">
            <Skeleton data-skeleton="composer-action" className="h-8 w-8 rounded-full" />
            <Skeleton
              data-skeleton="composer-action"
              className="h-8 w-8 rounded-full bg-primary/30"
            />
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
      {/* Index renders this skeleton INSTEAD of ChatArtifactWorkspace, so every
          bit of vertical chrome the settled tree puts above the greeting is
          chrome this has to reserve. On a phone that is one thing and nothing
          else in the chain: the 16px the thread viewport pads itself with
          (`px-[10px] py-4` in Thread). The chat card's 1px top edge went with
          the card itself: a plain chat on a phone sits on the page backdrop
          since 2026-09-16 (ChatArtifactWorkspace draws `bg-card border` only
          around the tabbed Chat/Preview pane). Without the padding the block
          hands off 16px high and drops on settle. Desktop has none -- the wide
          pane carries no border and the centred viewport is `p-0` -- so it is
          dropped at md. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden pt-4 md:flex-none md:overflow-visible md:pt-0">
        <div className="w-full space-y-10 pb-10 pt-[15vh] md:pt-0">
          {/* The hero h1 alone, reserved in the heading's own units rather than
              rounded to whole pixels: 1.85rem x 1.06 and 2.55rem x 1.02, which
              is 31.376px and 41.616px, not the 31 and 42 they were read as. The
              brand swooshes beside the greeting are shorter than its line box,
              so the text still sets the row. The quick-switch agent strip that
              led this stack, and the tagline that added a gap and a line under
              the h1, are parked (./parked). */}
          <div
            data-layout-reservation="hero-copy"
            className="h-[calc(1.85rem*1.06)] w-full sm:h-[calc(2.55rem*1.02)]"
            aria-hidden="true"
          />
        </div>
        {/* The phone's quick-action row sits under the greeting, in the same
            slot the landing portals it into, not above the composer. Move one
            and the other has to move with it, or the skeleton hands off to a
            page of a different shape. */}
        <NewChatQuickActionsSkeleton />
      </div>
      <NewChatComposerSkeleton />
      <ExamplePromptBoxSkeleton />
    </div>
  );
}
