#!/usr/bin/env node
/**
 * Pre-build the agent gallery index at `plugin/templates/gallery-index.json`.
 *
 * The gallery is read-only at runtime (bundled packs don't change between
 * plugin releases), so scanning every pack directory -- reading template.yaml,
 * ROLE.md, every skill's SKILL.md, avatar.webp, KNOWLEDGE/** -- on every
 * `agent.templates.list` call is pure waste. With 74 packs that's thousands
 * of fs reads per open.
 *
 * This script runs at build time: it executes the real `loadTemplates()` once,
 * converts to summaries (including the `searchText` blob used by the gallery
 * filter), and writes the result as a single JSON file. The runtime then
 * reads that file in one go instead of walking the filesystem.
 *
 * User templates at ~/.openclaw/agent-templates are still scanned live --
 * this index only covers bundled templates.
 *
 * Usage:
 *   node plugin/scripts/build-gallery-index.mjs
 *
 * Called automatically as a prebuild step by `npm run build`.
 */

import * as esbuild from "esbuild";
import * as fs from "fs/promises";
import * as path from "path";
import { fileURLToPath } from "url";
import { tmpdir } from "os";
import { createRequire } from "module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");
const registrySrc = path.join(pluginRoot, "src", "template-registry.ts");
const outputPath = path.join(pluginRoot, "templates", "packs", "_gallery-index.json");

// ---------------------------------------------------------------------------
// 1. Bundle template-registry.ts into a temporary ESM module so we can run
//    it directly from node (avoids pulling a ts-node / tsx dependency).
// ---------------------------------------------------------------------------

const tmpFile = path.join(tmpdir(), `agency-gallery-index-${process.pid}-${Date.now()}.cjs`);

await esbuild.build({
  entryPoints: [registrySrc],
  bundle: true,
  platform: "node",
  // CJS output dodges esbuild's esm-cjs interop wrapper that breaks when a
  // dependency (e.g. the `yaml` package) does `require("process")` at import
  // time. CJS lets us load via createRequire cleanly.
  format: "cjs",
  target: "es2022",
  outfile: tmpFile,
  external: [
    "crypto", "fs", "fs/promises", "path", "os", "zlib", "http", "https",
    "child_process", "node:crypto", "node:fs", "node:fs/promises", "node:os",
    "node:path", "node:url", "process", "node:process",
  ],
  logLevel: "warning",
});

// ---------------------------------------------------------------------------
// 2. Import it and run the real loader.
// ---------------------------------------------------------------------------

const require = createRequire(import.meta.url);
const registry = require(tmpFile);

// Tell the CJS-loaded registry where bundled templates live. At plugin
// runtime this is derived from import.meta.url, which is undefined under
// CJS -- so we inject it explicitly here.
process.env.AGENCY_BUNDLED_TEMPLATES_DIR = path.join(pluginRoot, "templates");

const templates = await registry.loadTemplates();
const summaries = templates
  .filter((t) => t.source === "bundled")
  .map(registry.templateToSummary);

// ---------------------------------------------------------------------------
// 3. Write the index + clean up.
// ---------------------------------------------------------------------------

// Write atomically (temp + rename) so a gateway reading the index concurrently
// (e.g. a dev instance running a search during this rebuild) can never observe
// a half-written file -- listTemplatesLite would otherwise catch the torn read.
const outputTmp = `${outputPath}.tmp`;
await fs.writeFile(outputTmp, JSON.stringify(summaries, null, 2), "utf8");
await fs.rename(outputTmp, outputPath);

await fs.unlink(tmpFile).catch(() => {});

const sizeKb = (JSON.stringify(summaries).length / 1024).toFixed(1);
console.log(`Gallery index built: ${summaries.length} bundled templates`);
console.log(`  JSON (UI tiles + template search) -> ${path.relative(pluginRoot, outputPath)}  (${sizeKb} KB)`);
