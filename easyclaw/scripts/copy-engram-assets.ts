import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function getEngramAssetPaths(root = projectRoot): { source: string; destination: string } {
  const relativePath = path.join("assets", "engram", "base-prompt.md");
  return {
    source: path.join(root, relativePath),
    destination: path.join(root, "dist", relativePath),
  };
}

export async function copyEngramAssets({
  source,
  destination,
}: {
  source: string;
  destination: string;
}): Promise<void> {
  const prompt = await fs.readFile(source, "utf8");
  if (!prompt.trim()) throw new Error("Engram base prompt is empty.");
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.copyFile(source, destination);
}

async function main(): Promise<void> {
  const paths = getEngramAssetPaths();
  await copyEngramAssets(paths);
  console.log("[copy-engram-assets] Copied the Engram base prompt.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(String(error));
    process.exit(1);
  });
}
