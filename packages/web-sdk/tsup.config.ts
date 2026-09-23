import { defineConfig } from "tsup";

// ESM and declarations. `@a2a-js/sdk` stays a dependency rather than being
// inlined, so an app's bundler sees one copy and tree-shakes it with the rest.
export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: true,
  target: "es2022",
  platform: "neutral",
  sourcemap: true,
  clean: true,
  treeshake: true,
});
