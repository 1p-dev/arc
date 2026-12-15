/**
 * Where a directory of BUNDLED CONTENT lives.
 *
 * The runtime ships content -- skills, skill-data, agent templates, flow
 * backbones, release notes -- and content is not under the state dir or the
 * config home the way the rest of `paths.ts` is. Since ruling R4 (chunk 23,
 * the end of the plugin migration) it ships as runtime assets, and the three
 * layouts this fact used to arbitrate between collapse into ONE shape:
 *
 * - **a source checkout**: the repo's own `runtime/assets/<dir>`;
 * - **the image**: `/app/assets/<dir>` (the Dockerfile copies the assets tree
 *   from the build stage next to `dist/`);
 * - **a bare-metal install**: `<package root>/assets/<dir>` (the deploy's
 *   runtime stage copies `assets` beside `dist`).
 *
 * All three are `<runtime package root>/assets/<dir>`. The old answers -- the
 * repo's `plugin/<dir>`, the image's `/app/team-orchestration/<dir>`, the
 * config home's `extensions/team-orchestration/<dir>` -- are DEAD, and no
 * rung points at them: a deploy that has not converged keeps husks there,
 * and a reader that still found them would be reading stale content silently.
 *
 * WHY THIS IS NOT ADJACENCY. Plugin code used to find its own content with
 * `import.meta.url` plus `..`, which works only while the caller lives inside
 * the plugin bundle. Compiled into the runtime the same trick resolves a
 * directory no tenant has, and the miss is SILENT -- an absent content
 * directory is legitimately "nothing here" to every caller that reads one.
 * One package-root-anchored fact survives every module move.
 *
 * This is the general fact (chunk 08's `bundled-templates.ts`, generalised in
 * chunk 20, collapsed to one rung in R4). `bundled-templates.ts` is the
 * templates-shaped face of it; `shipped-updates-dir.ts` the release-notes
 * face. `workspace-template-assets.ts` is the sibling for assets that are
 * ALSO copied into `dist/` -- the content here is not, so there is no dist
 * rung.
 */

import fs from "node:fs";
import path from "node:path";
import { resolvePlayerOnePackageRootSync } from "../infra/player-one-root.js";

type Env = NodeJS.ProcessEnv;

/** The directory the runtime ships bundled content under, in the package. */
export const BUNDLED_CONTENT_ROOT_DIRNAME = "assets";

/**
 * The candidate directories for a given runtime package root, in preference
 * order. One rung since R4: every layout answers `<package root>/assets/<dir>`.
 * Still a LIST, because the callers and the layout pins treat this fact as a
 * ladder, and a future layout (a dist copy, an env override) would join here.
 *
 * Pure: no filesystem reads. Exported so the layout can be pinned without a
 * real install.
 */
export function playerOneBundledContentDirCandidates(
  packageRoot: string | null,
  dirname: string,
  _env: Env = process.env,
): string[] {
  if (!packageRoot) {
    return [];
  }
  return [path.resolve(path.join(packageRoot, BUNDLED_CONTENT_ROOT_DIRNAME, dirname))];
}

/**
 * The bundled content directory for this installation.
 *
 * Returns the first candidate that exists. When none does, it returns the
 * package-root path anyway -- the place an install that has this content would
 * put it -- so the caller's "no such directory" stays the same shape it has
 * always been rather than becoming an exception at a new layer.
 */
export function resolvePlayerOneBundledContentDir(dirname: string, env: Env = process.env): string {
  const packageRoot =
    resolvePlayerOnePackageRootSync({ moduleUrl: import.meta.url }) ??
    resolvePlayerOnePackageRootSync({ cwd: process.cwd() });
  const candidates = playerOneBundledContentDirCandidates(packageRoot, dirname, env);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  if (candidates.length > 0) {
    return candidates[candidates.length - 1];
  }
  // No package root at all: answer the shape the caller expects relative to
  // the working directory, which is what a bare `node` in a scratch dir gets.
  return path.resolve(path.join(process.cwd(), BUNDLED_CONTENT_ROOT_DIRNAME, dirname));
}

/** The directory name the runtime ships its skill content under. */
export const BUNDLED_SKILLS_DIRNAME = "skills";

/**
 * The bundled `skills/` directory for this installation.
 *
 * Read by the boot-time skill watcher, which emits `skills.updated` when a
 * shipped `SKILL.md` changes. Adjacency answered this while the watcher lived
 * inside the plugin bundle; from the runtime it would resolve
 * `runtime/src/skills`, which exists nowhere, and the watcher would simply
 * stop watching the shipped skills with nothing to show for it.
 */
export function resolvePlayerOneBundledSkillsDir(env: Env = process.env): string {
  return resolvePlayerOneBundledContentDir(BUNDLED_SKILLS_DIRNAME, env);
}

/** The directory name the runtime ships its Flowdown CLI and JS runtime under. */
export const BUNDLED_FLOWDOWN_DIRNAME = "flowdown";

/** The bundled `flowdown/` asset directory (`<package root>/assets/flowdown`). */
export function resolvePlayerOneBundledFlowdownDir(env: Env = process.env): string {
  return resolvePlayerOneBundledContentDir(BUNDLED_FLOWDOWN_DIRNAME, env);
}

/** The shipped Flowdown JS runtime directory (`<package root>/assets/flowdown/runtime/js`). */
export function resolvePlayerOneFlowdownRuntimeJsDir(env: Env = process.env): string {
  return path.join(resolvePlayerOneBundledFlowdownDir(env), "runtime", "js");
}

/** The shipped Flowdown CLI entry (`<package root>/assets/flowdown/runtime/cli/flowdown.mjs`). */
export function resolvePlayerOneFlowdownCliPath(env: Env = process.env): string {
  return path.join(resolvePlayerOneBundledFlowdownDir(env), "runtime", "cli", "flowdown.mjs");
}
