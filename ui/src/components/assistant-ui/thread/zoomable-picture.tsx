/**
 * A picture in a chat reply opens the shared viewer (D-d8de23b19fd6: every picture, the chat's own included, opens
 * full screen in one viewer, the cards' `Lightbox`). Where the surface sets `onImagePreviewOpen` (the Sidekick side
 * panel) the picture opens in that surface's own window instead, and `InlineImage` keeps that path itself.
 *
 * The viewer is a chunk of its own, loaded on the first click: the chat page's eager graph carries none of the
 * cards but their mount (ui-cards/host/eager-graph.test.ts).
 *
 * The picture is the control, not a button around it: it keeps the element, the place in the paragraph and the
 * typography it had, so nothing in the reply moves. Preflight makes an `img` a block, so its 32 px prose margins
 * collapse into the paragraph's; a `<button>` around it is its own formatting context, keeps them apart and puts the
 * picture 4 px lower (T-d5f3dab43345, measured against main in Chrome).
 */
import { createContext, Suspense, useContext, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactEventHandler, type ReactNode } from "react";
import { lazyWithRetry } from "@/lib/lazyWithRetry";

const Lightbox = lazyWithRetry(() => import("@/components/ui-cards/lightbox-chunk"));

/**
 * True around a link's content. A link that wraps a picture owns the click (`RuntimeLinkAround` opens its page beside
 * the chat, an `<a>` follows its address), so the picture inside it stays a plain picture.
 */
const LinkOwnsClickContext = createContext(false);

export function LinkOwnsClick({ children }: { children: ReactNode }) {
  return <LinkOwnsClickContext.Provider value>{children}</LinkOwnsClickContext.Provider>;
}

/** The modal layers a picture can sit in: a Radix dialog, alert dialog or sheet is a `role="dialog"` or `"alertdialog"`. */
const MODAL = '[role="dialog"], [role="alertdialog"]';

/**
 * The picture, opening the viewer on a click, Enter or Space. A picture inside a link stays a plain picture, and so
 * does one inside a modal dialog: the dialog owns the page's pointer events, its focus and its outside clicks, so a
 * viewer drawn beside it gets no click, and a click on it dismisses the dialog.
 */
export function ZoomablePicture({ src, alt, title, onError }: { src: string; alt?: string; title?: string; onError?: ReactEventHandler<HTMLImageElement> }) {
  const insideLink = useContext(LinkOwnsClickContext);
  const picture = useRef<HTMLImageElement>(null);
  const [opener, setOpener] = useState<HTMLImageElement | null>(null);
  // Read before the first paint, so a picture in a dialog is never drawn as a control. The element stays the same one.
  const [inModal, setInModal] = useState(false);
  useLayoutEffect(() => {
    setInModal(picture.current?.closest(MODAL) != null);
  }, []);
  const plain = insideLink || inModal;

  const label = alt ? `Open ${alt}` : "Open image";
  return (
    <>
      <img
        ref={picture}
        src={src}
        alt={alt}
        title={plain ? title : title || label}
        onError={onError}
        {...(plain
          ? {}
          : {
              role: "button",
              tabIndex: 0,
              "aria-label": label,
              className: "cursor-zoom-in",
              onClick: (event: MouseEvent<HTMLImageElement>) => setOpener(event.currentTarget),
              onKeyDown: (event: KeyboardEvent<HTMLImageElement>) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                setOpener(event.currentTarget);
              },
            })}
      />
      {opener && !plain ? (
        <Suspense fallback={null}>
          <Lightbox pictures={[{ src, alt: alt ?? "", thumb: opener }]} index={0} opener={opener} onClose={() => setOpener(null)} />
        </Suspense>
      ) : null}
    </>
  );
}
