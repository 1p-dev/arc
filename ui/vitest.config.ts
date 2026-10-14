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
