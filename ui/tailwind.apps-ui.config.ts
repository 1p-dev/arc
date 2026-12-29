import type { Config } from "tailwindcss";
import base from "./tailwind.config";

/**
 * The org chart bundle's Tailwind (`vite.apps-ui.config.ts`): the web UI's theme and plugins, over only the files the
 * bundle imports, and no preflight, which would restyle the app's own page; `src/apps-ui/org-chart.css` scopes the part
 * of it the chart needs.
 */
export default {
  ...base,
  content: [
    "./src/apps-ui/org-chart-entry.tsx",
    "./src/apps-ui/question-readers.ts",
    "./src/apps-ui/use-mobile.ts",
    "./src/components/org-chart/**/*.{ts,tsx}",
    "./src/components/PanViewport.tsx",
    "./src/components/PanZoomControls.tsx",
    "./src/components/OverlayScrollbar.tsx",
    "./src/components/QuietScroller.tsx",
    "./src/components/name-popup.tsx",
    "./src/components/warning-text.ts",
    "./src/components/panels/panel-controls-slot.tsx",
    "./src/components/ui/{dialog,tooltip,modal-portal-layer,ScrollingWindow}.tsx",
  ],
  corePlugins: { preflight: false },
} satisfies Config;
