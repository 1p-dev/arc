/**
 * Canon fact: which config paths belong to the machine, not the customer.
 *
 * A full restore (private-repo/1p/plans/backup-restore/sections/03-full-export-import.md) carries the
 * customer's config to a new instance, and the new instance's boot seeder
 * (`applyContainerConfigBootstrap` in `config/container-bootstrap.ts`) shapes
 * the same config for the machine it runs on. The two must agree on which
 * paths are whose, or a restore undoes the seeder (a bare-metal source's
 * `browser.headless: false` breaking the browser in a container) or the
 * seeder undoes the restore. This module is that one fact:
 *
 * - `INSTANCE_BOUND_CONFIG_PATHS`: the target keeps its own value. The backup
 *   never carries them (`backup/pack-instance.ts`) and the restore's boot
 *   merge never writes them (`isInstanceBoundConfigPath`). The whole gateway
 *   block (bind, auth, TLS, origins), this instance's own bookkeeping, and
 *   every path the seeder owns outright: a path to something on this machine's
 *   disk or image, a machine capability, or a policy the platform enforces on
 *   every boot.
 * - `SEEDED_DEFAULT_CONFIG_PATHS`: the seeder fills them only where the
 *   operator has none (or completes them without replacing what is there), so
 *   the customer's own value travels and wins.
 *
 * `instance-bound-config.test.ts` drives the seeder over empty, shipped and
 * customised configs and fails when it writes a path neither list names, so a
 * new seeded path is classified before it ships.
 *
 * Paths are dotted, from the config root; a path under a listed prefix counts
 * as listed (`gateway.auth.token` is bound because `gateway` is).
 */

/** Config paths whose value belongs to the machine: the target keeps its own. */
export const INSTANCE_BOUND_CONFIG_PATHS: readonly string[] = [
  // Bind, port, auth, TLS, trusted proxies, control UI origins and device auth.
  "gateway",
  // When and by which version this instance last wrote its config.
  "meta",
  // This instance's onboarding state.
  "wizard",
  // The update channel, which the platform sets.
  "update",
  // This machine's network discovery and hosts.
  "discovery",
  "canvasHost",
  "nodeHost",
  // Plugin load paths point into this machine's image and disk; install
  // records name directories on this machine.
  "plugins.load.paths",
  "plugins.installs",
  // A path the seeder moves into this machine's state tree.
  "hooks.transformsDir",
  // What the machine can run: a container has no display and no browser sandbox.
  "browser.headless",
  "browser.noSandbox",
  // Policies the container shape enforces on every boot.
  "tools.elevated",
  "tools.agentToAgent.allow",
];

/** Config paths the seeder fills only where the operator has none; the customer's value travels and wins. */
export const SEEDED_DEFAULT_CONFIG_PATHS: readonly string[] = [
  "agents.defaults.subagents.maxSpawnDepth",
  "tools.sessions.visibility",
  // Bundled plugins are enabled when the operator has no entry for them, and
  // the allow-list is completed with them, never replaced.
  "plugins.entries",
  "plugins.allow",
];

function isUnder(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}.`);
}

/** True when `path` (dotted, from the config root) is one the target keeps: the restore never writes it. */
export function isInstanceBoundConfigPath(path: string): boolean {
  return INSTANCE_BOUND_CONFIG_PATHS.some((prefix) => isUnder(path, prefix));
}

/** True when `path` is a seeded default the customer's value may replace. */
export function isSeededDefaultConfigPath(path: string): boolean {
  return SEEDED_DEFAULT_CONFIG_PATHS.some((prefix) => isUnder(path, prefix));
}

type ConfigObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is ConfigObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * A deep copy of `config` without any instance-bound path: what a backup may
 * carry and a restore may merge. Objects left empty by the removal are dropped.
 */
export function withoutInstanceBoundConfig<T extends ConfigObject>(config: T): Partial<T> {
  const strip = (node: ConfigObject, prefix: string): ConfigObject => {
    const out: ConfigObject = {};
    for (const [key, value] of Object.entries(node)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (isInstanceBoundConfigPath(path)) {
        continue;
      }
      if (isPlainObject(value)) {
        const inner = strip(value, path);
        if (Object.keys(inner).length > 0 || Object.keys(value).length === 0) {
          out[key] = inner;
        }
        continue;
      }
      out[key] = structuredClone(value);
    }
    return out;
  };
  return strip(config, "") as Partial<T>;
}
