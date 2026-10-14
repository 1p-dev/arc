/**
 * Update gate: the update-db.json store and the admin disable switch.
 *
 * The file stays exactly where it has always been. Ownership of the code moved
 * into the runtime; the path did not (plugin-to-gateway migration, database
 * rule: ownership moves, files stay).
 */

import * as fs from "fs/promises";
import * as path from "path";
import type { UpdateDb, UpdateGateResult, UpdateGateLogger } from "./types.js";

export const UPDATE_DB_FILENAME = "update-db.json";

/**
 * Absolute path to update-db.json for a given main workspace, and the ONE place
 * that knows where the file lives. Every read and write goes through it:
 * instance filesystems differ (bare metal is not k8s), so a second copy of this
 * join is a second answer waiting to diverge, and a gate that writes to the
 * wrong tree looks exactly like a gate that never fired.
 */
export function updateDbPath(mainWorkspace: string): string {
  return path.join(mainWorkspace, ".1p", UPDATE_DB_FILENAME);
}

export async function readUpdateDb(dbPath: string): Promise<UpdateDb | null> {
  try {
    const raw = await fs.readFile(dbPath, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.lastVersion === "string") {
      return parsed as UpdateDb;
    }
    return null;
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export async function writeUpdateDb(dbPath: string, db: UpdateDb): Promise<void> {
  await fs.mkdir(path.dirname(dbPath), { recursive: true });
  await fs.writeFile(dbPath, JSON.stringify(db, null, 2) + "\n", "utf-8");
}

/**
 * Admin disable switch. Any of off/skip/disabled/false/0 turns the whole gate
 * off for an install; anything else (including a typo) leaves it on, because
 * failing on towards a visible update is the safe direction.
 */
export function envOverride(): string | null {
  const raw = process.env.PLAYER_ONE_UPDATE_GATE;
  if (!raw) {
    return null;
  }
  const v = raw.trim().toLowerCase();
  if (v === "off" || v === "skip" || v === "disabled" || v === "false" || v === "0") {
    return v;
  }
  return null;
}

export async function seedUpdateDbIfMissing(params: {
  mainWorkspace: string;
  currentVersion: string;
  logger?: UpdateGateLogger;
}): Promise<UpdateGateResult | null> {
  const override = envOverride();
  if (override) {
    return { action: "disabled", reason: override };
  }

  const dbPath = updateDbPath(params.mainWorkspace);
  const current = await readUpdateDb(dbPath);
  if (current) {
    return null;
  }

  await writeUpdateDb(dbPath, {
    lastVersion: params.currentVersion,
    updatedAt: new Date().toISOString(),
  });
  params.logger?.info(`[update-gate] seeded ${UPDATE_DB_FILENAME} at current version ${params.currentVersion}`);
  return { action: "seeded", lastVersion: params.currentVersion };
}
