/**
 * The record's title and summary over a card built from components (chat/head.ts): the title as a heading at
 * the reply's size, the summary as the quiet line under it, styled in styles/chat.css; it adds no frame. On a card
 * that wears its answered tag, `room` is an unseen copy of the tag, floated at the head's top end where the tag sits:
 * the title, or the summary of a card with no title, wraps before it with the usual gap at any width, whatever the
 * tag's word ("Review requested"), where a fixed width once let a long word's tick touch the summary (operator, 2026-11-07).
 * `iconRoom` keeps the room of the icon that shows the card somewhere else, which has the corner; the tag is at its left.
 */
import { Suspense, type ReactNode } from "react";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { useCardsChunk } from "./cardsChunk";
import type { CardHeadText } from "./head";

/**
 * The line in inline Markdown (bold, code, links through the allow-list), as a form's description is drawn: a
 * confirm's "**1,204 subscribers**" keeps its bold. The renderer is the card chunk's, which the card itself loads, so
 * it is reached lazily and the chat page carries nothing new; a line with no Markdown in it is drawn as it is. In the
 * chat mount the head is drawn with the card, once the chunk is in (chat/cardsChunk.ts), and takes the renderer from it
 * directly: a lazy view suspends on its first render even when its module is in, and the plain line it shows meanwhile
 * can wrap differently from the drawn one.
 */
const LazyInlineMarkdown = lazyWithRetry(() => import("../host/cards-chunk").then((m) => ({ default: m.InlineMarkdown })));
const MARKDOWN = /[*_`[]/;
/** The line's words with the Markdown marks taken out, shown for the frame before the renderer is in. */
const plain = (source: string) => source.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*|__|`/g, "");

export function CardHead({ head, room, iconRoom }: { head: CardHeadText; room?: ReactNode; iconRoom?: boolean }) {
  const summary = head.summary;
  const chunk = useCardsChunk();
  const InlineMarkdown = chunk.status === "ready" ? chunk.chunk.InlineMarkdown : null;
  return (
    <div data-ui-cards="head" className="uc-head">
      {room || iconRoom ? (
        <span className="uc-head-room">
          {room}
          {iconRoom ? <span className="uc-place-room" /> : null}
        </span>
      ) : null}
      {head.title ? <h3 className="uc-head-title">{head.title}</h3> : null}
      {summary ? (
        <p className="uc-head-sub">
          {MARKDOWN.test(summary) && InlineMarkdown ? (
            <InlineMarkdown source={summary} />
          ) : MARKDOWN.test(summary) ? (
            // Its own boundary: a lazy view suspends on its first render, and must not hide the card beside it.
            <Suspense fallback={plain(summary)}>
              <LazyInlineMarkdown source={summary} />
            </Suspense>
          ) : (
            summary
          )}
        </p>
      ) : null}
    </div>
  );
}
