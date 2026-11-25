import { useIsNarrowViewport } from "@/hooks/use-viewport";

/**
 * `@/hooks/use-mobile` for the app bundle (`vite.apps-ui.config.ts` aliases it here). The web UI's hook is the narrow
 * viewport, less the Sidekick side panel, which it reads from the router's presentation; an app has no router and no
 * side panel of its own, so it asks the width alone, and the one place that width is decided is the web UI's own
 * `useIsNarrowViewport` (`hooks/use-viewport.ts`, which imports React and nothing else, so the bundle takes it as it is).
 */
export const useIsMobile = useIsNarrowViewport;
