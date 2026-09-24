// The model catalogue's revision lock and bundled module:
//
//   node scripts/models-catalogue/lock.mjs src/catalog/models           checks both
//   node scripts/models-catalogue/lock.mjs src/catalog/models --write   rewrites both
//
// The lock (revision-lock.jsonc, beside index.jsonc) records the revision and
// a SHA-256 of everything else the catalogue publishes. `--write` refuses to
// record changed content under an unchanged revision: raise `revision` in
// index.jsonc first. The rules are src/catalog/catalogue-format.ts's
// checkRevisionLock, the same ones the gate and the test hold.
//
// The bundled module (bundled-catalogue.generated.ts, beside the models
// directory) is the catalogue the runtime ships, as published bytes. `--write`
// regenerates it with the lock, so one command after an edit does both.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  bundledCatalogueModulePath,
  catalogueContentSha256,
  checkBundledCatalogueModule,
  checkRevisionLock,
  generateBundledCatalogueModule,
  parseJsonc,
  readIndexSource,
  readRevisionLock,
  REVISION_LOCK_FILE,
  revisionLockText,
} from "../../src/catalog/catalogue-format.ts";

const [sourceDir, flag] = process.argv.slice(2);
if (!sourceDir || (flag !== undefined && flag !== "--write")) {
  console.error("usage: lock.mjs <catalogue source dir> [--write]");
  process.exit(2);
}

const index = readIndexSource(parseJsonc(readFileSync(join(sourceDir, "index.jsonc"), "utf8")));
if (!index.ok) {
  console.error(index.errors.join("\n"));
  process.exit(1);
}
const files = new Map(
  index.value.providers.map((provider) => [
    provider,
    parseJsonc(readFileSync(join(sourceDir, `${provider}.jsonc`), "utf8")),
  ]),
);
const contentSha256 = catalogueContentSha256(index.value, files);
const lockPath = join(sourceDir, REVISION_LOCK_FILE);
const lock = existsSync(lockPath) ? readRevisionLock(parseJsonc(readFileSync(lockPath, "utf8"))) : undefined;
if (lock && !lock.ok) {
  console.error(lock.errors.join("\n"));
  process.exit(1);
}
const problems = lock ? checkRevisionLock(lock.value, index.value.revision, contentSha256) : [`${lockPath} is missing`];
const revision = String(index.value.revision);

if (flag === "--write") {
  // Only the stale-lock case is written; changed content under the same
  // revision (or a revision that went down) is refused.
  if (lock && problems.length > 0 && index.value.revision <= lock.value.revision) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  const generated = generateBundledCatalogueModule(sourceDir);
  if (!generated.ok) {
    console.error(generated.errors.join("\n"));
    process.exit(1);
  }
  writeFileSync(lockPath, revisionLockText({ revision: index.value.revision, contentSha256 }));
  console.log(`${lockPath}: revision ${revision}, content ${contentSha256}`);
  const modulePath = bundledCatalogueModulePath(sourceDir);
  writeFileSync(modulePath, generated.value);
  console.log(`${modulePath}: regenerated`);
  process.exit(0);
}
problems.push(...checkBundledCatalogueModule(sourceDir));
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`${lockPath}: revision ${revision} matches its content, and the bundled module is up to date`);
