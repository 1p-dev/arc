import { DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME } from "../browser/constants.js";
import { LEGACY_BROWSER_PROFILE_NAMES, normalizeLegacyBrowserProfileName } from "../canon/legacy-names.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { emitProjectsChanged } from "./events.js";
import type { ProjectBrowserProfile } from "./types.js";

type BrowserProfileRow = {
  project_id: string;
  profile_name: string;
  is_default: number;
  created_at: string;
  updated_at: string;
};

function nonEmpty(value: string, error: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(error);
  }
  return normalized;
}

function normalizeProfileName(value: string): string {
  return nonEmpty(value, "browser_profile_required").toLowerCase();
}

/**
 * The spellings a profile may be stored under. An older build linked the
 * default profile under its old names; those rows read as the default
 * profile (ruling 45) and are unlinked with it.
 */
function storedProfileNames(profileName: string): string[] {
  return profileName === DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME
    ? [profileName, ...LEGACY_BROWSER_PROFILE_NAMES]
    : [profileName];
}

function placeholders(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ");
}

function assertProject(projectId: string): string {
  const normalized = nonEmpty(projectId, "project_id_required");
  const found = getPlayerOneDb().prepare("SELECT 1 FROM projects WHERE id = ?").get(normalized);
  if (!found) {
    throw new Error("project_not_found");
  }
  return normalized;
}

function fromRow(row: BrowserProfileRow): ProjectBrowserProfile {
  return {
    projectId: row.project_id,
    profileName: normalizeLegacyBrowserProfileName(row.profile_name),
    isDefault: row.is_default === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listProjectBrowserProfiles(projectIdValue: string): ProjectBrowserProfile[] {
  const projectId = assertProject(projectIdValue);
  const rows = getPlayerOneDb()
    .prepare(
      `SELECT project_id, profile_name, is_default, created_at, updated_at
         FROM project_browser_profiles
        WHERE project_id = ?
        ORDER BY is_default DESC, profile_name COLLATE NOCASE`,
    )
    .all(projectId) as BrowserProfileRow[];
  return rows.map(fromRow);
}

export function getProjectDefaultBrowserProfile(projectIdValue: string): string | null {
  const projectId = assertProject(projectIdValue);
  const row = getPlayerOneDb()
    .prepare(
      `SELECT profile_name
         FROM project_browser_profiles
        WHERE project_id = ? AND is_default = 1`,
    )
    .get(projectId) as { profile_name: string } | undefined;
  return row ? normalizeLegacyBrowserProfileName(row.profile_name) : null;
}

export function linkProjectBrowserProfile(input: {
  projectId: string;
  profileName: string;
  makeDefault?: boolean;
}): ProjectBrowserProfile {
  const projectId = assertProject(input.projectId);
  const profileName = normalizeProfileName(input.profileName);
  const db = getPlayerOneDb();
  const now = new Date().toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    const count = db
      .prepare("SELECT COUNT(*) AS count FROM project_browser_profiles WHERE project_id = ?")
      .get(projectId) as { count: number };
    const makeDefault = input.makeDefault === true || count.count === 0;
    if (makeDefault) {
      db.prepare(
        `UPDATE project_browser_profiles
            SET is_default = 0, updated_at = ?
          WHERE project_id = ? AND is_default = 1`,
      ).run(now, projectId);
    }
    db.prepare(
      `INSERT INTO project_browser_profiles
         (project_id, profile_name, is_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, profile_name) DO UPDATE
         SET is_default = CASE WHEN excluded.is_default = 1 THEN 1 ELSE project_browser_profiles.is_default END,
             updated_at = excluded.updated_at`,
    ).run(projectId, profileName, makeDefault ? 1 : 0, now, now);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  emitProjectsChanged({ action: "browser_profile_link", projectId });
  return listProjectBrowserProfiles(projectId).find((entry) => entry.profileName === profileName)!;
}

export function setProjectDefaultBrowserProfile(projectId: string, profileName: string): ProjectBrowserProfile {
  return linkProjectBrowserProfile({ projectId, profileName, makeDefault: true });
}

export function unlinkProjectBrowserProfile(projectIdValue: string, profileNameValue: string): boolean {
  const projectId = assertProject(projectIdValue);
  const profileNames = storedProfileNames(normalizeProfileName(profileNameValue));
  const changed = Number(
    getPlayerOneDb()
      .prepare(
        `DELETE FROM project_browser_profiles WHERE project_id = ? AND profile_name IN (${placeholders(profileNames)})`,
      )
      .run(projectId, ...profileNames).changes ?? 0,
  );
  if (changed > 0) {
    emitProjectsChanged({ action: "browser_profile_unlink", projectId });
  }
  return changed > 0;
}

export function removeBrowserProfileBindings(profileNameValue: string): number {
  const profileNames = storedProfileNames(normalizeProfileName(profileNameValue));
  const changed = Number(
    getPlayerOneDb()
      .prepare(`DELETE FROM project_browser_profiles WHERE profile_name IN (${placeholders(profileNames)})`)
      .run(...profileNames).changes ?? 0,
  );
  if (changed > 0) {
    emitProjectsChanged({ action: "browser_profile_delete" });
  }
  return changed;
}
