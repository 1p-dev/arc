import { forgetAllTyping } from "@/components/ui-cards/chat/kept-typing";
import { isSignedOut, SIGN_IN_STORAGE_KEY } from "@/gateway/settings";

/**
 * What a person typed into a card and never sent goes from this window when they sign out, here or in another window. A
 * session that ran out keeps it: the same person usually signs in again.
 */
export function forgetTypingWhenSignedOut(): void {
  if (isSignedOut()) forgetAllTyping();
}

/** As the page starts: hears of a sign-out in the browser's other windows, also one that has slept through it. */
export function listenForSignOut(): void {
  forgetTypingWhenSignedOut();
  window.addEventListener("storage", (event) => {
    // Its own value and not the one stored now, which may be a later sign-in.
    if (event.key === null || (event.key === SIGN_IN_STORAGE_KEY && isSignedOut(event.newValue))) forgetAllTyping();
  });
}
