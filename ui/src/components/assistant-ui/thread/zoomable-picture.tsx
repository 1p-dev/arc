/**
 * A picture in a chat reply opens the shared viewer (D-d8de23b19fd6: every picture, the chat's own included, opens
 * full screen in one viewer, the cards' `Lightbox`). Where the surface sets `onImagePreviewOpen` (the Sidekick side
 * panel) the picture opens in that surface's own window instead, and `InlineImage` keeps that path itself.
 *
 * The viewer is a chunk of its own, loaded on the first click: the chat page's eager graph carries none of the
 * cards but their mount (ui-cards/host/eager-graph.test.ts).
 */
import { createContext, Suspense, useContext, useState, type ReactNode } from "react";
import { lazyWithRetry } from "@/lib/lazyWithRetry";

const Lightbox = lazyWithRetry(() => import("@/components/ui-cards/lightbox-chunk"));

/**
 * True around a link's content. A link that wraps a picture owns the click (`RuntimeLinkAround` opens its page beside
 * the chat, an `<a>` follows its address), and a button inside either is invalid and breaks the link.
 */
const LinkOwnsClickContext = createContext(false);

export function LinkOwnsClick({ children }: { children: ReactNode }) {
  return <LinkOwnsClickContext.Provider value>{children}</LinkOwnsClickContext.Provider>;
}

/** The picture as a button that opens the viewer, with the picture it grows from; a picture inside a link stays as it is. */
export function ZoomablePicture({ src, alt, title, children }: { src: string; alt?: string; title?: string; children: ReactNode }) {
  const insideLink = useContext(LinkOwnsClickContext);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  if (insideLink) return <>{children}</>;

  const label = alt ? `Open ${alt}` : "Open image";
  return (
    <>
      <button
        type="button"
        onClick={(event) => setOpener(event.currentTarget)}
        title={title || label}
        aria-label={label}
        className="not-prose block cursor-zoom-in appearance-none border-0 bg-transparent p-0 text-left"
      >
        {children}
      </button>
      {opener ? (
        <Suspense fallback={null}>
          <Lightbox
            pictures={[{ src, alt: alt ?? "", thumb: opener.querySelector("img") ?? undefined }]}
            index={0}
            opener={opener}
            onClose={() => setOpener(null)}
          />
        </Suspense>
      ) : null}
    </>
  );
}
