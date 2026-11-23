import { useEffect, useState } from "react";

/** Below this width the chart is drawn as indented lines, as the web UI's `useIsMobile` does. */
const PHONE_MAX_WIDTH_PX = 767;

/**
 * `@/hooks/use-mobile` for the app bundle (`vite.apps-ui.config.ts` aliases it here). The web UI's hook also reads the
 * router's presentation, to leave the Sidekick side panel out of "a phone"; an app has no router and no side panel of its
 * own, so it asks the width alone.
 */
export function useIsMobile(): boolean {
  const [narrow, setNarrow] = useState(() => window.innerWidth <= PHONE_MAX_WIDTH_PX);
  useEffect(() => {
    const query = window.matchMedia(`(max-width: ${PHONE_MAX_WIDTH_PX}px)`);
    const sync = () => setNarrow(query.matches);
    query.addEventListener("change", sync);
    sync();
    return () => query.removeEventListener("change", sync);
  }, []);
  return narrow;
}
