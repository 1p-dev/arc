/**
 * Normalise a build-date `lastVersion` in the update gate's `update-db.json`
 * to the platform version.
 *
 * Until chunk 01 of the plugin migration, the plugin's own build stamp fed the
 * update gate its "current version". On a release image that stamp was the
 * release tag; on bare metal it was the `0.0.0` sentinel, which the plugin
 * turned into a `M.D.HHMM` build date (`8.20.1744`) at every boot, and the
 * gate wrote that date into `update-db.json` as the version last walked
 * through. The platform version is the runtime's now (`0.3.176`, or a dev
 * stamp `0.3.176-dev.<utc>.<sha>`), and `compareSemver` reads a date as a
 * version that is AHEAD of every real release -- so on such a host the gate
 * would never fire again. This rewrites the date to the running platform
 * version once; the next release then compares as newer, as it should.
 *
 * The file is where the gate keeps it (`update-gate/db.ts updateDbPath`, under
 * the default agent's workspace); the workspace is the config's, resolved by
 * the runtime. Nothing here is a literal path.
 */

import fs from "node:fs";
import path from "node:path";
import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../agents/agent-scope.js";
import { getRuntimeConfigSnapshot } from "../config/io.js";
import { getPlayerOneBuildInfo } from "../platform/build-info.js";
import { updateDbPath } from "../update-gate/db.js";
import type { PlayerOneMigration, PlayerOneMigrationLogger } from "./types.js";

export const UPDATE_DB_VERSION_NORMALISE_ID = "2026-08-28-update-db-version-normalise";

/**
 * The plugin's former dev stamp: month, day, HHMM. A platform version never
 * looks like this (its major is 0), so the match is exact rather than "not a
 * release tag".
 */
export const BUILD_DATE_VERSION = /^(?:1[0-2]|[1-9])\.(?:3[01]|[12]\d|[1-9])\.\d{4}$/;

export function isBuildDateVersion(value: unknown): value is string {
  return typeof value === "string" && BUILD_DATE_VERSION.test(value);
}

type UpdateDbDoc = { lastVersion: string; updatedAt: string; [key: string]: unknown };

function resolveUpdateDbPath(): string | null {
  const cfg = getRuntimeConfigSnapshot();
  if (!cfg) {
    return null;
  }
  const mainWorkspace = resolveAgentWorkspaceDir(cfg, resolveDefaultAgentId(cfg));
  return updateDbPath(mainWorkspace);
}

function readUpdateDbSync(dbPath: string): UpdateDbDoc | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(dbPath, "utf-8")) as unknown;
    if (parsed && typeof parsed === "object" && typeof (parsed as UpdateDbDoc).lastVersion === "string") {
      return parsed as UpdateDbDoc;
    }
    return null;
  } catch {
    return null;
  }
}

export function createUpdateDbVersionNormaliseMigration(
  deps: {
    currentVersion?: () => string;
    now?: () => Date;
    resolveDbPath?: () => string | null;
  } = {},
): PlayerOneMigration {
  const currentVersion = deps.currentVersion ?? (() => getPlayerOneBuildInfo().version);
  const now = deps.now ?? (() => new Date());
  const resolveDbPath = deps.resolveDbPath ?? resolveUpdateDbPath;

  const inTargetShape = (log?: PlayerOneMigrationLogger): boolean => {
    const dbPath = resolveDbPath();
    if (!dbPath) {
      log?.warn("no runtime config snapshot: the update db cannot be located, nothing to convert");
      return true;
    }
    const doc = readUpdateDbSync(dbPath);
    return !doc || !isBuildDateVersion(doc.lastVersion);
  };

  return {
    id: UPDATE_DB_VERSION_NORMALISE_ID,
    introducedIn: "0.3.177",
    kind: "boot-once",
    run: ({ log }) => {
      const dbPath = resolveDbPath();
      if (!dbPath) {
        return;
      }
      const doc = readUpdateDbSync(dbPath);
      if (!doc || !isBuildDateVersion(doc.lastVersion)) {
        return;
      }
      const version = currentVersion();
      const next: UpdateDbDoc = {
        ...doc,
        lastVersion: version,
        updatedAt: now().toISOString(),
        clearedReason: `${UPDATE_DB_VERSION_NORMALISE_ID}: ${doc.lastVersion} was a build date, not a platform version`,
      };
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const tmp = `${dbPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf-8");
      fs.renameSync(tmp, dbPath);
      log.info(`update-db lastVersion ${doc.lastVersion} -> ${version} at ${dbPath}`);
    },
    verify: ({ log }) => inTargetShape(log),
  };
}

export const migration: PlayerOneMigration = createUpdateDbVersionNormaliseMigration();
