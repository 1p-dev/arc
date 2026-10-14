#!/usr/bin/env tsx
/**
 * Copy workspace bootstrap templates from src to dist.
 *
 * The gateway loads these at runtime (ensureAgentWorkspace -> loadTemplate, and
 * the `runtime --dev` scaffolder). The bundler does not emit .md assets, so --
 * like copy-hook-metadata / copy-export-html-templates -- they are staged into
 * dist here and shipped via dist/ in both Docker images, the npm package
 * (package.json "files" includes dist/), and bare-metal `pnpm build` deploys.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const verbose = process.env.PLAYER_ONE_BUILD_VERBOSE === "1";

const srcDir = path.join(projectRoot, "src", "agents", "bootstrap-templates");
const distDir = path.join(projectRoot, "dist", "bootstrap-templates");

function copyBootstrapTemplates() {
  if (!fs.existsSync(srcDir)) {
    console.warn("[copy-bootstrap-templates] Source directory not found:", srcDir);
    return;
  }

  if (!fs.existsSync(distDir)) {
    fs.mkdirSync(distDir, { recursive: true });
  }

  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  let copiedCount = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) {
      continue;
    }
    fs.copyFileSync(path.join(srcDir, entry.name), path.join(distDir, entry.name));
    copiedCount += 1;
    if (verbose) {
      console.log(`[copy-bootstrap-templates] Copied ${entry.name}`);
    }
  }

  console.log(`[copy-bootstrap-templates] Copied ${copiedCount} bootstrap templates.`);
}

copyBootstrapTemplates();
