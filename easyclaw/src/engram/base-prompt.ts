import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";

const ENGRAM_BASE_PROMPT_SOURCE_PATH = path.join("assets", "engram", "base-prompt.md");
const ENGRAM_BASE_PROMPT_DIST_PATH = path.join("dist", ENGRAM_BASE_PROMPT_SOURCE_PATH);
const MODULE_PATH = path.normalize(fileURLToPath(import.meta.url));
const RUNNING_FROM_SOURCE = MODULE_PATH.includes(`${path.sep}src${path.sep}engram${path.sep}`);

let cachedPrompt: string | undefined;

export function readEngramBasePrompt(): string {
  if (cachedPrompt !== undefined) return cachedPrompt;
  const packageRoot = resolveOpenClawPackageRootSync({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
    cwd: process.cwd(),
  });
  if (!packageRoot) throw new Error("engram_base_prompt_package_root_unavailable");

  cachedPrompt = readEngramBasePromptFromRoot(packageRoot, { preferDist: !RUNNING_FROM_SOURCE });
  return cachedPrompt;
}

export function readEngramBasePromptFromRoot(
  packageRoot: string,
  options: { preferDist?: boolean } = {},
): string {
  const relativePaths = options.preferDist
    ? [ENGRAM_BASE_PROMPT_DIST_PATH, ENGRAM_BASE_PROMPT_SOURCE_PATH]
    : [ENGRAM_BASE_PROMPT_SOURCE_PATH, ENGRAM_BASE_PROMPT_DIST_PATH];
  for (const relativePath of relativePaths) {
    try {
      const prompt = fs.readFileSync(path.join(packageRoot, relativePath), "utf8").trim();
      if (!prompt) throw new Error("engram_base_prompt_empty");
      return prompt;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  throw new Error("engram_base_prompt_unavailable");
}

export function resetEngramBasePromptCacheForTest(): void {
  cachedPrompt = undefined;
}
