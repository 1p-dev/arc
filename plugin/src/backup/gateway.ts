// Gateway RPC methods for backup export/import/audit.
//
// Wire into plugin/index.ts register() with:
//   import { registerBackupGatewayMethods } from "./src/backup/gateway.js";
//   registerBackupGatewayMethods(api, { platformVersion });

import { serveFilePath } from "../tools/serve-file.js";
import { listAudit, type AuditAction } from "./audit.js";
import { startExport } from "./export.js";
import {
  applyImport,
  createImportRecord,
  previewImport,
  type ImportResolution,
} from "./import.js";
import type { EntityType, ExportFlags, Selection } from "./manifest.js";
import {
  deleteExport,
  getExport,
  listExports,
  listExportParts,
  getImport,
} from "./registry.js";
import { writeAudit } from "./audit.js";

interface GatewayApi {
  registerGatewayMethod: (
    name: string,
    handler: (ctx: {
      params?: Record<string, unknown>;
      respond: (ok: boolean, payload?: unknown, error?: { code: string; message: string }) => void;
      connection?: { principal?: { id?: string } };
    }) => void | Promise<void>,
  ) => void;
}

export interface BackupGatewayOptions {
  platformVersion: string;
}

const BACKUP_TTL_HOURS = 24;

export function registerBackupGatewayMethods(
  api: GatewayApi,
  options: BackupGatewayOptions,
): void {
  const { platformVersion } = options;

  // -------------------------------------------------------------------------
  // Export
  // -------------------------------------------------------------------------

  api.registerGatewayMethod("backup.export.start", async ({ params, respond, connection }) => {
    const actor = connection?.principal?.id ?? "unknown";
    const selection = (params?.selection ?? {}) as Selection;
    const flags = ((params?.flags as ExportFlags | undefined) ?? {
      includeDependencies: true,
      includeWorkspaceFiles: false,
      includeSecrets: false,
    }) as ExportFlags;
    const exportId = startExport({
      selection,
      flags,
      actor,
      platformVersion,
      ttlMs: BACKUP_TTL_HOURS * 60 * 60 * 1000,
      onPartFinalized: async ({ path, filename, bytes }) => {
        const served = serveFilePath(path, {
          filename,
          contentType: "application/zip",
          ttlMinutes: BACKUP_TTL_HOURS * 60,
          maxTtlMinutes: BACKUP_TTL_HOURS * 60,
        });
        void bytes;
        return { serveToken: served.token };
      },
    });
    respond(true, { exportId });
  });

  api.registerGatewayMethod("backup.export.status", async ({ params, respond }) => {
    const id = String(params?.exportId ?? "");
    const rec = getExport(id);
    if (!rec) {
      respond(false, undefined, { code: "not_found", message: "export not found" });
      return;
    }
    const parts = listExportParts(id).map((p) => ({
      partNumber: p.partNumber,
      filename: p.filename,
      sha256: p.sha256,
      bytes: p.bytes,
      serveToken: p.serveToken,
    }));
    respond(true, { export: rec, parts });
  });

  api.registerGatewayMethod("backup.export.list", async ({ params, respond }) => {
    const limit = Number(params?.limit ?? 50);
    const offset = Number(params?.offset ?? 0);
    respond(true, { exports: listExports(limit, offset) });
  });

  // Enumerate selectable items of a type for the export pickers (agents,
  // shared skills, system notes, jobs, flows, flow providers).
  api.registerGatewayMethod("backup.export.candidates", async ({ params, respond }) => {
    const type = String(params?.type ?? "") as EntityType;
    try {
      const { listEntityCandidates } = await import("./pack.js");
      respond(true, { items: await listEntityCandidates(type) });
    } catch (err) {
      respond(false, undefined, {
        code: "candidates_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  api.registerGatewayMethod("backup.export.delete", async ({ params, respond, connection }) => {
    const id = String(params?.exportId ?? "");
    const rec = getExport(id);
    if (!rec) {
      respond(false, undefined, { code: "not_found", message: "export not found" });
      return;
    }
    deleteExport(id);
    const actor = connection?.principal?.id ?? "unknown";
    writeAudit(actor, "export.delete", id);
    respond(true, { ok: true });
  });

  api.registerGatewayMethod("backup.export.rerun", async ({ params, respond, connection }) => {
    const id = String(params?.exportId ?? "");
    const rec = getExport(id);
    if (!rec) {
      respond(false, undefined, { code: "not_found", message: "export not found" });
      return;
    }
    const actor = connection?.principal?.id ?? "unknown";
    const newId = startExport({
      selection: rec.selection,
      flags: rec.flags,
      actor,
      platformVersion,
      ttlMs: BACKUP_TTL_HOURS * 60 * 60 * 1000,
      onPartFinalized: async ({ path, filename }) => {
        const served = serveFilePath(path, {
          filename,
          contentType: "application/zip",
          ttlMinutes: BACKUP_TTL_HOURS * 60,
          maxTtlMinutes: BACKUP_TTL_HOURS * 60,
        });
        return { serveToken: served.token };
      },
    });
    respond(true, { exportId: newId });
  });

  // -------------------------------------------------------------------------
  // Import
  // -------------------------------------------------------------------------

  api.registerGatewayMethod("backup.import.create", async ({ respond, connection }) => {
    const actor = connection?.principal?.id ?? "unknown";
    const rec = createImportRecord(actor);
    respond(true, {
      importId: rec.id,
      uploadTarget: { type: "backup-import", importId: rec.id },
    });
  });

  api.registerGatewayMethod("backup.import.status", async ({ params, respond }) => {
    const id = String(params?.importId ?? "");
    const rec = getImport(id);
    if (!rec) {
      respond(false, undefined, { code: "not_found", message: "import not found" });
      return;
    }
    respond(true, { import: rec });
  });

  api.registerGatewayMethod("backup.import.preview", async ({ params, respond }) => {
    const id = String(params?.importId ?? "");
    try {
      const diff = await previewImport(id);
      respond(true, { diff });
    } catch (err) {
      respond(false, undefined, {
        code: "preview_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  api.registerGatewayMethod("backup.import.apply", async ({ params, respond }) => {
    const id = String(params?.importId ?? "");
    const resolution = (params?.resolution ?? {
      perEntity: {},
      missingDeps: "abort",
    }) as ImportResolution;
    try {
      const result = await applyImport(id, resolution);
      respond(true, result);
    } catch (err) {
      respond(false, undefined, {
        code: "apply_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  api.registerGatewayMethod("backup.import.cancel", async ({ params, respond, connection }) => {
    const id = String(params?.importId ?? "");
    const rec = getImport(id);
    if (!rec) {
      respond(false, undefined, { code: "not_found", message: "import not found" });
      return;
    }
    const { updateImportStatus } = await import("./registry.js");
    updateImportStatus(id, "cancelled");
    const actor = connection?.principal?.id ?? "unknown";
    writeAudit(actor, "import.cancel", id);
    respond(true, { ok: true });
  });

  // -------------------------------------------------------------------------
  // Audit
  // -------------------------------------------------------------------------

  api.registerGatewayMethod("backup.audit.list", async ({ params, respond }) => {
    const limit = Number(params?.limit ?? 100);
    const offset = Number(params?.offset ?? 0);
    const action = params?.action as AuditAction | undefined;
    const targetId = params?.targetId as string | undefined;
    respond(true, { entries: listAudit(limit, offset, { action, targetId }) });
  });
}
