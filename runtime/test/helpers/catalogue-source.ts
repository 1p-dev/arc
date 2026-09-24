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
