import fs from "node:fs";
import path from "node:path";
import {
  BUNDLED_CATALOGUE_MODULE_FILE,
  bundledCatalogueModulePath,
  CATALOGUE_PUBLIC_KEY_FILE,
  cataloguePublicKeySourcePath,
} from "../../src/catalog/catalogue-format.js";
import { catalogueSourceDir } from "../../src/catalog/catalogue-holder.js";

/**
 * A writable copy of the catalogue source layout under `root`, as lock.mjs,
 * check.mjs and the build's check step read it: `<root>/models/` (the JSONC
 * and the revision lock), with the public key and the generated module beside
 * it. Returns the copied `models/` directory.
 */
export function copyCatalogueSources(root: string): string {
  const models = path.join(root, "models");
  fs.mkdirSync(models, { recursive: true });
  for (const name of fs.readdirSync(catalogueSourceDir())) {
    fs.copyFileSync(path.join(catalogueSourceDir(), name), path.join(models, name));
  }
  fs.copyFileSync(cataloguePublicKeySourcePath(catalogueSourceDir()), path.join(root, CATALOGUE_PUBLIC_KEY_FILE));
  fs.copyFileSync(bundledCatalogueModulePath(catalogueSourceDir()), path.join(root, BUNDLED_CATALOGUE_MODULE_FILE));
  return models;
}

/**
 * Whether `id` extends another row's id on the same provider (`claude-sonnet-5-5`
 * beside `claude-sonnet-5`). A dated-snapshot lookup resolves such an id to the
 * other row by its prefix, so dropping it does not make the id unknown, and a
 * test that drops a row to watch it disappear must pick another one. This is
 * about ids that prefix-resolve, not about which provider to take:
 * `realCatalogue.chatProviders()` is the shared answer to "the first chat
 * provider".
 */
export function extendsAnotherRow(id: string, rows: ReadonlyArray<{ id: string }>): boolean {
  const own = id.toLowerCase();
  return rows.some((row) => row.id.toLowerCase() !== own && own.startsWith(`${row.id.toLowerCase()}-`));
}

/**
 * Every `<provider>/<modelId>` referenced by `inheritsFrom` across a catalogue's
 * provider files. Tests that drop an unreferenced row from a synthetic copy must
 * skip these targets so cross-provider inheritance stays valid.
 */
export function inheritedTargetsInFiles(files: ReadonlyMap<string, unknown>): Set<string> {
  const targets = new Set<string>();
  for (const raw of files.values()) {
    if (!raw || typeof raw !== "object") {
      continue;
    }
    const doc = raw as {
      models?: Array<{ inheritsFrom?: string }>;
      disabled?: Array<{ inheritsFrom?: string }>;
    };
    for (const row of [...(doc.models ?? []), ...(doc.disabled ?? [])]) {
      if (typeof row.inheritsFrom === "string") {
        targets.add(row.inheritsFrom);
      }
    }
  }
  return targets;
}
