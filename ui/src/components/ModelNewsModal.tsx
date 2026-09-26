// The model catalogue's news, once per revision, on whichever page the operator opens next.
//
// The words are the operator's, written into the catalogue's index with the
// revision they belong to, and rendered as Markdown by the renderer the chat
// uses for operator-authored text (raw HTML shown literally). Every item
// published since the operator last dismissed the news is shown, newest
// first, so an instance that jumped several revisions misses none; one "Got
// it" marks the current revision seen. The footer points at the one thing
// news about models usually asks for: "click here" beside the standard Update
// routing button. What has been seen is useUnseenModelNews's business, kept
// per operator on the gateway, so it shows once across every device.

import { MarkdownText } from "@/components/assistant-ui/thread/markdown";
import { UpdateRoutingButton } from "@/components/settings/UpdateRoutingButton";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { isHomeAnnouncementPending } from "@/components/HomeAnnouncementModal";
import { useUnseenModelNews } from "@/lib/modelNews";

export default function ModelNewsModal() {
  // One modal at a time: while this browser still owes the home announcement,
  // the news waits for a later page. It is recorded as seen only when shown,
  // so waiting loses nothing. Read at each render, not once: the news box
  // sits in the layout and outlives the home page where the announcement is
  // dismissed.
  const announcementPending = isHomeAnnouncementPending();
  const { news, markSeen } = useUnseenModelNews();
  if (announcementPending || !news) return null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) markSeen();
      }}
    >
      <DialogContent className="sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle>Model updates</DialogTitle>
          <DialogDescription className="sr-only">
            What changed in the model catalogue.
          </DialogDescription>
        </DialogHeader>
        {/* Only the news scrolls: the title above and the footer below stay
            put, however much news there is (operator, 2026-09-24: "make the
            new modal scrollable for when a lot of news is included, make the
            scroll bars subtle and fade in / out"). About 70% of the window
            on a desktop, and never taller than a phone leaves room for. */}
        <ScrollArea
          fadeScrollbar
          viewportProps={{
            role: "region",
            "aria-label": "Model news",
            className: "max-h-[min(70vh,calc(100dvh-16rem))]",
          }}
        >
          {/* A link followed out of the news counts as the news read: an in-app
              link leaves the home page, which would otherwise take the modal
              away unrecorded and bring it back on the next visit. The right
              padding keeps the text clear of the scrollbar. */}
          <div
            className="pr-3 text-sm"
            data-model-news={news.revision}
            onClick={(event) => {
              if (event.target instanceof Element && event.target.closest("a")) markSeen();
            }}
          >
            {/* Newest first, one section per revision's item. */}
            {news.items.map((item, index) => (
              <section
                key={item.revision}
                data-model-news-item={item.revision}
                className={index > 0 ? "mt-4 border-t border-border pt-4" : undefined}
              >
                <MarkdownText text={item.text} allowHtml={false} />
              </section>
            ))}
          </div>
        </ScrollArea>
        <DialogFooter className="gap-3 sm:items-center sm:justify-between sm:space-x-0">
          <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <span>To update your model routing, click here</span>
            {/* The button opens the assistant in the side panel; the news
                closes behind it, seen. */}
            <span onClick={markSeen}>
              <UpdateRoutingButton />
            </span>
          </div>
          <Button onClick={markSeen} autoFocus>
            Got it
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
