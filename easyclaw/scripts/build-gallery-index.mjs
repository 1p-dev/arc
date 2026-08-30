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
 *   node easyclaw/scripts/build-gallery-index.mjs   (or `pnpm build:asset-indexes`)
 *
 * A gateway build step (chunk 23): run it when the bundled packs change and
 * commit the regenerated index. Neither build line runs it in the image.
 */

import * as esbuild from "esbuild";
import * as fs from "fs/promises";
import * as path from "path";
import { fileURLToPath } from "url";
import { tmpdir } from "os";
import { createRequire } from "module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// A GATEWAY build step since plugin-migration chunk 23 (verify-61 item 2): the
// registry and the truncation helper it bundles are the gateway's own sources,
// package-internal from here. The one remaining cross-package reach is the
// CONTENT -- `plugin/templates/` stays with the plugin until ruling R4 moves
// it to `easyclaw/assets/` at the end of the migration, and this script
// follows the committed index wherever the packs live. The plugin's builds no
// longer run this: the output is committed, so the image never needs it.
const easyclawRoot = path.resolve(__dirname, "..");
const pluginRoot = path.resolve(easyclawRoot, "..", "plugin");
const registrySrc = path.join(easyclawRoot, "src", "agents", "template-registry.ts");
// Output override, for the test that proves the build cannot pick up a
// developer's own templates. Nothing in the product sets it.
const outputPath =
  process.env.AGENCY_GALLERY_INDEX_OUT ||
  path.join(pluginRoot, "templates", "packs", "_gallery-index.json");

// ---------------------------------------------------------------------------
// 1. Bundle template-registry.ts into a temporary ESM module so we can run
//    it directly from node (avoids pulling a ts-node / tsx dependency).
// ---------------------------------------------------------------------------

const tmpFile = path.join(tmpdir(), `agency-gallery-index-${process.pid}-${Date.now()}.cjs`);

// The registry resolves the USER templates dir through the gateway's path
// canon. This script runs at BUILD time, so the canon is replaced by a stub
// whose config home is a directory that does not exist: the loader treats a
// missing user-templates dir as "no user templates", which is the truth at
// build time.
//
// Do NOT drop this stub because the module imports the canon directly now and
// would resolve for real. A user template BEATS a bundled one of the same id,
// so a builder's local override would win the merge, arrive tagged `user`, be
// dropped by the `source === "bundled"` filter below, and take the bundled
// template it shadowed out of the shipped gallery with it. Nothing would fail.
// `tests/unit/gallery-index-build.test.ts` builds the index in a temporary home
// holding exactly that override and fails when this stub is not wired in.
//
// The filter matches the canon module by PATH, not the plugin-sdk subpath it
// used to be imported through. Any other plugin-sdk import that reaches this
// bundle still fails the build here, before the image does.
const buildTimeConfigHome = path.join(tmpdir(), `agency-gallery-index-${process.pid}-no-config-home`);
const stubEasyPathsPlugin = {
  name: "stub-easy-paths-at-build-time",
  setup(build) {
    build.onResolve(
      { filter: /(?:^(?:easy|openclaw)\/plugin-sdk\/easy-paths$|[\\/]canon[\\/]paths\.js$)/ },
      (args) => ({ path: args.path, namespace: "easy-paths-build-stub" }),
    );
    build.onLoad({ filter: /.*/, namespace: "easy-paths-build-stub" }, () => ({
      contents: `
        const path = require("node:path");
        const home = ${JSON.stringify(buildTimeConfigHome)};
        const configHomePath = (...segments) => path.join(home, ...segments);
        module.exports = {
          getConfigHome: () => home,
          configHomePath,
          // The canon's own spellings, which the registry imports directly now.
          resolveEasyConfigHome: () => home,
          easyConfigHomePath: configHomePath,
        };
      `,
      loader: "js",
      resolveDir: pluginRoot,
    }));
  },
};

// The truncation helper is the gateway's since chunk 07 stage two, reached
// through `easy/plugin-sdk/easy-infra`. Unlike the path canon above it CANNOT
// be stubbed: `buildTemplateSearchText` runs it over knowledge-file content, so
// the bytes of the index this script writes depend on the real implementation.
// Resolve the seam at the gateway's own module instead; esbuild bundles the one
// leaf it needs and tree-shakes the rest of the seam.
const easyInfraSrc = path.join(easyclawRoot, "src", "plugin-sdk", "easy-infra.ts");
const realEasyInfraPlugin = {
  name: "real-easy-infra-at-build-time",
  setup(build) {
    build.onResolve({ filter: /^(?:easy|openclaw)\/plugin-sdk\/easy-infra$/ }, () => ({
      path: easyInfraSrc,
    }));
  },
};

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
  plugins: [stubEasyPathsPlugin, realEasyInfraPlugin],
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
// `??=`, not `=`: the test that proves this build cannot pick up a
// developer's own templates points it at a fixture instead.
// `??=`, not `=`: the test that proves this build cannot pick up a developer's
// own templates points it at a fixture instead. This is also what keeps the
// registry off the canon resolver here -- the index being built is THIS
// plugin's, not whichever one this machine has installed.
process.env.AGENCY_BUNDLED_TEMPLATES_DIR ??= path.join(pluginRoot, "templates");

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
