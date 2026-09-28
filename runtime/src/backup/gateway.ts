// Runtime RPC methods for backup export/import/audit.
//
// Wire into plugin/index.ts register() with:
//   import { registerBackupGatewayMethods } from "./src/backup/gateway.js";
//   registerBackupGatewayMethods(api, { platformVersion });

import { serveFilePath } from "../agents/tools/serve-file.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { listAudit, type AuditAction } from "./audit.js";
import { writeAudit } from "./audit.js";
import type { ImportResolution } from "./import.js";
import {
  SELECTION_KEY_BY_TYPE,
  type EntityType,
  type ExportFlags,
  type ExportScope,
  type Selection,
} from "./manifest.js";
import { deleteExport, getExport, listExports, listExportParts, getImport } from "./registry.js";
import { configureScheduledTaskAdapter, type ScheduledTaskAdapter } from "./scheduled-task-adapter.js";
import {
  captureExportProjectGraph,
  eligibleIdsByEntityType,
  validateExportScope,
  validateSelectionAgainstProjectGraph,
} from "./scope.js";

interface GatewayApi {
  registerGatewayMethod: (
    name: string,
    handler: (ctx: {
      params?: Record<string, unknown>;
      respond: (ok: boolean, payload?: unknown, error?: { code: string; message: string }) => void;
      connection?: { principal?: { id?: string } };
      context?: { cron?: ScheduledTaskAdapter };
    }) => void | Promise<void>,
  ) => void;
}

export interface BackupGatewayOptions {
  platformVersion: string;
}

const BACKUP_TTL_HOURS = 24;

// Export and import load on a handler's first call: see `gateway.runtime.ts`.
const loadBackupRuntime = createLazyRuntimeModule(() => import("./gateway.runtime.js"));

function configureBackupRuntime(context?: { cron?: ScheduledTaskAdapter }): void {
  if (context?.cron) {
    configureScheduledTaskAdapter(context.cron);
  }
}

export function registerBackupGatewayMethods(api: GatewayApi, options: BackupGatewayOptions): void {
  const { platformVersion } = options;

  // -------------------------------------------------------------------------
  // Export
  // -------------------------------------------------------------------------

  api.registerGatewayMethod("backup.export.start", async ({ params, respond, connection, context }) => {
    const { startExport } = await loadBackupRuntime();
    configureBackupRuntime(context);
    const actor = connection?.principal?.id ?? "unknown";
    const selection = (params?.selection ?? {}) as Selection;
    const scope = params?.scope as ExportScope | undefined;
    if (!scope) {
      respond(false, undefined, { code: "scope_required", message: "export scope is required" });
      return;
    }
    const flags = (params?.flags as ExportFlags | undefined) ?? {
      includeDependencies: true,
      includeWorkspaceFiles: false,
      includeSecrets: false,
    };
    try {
      validateExportScope(scope, selection);
      const graph = captureExportProjectGraph(scope);
      if (scope.kind !== "global") {
        validateSelectionAgainstProjectGraph(selection, graph);
      }
    } catch (err) {
      respond(false, undefined, {
        code: "invalid_scope",
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    const exportId = startExport({
      selection,
      scope,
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
          // The export part was written for this download and goes with it.
          ownsFile: true,
          servedFor: "backup export",
        });
        void bytes;
        return { serveToken: served.token };
      },
    });
    respond(true, { exportId });
  });

  api.registerGatewayMethod("backup.export.status", async ({ params, respond }) => {
    const id = textFromUnknown(params?.exportId ?? "");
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
    // What the export deliberately left out, read back from the ledger entry
    // the run wrote. An operator looking at a finished export should be able to
    // see it is not a complete picture without opening the audit tab: an empty
    // skill directory is skipped now rather than aborting the whole export, and
    // a silent skip in a BACKUP is the wrong kind of quiet.
    const ready = listAudit(1, 0, { action: "export.ready", targetId: id })[0];
    const skipped = ready?.details?.skipped;
    respond(true, {
      export: rec,
      parts,
      ...(Array.isArray(skipped) && skipped.length > 0 ? { skipped } : {}),
    });
  });

  api.registerGatewayMethod("backup.export.list", async ({ params, respond }) => {
    const limit = Number(params?.limit ?? 50);
    const offset = Number(params?.offset ?? 0);
    respond(true, { exports: listExports(limit, offset) });
  });

  // Enumerate selectable items of a type for the export pickers (agents,
  // shared skills, system notes, jobs, flows, flow providers).
  api.registerGatewayMethod("backup.export.candidates", async ({ params, respond, context }) => {
    configureBackupRuntime(context);
    const type = textFromUnknown(params?.type ?? "") as EntityType;
    const scope = params?.scope as ExportScope | undefined;
    if (!scope) {
      respond(false, undefined, { code: "scope_required", message: "export scope is required" });
      return;
    }
    try {
      const { listEntityCandidates } = await import("./pack.js");
      const selectionKey = SELECTION_KEY_BY_TYPE[type];
      if (!selectionKey) {
        throw new Error(`unknown backup entity type: ${type}`);
      }
      validateExportScope(scope, { [selectionKey]: "all" } as Selection);
      const graph = captureExportProjectGraph(scope);
      const eligible = scope.kind === "global" ? undefined : eligibleIdsByEntityType(graph)[type];
      const items = await listEntityCandidates(type, {
        projectIds: graph.projects.map((project) => project.sourceId),
      });
      respond(true, { items: eligible ? items.filter((item) => eligible.has(item.id)) : items });
    } catch (err) {
      respond(false, undefined, {
        code: "candidates_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  api.registerGatewayMethod("backup.export.delete", async ({ params, respond, connection }) => {
    const id = textFromUnknown(params?.exportId ?? "");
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

  api.registerGatewayMethod("backup.export.rerun", async ({ params, respond, connection, context }) => {
    const { startExport } = await loadBackupRuntime();
    configureBackupRuntime(context);
    const id = textFromUnknown(params?.exportId ?? "");
    const rec = getExport(id);
    if (!rec) {
      respond(false, undefined, { code: "not_found", message: "export not found" });
      return;
    }
    const actor = connection?.principal?.id ?? "unknown";
    const newId = startExport({
      selection: rec.selection,
      scope: rec.scope,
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
          // The export part was written for this download and goes with it.
          ownsFile: true,
          servedFor: "backup export",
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
    const { createImportRecord } = await loadBackupRuntime();
    const actor = connection?.principal?.id ?? "unknown";
    const rec = createImportRecord(actor);
    respond(true, {
      importId: rec.id,
      uploadTarget: { type: "backup-import", importId: rec.id },
    });
  });

  api.registerGatewayMethod("backup.import.status", async ({ params, respond }) => {
    const id = textFromUnknown(params?.importId ?? "");
    const rec = getImport(id);
    if (!rec) {
      respond(false, undefined, { code: "not_found", message: "import not found" });
      return;
    }
    respond(true, { import: rec });
  });

  api.registerGatewayMethod("backup.import.preview", async ({ params, respond, context }) => {
    const { previewImport } = await loadBackupRuntime();
    configureBackupRuntime(context);
    const id = textFromUnknown(params?.importId ?? "");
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

  api.registerGatewayMethod("backup.import.apply", async ({ params, respond, context }) => {
    const { applyImport } = await loadBackupRuntime();
    configureBackupRuntime(context);
    const id = textFromUnknown(params?.importId ?? "");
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

  api.registerGatewayMethod("backup.import.plan", async ({ params, respond, context }) => {
    const { planImport } = await loadBackupRuntime();
    configureBackupRuntime(context);
    const id = textFromUnknown(params?.importId ?? "");
    const resolution = (params?.resolution ?? {
      perEntity: {},
      missingDeps: "abort",
    }) as ImportResolution;
    try {
      respond(true, { plan: planImport(id, resolution) });
    } catch (err) {
      respond(false, undefined, {
        code: "plan_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  api.registerGatewayMethod("backup.import.cancel", async ({ params, respond, connection }) => {
    const id = textFromUnknown(params?.importId ?? "");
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
