import { useMemo } from "react";
import { useGateway } from "./hooks";

export type EntityType =
  | "agent"
  | "skill" // shared custom skills
  | "projectSkill" // project-owned skills and routed skill-data
  | "systemNote" // NOTES.md refinements on bundled system skills
  | "workspace"
  | "job"
  | "flow"
  | "flowProvider"
  | "memorySystem"
  | "scheduledTask"
  | "contactList"
  | "chat"
  | "projects";

export type ExportScope =
  | { kind: "project"; projectId: string }
  | { kind: "allProjects" }
  | { kind: "global" };

export interface Selection {
  agents?: "all" | string[];
  skills?: "all" | string[];
  projectSkills?: "all" | string[];
  systemNotes?: "all" | string[];
  workspaces?: "all" | string[];
  jobs?: "all" | string[];
  flows?: "all" | string[];
  flowProviders?: "all" | string[];
  memorySystems?: "all" | string[];
  scheduledTasks?: "all" | string[];
  contactLists?: "all" | string[];
  chats?: "all" | string[];
  /** Legacy V1 archives only. */
  projects?: "all" | string[];
}

export interface ExportFlags {
  includeDependencies: boolean;
  includeWorkspaceFiles: boolean;
  includeSecrets: boolean;
  /** Include an agent's per-agent skills (`<workspace>/skills/`). */
  includeAgentSkills?: boolean;
  skipOnError?: boolean;
}

export interface Candidate {
  id: string;
  name: string;
}

export type ExportStatus = "building" | "ready" | "failed" | "expired";
export type ImportStatus =
  | "uploading"
  | "staged"
  | "previewed"
  | "applying"
  | "applied"
  | "failed"
  | "needs_attention"
  | "cancelled";

export interface ExportRecord {
  id: string;
  createdAt: number;
  createdBy: string;
  selection: Selection;
  scope: ExportScope;
  flags: ExportFlags;
  status: ExportStatus;
  partCount: number | null;
  totalBytes: number | null;
  ttlExpiresAt: number | null;
  error: string | null;
}

export interface ExportPart {
  partNumber: number;
  filename: string;
  sha256: string;
  bytes: number;
  serveToken: string;
}

export interface ImportRecord {
  id: string;
  createdAt: number;
  createdBy: string;
  status: ImportStatus;
  exportId: string | null;
  partCount: number | null;
  partsReceived: number;
  appliedAt: number | null;
  diffJson: string | null;
  resolutionJson: string | null;
  error: string | null;
}

export interface EntityDiff {
  type: EntityType;
  id: string;
  name: string;
  action: "new" | "collision" | "missing_dep";
  missing?: string[];
  addedBy?: "selection" | "dependency";
  dependencyReason?: string;
}

export interface ImportDiff {
  platformVersionOk: boolean;
  schemaVersionOk: boolean;
  exportId: string;
  partCount: number;
  entities: EntityDiff[];
  schemaVersion: number;
  projectMappings: ProjectMappingProposal[];
  requiresTargetProject: boolean;
  projects: ManifestProject[];
}

export interface ManifestProject {
  sourceId: string;
  name: string;
  description: string | null;
  avatar?:
    | { kind: "default" }
    | { kind: "initials" }
    | { kind: "icon"; value: string }
    | { kind: "image"; value: string };
  avatarAsset?: {
    path: string;
    sha256: string;
    bytes: number;
  };
  /** Legacy v2 manifests written before project avatars. */
  icon?: string | null;
  isDefault: boolean;
}

export interface ProjectMappingProposal {
  sourceProjectId: string;
  status: "automatic" | "suggested" | "create" | "ambiguous";
  targetProjectId?: string;
  suggestedName?: string;
  candidates?: string[];
}

export type CollisionResolution = "overwrite" | "skip";

export interface ImportResolution {
  perEntity: Record<string, CollisionResolution>;
  missingDeps: "abort" | "skip";
  selectedEntityKeys?: string[];
  projectIdMap?: Record<string, string>;
  projectCreateNames?: Record<string, string>;
  entityIdMap?: Record<string, string>;
  targetProjectId?: string;
  linkExistingToProjects?: string[];
  expectedPlan?: ImportPlan;
}

export interface ImportPlan {
  projectIdMap: Record<string, string>;
  entityIdMap: Record<string, string>;
  entities: Array<{
    sourceKey: string;
    type: EntityType;
    sourceId: string;
    targetId: string;
    operation: "create" | "keep" | "overwrite" | "skip";
    addedBy: "selection" | "dependency";
    dependencyReason?: string;
  }>;
  memberships: Array<{
    sourceProjectId: string;
    targetProjectId: string;
    entityType: string;
    sourceEntityId: string;
    targetEntityId: string;
    mode: "add" | "set";
  }>;
  foldSourceConnections: Array<{
    sourceProjectId: string;
    foldProjectId: string;
    foldProjectSlug: string;
    sourceName: string;
    priority: number;
    targetProjectId: string;
    targetSourceId: string;
  }>;
  warnings: Array<{
    code: string;
    blocking: boolean;
    entityKey?: string;
    dependencyKey?: string;
    sourceProjectId?: string;
    targetId?: string;
    foldProjectId?: string;
    foldProjectSlug?: string;
    sourceName?: string;
    candidateSourceIds?: string[];
  }>;
}

export type AuditAction =
  | "export.start"
  | "export.ready"
  | "export.failed"
  | "export.download"
  | "export.delete"
  | "export.expired"
  | "import.upload"
  | "import.staged"
  | "import.preview"
  | "import.apply"
  | "import.cancel"
  | "import.needs_attention"
  | "import.failed";

export interface AuditEntry {
  id: number;
  at: number;
  actor: string;
  action: AuditAction;
  targetId: string;
  details: Record<string, unknown> | null;
}

export function useBackupApi() {
  const gw = useGateway();

  return useMemo(
    () => ({
      startExport: async (scope: ExportScope, selection: Selection, flags: ExportFlags) => {
        const res = await gw.request("backup.export.start", { scope, selection, flags });
        if (!res.ok) throw new Error(res.error?.message || "export start failed");
        return (res.payload as { exportId: string }).exportId;
      },

      getExportStatus: async (exportId: string) => {
        const res = await gw.request("backup.export.status", { exportId });
        if (!res.ok) return null;
        return res.payload as { export: ExportRecord; parts: ExportPart[] };
      },

      listExports: async (limit = 50, offset = 0) => {
        const res = await gw.request("backup.export.list", { limit, offset });
        if (!res.ok) return [];
        return (res.payload as { exports: ExportRecord[] }).exports;
      },

      listCandidates: async (type: EntityType, scope: ExportScope): Promise<Candidate[]> => {
        const res = await gw.request("backup.export.candidates", { type, scope });
        if (!res.ok) return [];
        return (res.payload as { items: Candidate[] }).items;
      },

      deleteExport: async (exportId: string) => {
        const res = await gw.request("backup.export.delete", { exportId });
        return res.ok;
      },

      rerunExport: async (exportId: string) => {
        const res = await gw.request("backup.export.rerun", { exportId });
        if (!res.ok) throw new Error(res.error?.message || "rerun failed");
        return (res.payload as { exportId: string }).exportId;
      },

      createImport: async () => {
        const res = await gw.request("backup.import.create");
        if (!res.ok) throw new Error(res.error?.message || "import create failed");
        return res.payload as {
          importId: string;
          uploadTarget: { type: "backup-import"; importId: string };
        };
      },

      getImportStatus: async (importId: string) => {
        const res = await gw.request("backup.import.status", { importId });
        if (!res.ok) return null;
        return (res.payload as { import: ImportRecord }).import;
      },

      previewImport: async (importId: string) => {
        const res = await gw.request("backup.import.preview", { importId });
        if (!res.ok) throw new Error(res.error?.message || "preview failed");
        return (res.payload as { diff: ImportDiff }).diff;
      },

      applyImport: async (importId: string, resolution: ImportResolution) => {
        const res = await gw.request("backup.import.apply", { importId, resolution });
        if (!res.ok) throw new Error(res.error?.message || "apply failed");
        return res.payload as { applied: number; skipped: number };
      },

      planImport: async (importId: string, resolution: ImportResolution) => {
        const res = await gw.request("backup.import.plan", { importId, resolution });
        if (!res.ok) throw new Error(res.error?.message || "plan failed");
        return (res.payload as { plan: ImportPlan | null }).plan;
      },

      cancelImport: async (importId: string) => {
        const res = await gw.request("backup.import.cancel", { importId });
        return res.ok;
      },

      listAudit: async (limit = 100, offset = 0, filter?: { action?: AuditAction; targetId?: string }) => {
        const res = await gw.request("backup.audit.list", { limit, offset, ...filter });
        if (!res.ok) return [];
        return (res.payload as { entries: AuditEntry[] }).entries;
      },
    }),
    [gw],
  );
}
