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
// Emit the LLM-readable catalogue directly into the forge skill directory so
// the normal skills-sync companion-file path delivers it to main. That lands
// it in ~/.openclaw/skills-main/forge/CATALOGUE.md (Fold-ignored, adjacent
// to the forge SKILL.md) without needing a workspace copy.
const catalogueMdPath = path.join(pluginRoot, "skills-agent", "main", "forge", "CATALOGUE.md");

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

await fs.writeFile(outputPath, JSON.stringify(summaries, null, 2), "utf8");

// ---------------------------------------------------------------------------
// 4. Emit CATALOGUE.md -- an LLM-readable catalogue of every bundled template.
//    Used by main when an operator describes what they need: read the file,
//    pick matching ids, emit forge.gallery.filter({ templateIds: [...] }).
//    Keeping this as markdown instead of a JSON search blob lets the model do
//    the reasoning (fuzzy intent -> matches) rather than substring matching
//    on the client.
// ---------------------------------------------------------------------------

const bundledFull = templates.filter((t) => t.source === "bundled");
const catalogueMd = buildCatalogueMarkdown(bundledFull);
await fs.writeFile(catalogueMdPath, catalogueMd, "utf8");

await fs.unlink(tmpFile).catch(() => {});

const sizeKb = (JSON.stringify(summaries).length / 1024).toFixed(1);
const mdKb = (catalogueMd.length / 1024).toFixed(1);
console.log(`Gallery index built: ${summaries.length} bundled templates`);
console.log(`  JSON (UI tile data)    -> ${path.relative(pluginRoot, outputPath)}  (${sizeKb} KB)`);
console.log(`  Markdown (LLM matching) -> ${path.relative(pluginRoot, catalogueMdPath)}  (${mdKb} KB)`);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildCatalogueMarkdown(templates) {
  // Group by category so main can cheaply skim one category when the operator's
  // intent is already narrowed (e.g. "a writer" -> read the Writing section).
  const byCategory = new Map();
  for (const t of templates) {
    const cat = t.category || "Other";
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat).push(t);
  }

  const lines = [];
  lines.push("# Agent Gallery Catalogue");
  lines.push("");
  lines.push(`> Auto-generated at build time from \`plugin/templates/packs/\`. Do not edit by hand -- regenerate with \`npm run build:index\`. ${templates.length} bundled templates.`);
  lines.push("");
  lines.push("This file is the source of truth for **matching operator intent to templates**. When an operator describes what they need in the Forge gallery (*\"I need someone to write blog posts\"*, *\"a sales rep for complex B2B\"*), read the relevant categories below, pick the template ids whose description / capabilities / skills fit best, and emit `forge.gallery.filter({ templateIds: [...] })`. The UI narrows the gallery to those tiles.");
  lines.push("");
  lines.push("Keep the set small (3-6 ids usually) and ordered by best fit. If nothing fits, say so and offer \"build from scratch\".");
  lines.push("");
  lines.push("---");
  lines.push("");

  const categoryOrder = [...byCategory.keys()].sort();
  for (const cat of categoryOrder) {
    lines.push(`## ${cat}`);
    lines.push("");
    const packs = byCategory.get(cat).sort((a, b) => a.id.localeCompare(b.id));
    for (const t of packs) {
      lines.push(renderTemplateSection(t));
      lines.push("");
    }
  }

  return lines.join("\n");
}

function renderTemplateSection(t) {
  const lines = [];
  const emoji = t.emoji ? `${t.emoji} ` : "";
  const name = t.name && t.name !== t.title ? `${t.name}, ` : "";
  lines.push(`### \`${t.id}\` -- ${emoji}${name}${t.title}`);
  lines.push("");
  lines.push(`**Domain:** ${t.domain}${t.sandbox ? "  |  **Customer-facing:** yes" : ""}${t.channel ? `  |  **Channel:** ${t.channel}` : ""}`);
  lines.push("");
  if (t.description) {
    lines.push(oneLine(t.description));
    lines.push("");
  }
  if (t.strengths && t.strengths.trim() !== t.description?.trim()) {
    lines.push(`**Strengths:** ${oneLine(t.strengths)}`);
    lines.push("");
  }
  if (t.capabilities && t.capabilities.length > 0) {
    lines.push("**Capabilities:**");
    for (const c of t.capabilities) lines.push(`- ${c.trim()}`);
    lines.push("");
  }
  if (t.antiPatterns && t.antiPatterns.length > 0) {
    lines.push(`**Will not:** ${t.antiPatterns.map((a) => a.trim()).join("; ")}`);
    lines.push("");
  }
  const force = t.skills?.forceLoaded ?? [];
  const hinted = t.skills?.hinted ?? [];
  if (force.length > 0 || hinted.length > 0) {
    lines.push("**Skills:**");
    if (force.length > 0) {
      const entries = force.map((slug) => renderSkillEntry(slug, t.skills?.meta?.[slug]));
      lines.push(`- Core: ${entries.join("; ")}`);
    }
    if (hinted.length > 0) {
      const entries = hinted.map((slug) => renderSkillEntry(slug, t.skills?.meta?.[slug]));
      lines.push(`- Available: ${entries.join("; ")}`);
    }
    lines.push("");
  }
  if (t.knowledge && t.knowledge.length > 0) {
    const names = t.knowledge.map((k) => k.path.replace(/^KNOWLEDGE\//i, "")).join(", ");
    lines.push(`**Bundled knowledge:** ${names}`);
    lines.push("");
  }
  return lines.join("\n").trim();
}

function renderSkillEntry(slug, meta) {
  if (!meta) return `\`${slug}\``;
  const name = meta.name ? ` (${meta.name}${meta.description ? `: ${oneLine(meta.description)}` : ""})` : "";
  return `\`${slug}\`${name}`;
}

function oneLine(s) {
  return s.replace(/\s+/g, " ").trim();
}
