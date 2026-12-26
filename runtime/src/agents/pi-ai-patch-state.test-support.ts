import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PI_PATCH_MANIFEST } from "../../scripts/apply-pi-coding-agent-patch.mjs";
// @ts-expect-error -- plain .mjs script, no declarations; the shape is stated below.
import { readPostinstallSentinelPatches } from "../../scripts/check-pi-patch-pins.mjs";

/**
 * The pi-ai postinstall patches, read from the writer that applies them
 * (scripts/patch-pi-ai-oauth-urls.mjs) through the reader check:pi-patch-pins
 * uses, so no test restates a sentinel, a target or the writer's path (#14).
 */
const runtimePackageRoot = fileURLToPath(new URL("../..", import.meta.url));

export type PiAiPostinstallPatch = { label: string; group?: string; file: string; sentinel: string };
export type PiAiPostinstallPatches = { writer: string; installRoots: string[]; patches: PiAiPostinstallPatch[] };

function readDeclaredPatches(): PiAiPostinstallPatches {
  const piAi = PI_PATCH_MANIFEST.find((entry: { id: string }) => entry.id === "pi-ai");
  const writer: unknown = piAi?.downstreamWriters?.[0];
  if (typeof writer !== "string") {
    throw new Error("PI_PATCH_MANIFEST names no pi-ai postinstall writer");
  }
  const declared: Omit<PiAiPostinstallPatches, "writer"> = readPostinstallSentinelPatches(
    fs.readFileSync(path.join(runtimePackageRoot, writer), "utf8"),
    writer,
  );
  return { writer, ...declared };
}

export const PI_AI_POSTINSTALL_PATCHES = readDeclaredPatches();

/** One declared patch by its label; throws when the writer no longer declares it. */
export function piAiPostinstallPatch(label: string): PiAiPostinstallPatch {
  const patch = PI_AI_POSTINSTALL_PATCHES.patches.find((candidate) => candidate.label === label);
  if (!patch) {
    throw new Error(`${PI_AI_POSTINSTALL_PATCHES.writer} declares no patch labelled "${label}"`);
  }
  return patch;
}

export const CODEX_SESSION_HEADER_PATCH = piAiPostinstallPatch("codex session header follows the prompt cache key");
export const NULLABLE_ARGUMENTS_PATCH = piAiPostinstallPatch("tool arguments that may be null");

/**
 * Whether this tree's pi-ai carries a postinstall patch, read off the sentinel
 * the patch appends. Lane worktrees share one node_modules that nobody
 * re-installs mid-round, so a new patch is absent there until the next install;
 * CI installs fresh and always has it. A behaviour test of a new patch skips on
 * an unpatched tree instead of failing, and pi-ai-patch-drift-gate.test.ts
 * proves the patch lands on a pristine copy.
 */
export function piAiPatchApplied(patch: { file: string; sentinel: string }): boolean {
  const [primaryRoot] = PI_AI_POSTINSTALL_PATCHES.installRoots;
  const target = path.join(runtimePackageRoot, primaryRoot, patch.file);
  return fs.existsSync(target) && fs.readFileSync(target, "utf8").includes(patch.sentinel);
}
