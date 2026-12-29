/**
 * The composer's text input: assistant-ui's `ComposerPrimitive.Input` as composer.tsx draws it, with the thread's
 * manners towards a modal it does not own (live check 2, fault 3). The input takes focus on its own on mount
 * (`autoFocus`), when a run starts, when the thread scrolls to the bottom, and when switching threads
 * (`unstable_focusOnRunStart`, `unstable_focusOnScrollToBottom`, `unstable_focusOnThreadSwitched`, all on by
 * default), and Esc in it stops the reply (`cancelOnEscape`, on by default, through a document listener). While a
 * modal, popover or menu holds the "modal open" signal (lib/modal-open.ts) it does none of those: a reply or a
 * lazy-loaded chat mounting under an open menu leaves focus there (preventing Radix's focus-outside dismissal), and
 * Esc stays the modal's. The modal also traps focus and catches Esc first; this is the thread's side of the same rule.
 *
 * Esc stops only what the Stop button offers to stop (stop-offer.ts). assistant-ui cancels on Esc in an idle chat too,
 * and a cancel there pauses the queue and takes the person's last message out of the thread and into an empty box.
 *
 * It also notes a share link the person pastes, so the message can say who gave it (lib/pasted-share-links.ts).
 */
import { forwardRef, useState, type ComponentPropsWithoutRef, type ElementRef } from "react";
import { ComposerPrimitive } from "@assistant-ui/react";
import { isModalOpen, useModalOpen } from "@/lib/modal-open";
import { notePastedShareLinks } from "@/lib/pasted-share-links";
import { useStopOffer } from "./stop-offer";

export type ComposerTextInputProps = ComponentPropsWithoutRef<typeof ComposerPrimitive.Input>;

export const ComposerTextInput = forwardRef<ElementRef<typeof ComposerPrimitive.Input>, ComposerTextInputProps>(function ComposerTextInput(
  {
    autoFocus,
    cancelOnEscape = true,
    unstable_focusOnRunStart = true,
    unstable_focusOnScrollToBottom = true,
    unstable_focusOnThreadSwitched = true,
    onPaste,
    ...props
  },
  ref,
) {
  const modalOpen = useModalOpen();
  const { stopOffered } = useStopOffer();
  // Latch once at mount: toggling `autoFocus` from false to true when a modal closes would re-run
  // ComposerPrimitive.Input's mount effect and steal focus away from the modal's return target.
  const [autoFocusBlockedAtMount] = useState(() => isModalOpen());
  return (
    <ComposerPrimitive.Input
      ref={ref}
      {...props}
      autoFocus={Boolean(autoFocus) && !autoFocusBlockedAtMount}
      onPaste={(event) => {
        notePastedShareLinks(event.clipboardData?.getData("text/plain") ?? "");
        onPaste?.(event);
      }}
      cancelOnEscape={cancelOnEscape && stopOffered && !modalOpen}
      unstable_focusOnRunStart={unstable_focusOnRunStart && !modalOpen}
      unstable_focusOnScrollToBottom={unstable_focusOnScrollToBottom && !modalOpen}
      unstable_focusOnThreadSwitched={unstable_focusOnThreadSwitched && !modalOpen}
    />
  );
});
