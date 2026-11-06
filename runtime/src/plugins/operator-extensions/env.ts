/**
 * Where operator extensions live and which ones the gateway must load.
 *
 * Operator extensions are packages set by whoever runs the install (a hosting
 * provider on Kubernetes, or a self-hoster), loaded on every boot and out of
 * the tenant's reach (private-repo/1p/plans/install-extensions/PLAN.md). Both names below
 * are host-only: `..._DIRS` through the runtime-location suffix rule, the
 * required list through `HOST_ONLY_ENV_KEYS`, so neither `1p.json` `env.vars`
 * nor the state-dir `.env` can set them (infra/runtime-location-env.ts).
 */

import path from "node:path";

/** The operator folder when nothing overrides it. Root-owned on every supported install. */
export const DEFAULT_OPERATOR_EXTENSIONS_DIR = "/etc/1p/extensions";

/** A path list (the platform path delimiter) that replaces the default folder when set. */
export const OPERATOR_EXTENSION_DIRS_ENV = "PLAYER_ONE_OPERATOR_EXTENSION_DIRS";

/** Comma- or space-separated package ids the gateway refuses to run without. */
export const REQUIRED_EXTENSIONS_ENV = "PLAYER_ONE_REQUIRED_EXTENSIONS";

type Env = Readonly<Record<string, string | undefined>>;

/** The operator folders to scan, in order. The override replaces the default; it never adds to it. */
export function resolveOperatorExtensionDirs(env: Env = process.env): string[] {
  const raw = env[OPERATOR_EXTENSION_DIRS_ENV]?.trim();
  if (!raw) {
    return [DEFAULT_OPERATOR_EXTENSIONS_DIR];
  }
  const dirs = raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry))
    .map((entry) => path.resolve(entry));
  return [...new Set(dirs)];
}

/** The package ids the gateway must load, deduplicated, in the order given. */
export function resolveRequiredExtensionIds(env: Env = process.env): string[] {
  const raw = env[REQUIRED_EXTENSIONS_ENV]?.trim();
  if (!raw) {
    return [];
  }
  return [...new Set(raw.split(/[\s,]+/).filter(Boolean))];
}
