import fs from "node:fs";
import path from "node:path";
import { resolveConfigDir, resolveUserPath } from "../utils.js";
import { resolveBundledPluginsDir } from "./bundled-dir.js";

export type PluginSourceRoots = {
  stock?: string;
  global: string;
  workspace?: string;
};

export type PluginCacheInputs = {
  roots: PluginSourceRoots;
  loadPaths: string[];
};

export function resolvePluginSourceRoots(params: {
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): PluginSourceRoots {
  const env = params.env ?? process.env;
  const workspaceRoot = params.workspaceDir ? resolveUserPath(params.workspaceDir, env) : undefined;
  const stock = resolveBundledPluginsDir(env);
  const global = path.join(resolveConfigDir(env), "extensions");
  const workspace = workspaceRoot ? path.join(workspaceRoot, ".openclaw", "extensions") : undefined;
  return { stock, global, workspace };
}

// Shared env-aware cache inputs for discovery, manifest, and loader caches.
export function resolvePluginCacheInputs(params: {
  workspaceDir?: string;
  loadPaths?: string[];
  env?: NodeJS.ProcessEnv;
}): PluginCacheInputs {
  const env = params.env ?? process.env;
  const roots = resolvePluginSourceRoots({
    workspaceDir: params.workspaceDir,
    env,
  });
  // A workspace only contributes to plugin discovery when its extensions dir
  // (<workspace>/.openclaw/extensions) actually exists -- almost no agent
  // workspace has one. Collapse the workspace component of every derived
  // cache key to "absent" in that case, so the N agent workspaces of one
  // gateway share ONE cached discovery/manifest/loader/hook entry instead of
  // fragmenting into N per-workspace entries that each pay a full plugin
  // scan. On the 23-agent OVH tenant those per-workspace misses cost ~600ms
  // each under boot starvation -- a 13s main-thread stall (#234). A workspace
  // WITH an extensions dir keeps its own key and its old behavior.
  const workspace =
    roots.workspace && fs.existsSync(roots.workspace) ? roots.workspace : undefined;
  // Preserve caller order because load-path precedence follows input order.
  const loadPaths = (params.loadPaths ?? [])
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => resolveUserPath(entry, env));
  return {
    roots: {
      global: roots.global,
      ...(roots.stock ? { stock: roots.stock } : {}),
      ...(workspace ? { workspace } : {}),
    },
    loadPaths,
  };
}
