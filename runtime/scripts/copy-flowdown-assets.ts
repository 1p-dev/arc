import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const FLOWDOWN_RUNTIME_ASSET_DIR = path.join("assets", "flowdown", "runtime");

/**
 * The Flowdown runtime CLI and JS SDK. They live in `assets/flowdown/runtime/`
 * and are copied into `dist/assets/flowdown/runtime/` by both build lines so
 * package layouts that ship `dist/` alone (as well as `/app/assets/flowdown`)
 * carry the complete runtime tree.
 */
export function getFlowdownAssetRoots(root = projectRoot): {
  source: string;
  destination: string;
} {
  return {
    source: path.join(root, FLOWDOWN_RUNTIME_ASSET_DIR),
    destination: path.join(root, "dist", FLOWDOWN_RUNTIME_ASSET_DIR),
  };
}

export async function copyFlowdownAssets(roots: { source: string; destination: string }): Promise<number> {
  const entries = await fs.readdir(roots.source, { withFileTypes: true, recursive: true });
  const files = entries.filter((entry) => entry.isFile());
  if (files.length === 0) {
    throw new Error(`No assets found in ${roots.source}`);
  }
  await fs.rm(roots.destination, { recursive: true, force: true });
  await fs.cp(roots.source, roots.destination, { recursive: true });
  return files.length;
}

async function main(): Promise<void> {
  const count = await copyFlowdownAssets(getFlowdownAssetRoots());
  console.log(`[copy-flowdown-assets] Copied ${count} flowdown runtime file(s).`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(String(error));
    process.exit(1);
  });
}
