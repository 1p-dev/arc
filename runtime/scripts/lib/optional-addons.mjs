/**
 * The optional bundled add-ons, for the generator scripts.
 *
 * Private builds carry `extensions/<id>/` for each id in `src/canon/optional-addons.json`; the public tree drops
 * the folders. A generated file that lists them is committed once, from a full tree, and a generator run on a tree
 * without the folders must not drop their entries: it keeps the committed ones. So the generated files, and their
 * `--check`, come out the same on a full tree and on a public one.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const IDS_PATH = new URL("../../src/canon/optional-addons.json", import.meta.url);
const METADATA_PATH = "src/plugins/bundled-plugin-metadata.generated.ts";

export const OPTIONAL_ADDON_DIRS = JSON.parse(fs.readFileSync(IDS_PATH, "utf8")).ids;

/** The entries of the committed bundled plugin metadata, or `[]` when the file is missing or unreadable. */
export function readCommittedBundledMetadata(repoRoot) {
  let source;
  try {
    source = fs.readFileSync(path.join(repoRoot, METADATA_PATH), "utf8");
  } catch {
    return [];
  }
  const match = /GENERATED_BUNDLED_PLUGIN_METADATA\s*=\s*([\s\S]*?)\s+as const;/u.exec(source);
  if (!match) {
    return [];
  }
  try {
    // The file is our own generated object literal; evaluate it with nothing in scope.
    const parsed = vm.runInNewContext(`(${match[1]})`, Object.create(null), { timeout: 5_000 });
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** The committed metadata entries of optional add-ons whose folder is not in this tree. */
export function absentOptionalMetadataEntries(repoRoot) {
  const extensionsRoot = path.join(repoRoot, "extensions");
  return readCommittedBundledMetadata(repoRoot).filter(
    (entry) => OPTIONAL_ADDON_DIRS.includes(entry.dirName) && !fs.existsSync(path.join(extensionsRoot, entry.dirName)),
  );
}
