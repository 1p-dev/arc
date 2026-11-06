// What a full restore brings that runs code or grants access, for the preview.
//
// A full restore puts the source's plugins (installed ones and those in a
// Workspace's own plugin folder), hooks, hosted apps, MCP servers, exec
// permission mode, API keys, A2A pairings and secret providers that run a
// program on this instance. The preview lists each one the archive holds and
// how it arrives: paused until Go live, live, or not restored (an API key
// arrives revoked, to be reissued; an A2A pairing stays behind unless this
// instance serves the source's A2A origin), so the operator sees what they
// are about to run before they run it. The Restore tab words each line
// (`backupWords.ts`).
//
// Plan: private-repo/1p/plans/backup-restore/sections/03-full-export-import.md ("Arrive paused, then Go live").

import { censusKey, type InstanceBundle, type RestoreAccessStore } from "./full-contracts.js";
import { HELD_CODE_STORES, resolveRestorableFile } from "./restore-census.js";
import type { RestoreRootDirs } from "./restore-roots.js";

const MAX_EXAMPLES = 3;

/** The hosted-site registry file, the exec approvals file and the census stores of installed code, as the bundle names them. */
export const BRINGS_FILES = {
  siteMounts: { root: "state", path: "site-mounts.json" },
  execApprovals: { root: "home", path: "exec-approvals.json" },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function store(
  kind: RestoreAccessStore["kind"],
  names: string[],
  arrival: RestoreAccessStore["arrival"],
  count = names.length,
): RestoreAccessStore[] {
  return count > 0 ? [{ kind, count, examples: names.slice(0, MAX_EXAMPLES), arrival }] : [];
}

/** Top-level folders of each installed-code store the bundle carries. */
function installedCode(bundle: InstanceBundle, roots: RestoreRootDirs): Record<"plugins" | "hooks", string[]> {
  const out: Record<"plugins" | "hooks", Set<string>> = { plugins: new Set(), hooks: new Set() };
  for (const file of bundle.files) {
    const resolved = resolveRestorableFile(file.root, file.path, { includesSecrets: bundle.includesSecrets, roots }); // secret-scan-ok: a flag field, not a credential
    if ("problem" in resolved || resolved.entry.store.kind !== "path") {
      continue;
    }
    const codeStore = (HELD_CODE_STORES as Record<string, "plugins" | "hooks">)[censusKey(resolved.entry.store)];
    const name = file.path.slice(resolved.entry.store.path.length + 1).split("/")[0];
    if (codeStore && name) {
      out[codeStore].add(name);
    }
  }
  return { plugins: [...out.plugins].toSorted(), hooks: [...out.hooks].toSorted() };
}

/** Rows a dump carries, by table. */
function dumpedRows(bundle: InstanceBundle, database: string, table: string): number {
  return bundle.rows.find((dump) => dump.database === database && dump.table === table)?.rowCount ?? 0;
}

/** Where the archive keeps a Workspace's own plugins: `workspaces/<id>/files/.1p/extensions/<name>/...`. */
const WORKSPACE_PLUGIN_ENTRY = /^workspaces\/[^/]+\/files\/\.1p\/extensions\/([^/]+)/;

/** The plugins in restored Workspaces' own plugin folders, by name, from the archive's entry names. */
export function workspacePluginNames(entryNames: readonly string[]): string[] {
  const names = new Set<string>();
  for (const name of entryNames) {
    const match = WORKSPACE_PLUGIN_ENTRY.exec(name);
    if (match) {
      names.add(match[1]);
    }
  }
  return [...names].toSorted();
}

/**
 * The executable and access-granting stores a bundle brings. `config` is the
 * archive's `instance/config.json`, `siteMounts` and `execApprovals` the
 * carried files, each null when the archive has none; `workspacePlugins` the
 * plugins in restored Workspaces' own plugin folders.
 */
export function describeRestoreBrings(input: {
  bundle: InstanceBundle;
  roots: RestoreRootDirs;
  config: unknown;
  siteMounts: unknown;
  execApprovals: unknown;
  a2aSameOrigin: boolean;
  workspacePlugins?: readonly string[];
}): RestoreAccessStore[] {
  const { bundle } = input;
  const code = installedCode(bundle, input.roots);
  const plugins = [...new Set([...code.plugins, ...(input.workspacePlugins ?? [])])].toSorted();
  const config = isRecord(input.config) ? input.config : {};
  const hooks = isRecord(config.hooks) ? config.hooks : {};
  const hookSwitches = [
    ...(hooks.enabled === true ? ["hooks.enabled"] : []),
    ...(isRecord(hooks.internal) && hooks.internal.enabled === true ? ["hooks.internal.enabled"] : []),
  ];
  const apps = isRecord(input.siteMounts)
    ? Object.entries(input.siteMounts).flatMap(([id, mount]) =>
        isRecord(mount) && mount.kind === "app" ? [typeof mount.name === "string" && mount.name ? mount.name : id] : [],
      )
    : [];
  const mcp = isRecord(config.mcp) && isRecord(config.mcp.servers) ? Object.keys(config.mcp.servers) : [];
  const defaults = isRecord(input.execApprovals) ? input.execApprovals.defaults : undefined;
  const mode = isRecord(defaults) && typeof defaults.mode === "string" ? defaults.mode : null;
  const peers = dumpedRows(bundle, "1p.db", "a2a_peers");
  // Only a config the bundle carries `secrets` in: without secrets it never does.
  const providerBlock = bundle.configKeys.includes("secrets") && isRecord(config.secrets) ? config.secrets : {};
  const secretProviders = isRecord(providerBlock.providers)
    ? Object.entries(providerBlock.providers).flatMap(([name, provider]) =>
        isRecord(provider) && provider.source === "exec" ? [name] : [],
      )
    : [];
  return [
    ...store("plugins", plugins, "paused"),
    ...store("hooks", [...code.hooks, ...hookSwitches], "paused"),
    ...store("hostedApps", apps, "paused"),
    ...store("mcpServers", mcp, "live"),
    ...(mode ? store("execPermissionMode", [mode], "live") : []),
    ...store("apiKeys", [], "notRestored", dumpedRows(bundle, "1p.db", "api_keys")),
    ...store("a2aPairings", [], input.a2aSameOrigin ? "paused" : "notRestored", peers),
    ...store("secretProviders", secretProviders, "paused"),
  ];
}
