/**
 * Canon fact: WHERE the agent workspace templates are.
 *
 * The templates seeded into a newly provisioned agent's workspace -- AGENTS.md,
 * SENTRY.md, USER.md, AUDIO.md and the per-role ROLE.md bodies. They ship as
 * gateway assets under `assets/workspace-templates/` and are copied into
 * `dist/` by both build lines, because the image ships `dist/` and nothing else
 * (the same reason the engram, compaction and job prompt assets are copied).
 *
 * ONE fact, one resolver. Until 2026-08-29 the only answer to "where are they"
 * was `path.resolve(dirname(import.meta.url), "..", "workspace-templates")`
 * inside the agent workspace bootstrap (a plugin file then, and
 * `agents/registry/agent-workspace-bootstrap.ts` now) -- a directory relative to
 * the module's own location, which happened to land on `plugin/workspace-
 * templates` from both `plugin/src/` and the bundled `plugin/dist/`. That is
 * precisely the shape the path rule forbids: it cannot survive the module
 * moving, and it answers a different directory in every runtime.
 *
 * NOT `agents/workspace-templates.ts`. That module resolves openclaw's own
 * `bootstrap-templates` -- a different set of files, a different directory
 * name, staged by `scripts/copy-bootstrap-templates.ts`. The names are close
 * enough to be dangerous, so: `bootstrap-templates` is what a workspace gets
 * when the RUNTIME sets it up; `assets/workspace-templates` is what an agent
 * gets when it is PROVISIONED.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";

const MODULE_PATH = path.normalize(fileURLToPath(import.meta.url));
const RUNNING_FROM_SOURCE = MODULE_PATH.includes(`${path.sep}src${path.sep}canon${path.sep}`);

/** The asset directory, relative to the package root. */
export const WORKSPACE_TEMPLATE_ASSET_DIR = path.join("assets", "workspace-templates");

/**
 * The role directories inside it. `main`, `worker` and `coordinator` each hold
 * a workspace file set; `roles` holds the ROLE.md bodies keyed by role name.
 */
export const WORKSPACE_TEMPLATE_ROLE_DIRS = ["main", "worker", "coordinator", "roles"] as const;

/** Source and dist locations of the asset directory, relative to a package root. */
export function workspaceTemplateAssetRelativePaths(): { source: string; dist: string } {
  const source = WORKSPACE_TEMPLATE_ASSET_DIR;
  return { source, dist: path.join("dist", source) };
}

/**
 * Resolve the workspace-templates directory, or throw.
 *
 * Order follows the sibling asset readers: a dist build prefers `dist/assets/`
 * and a source tree prefers `assets/`, but BOTH are always tried, because a
 * source checkout that has been built carries both and a packaged install
 * carries only one. The returned directory is one that EXISTS -- a caller that
 * gets an answer can read from it, which is the whole point of the fact.
 */
export function resolveWorkspaceTemplatesDir(
  options: { packageRoot?: string; preferDist?: boolean } = {},
): string {
  const packageRoot =
    options.packageRoot ??
    resolveOpenClawPackageRootSync({
      moduleUrl: import.meta.url,
      argv1: process.argv[1],
      cwd: process.cwd(),
    });
  if (!packageRoot) {
    throw new Error("workspace_template_assets_package_root_unavailable");
  }
  const paths = workspaceTemplateAssetRelativePaths();
  const preferDist = options.preferDist ?? !RUNNING_FROM_SOURCE;
  const order = preferDist ? [paths.dist, paths.source] : [paths.source, paths.dist];
  for (const relativePath of order) {
    const candidate = path.join(packageRoot, relativePath);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `workspace_template_assets_missing: looked in ${order
      .map((relativePath) => path.join(packageRoot, relativePath))
      .join(", ")}`,
  );
}

/** Read one template file, e.g. ("worker", "AGENTS.md") or ("roles", "coder.md"). */
export function readWorkspaceTemplateAsset(role: string, filename: string): string {
  return fs.readFileSync(path.join(resolveWorkspaceTemplatesDir(), role, filename), "utf8");
}
