import fs from "node:fs";
import path from "node:path";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";

const ENGRAM_BASE_PROMPT_RELATIVE_PATH = path.join("assets", "engram", "base-prompt.md");

let cachedPrompt: string | undefined;

export function readEngramBasePrompt(): string {
  if (cachedPrompt !== undefined) return cachedPrompt;
  const packageRoot = resolveOpenClawPackageRootSync({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
    cwd: process.cwd(),
  });
  if (!packageRoot) throw new Error("engram_base_prompt_package_root_unavailable");

  const prompt = fs.readFileSync(path.join(packageRoot, ENGRAM_BASE_PROMPT_RELATIVE_PATH), "utf8").trim();
  if (!prompt) throw new Error("engram_base_prompt_empty");
  cachedPrompt = prompt;
  return prompt;
}

export function resetEngramBasePromptCacheForTest(): void {
  cachedPrompt = undefined;
}
