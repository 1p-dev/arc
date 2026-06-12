// Boot-time cleanup for the Model Router migration: once the gateway has
// migrated the legacy model config into the routing store (routing.db's
// `migratedFrom` setting is present), the deprecated keys
// `agents.defaults.model` and `agents.list[].model` are dead weight in
// openclaw.json -- nothing reads them any more. Remove them through the
// plugin's atomic writer so the config converges on the new world.
//
// Fail-open like the migration itself: any doubt (no routing.db, unreadable
// settings, no migration marker) leaves the config untouched. The keys are
// schema-accepted and unread, so deferring cleanup is always safe.

import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import { writeConfigAtomic } from "./config-atomic-write.js";
import { getConfigPath, statePath } from "./openclaw-paths.js";

const require = createRequire(import.meta.url);

type Logger = { info: (msg: string) => void; warn: (msg: string) => void };

function routingStoreMigrated(): boolean {
  try {
    const sqlite = require("node:sqlite") as typeof import("node:sqlite");
    const db = new sqlite.DatabaseSync(statePath("routing.db"), { readOnly: true });
    try {
      const row = db
        .prepare(`SELECT value_json FROM routing_settings WHERE key = 'migratedFrom'`)
        .get() as { value_json: string } | undefined;
      return Boolean(row?.value_json);
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

export async function cleanupLegacyModelKeys(params: { logger: Logger }): Promise<
  { changed: false; reason: string } | { changed: true; removed: string[] }
> {
  const configPath = getConfigPath();
  let raw: string;
  try {
    raw = await fs.readFile(configPath, "utf-8");
  } catch {
    return { changed: false, reason: "no config file" };
  }
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    // Corrupt config is docker-setup's recovery problem, never ours.
    return { changed: false, reason: "config not parseable" };
  }

  const agents = config.agents as
    | { defaults?: Record<string, unknown>; list?: Array<Record<string, unknown>> }
    | undefined;
  const hasDefaultsModel = agents?.defaults ? "model" in agents.defaults : false;
  const agentsWithModel = (agents?.list ?? []).filter((entry) => entry && "model" in entry);
  if (!hasDefaultsModel && agentsWithModel.length === 0) {
    return { changed: false, reason: "no legacy model keys" };
  }

  if (!routingStoreMigrated()) {
    return { changed: false, reason: "routing store not migrated yet" };
  }

  const removed: string[] = [];
  if (hasDefaultsModel && agents?.defaults) {
    delete agents.defaults.model;
    removed.push("agents.defaults.model");
  }
  for (const entry of agentsWithModel) {
    delete entry.model;
    removed.push(`agents.list[${String(entry.id ?? "?")}].model`);
  }

  await writeConfigAtomic(configPath, config);
  params.logger.info(
    `[model-router] removed migrated legacy model keys from config: ${removed.join(", ")}`,
  );
  return { changed: true, removed };
}
