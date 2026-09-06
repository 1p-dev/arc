/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { NO_PRESENTATION, parsePresentation, type Presentation } from "@/lib/presentation";

/**
 * The presentation the current URL asks for (ui/src/lib/presentation.ts):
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

export function PresentationProvider({ children }: { children: ReactNode }) {
  const { pathname, search } = useLocation();
  const presentation = useMemo(() => parsePresentation(pathname, search), [pathname, search]);
  return <PresentationContext.Provider value={presentation}>{children}</PresentationContext.Provider>;
}

export function usePresentation(): Presentation {
  return useContext(PresentationContext);
}
