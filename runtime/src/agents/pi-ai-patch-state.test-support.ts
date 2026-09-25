import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Whether this tree's pi-ai carries one of the postinstall patches
 * (scripts/patch-pi-ai-oauth-urls.mjs), read off the sentinel the patch
 * appends. Lane worktrees share one node_modules that nobody re-installs
 * mid-round, so a new patch is absent there until the next install; CI installs
 * fresh and always has it. A behaviour test of a new patch skips on an
 * unpatched tree instead of failing, and pi-ai-patch-drift-gate.test.ts proves
 * the patch lands on a pristine copy.
 */
const runtimePackageRoot = fileURLToPath(new URL("../..", import.meta.url));

export const CODEX_SESSION_HEADER_PATCH = {
  file: "dist/api/openai-codex-responses.js",
  sentinel: "/* patched: codex session header follows the prompt cache key */",
} as const;

export function piAiPatchApplied(patch: { file: string; sentinel: string }): boolean {
  const target = path.join(runtimePackageRoot, "node_modules", "@earendil-works", "pi-ai", patch.file);
  return fs.existsSync(target) && fs.readFileSync(target, "utf8").includes(patch.sentinel);
}
