/**
 * The composer's text input: assistant-ui's `ComposerPrimitive.Input` as composer.tsx draws it, with the thread's
 * manners towards a modal it does not own (live check 2, fault 3). The input takes focus on its own when a run
 * starts and when the thread scrolls to the bottom (`unstable_focusOnRunStart` and
 * `unstable_focusOnScrollToBottom`, both on by default), and Esc in it stops the reply (`cancelOnEscape`, on by
 * default, through a document listener). While a modal holds the "modal open" signal (lib/modal-open.ts: the cards'
 * picture viewer) it does none of those: a reply that starts under the viewer leaves focus there, and Esc stays the
 * viewer's. The modal also traps focus and catches Esc first; this is the thread's side of the same rule.
 *
 * Esc stops only what the Stop button offers to stop (stop-offer.ts). assistant-ui cancels on Esc in an idle chat too,
 * and a cancel there pauses the queue and takes the person's last message out of the thread and into an empty box.
 *
 * It also notes a share link the person pastes, so the message can say who gave it (lib/pasted-share-links.ts).
 */
import { forwardRef, type ComponentPropsWithoutRef, type ElementRef } from "react";
import { ComposerPrimitive } from "@assistant-ui/react";
import { useModalOpen } from "@/lib/modal-open";
import { notePastedShareLinks } from "@/lib/pasted-share-links";
import { useStopOffer } from "./stop-offer";

export type ComposerTextInputProps = ComponentPropsWithoutRef<typeof ComposerPrimitive.Input>;

export const ComposerTextInput = forwardRef<ElementRef<typeof ComposerPrimitive.Input>, ComposerTextInputProps>(function ComposerTextInput(
  { cancelOnEscape = true, unstable_focusOnRunStart = true, unstable_focusOnScrollToBottom = true, onPaste, ...props },
  ref,
) {
  const modalOpen = useModalOpen();
  const { stopOffered } = useStopOffer();
  return (
    <ComposerPrimitive.Input
      ref={ref}
      {...props}
      onPaste={(event) => {
        notePastedShareLinks(event.clipboardData?.getData("text/plain") ?? "");
        onPaste?.(event);
      }}
      cancelOnEscape={cancelOnEscape && stopOffered && !modalOpen}
      unstable_focusOnRunStart={unstable_focusOnRunStart && !modalOpen}
      unstable_focusOnScrollToBottom={unstable_focusOnScrollToBottom && !modalOpen}
    />
  );
});
