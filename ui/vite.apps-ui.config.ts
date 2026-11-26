import path from "node:path";
import react from "@vitejs/plugin-react-swc";
import autoprefixer from "autoprefixer";
import tailwindcss from "tailwindcss";
import { defineConfig } from "vite";

/**
 * The components Arc's apps load, built as classic scripts with React inside, served into an app's page as
 * `__ui/<name>.js` and `__ui/<name>.css` (`runtime/src/apps/app-serve.ts`). From `ui/`: `npm run build:apps-ui`.
 * Today that is the org chart (`src/apps-ui/org-chart-entry.tsx`, the global `PlayerOneUI.orgChart`), and on the same
 * global the readers of a question to the operator (`PlayerOneUI.questionText`, `PlayerOneUI.questionChoices`).
 *
 * The output is committed beside the SDK (`runtime/assets/apps/`), as `sdk.js` is, so the runtime serves it with no
 * build of its own; `src/apps-ui/apps-ui-bundle.test.ts` fails when it is missing, over its size budget, or older than
 * the sources it was built from.
 */
export const APPS_UI_OUT_DIR = path.resolve(__dirname, "../runtime/assets/apps");

export default defineConfig({
  plugins: [react()],
  // Not the app's public folder: the output directory holds the bundle and nothing else.
  publicDir: false,
  resolve: {
    alias: [
      // The web UI's hook reads the router; an app has none.
      { find: "@/hooks/use-mobile", replacement: path.resolve(__dirname, "src/apps-ui/use-mobile.ts") },
      // The cards' link allow-list, which the question reader asks before it keeps a link (as in vite.config.ts).
      { find: "@canon", replacement: path.resolve(__dirname, "../runtime/src/canon") },
      { find: "@", replacement: path.resolve(__dirname, "src") },
    ],
  },
  css: { postcss: { plugins: [tailwindcss(path.resolve(__dirname, "tailwind.apps-ui.config.ts")), autoprefixer()] } },
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    outDir: APPS_UI_OUT_DIR,
    emptyOutDir: false,
    target: "es2020",
    minify: "esbuild",
    cssMinify: true,
    sourcemap: false,
    reportCompressedSize: true,
    lib: { entry: path.resolve(__dirname, "src/apps-ui/org-chart-entry.tsx"), name: "PlayerOneUIOrgChart", formats: ["iife"], fileName: () => "org-chart.js" },
    rollupOptions: { output: { assetFileNames: (asset) => (asset.name?.endsWith(".css") ? "org-chart.css" : "[name][extname]") } },
  },
});
