import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePlayerOnePackageRootSync } from "../infra/player-one-root.js";

const ENGRAM_BASE_PROMPT_FILENAME = "base-prompt.md";
const ENGRAM_CLEANUP_PROMPT_FILENAME = "engram-clean.md";
const MODULE_PATH = path.normalize(fileURLToPath(import.meta.url));
const RUNNING_FROM_SOURCE = MODULE_PATH.includes(`${path.sep}src${path.sep}engram${path.sep}`);

let cachedPrompt: string | undefined;
let cachedCleanupPrompt: string | undefined;

export const ENGRAM_NEW_SPACE_CLEANUP_MARKER = "new engram space, not slept yet";

export function writeContractRequiresEngramCleanup(writeContract: string): boolean {
  const firstLine = writeContract.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0];
  return firstLine === ENGRAM_NEW_SPACE_CLEANUP_MARKER;
}

function promptPaths(filename: string): { source: string; dist: string } {
  const source = path.join("assets", "engram", filename);
  return { source, dist: path.join("dist", source) };
}

function readPromptAssetFromRoot(params: {
  packageRoot: string;
  filename: string;
  preferDist: boolean;
  emptyError: string;
  unavailableError: string;
}): string {
  const paths = promptPaths(params.filename);
  const relativePaths = params.preferDist ? [paths.dist, paths.source] : [paths.source, paths.dist];
  for (const relativePath of relativePaths) {
    try {
      const prompt = fs.readFileSync(path.join(params.packageRoot, relativePath), "utf8").trim();
      if (!prompt) {
        throw new Error(params.emptyError);
      }
      return prompt;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw error;
    }
  }
  throw new Error(params.unavailableError);
}

export function readEngramBasePrompt(): string {
  if (cachedPrompt !== undefined) {
    return cachedPrompt;
  }
  const packageRoot = resolvePlayerOnePackageRootSync({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
    cwd: process.cwd(),
  });
  if (!packageRoot) {
    throw new Error("engram_base_prompt_package_root_unavailable");
  }

  cachedPrompt = readEngramBasePromptFromRoot(packageRoot, { preferDist: !RUNNING_FROM_SOURCE });
  return cachedPrompt;
}

export function readEngramBasePromptFromRoot(packageRoot: string, options: { preferDist?: boolean } = {}): string {
  return readPromptAssetFromRoot({
    packageRoot,
    filename: ENGRAM_BASE_PROMPT_FILENAME,
    preferDist: options.preferDist === true,
    emptyError: "engram_base_prompt_empty",
    unavailableError: "engram_base_prompt_unavailable",
  });
}

export function readEngramCleanupPrompt(): string {
  if (cachedCleanupPrompt !== undefined) {
    return cachedCleanupPrompt;
  }
  const packageRoot = resolvePlayerOnePackageRootSync({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
    cwd: process.cwd(),
  });
  if (!packageRoot) {
    throw new Error("engram_cleanup_prompt_package_root_unavailable");
  }

  cachedCleanupPrompt = readEngramCleanupPromptFromRoot(packageRoot, {
    preferDist: !RUNNING_FROM_SOURCE,
  });
  return cachedCleanupPrompt;
}

export function readEngramCleanupPromptFromRoot(packageRoot: string, options: { preferDist?: boolean } = {}): string {
  return readPromptAssetFromRoot({
    packageRoot,
    filename: ENGRAM_CLEANUP_PROMPT_FILENAME,
    preferDist: options.preferDist === true,
    emptyError: "engram_cleanup_prompt_empty",
    unavailableError: "engram_cleanup_prompt_unavailable",
  });
}

export function resetEngramBasePromptCacheForTest(): void {
  cachedPrompt = undefined;
  cachedCleanupPrompt = undefined;
}
