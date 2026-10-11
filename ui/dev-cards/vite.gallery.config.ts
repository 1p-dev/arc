/**
 * A production build of one dev-cards gallery page: React's production build, minified, as the app ships it, so a
 * motion measured on the page costs what it costs in the app and not what it costs under vite's development server
 * (React's development build drew the fan's twenty faces about four times slower, planning/ui-cards/lanes/fan-motion.md).
 * The app's own config with one page as the only input; nothing here ships.
 *
 *   cd ui && GALLERY=gallery-fan-motion GALLERY_OUT=../.local/cards-shots/fan-motion/build npx vite build --config dev-cards/vite.gallery.config.ts
 *   cp dev-cards/recipe-cases.json ../.local/cards-shots/fan-motion/build/dev-cards/
 *   GALLERY_OUT=../.local/cards-shots/fan-motion/build npx vite preview --config dev-cards/vite.gallery.config.ts --port 3418 --strictPort --host 127.0.0.1
 */
import path from "node:path";
import { defineConfig, mergeConfig } from "vite";

import app from "../vite.config";

export default defineConfig((env) => {
  const page = process.env.GALLERY ?? "gallery-fan-motion";
  const outDir = path.resolve(process.env.GALLERY_OUT ?? `../.local/cards-shots/${page}-build`);
  return mergeConfig(app(env), {
    build: { outDir, emptyOutDir: true, rollupOptions: { input: path.resolve(__dirname, `${page}.html`) } },
  });
});
