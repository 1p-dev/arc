/**
 * Resolves the `projects` scope on `backup_export` (T-1208) to the canonical
 * Backups-page project graph scope and selection (`runtime/src/backup/scope.ts`).
 *
 * Accepts project ids or exact (NFKC, case-insensitive) project names. Refuses
 * unknown or ambiguous names in plain words, naming the matching projects so
 * the caller can disambiguate with an exact project id.
 */

import type { EntityTypeV7 } from "../full-contracts.js";
import type { ExportFlags, ExportScope, Selection } from "../manifest.js";
import { scrubBackupStatusText } from "../progress.js";
import { projectBundleSelection } from "../scope.js";

export type ProjectLookupEntry = {
  id: string;
  name: string;
};

export type ResolvedExportProject = {
  id: string;
  name: string;
};

export type ProjectsExportScopeInput = {
  kind: "projects";
  projects: string[];
  includeWorkspaceFiles?: boolean;
  includeAgentSkills?: boolean;
  includeChats?: boolean;
};

export type ResolveExportProjectsOutcome =
  | {
      ok: true;
      projects: ResolvedExportProject[];
      scope: ExportScope;
      selection: Selection;
      flags: ExportFlags;
    }
  | {
      ok: false;
      code: "invalid_scope" | "project_not_found" | "ambiguous_project";
      message: string;
      matches?: ResolvedExportProject[];
    };

const MAX_DISPLAY_NAME = 80;
const MAX_LISTED_PROJECTS = 15;

function nameKey(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase();
}

function displayLabel(value: string): string {
  const cleaned = scrubBackupStatusText(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " "))
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned.length <= MAX_DISPLAY_NAME) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_DISPLAY_NAME - 1).trimEnd()}…`;
}

function formatMatches(entries: readonly ResolvedExportProject[]): string {
  const shown = entries.slice(0, MAX_LISTED_PROJECTS).map((entry) => `"${entry.name}" (${entry.id})`);
  const more = entries.length - shown.length;
  return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
}

function toResolved(entry: ProjectLookupEntry): ResolvedExportProject {
  return { id: entry.id, name: displayLabel(entry.name) || entry.id };
}

/**
 * Resolves `scopeInput.projects` against live projects on this Arc.
 *
 * A single resolved project produces `{ kind: "project", projectId }`, identical
 * to the Backups page's Projects panel. Multiple resolved projects produce
 * `{ kind: "projects", projectIds }`, scoped strictly to those projects' graph.
 */
export function resolveExportProjectsScope(
  scopeInput: ProjectsExportScopeInput,
  liveProjects: readonly ProjectLookupEntry[],
  includeSecrets: boolean,
): ResolveExportProjectsOutcome {
  if (!Array.isArray(scopeInput.projects) || scopeInput.projects.length === 0) {
    return {
      ok: false,
      code: "invalid_scope",
      message: "scope.projects must name at least one project id or exact name.",
    };
  }

  const byId = new Map<string, ProjectLookupEntry>();
  const byName = new Map<string, ProjectLookupEntry[]>();
  for (const project of liveProjects) {
    byId.set(project.id, project);
    const key = nameKey(project.name);
    const bucket = byName.get(key) ?? [];
    bucket.push(project);
    byName.set(key, bucket);
  }

  const resolved: ResolvedExportProject[] = [];
  const seenIds = new Set<string>();

  for (const rawQuery of scopeInput.projects) {
    const trimmed = typeof rawQuery === "string" ? rawQuery.trim() : "";
    if (!trimmed) {
      return {
        ok: false,
        code: "invalid_scope",
        message: "Each entry in scope.projects must be a non-empty project id or exact name.",
      };
    }

    const exactId = byId.get(trimmed);
    if (exactId) {
      if (!seenIds.has(exactId.id)) {
        seenIds.add(exactId.id);
        resolved.push(toResolved(exactId));
      }
      continue;
    }

    const queryKey = nameKey(trimmed);
    const exactNameMatches = byName.get(queryKey) ?? [];
    if (exactNameMatches.length === 1) {
      const match = exactNameMatches[0];
      if (!seenIds.has(match.id)) {
        seenIds.add(match.id);
        resolved.push(toResolved(match));
      }
      continue;
    }

    const shownQuery = displayLabel(trimmed);
    if (exactNameMatches.length > 1) {
      const matches = exactNameMatches.map(toResolved);
      return {
        ok: false,
        code: "ambiguous_project",
        message: `Project name "${shownQuery}" is ambiguous; matching projects: ${formatMatches(matches)}. Pass the exact project id instead.`,
        matches,
      };
    }

    const closeMatches = liveProjects
      .filter((project) => {
        const key = nameKey(project.name);
        return key.includes(queryKey) || queryKey.includes(key);
      })
      .map(toResolved);

    if (closeMatches.length > 0) {
      return {
        ok: false,
        code: "project_not_found",
        message: `No project matches "${shownQuery}". Matching projects: ${formatMatches(closeMatches)}. Pass an exact project name or id.`,
        matches: closeMatches,
      };
    }

    const available = liveProjects.map(toResolved);
    return {
      ok: false,
      code: "project_not_found",
      message:
        available.length > 0
          ? `No project matches "${shownQuery}". Available projects: ${formatMatches(available)}. Pass an exact project name or id.`
          : `No project matches "${shownQuery}".`,
      ...(available.length > 0 ? { matches: available.slice(0, MAX_LISTED_PROJECTS) } : {}),
    };
  }

  const scope: ExportScope =
    resolved.length === 1
      ? { kind: "project", projectId: resolved[0].id }
      : { kind: "projects", projectIds: resolved.map((project) => project.id) };

  return {
    ok: true,
    projects: resolved,
    scope,
    selection: projectBundleSelection({ includeChats: scopeInput.includeChats }),
    flags: {
      includeDependencies: true,
      includeWorkspaceFiles: scopeInput.includeWorkspaceFiles !== false,
      includeAgentSkills: scopeInput.includeAgentSkills !== false,
      includeSecrets, // secret-scan-ok: a boolean flag name
      skipOnError: true,
    },
  };
}

/** Keeps only positive finite entity counts, matching `ManifestSummaryV7.counts`. */
export function nonZeroEntityCounts(
  counts: Partial<Record<EntityTypeV7, number>> | null | undefined,
): Partial<Record<EntityTypeV7, number>> {
  const out: Partial<Record<EntityTypeV7, number>> = {};
  if (!counts || typeof counts !== "object") {
    return out;
  }
  for (const [type, value] of Object.entries(counts) as Array<[EntityTypeV7, unknown]>) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      out[type] = Math.trunc(value);
    }
  }
  return out;
}
