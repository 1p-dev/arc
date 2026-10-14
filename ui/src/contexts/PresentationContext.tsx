/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { NO_PRESENTATION, parsePresentation, type Presentation } from "@/lib/presentation";

/**
 * The presentation this DOCUMENT was opened in (ui/src/lib/presentation.ts):
 * ordinary app, or one compact chat window with the shell removed.
 *
 * It is a context rather than a hook over `useLocation` so that the pieces
 * that read it -- the layout, which drops the shell, and the chat runtime
 * provider, which reports the window's surface and environment through surface
 * presence -- do not each require a router above them. Outside the provider
 * the answer is the ordinary app, which is what a component mounted on its own
 * should see.
 */
const PresentationContext = createContext<Presentation>(NO_PRESENTATION);

/**
 * Read once, on first render, and kept for the life of the document -- the
 * deliberate exception to "derive routed state from the router every render"
 * (engram/concepts/decisions/routed-ui-state.md).
 *
 * The presentation belongs to the window, not to the location. The gateway
 * decides the document's `frame-ancestors` from the flag on the FIRST request
 * and can never revisit it, and the native shell picked this window's size and
 * chrome for a chat with no app shell in it. Re-deriving it made every URL the
 * chat rewrites for itself -- `/chat/main` -> `/chat`, then the first message's
 * move to the session path -- silently end the compact presentation: the shell
 * came back inside a frameless Sidekick window and the window's surface flipped
 * from `sidekick-desktop` back to `webchat`, detaching a viewer that had not gone
 * anywhere. Holding it also means a client-side move off the chat routes keeps
 * the compact shell, which is right for a window that has no way to navigate:
 * anything it opens is still that one window.
 *
 * The URL keeps the flag too, through `withPresentationSearch` on the
 * navigations that rewrite it, so a reload or a copied link lands compact
 * again -- but the running document never depends on that.
 */
export function PresentationProvider({ children }: { children: ReactNode }) {
  const { pathname, search } = useLocation();
  const [presentation] = useState<Presentation>(() => parsePresentation(pathname, search));
  const [initialSearch] = useState(search);
  return (
    <PresentationContext.Provider value={presentation}>
      <PresentationSearchContext.Provider value={initialSearch}>{children}</PresentationSearchContext.Provider>
    </PresentationContext.Provider>
  );
}

export function usePresentation(): Presentation {
  return useContext(PresentationContext);
}

const PresentationSearchContext = createContext<string>("");

/**
 * The query string the window was opened with, kept for the life of the
 * document. A navigation that dropped the presentation parameters (a site
 * component calling `navigate("/chat/...")` with no idea it is inside the side
 * panel) can be put back on the panel's route with them carried again, which
 * is what SidekickRouteGuard does.
 */
export function usePresentationSearch(): string {
  return useContext(PresentationSearchContext);
}
