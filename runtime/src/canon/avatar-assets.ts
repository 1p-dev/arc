/**
 * Canon fact: WHERE the bundled avatar assets are.
 *
 * Three sets, one tree. `assets/avatars/` holds the per-agent avatars a core
 * agent is provisioned with (`coder.webp`, `engram.png`, the reveal sound);
 * `assets/avatars/pool/` holds the spare-avatar pool an operator picks from,
 * plus the `index.json` the `avatar_browse` tool reads; `assets/avatars/harnesses/`
 * holds the copies of the harnesses' marks a harness agent's first picture is
 * made from (`agents/agent-harness/picture.ts`). They are copied into
 * `dist/` by both build lines, because the image ships `dist/` and nothing else.
 *
 * ONE fact, one resolver. Until 2026-08-29 the answer to "where are they" was
 * `path.resolve(dirname(import.meta.url), "..", "assets", "avatars")` with a
 * three-candidate fallback list, inside the plugin's provisioning module -- a
 * directory relative to the module's own file, which is the shape the path rule
 * forbids: it answers a different directory in every runtime and cannot survive
 * the module moving. It did not survive it. When provisioning moved into the
 * runtime the resolver had to stay behind, and the stop-gap was a new plugin
 * module, which the programme forbids in turn.
 *
 * Same shape as `workspace-template-assets.ts`, deliberately: both orders are
 * tried, because a built source checkout carries dist AND source while a
 * packaged install carries one; and it THROWS, naming both places it looked,
 * rather than returning a plausible path nothing has written to. A resolver
 * that answered a missing directory would turn a packaging mistake into an
 * ENOENT on a file, later, somewhere else.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePlayerOnePackageRootSync } from "../infra/player-one-root.js";

const MODULE_PATH = path.normalize(fileURLToPath(import.meta.url));
const RUNNING_FROM_SOURCE = MODULE_PATH.includes(`${path.sep}src${path.sep}canon${path.sep}`);

/** The asset directory, relative to the package root. */
export const AVATAR_ASSET_DIR = path.join("assets", "avatars");

/** The spare-avatar pool, nested inside it so one tree ships as one unit. */
export const AVATAR_POOL_DIRNAME = "pool";

/** Source and dist locations of the asset directory, relative to a package root. */
export function avatarAssetRelativePaths(): { source: string; dist: string } {
  const source = AVATAR_ASSET_DIR;
  return { source, dist: path.join("dist", source) };
}

/** Resolve the avatars directory, or throw naming both places it looked. */
export function resolveAvatarAssetsDir(options: { packageRoot?: string; preferDist?: boolean } = {}): string {
  const packageRoot =
    options.packageRoot ??
    resolvePlayerOnePackageRootSync({
      moduleUrl: import.meta.url,
      argv1: process.argv[1],
      cwd: process.cwd(),
    });
  if (!packageRoot) {
    throw new Error("avatar_assets_package_root_unavailable");
  }
  const paths = avatarAssetRelativePaths();
  const preferDist = options.preferDist ?? !RUNNING_FROM_SOURCE;
  const order = preferDist ? [paths.dist, paths.source] : [paths.source, paths.dist];
  for (const relativePath of order) {
    const candidate = path.join(packageRoot, relativePath);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `avatar_assets_missing: looked in ${order.map((relativePath) => path.join(packageRoot, relativePath)).join(", ")}`,
  );
}

/** Resolve the spare-avatar pool directory, or throw. */
export function resolveAvatarPoolDir(options: { packageRoot?: string; preferDist?: boolean } = {}): string {
  return path.join(resolveAvatarAssetsDir(options), AVATAR_POOL_DIRNAME);
}
