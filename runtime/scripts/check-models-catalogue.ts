// Validate the model catalogue as part of the build. It copies nothing.
//
// The runtime ships its catalogue compiled in: src/catalog/bundled-catalogue.generated.ts
// holds the published bytes of src/catalog/models/*.jsonc, and
// `node scripts/models-catalogue/lock.mjs src/catalog/models --write` generates
// it. This step fails the build, loudly, when the JSONC does not validate or
// when the generated module is not what the JSONC generates, so a JSONC edit
// committed without regenerating can never ship a stale bundled catalogue.

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkBundledCatalogueModule } from "../src/catalog/catalogue-format.js";
import { loadCatalogueSources } from "../src/catalog/catalogue-holder.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Every problem with a runtime root's catalogue: the JSONC's own, then the generated module's. Empty when both are sound. */
export function checkModelsCatalogue(root = projectRoot): string[] {
  const sourceDir = path.join(root, "src", "catalog", "models");
  try {
    loadCatalogueSources(sourceDir);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  return checkBundledCatalogueModule(sourceDir);
}

function main(): void {
  const problems = checkModelsCatalogue();
  if (problems.length > 0) {
    for (const problem of problems) {
      console.error(`[check-models-catalogue] ${problem}`);
    }
    console.error("[check-models-catalogue] the model catalogue is not fit to ship; the build stops here.");
    process.exit(1);
  }
  console.log("[check-models-catalogue] The model catalogue validates, and the bundled module is up to date.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main();
}
