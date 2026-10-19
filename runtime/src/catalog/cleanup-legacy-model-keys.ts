// Boot-time cleanup for the Model Router migration: once the runtime has
// migrated the legacy model config into the routing store (routing.db's
// `migratedFrom` setting is present), the deprecated keys
// `agents.defaults.model` and `agents.list[].model` are dead weight in
// 1p.json -- nothing reads them any more. Remove them through the
// plugin's atomic writer so the config converges on the new world.
//
// Fail-open like the migration itself: any doubt (no routing.db, unreadable
// settings, no migration marker) leaves the config untouched. The keys are
// schema-accepted and unread, so deferring cleanup is always safe.

import { createRequire } from "node:module";
import { playerOneStatePath as statePath } from "../canon/paths.js";
import { mutateConfigFile, SKIP_WRITE } from "../config/mutate.js";
import { textFromUnknown } from "../shared/unknown-text.js";

const require = createRequire(import.meta.url);

type Logger = { info: (msg: string) => void; warn: (msg: string) => void };

function routingStoreMigrated(): boolean {
  try {
    const sqlite = require("node:sqlite") as typeof import("node:sqlite");
    const db = new sqlite.DatabaseSync(statePath("routing.db"), { readOnly: true });
    try {
      const row = db.prepare(`SELECT value_json FROM routing_settings WHERE key = 'migratedFrom'`).get() as
        | { value_json: string }
        | undefined;
      return Boolean(row?.value_json);
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/** Whether the config still carries a legacy model key the mutator below would remove. */
function hasLegacyModelKeys(config: Record<string, any>): boolean {
  const agents = config.agents as
    | { defaults?: Record<string, unknown>; list?: Array<Record<string, unknown>> }
    | undefined;
  const hasDefaultsModel = agents?.defaults ? "model" in agents.defaults : false;
  return hasDefaultsModel || (agents?.list ?? []).some((entry) => entry && "model" in entry);
}

export async function cleanupLegacyModelKeys(params: {
  logger: Logger;
  /** The gateway's close (`gateway/boot-jobs.ts`): a cleanup it stops rejects and writes nothing. */
  signal?: AbortSignal;
}): Promise<{ changed: false; reason: string } | { changed: true; removed: string[] }> {
  if (!routingStoreMigrated()) {
    return { changed: false, reason: "routing store not migrated yet" };
  }

  // Locked read-modify-write with a runtime snapshot refresh (#139): a raw
  // disk write here was invisible to the running runtime (pinned snapshot) and
  // its next own write resurrected the just-removed legacy keys, so this
  // cleanup silently re-ran every boot. Fail-open: an unreadable config or a
  // lock timeout is deferred to the next boot, never fatal.
  try {
    const outcome = await mutateConfigFile(
      (config) => {
        const agents = config.agents as
          | { defaults?: Record<string, unknown>; list?: Array<Record<string, unknown>> }
          | undefined;
        const hasDefaultsModel = agents?.defaults ? "model" in agents.defaults : false;
        const agentsWithModel = (agents?.list ?? []).filter((entry) => entry && "model" in entry);
        if (!hasDefaultsModel && agentsWithModel.length === 0) {
          return SKIP_WRITE;
        }
        const removed: string[] = [];
        if (hasDefaultsModel && agents?.defaults) {
          delete agents.defaults.model;
          removed.push("agents.defaults.model");
        }
        for (const entry of agentsWithModel) {
          delete entry.model;
          removed.push(`agents.list[${textFromUnknown(entry.id ?? "?")}].model`);
        }
        return removed;
        // Generous lock budget: boot writers queue on the shared config lock.
      },
      {
        lockTimeoutMs: 60_000,
        label: "cleanup-legacy-model-keys",
        // Once the keys are gone, every boot says so from one read instead of
        // a turn in the boot writers' lock queue.
        nothingToWrite: (config) => !hasLegacyModelKeys(config),
        signal: params.signal,
      },
    );
    if (outcome === SKIP_WRITE) {
      return { changed: false, reason: "no legacy model keys" };
    }
    params.logger.info(`[model-router] removed migrated legacy model keys from config: ${outcome.join(", ")}`);
    return { changed: true, removed: outcome };
  } catch (err) {
    if (params.signal?.aborted) {
      throw err;
    }
    // Corrupt/unreadable config is docker-setup's recovery problem, never ours.
    return { changed: false, reason: `config read/write failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
