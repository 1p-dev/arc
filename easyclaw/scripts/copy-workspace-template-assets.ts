import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ASSET_DIR = path.join("assets", "workspace-templates");

/**
 * The agent workspace templates. They live in `assets/workspace-templates/` so
 * the wording is hand-editable, and they are copied into `dist/` because the
 * image ships `dist/` and nothing else -- the same reason the engram,
 * compaction and job prompt assets are copied.
 *
 * Unlike those three this is a whole TREE, not a fixed file list: the role
 * bodies under `roles/` are added and removed as roles change, and a hard-coded
 * list here would ship a stale set silently. The copy walks what is there and
 * refuses an empty tree.
 */
export function getWorkspaceTemplateAssetRoots(root = projectRoot): {
  source: string;
  destination: string;
} {
  return {
    source: path.join(root, ASSET_DIR),
    destination: path.join(root, "dist", ASSET_DIR),
  };
}

export async function copyWorkspaceTemplateAssets(roots: {
  source: string;
  destination: string;
}): Promise<number> {
  const entries = await fs.readdir(roots.source, { withFileTypes: true, recursive: true });
  const files = entries.filter((entry) => entry.isFile());
  if (files.length === 0) {
    throw new Error(`No workspace template assets found in ${roots.source}`);
  }
  await fs.rm(roots.destination, { recursive: true, force: true });
  await fs.cp(roots.source, roots.destination, { recursive: true });
  return files.length;
}

async function main(): Promise<void> {
  const copied = await copyWorkspaceTemplateAssets(getWorkspaceTemplateAssetRoots());
  console.log(`[copy-workspace-template-assets] Copied ${copied} workspace template file(s).`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(String(error));
    process.exit(1);
  });
}
