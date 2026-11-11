// Ship the compactor's instruction text into dist/.
//
// The runtime image copies only /app/dist, so an asset that is not copied here
// simply does not exist in production -- while working perfectly from a source
// checkout, which is how the runtime is built on the bare-metal dev hosts.
// Mirrors copy-engram-assets.ts, which solves the same problem for engram.

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const COMPACTION_ASSET_NAMES = [
  "checkpoint-instructions.md",
  "variant-initial.md",
  "variant-update.md",
  "variant-split-turn.md",
  "summary-focus.md",
  "cache-call-instruction.md",
];

export type CompactionAssetPath = {
  source: string;
  destination: string;
};

export function getCompactionAssetPaths(root = projectRoot): CompactionAssetPath[] {
  return COMPACTION_ASSET_NAMES.map((name) => {
    const relativePath = path.join("assets", "compaction", name);
    return {
      source: path.join(root, relativePath),
      destination: path.join(root, "dist", relativePath),
    };
  });
}

export async function copyCompactionAssets(paths: readonly CompactionAssetPath[]): Promise<void> {
  for (const { source, destination } of paths) {
    const prompt = await fs.readFile(source, "utf8");
    if (!prompt.trim()) {
      throw new Error(`Compaction asset is empty: ${path.basename(source)}`);
    }
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(source, destination);
  }
}

async function main(): Promise<void> {
  await copyCompactionAssets(getCompactionAssetPaths());
  console.log("[copy-compaction-assets] Copied the compaction prompt assets.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(String(error));
    process.exit(1);
  });
}
