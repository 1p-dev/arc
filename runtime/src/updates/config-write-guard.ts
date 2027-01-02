/**
 * Self-hosted update preferences (`update.arc`, `update.models`, `update.choiceSetAt`)
 * are the owner's alone to set, never an agent's choice.
 *
 * Allowing an agent to mutate `update.*` in `1p.json` would bypass the
 * owner-consent boundary for update settings. Every raw
 * config writer (`config.patch`, `config.apply`, `config.set`, and `site_admin`
 * `update_config`) checks this pure comparator and refuses agent writes while
 * leaving the operator's own writes untouched.
 *
 * The companion environment variables (`PLAYER_ONE_UPDATES_URL`,
 * `PLAYER_ONE_MODEL_CATALOGUE_URL`, `PLAYER_ONE_MODEL_CATALOGUE_REFRESH`) are
 * protected as outbound trust env vars in `infra/host-env-security.ts` so no
 * config `env` block or skill can hijack update feeds or force refreshes.
 */

import { isDeepStrictEqual } from "node:util";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { ownField } from "../signed-requests/mcp-auth.js";

function updateSection(config: unknown): unknown {
  return ownField(config, "update");
}

function ownKeys(value: unknown): string[] {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
}

/**
 * The `update.*` paths a config write would set, change, or remove.
 * Empty when the `update` section is unchanged.
 */
export function changedOperatorOnlyUpdatePaths(before: unknown, after: unknown): string[] {
  const was = updateSection(before);
  const will = updateSection(after);
  const keys = [...new Set([...ownKeys(was), ...ownKeys(will)])].toSorted();
  return keys
    .filter((key) => !isDeepStrictEqual(ownField(was, key) ?? null, ownField(will, key) ?? null))
    .map((key) => `update.${key}`);
}

export const UPDATE_AGENT_WRITE_REFUSAL =
  "update preferences (update.arc, update.models, update.choiceSetAt) are the owner's alone to set in Admin > Installation > Runtime > Updates; an agent cannot set, change, or remove anything under update";

type ReloadListener = () => void;

const reloadListeners = resolveGlobalSingleton<Set<ReloadListener>>(
  Symbol.for("player-one.updates.config-reload-listeners"),
  () => new Set(),
);

/** Subscribes the active updates coordinator to operator `update.*` config writes. */
export function registerUpdatesConfigReloadListener(listener: ReloadListener): () => void {
  reloadListeners.add(listener);
  return () => {
    reloadListeners.delete(listener);
  };
}

/** Notifies the running updates coordinator after an operator config write changed `update.*`. */
export function notifyUpdatesConfigChanged(): void {
  for (const listener of reloadListeners) {
    try {
      listener();
    } catch {
      // Never fail an already-persisted config write on a reload listener error.
    }
  }
}
