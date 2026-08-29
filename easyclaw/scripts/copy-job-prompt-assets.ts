import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export type JobPromptAssetPath = {
  source: string;
  destination: string;
};

/**
 * The coordinator prompt templates. They live in `assets/jobs/` so the wording
 * is hand-editable, and they are copied into `dist/` because the image ships
 * `dist/` and nothing else -- the same reason the engram and compaction assets
 * are copied.
 */
export function getJobPromptAssetPaths(root = projectRoot): JobPromptAssetPath[] {
  return ["coordinator-system.md", "coordinator-resume.md"].map((name) => {
    const relativePath = path.join("assets", "jobs", name);
    return {
      source: path.join(root, relativePath),
      destination: path.join(root, "dist", relativePath),
    };
  });
}

export async function copyJobPromptAssets(paths: readonly JobPromptAssetPath[]): Promise<void> {
  for (const { source, destination } of paths) {
    const prompt = await fs.readFile(source, "utf8");
    if (!prompt.trim()) {
      throw new Error(`Job prompt asset is empty: ${path.basename(source)}`);
    }
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(source, destination);
  }
}

async function main(): Promise<void> {
  await copyJobPromptAssets(getJobPromptAssetPaths());
  console.log("[copy-job-prompt-assets] Copied the coordinator prompt assets.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(String(error));
    process.exit(1);
  });
}
