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
      // The shared Entry Point rule (#584) lives in the flowdown runtime as
      // plain .mjs, because the artifact runtime is run by node and cannot
      // import TypeScript. Mirrors the alias in vite.config.ts; a test run
      // without it resolves nothing and reports "no tests" rather than a
      // failure anyone can read.
      "@flowdown-runtime": path.resolve(__dirname, "../flowdown/runtime/js"),
    },
  },
});
