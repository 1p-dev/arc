// The export half of the `import-export` toolset (plan arc-arc
// plans/agent-backup-move/05-export.md, decision D-1207):
//
//   backup_export          starts a whole-set backup for a move or a workspace folder,
//                          minting any unlock/move codes straight into the operator's Vault
//   backup_export_discard  discards a prepared backup and revokes its move code
//
// Owner-only + call-time inside-turn gate (`exportTurnRefusal`): runs only on the
// operator's own turn in their chat on this Arc; hosted chats, remote/passed-on work,
// channel strangers, sandboxed agents and coding harness sessions are refused.
// Never accepts a user/agent passphrase, never returns secret values or serve links.

import type { AnyAgentTool } from "../../agents/tools/common.js";
import { errorResult, jsonResult } from "../../agents/tools/common.js";
import type { OperatorDeviceTurn } from "../../agents/tools/policy/operator-devices.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import type { VaultToolContext } from "../../vault/access.js";
import type { WorkspaceCallerContext } from "../../workspaces/access.js";
import type { Selection } from "../manifest.js";
import type { SelectionExclusions } from "../scope.js";
import type {
  ChosenExportScopeInput,
  ExportDeliveryTarget,
  ExportScopeInput,
  ProjectsExportScopeInput,
} from "./export-run.js";
import { exportTurnRefusal, type ExportTurnGateDeps } from "./export-turn-gate.js";

const loadRuntime = createLazyRuntimeModule(() => import("./export-tools.runtime.js"));

const SKILL_HINT = "Load the import-export skill before the first call.";

export type ExportToolContext = {
  sessionKey?: string;
  agentId?: string;
  senderIsOwner?: boolean;
  operatorDeviceTurn?: OperatorDeviceTurn;
  platformVersion: string;
  vault?: VaultToolContext;
  workspaceCaller?: WorkspaceCallerContext;
  /** Test seam for the turn gate. */
  turnGateDeps?: ExportTurnGateDeps;
};

function actorOf(ctx: ExportToolContext): string {
  return `agent:${ctx.agentId ?? "main"}`;
}

function text(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  return typeof value === "string" ? value.trim() : "";
}

function parseProjectsScope(obj: Record<string, unknown>): ProjectsExportScopeInput | null {
  if (!Array.isArray(obj.projects) || obj.projects.length === 0) {
    return null;
  }
  const projects: string[] = [];
  for (const entry of obj.projects) {
    if (typeof entry !== "string") {
      return null;
    }
    projects.push(entry);
  }
  return {
    kind: "projects",
    projects,
    ...(typeof obj.includeWorkspaceFiles === "boolean" ? { includeWorkspaceFiles: obj.includeWorkspaceFiles } : {}),
    ...(typeof obj.includeAgentSkills === "boolean" ? { includeAgentSkills: obj.includeAgentSkills } : {}),
    ...(typeof obj.includeChats === "boolean" ? { includeChats: obj.includeChats } : {}),
  };
}

function parseObjectScope(raw: unknown): ChosenExportScopeInput | ProjectsExportScopeInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.kind === "projects") {
    return parseProjectsScope(obj);
  }
  const kind = obj.kind === "project" ? "project" : obj.kind === "allProjects" ? "allProjects" : null;
  if (!kind) {
    return null;
  }
  const selection = obj.selection;
  if (!selection || typeof selection !== "object" || Array.isArray(selection)) {
    return null;
  }
  const exclude =
    obj.exclude && typeof obj.exclude === "object" && !Array.isArray(obj.exclude)
      ? (obj.exclude as SelectionExclusions)
      : undefined;
  return {
    kind,
    ...(typeof obj.projectId === "string" ? { projectId: obj.projectId.trim() } : {}),
    selection: selection as Selection,
    ...(exclude ? { exclude } : {}),
    ...(typeof obj.includeDependencies === "boolean" ? { includeDependencies: obj.includeDependencies } : {}),
    ...(typeof obj.includeWorkspaceFiles === "boolean" ? { includeWorkspaceFiles: obj.includeWorkspaceFiles } : {}),
    ...(typeof obj.includeAgentSkills === "boolean" ? { includeAgentSkills: obj.includeAgentSkills } : {}),
  };
}

function exportRemedy(code: string): string {
  switch (code) {
    case "vault_unavailable":
      return "Unlock or configure this Arc's Vault first, then call backup_export again.";
    case "no_public_address":
      return 'This Arc has no public HTTPS address for a move: call backup_export with for: "file" and a workspace folder instead.';
    case "wont_fit":
      return "Free disk space on this Arc or export a smaller chosen selection so the whole set fits on disk, then call backup_export again.";
    case "in_progress":
      return "Wait for the running backup to finish with backup_status, or discard it with backup_export_discard.";
    case "workspace_not_found":
    case "workspace_inaccessible":
      return "List accessible workspaces with workspace_list, then call backup_export with a writable workspaceId and relative folder.";
    case "encrypted_required":
      return 'Start a fresh backup_export with for: "file" so the exported parts are encrypted with a Vault unlock code.';
    case "unsafe_path":
    case "protected_path":
      return "Choose a plain relative folder inside an ordinary workspace (no '..', symlinks or runtime folders) and call backup_export again.";
    case "file_exists":
      return "Choose an empty or fresh folder inside the workspace so existing export files are not overwritten, then call backup_export again.";
    case "not_found":
      return "Find the exportId with backup_status and call again.";
    case "built_on_other_version":
      return "This export was prepared on a different Arc build. Call backup_export again with scope to make a fresh export, and discard the old one with backup_export_discard.";
    case "project_not_found":
      return 'Check the exact project name or id and call backup_export again with scope: { kind: "projects", projects: ["<id or exact name>"] }.';
    case "ambiguous_project":
      return 'Pass the exact project id from the matching projects list in scope: { kind: "projects", projects: ["<project-id>"] }.';
    case "not_ready":
      return "Follow the export with backup_status until it finishes, then call backup_export with exportId if needed.";
    default:
      return "Check backup_status and fix the reported issue before calling backup_export again.";
  }
}

function vaultCarryGuidance(params: {
  forTarget: ExportDeliveryTarget;
  unlockTitle?: string;
  moveTitle?: string;
  delivery: "pending" | "ready";
}): string {
  const names = [params.moveTitle, params.unlockTitle].filter((n): n is string => Boolean(n));
  if (params.forTarget === "move") {
    if (params.delivery === "ready" && names.length > 0) {
      return `Tell the user: the codes are in your Vault as ${names.map((n) => `"${n}"`).join(" and ")}; open them there and paste them (or save them as Vault items) on the new Arc. Never repeat secret values.`;
    }
    if (params.unlockTitle) {
      return `Follow the backup with backup_status (or wait for the end notice). The unlock code is in the operator's Vault as "${params.unlockTitle}"; the move code will be added to their Vault once the parts are ready.`;
    }
    return "Follow the backup with backup_status (or wait for the end notice); the move code will be added to the operator's Vault once the parts are ready.";
  }
  if (params.delivery === "ready") {
    return params.unlockTitle
      ? `The backup parts are written in the workspace folder. Tell the user the unlock code is in their Vault as "${params.unlockTitle}" to open and carry to the destination Arc.`
      : "The backup parts are written in the workspace folder and ready to hand over.";
  }
  return params.unlockTitle
    ? `Follow the backup with backup_status (or wait for the end notice); parts will be written to the workspace folder when ready. The unlock code is in the operator's Vault as "${params.unlockTitle}".`
    : "Follow the backup with backup_status (or wait for the end notice); parts will be written to the workspace folder when ready.";
}

export function createBackupExportTool(ctx: ExportToolContext): AnyAgentTool {
  return {
    name: "backup_export",
    label: "Export a backup",
    ownerOnly: true,
    description:
      'Starts a whole-set backup export on this Arc for a move ("move") or to write encrypted parts into a workspace folder ("file"), or mints a fresh move code / writes encrypted files for an already-ready exportId. When includeSecrets is true or for is "file", the tool mints the unlock code (and for a move, the 1-hour move code once parts are ready) directly into the operator\'s Vault and returns only Vault references, never values or download links. ' +
      SKILL_HINT,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["for"],
      properties: {
        scope: {
          description:
            'What to export: "full" for a full instance backup, { kind: "projects", projects: ["<id or exact name>", ...], includeWorkspaceFiles?, includeAgentSkills?, includeChats? } for one or more whole projects, or { kind: "allProjects" | "project", projectId?, selection, exclude?, includeDependencies?, includeWorkspaceFiles?, includeAgentSkills? } for chosen items. Omit only when passing exportId to mint a fresh move code or write files for a ready export.',
          oneOf: [
            { type: "string", enum: ["full"] },
            {
              type: "object",
              additionalProperties: false,
              required: ["kind", "projects"],
              properties: {
                kind: { type: "string", enum: ["projects"] },
                projects: {
                  type: "array",
                  minItems: 1,
                  items: { type: "string" },
                  description: "Project ids or exact project names to export with everything each project holds.",
                },
                includeWorkspaceFiles: { type: "boolean" },
                includeAgentSkills: { type: "boolean" },
                includeChats: { type: "boolean" },
              },
            },
            {
              type: "object",
              additionalProperties: false,
              required: ["kind", "selection"],
              properties: {
                kind: { type: "string", enum: ["allProjects", "project"] },
                projectId: { type: "string" },
                selection: { type: "object" },
                exclude: { type: "object" },
                includeDependencies: { type: "boolean" },
                includeWorkspaceFiles: { type: "boolean" },
                includeAgentSkills: { type: "boolean" },
              },
            },
          ],
        },
        exportId: {
          type: "string",
          description:
            "An already-ready exportId to mint a fresh move code for (revoking any earlier code) or write parts into a workspace folder, without re-packing.",
        },
        includeSecrets: {
          type: "boolean",
          description:
            "Include Vault secrets and credentials. When true, the tool mints a random unlock code straight into the operator's Vault and encrypts every part; defaults to false.",
        },
        for: {
          type: "string",
          enum: ["move", "file"],
          description:
            '"move" keeps every part until pulled or discarded and mints a 1-hour move code into the operator\'s Vault when parts are ready; "file" writes the finished parts into the named workspace folder.',
        },
        workspaceId: {
          type: "string",
          description: 'Required with for: "file" — the workspace UUID where finished parts will be written.',
        },
        folder: {
          type: "string",
          description:
            'Required with for: "file" — relative folder path inside the workspace ("" for its root); symlinks, ".." and protected paths are refused.',
        },
      },
    },
    async execute(_toolCallId, rawParams) {
      const refusal = exportTurnRefusal(ctx, ctx.turnGateDeps);
      if (refusal) {
        return errorResult({
          tool: "backup_export",
          kind: "policy",
          message: refusal.message,
          details: { code: refusal.code },
        });
      }
      const params = (rawParams ?? {}) as Record<string, unknown>;
      const forTarget = params.for;
      if (forTarget !== "move" && forTarget !== "file") {
        return errorResult({
          tool: "backup_export",
          kind: "unsupported",
          message: 'for must be "move" or "file".',
          remedy: 'Call backup_export with for set to "move" or "file".',
        });
      }
      const exportId = text(params, "exportId") || undefined;
      let scope: ExportScopeInput | undefined;
      if (params.scope !== undefined) {
        if (params.scope === "full") {
          scope = "full";
        } else {
          const parsed = parseObjectScope(params.scope);
          if (!parsed) {
            return errorResult({
              tool: "backup_export",
              kind: "unsupported",
              message:
                'scope must be "full", { kind: "projects", projects: ["<id or name>"] }, or { kind: "allProjects" | "project", selection }.',
              remedy:
                'Pass scope: "full", scope: { kind: "projects", projects: ["<id or exact name>"] }, or a valid chosen-items scope object.',
            });
          }
          scope = parsed;
        }
      }
      const includeSecrets = params.includeSecrets === true; // secret-scan-ok: boolean parameter flag, not a credential
      const runtime = await loadRuntime();
      const outcome = await runtime.startAgentExport({
        ...(scope ? { scope } : {}),
        ...(exportId ? { exportId } : {}),
        includeSecrets, // secret-scan-ok: a boolean flag name
        for: forTarget,
        ...(typeof params.workspaceId === "string" ? { workspaceId: params.workspaceId } : {}),
        ...(typeof params.folder === "string" ? { folder: params.folder } : {}),
        actor: actorOf(ctx),
        sessionKey: ctx.sessionKey,
        platformVersion: ctx.platformVersion,
        vault: ctx.vault,
        workspaceCaller: ctx.workspaceCaller ?? { agentId: ctx.agentId, sessionKey: ctx.sessionKey },
      });
      if (!outcome.ok) {
        return errorResult({
          tool: "backup_export",
          kind:
            outcome.code === "protected_path" ||
            outcome.code === "unsafe_path" ||
            outcome.code === "workspace_inaccessible" ||
            outcome.code === "encrypted_required"
              ? "policy"
              : "unsupported",
          message: outcome.message,
          remedy: exportRemedy(outcome.code),
          details: { code: outcome.code, ...(outcome.matches ? { matches: outcome.matches } : {}) },
        });
      }
      return jsonResult({
        exportId: outcome.exportId,
        status: outcome.status,
        for: outcome.for,
        mode: outcome.mode,
        includesSecrets: outcome.includesSecrets, // secret-scan-ok: a flag name, not a credential
        encrypted: outcome.encrypted,
        delivery: outcome.delivery,
        ...(outcome.projects ? { projects: outcome.projects } : {}),
        ...(outcome.counts ? { counts: outcome.counts } : {}),
        ...(outcome.unlockCode ? { unlockCode: outcome.unlockCode } : {}),
        ...(outcome.moveCode ? { moveCode: outcome.moveCode } : {}),
        ...(outcome.workspaceId ? { workspaceId: outcome.workspaceId } : {}),
        ...(outcome.folder !== undefined ? { folder: outcome.folder } : {}),
        ...(outcome.files ? { files: outcome.files } : {}),
        next: vaultCarryGuidance({
          forTarget: outcome.for,
          unlockTitle: outcome.unlockCode?.title,
          moveTitle: outcome.moveCode?.title,
          delivery: outcome.delivery,
        }),
      });
    },
  };
}

export function createBackupExportDiscardTool(ctx: ExportToolContext): AnyAgentTool {
  return {
    name: "backup_export_discard",
    label: "Discard a backup export",
    ownerOnly: true,
    description:
      "Discards a prepared backup export, stops any in-flight preparation, deletes its parts on disk and revokes its move code. " +
      SKILL_HINT,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", description: "The backup export id to discard, from backup_export or backup_status." },
      },
    },
    async execute(_toolCallId, rawParams) {
      const refusal = exportTurnRefusal(ctx, ctx.turnGateDeps);
      if (refusal) {
        return errorResult({
          tool: "backup_export_discard",
          kind: "policy",
          message: refusal.message,
          details: { code: refusal.code },
        });
      }
      const params = (rawParams ?? {}) as Record<string, unknown>;
      const id = text(params, "id");
      const runtime = await loadRuntime();
      const outcome = await runtime.discardAgentExport({ id, actor: actorOf(ctx) });
      if (!outcome.ok) {
        return errorResult({
          tool: "backup_export_discard",
          kind: "unsupported",
          message: outcome.message,
          remedy: exportRemedy(outcome.code),
          details: { code: outcome.code },
        });
      }
      return jsonResult({
        exportId: outcome.exportId,
        status: outcome.status,
        moveRevoked: outcome.moveRevoked,
        next: "The prepared backup was removed and any move code revoked.",
      });
    },
  };
}

export function createExportTools(ctx: ExportToolContext): AnyAgentTool[] {
  return [createBackupExportTool(ctx), createBackupExportDiscardTool(ctx)];
}
