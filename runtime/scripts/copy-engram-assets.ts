import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export type EngramAssetPath = {
  source: string;
  destination: string;
};

export function getEngramAssetPaths(root = projectRoot): EngramAssetPath[] {
  return ["base-prompt.md", "engram-clean.md"].map((name) => {
    const relativePath = path.join("assets", "engram", name);
    return {
      source: path.join(root, relativePath),
      destination: path.join(root, "dist", relativePath),
    };
  });
}

export async function copyEngramAssets(paths: readonly EngramAssetPath[]): Promise<void> {
  for (const { source, destination } of paths) {
    const prompt = await fs.readFile(source, "utf8");
    if (!prompt.trim()) {
      throw new Error(`Engram asset is empty: ${path.basename(source)}`);
    }
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(source, destination);
  }
}

async function main(): Promise<void> {
  await copyEngramAssets(getEngramAssetPaths());
  console.log("[copy-engram-assets] Copied the Engram prompt assets.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(String(error));
    process.exit(1);
  });
}
