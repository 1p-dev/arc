#!/usr/bin/env node
// The Sidekick extension ids have one owner, runtime/src/infra/sidekick-extension-ids.ts.
// The web UI cannot import it: `ui` is its own package with its own bundle and
// its own Docker build context, and a runtime import broke a tag build once
// (v0.3.169, TS2307 on a file that resolved fine in a checkout). So the UI keeps
// a copy, and this writes it from the owner.
//
//   node scripts/sync-sidekick-extension-ids.mjs          rewrite the copy
//   node scripts/sync-sidekick-extension-ids.mjs --check  fail if it has drifted
//
// The parity test in ui/src/test/sidekick-extension-origins-parity.test.ts fails
// too, so a forgotten sync cannot reach a release; this is how you fix it.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = path.join(ROOT, "runtime/src/infra/sidekick-extension-ids.ts");
const COPY = path.join(ROOT, "ui/src/lib/sidekick-frame.ts");
const check = process.argv.includes("--check");

const owner = readFileSync(OWNER, "utf8");
const declared = /export const SIDEKICK_EXTENSION_IDS[^=]*=\s*\[([^\]]*)\]/u.exec(owner);
if (!declared) {
  console.error(`sync-sidekick-extension-ids: ${path.relative(ROOT, OWNER)} no longer declares SIDEKICK_EXTENSION_IDS as an array literal`);
  process.exit(1);
}
const ids = [...declared[1].matchAll(/"([^"]*)"|'([^']*)'/gu)].map((m) => m[1] ?? m[2]).filter(Boolean);
if (ids.length === 0) {
  console.error("sync-sidekick-extension-ids: the owner lists no ids, which would leave the panel trusting nobody");
  process.exit(1);
}

const wanted = `export const SIDEKICK_EXTENSION_ORIGINS: readonly string[] = [${ids
  .map((id) => `"chrome-extension://${id}"`)
  .join(", ")}];`;
const copy = readFileSync(COPY, "utf8");
const current = /export const SIDEKICK_EXTENSION_ORIGINS[^=]*=\s*\[[^\]]*\];/u.exec(copy);
if (!current) {
  console.error(`sync-sidekick-extension-ids: ${path.relative(ROOT, COPY)} no longer declares SIDEKICK_EXTENSION_ORIGINS as an array literal`);
  process.exit(1);
}

if (current[0] === wanted) {
  console.log(`ok     ${ids.length} extension id(s), the copy is in step`);
  process.exit(0);
}
if (check) {
  console.error(`DRIFT  ${path.relative(ROOT, COPY)} does not match the owner. Run: node scripts/sync-sidekick-extension-ids.mjs`);
  process.exit(1);
}
writeFileSync(COPY, copy.replace(current[0], wanted));
console.log(`wrote  ${path.relative(ROOT, COPY)} from ${ids.length} id(s) in the owner`);
