import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react-swc";
import path from "path";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    // Vitest's defaults (5 s a test, 10 s a hook) are too tight on the battery
    // runners, which run several lanes at once: the ui lane takes over 20
    // minutes there, and on 2026-10-19 two runs in a row failed on a different
    // test each (lazy-with-retry at 18 s, UiCardEntry at 5 to 6.5 s) that pass
    // in well under a second locally. A test that hangs still fails, at 30 s.
    // The runtime allows 120 s and platform-tests 60 s.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      // As in vite.config.ts: the flow editor imports the runtime's parser.
      "@flowdown": path.resolve(__dirname, "../runtime/src/flowdown/lib"),
      "@canon": path.resolve(__dirname, "../runtime/src/canon"),
    },
  },
});
