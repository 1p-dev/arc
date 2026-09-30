// What "Back up everything" sends: the `instance` scope with every type
// selected, project members or not, global types included, plus the instance
// itself (plan: "The design", first bullet).

import {
  INSTANCE_SELECTION_KEY,
  SELECTION_KEY_BY_TYPE,
  type ExportFlags,
  type SelectionV7,
} from "@/gateway/backupApi";

/** Every type, project member or not, global types included, plus the instance itself. */
export const FULL_BACKUP_SELECTION: SelectionV7 = {
  ...Object.fromEntries(
    Object.entries(SELECTION_KEY_BY_TYPE)
      .filter(([type]) => type !== "projects")
      .map(([, key]) => [key, "all"]),
  ),
  [INSTANCE_SELECTION_KEY]: "all",
};

export function fullBackupFlags(includeSecrets: boolean): ExportFlags {
  return {
    includeDependencies: true,
    includeWorkspaceFiles: true,
    includeSecrets,
    includeAgentSkills: true,
    skipOnError: true,
  };
}
