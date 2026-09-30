// Runtime RPC methods for backup export/import/audit.
//
// Wire into plugin/index.ts register() with:
//   import { registerBackupGatewayMethods } from "./src/backup/gateway.js";
//   registerBackupGatewayMethods(api, { platformVersion });

import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { listAudit, type AuditAction } from "./audit.js";
import { writeAudit } from "./audit.js";
import type {
  ExportEstimateRequest,
  ExportEstimateResponse,
  ExportStartResponse,
  ImportApplyRequest,
  ImportApplyResponse,
  ImportCreateRequest,
  ImportCreateResponse,
  ImportGoLiveRequest,
  ImportGoLiveResponse,
  ImportPlanRequest,
  ImportPlanResponse,
  ImportPreviewRequest,
  ImportPreviewResponse,
  ImportStatusResponse,
  ImportUnlockResponse,
} from "./full-contracts.js";
import {
  SELECTION_KEY_BY_TYPE,
  type EntityType,
  type ExportFlags,
  type ExportScope,
  type Selection,
} from "./manifest.js";
import { registerBackupMoveGatewayMethods } from "./move/gateway.js";
import { DEFAULT_PART_BYTES, discardPreparedSet, preparedSetStatus } from "./prepared-set.js";
import { REAUTH_REFUSAL_MESSAGES, signedInUserId, verifyReauthProof, type ReauthClient } from "./reauth.js";
import { deleteExport, getExport, listExports, getImport } from "./registry.js";
import { buildImportStatusResponse } from "./restore-state.js";
import { configureScheduledTaskAdapter, type ScheduledTaskAdapter } from "./scheduled-task-adapter.js";
import { captureExportProjectGraph, scopeEligibleIds, validateExportScope, type SelectionExclusions } from "./scope.js";

interface GatewayApi {
  registerGatewayMethod: (
    name: string,
    handler: (ctx: {
      params?: Record<string, unknown>;
      respond: (ok: boolean, payload?: unknown, error?: { code: string; message: string }) => void;
      connection?: { principal?: { id?: string } };
      /** The requesting gateway connection: what core handlers actually receive (`connection` is never set there). */
      client?: ReauthClient | null;
      context?: { cron?: ScheduledTaskAdapter };
    }) => void | Promise<void>,
  ) => void;
}

export interface BackupGatewayOptions {
  platformVersion: string;
}

// Export and import load on a handler's first call: see `gateway.runtime.ts`.
const loadBackupRuntime = createLazyRuntimeModule(() => import("./gateway.runtime.js"));

function configureBackupRuntime(context?: { cron?: ScheduledTaskAdapter }): void {
  if (context?.cron) {
    configureScheduledTaskAdapter(context.cron);
  }
}

/** A backup that carries secrets, or the whole instance, asks for the password again (`ExportStartRequest.reauth`). */
function needsReauth(scope: ExportScope, flags: ExportFlags): boolean {
  return flags.includeSecrets || scope.kind === "instance";
}

export function registerBackupGatewayMethods(api: GatewayApi, options: BackupGatewayOptions): void {
  const { platformVersion } = options;

  // -------------------------------------------------------------------------
  // Export
  // -------------------------------------------------------------------------

  api.registerGatewayMethod("backup.export.start", async ({ params, respond, connection, client, context }) => {
    configureBackupRuntime(context);
    let actor = connection?.principal?.id ?? "unknown";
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
    // A backup that carries secrets, or everything, asks for the password again.
    if (needsReauth(scope, flags)) {
      const reauth = await verifyReauthProof({ proof: params?.reauth, client });
      if (!reauth.ok) {
        respond(false, undefined, { code: reauth.refusal, message: REAUTH_REFUSAL_MESSAGES[reauth.refusal] });
        return;
      }
      actor = reauth.userId;
    }
    const { startBackup, BackupStartError } = await import("./full-backup.js");
    try {
      const response: ExportStartResponse = await startBackup({
        actor,
        scope,
        selection: params?.selection as Selection | undefined,
        ...(params?.exclude ? { exclude: params.exclude as SelectionExclusions } : {}),
        flags,
        platformVersion,
        ...(typeof params?.passphrase === "string" ? { passphrase: params.passphrase } : {}),
      });
      respond(true, response);
    } catch (err) {
      respond(false, undefined, {
        code: err instanceof BackupStartError ? err.code : "start_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // What the Backup tab says before the button is pressed: counts, bytes,
  // parts, free space and the mode the prepared set would use (estimate.ts).
  api.registerGatewayMethod("backup.export.estimate", async ({ params, respond, context }) => {
    configureBackupRuntime(context);
    const scope = params?.scope as ExportEstimateRequest["scope"] | undefined;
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
      const { estimateExport, preparedSetPlanner } = await import("./estimate.js");
      const { response } = await estimateExport(
        { scope, selection: params?.selection as ExportEstimateRequest["selection"], flags },
        { plan: preparedSetPlanner(), partBytes: DEFAULT_PART_BYTES },
      );
      const payload: ExportEstimateResponse = response;
      respond(true, payload);
    } catch (err) {
      respond(false, undefined, {
        code: "estimate_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // The prepared set as the contract's `ExportStatusResponse` (mode, phase,
  // progress, every part with its state and live link, the manifest's link),
  // plus the record and each part's serve token for the Backups page until it
  // reads `downloadUrl`. `skipped` is what the export deliberately left out: an
  // operator looking at a finished export should see it is not a complete
  // picture without opening the audit tab.
  api.registerGatewayMethod("backup.export.status", async ({ params, respond }) => {
    const id = textFromUnknown(params?.exportId ?? "");
    const rec = getExport(id);
    const status = rec ? await preparedSetStatus(id) : null;
    if (!rec || !status) {
      respond(false, undefined, { code: "not_found", message: "export not found" });
      return;
    }
    respond(true, {
      ...status,
      export: rec,
      parts: status.parts.map((part) => ({
        ...part,
        serveToken: part.downloadUrl ? (part.downloadUrl.split("/")[2] ?? "") : "", // secret-scan-ok: a link id, not a credential
      })),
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
      const typeSelection = { [selectionKey]: "all" } as Selection;
      validateExportScope(scope, typeSelection);
      const graph = captureExportProjectGraph(scope);
      // Global types and the whole-instance scope list every item; a project scope its members.
      const eligible = scopeEligibleIds(scope, typeSelection, graph)?.[type];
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
    // Withdraw the links and delete the parts, then the rows: a deleted export
    // must not stay downloadable, nor leave its parts on the volume.
    discardPreparedSet(id);
    deleteExport(id);
    const actor = connection?.principal?.id ?? "unknown";
    writeAudit(actor, "export.delete", id);
    respond(true, { ok: true });
  });

  // A re-run takes the same path and the same checks as a new backup: the
  // passphrase is never kept, so a re-run of an encrypted one asks for it again.
  api.registerGatewayMethod("backup.export.rerun", async ({ params, respond, connection, client, context }) => {
    configureBackupRuntime(context);
    const id = textFromUnknown(params?.exportId ?? "");
    const rec = getExport(id);
    if (!rec) {
      respond(false, undefined, { code: "not_found", message: "export not found" });
      return;
    }
    let actor = connection?.principal?.id ?? "unknown";
    if (needsReauth(rec.scope, rec.flags)) {
      const reauth = await verifyReauthProof({ proof: params?.reauth, client });
      if (!reauth.ok) {
        respond(false, undefined, { code: reauth.refusal, message: REAUTH_REFUSAL_MESSAGES[reauth.refusal] });
        return;
      }
      actor = reauth.userId;
    }
    const { startBackup, BackupStartError } = await import("./full-backup.js");
    try {
      const response: ExportStartResponse = await startBackup({
        actor,
        scope: rec.scope,
        selection: rec.selection,
        ...(rec.exclude ? { exclude: rec.exclude } : {}),
        flags: rec.flags,
        platformVersion,
        ...(typeof params?.passphrase === "string" ? { passphrase: params.passphrase } : {}),
      });
      respond(true, response);
    } catch (err) {
      respond(false, undefined, {
        code: err instanceof BackupStartError ? err.code : "start_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // -------------------------------------------------------------------------
  // Import
  // -------------------------------------------------------------------------

  // `expectedBytes` (the sum of the parts about to be sent) lets the server
  // refuse before anything moves, under the same storage policy each part's
  // upload is admitted by; `freeBytes` is what the staging area has now.
  api.registerGatewayMethod("backup.import.create", async ({ params, respond, connection }) => {
    const { checkImportFits, createImportRecord, stagingFreeBytes } = await loadBackupRuntime();
    const request = (params ?? {}) as ImportCreateRequest;
    const expectedBytes = typeof request.expectedBytes === "number" ? request.expectedBytes : undefined;
    if (expectedBytes !== undefined && (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0)) {
      respond(false, undefined, {
        code: "invalid_request",
        message: "expectedBytes must be a byte count",
      });
      return;
    }
    if (expectedBytes !== undefined) {
      const fits = await checkImportFits(expectedBytes);
      if (!fits.ok) {
        const freeBytes = await stagingFreeBytes();
        respond(false, undefined, {
          code: "insufficient_storage",
          message: `This backup needs ${expectedBytes} bytes to upload and ${freeBytes ?? "an unknown number of"} bytes are free: ${fits.detail}`,
        });
        return;
      }
    }
    const actor = connection?.principal?.id ?? "unknown";
    const rec = createImportRecord(actor);
    const response: ImportCreateResponse & {
      uploadTarget: { type: "backup-import"; importId: string };
    } = {
      importId: rec.id,
      uploadTarget: { type: "backup-import", importId: rec.id },
      freeBytes: (await stagingFreeBytes()) ?? 0,
    };
    respond(true, response);
  });

  // The Restore tab follows one import through this: phase, progress, the
  // preview summary with its blockers, the hold and the Finish setting up
  // checklist (`ImportStatusResponse`).
  api.registerGatewayMethod("backup.import.status", async ({ params, respond }) => {
    const id = textFromUnknown(params?.importId ?? "");
    const rec = getImport(id);
    if (!rec) {
      respond(false, undefined, { code: "not_found", message: "import not found" });
      return;
    }
    const { listImportParts } = await loadBackupRuntime();
    respond(true, {
      ...(await buildImportStatusResponse(rec)),
      parts: listImportParts(id),
    } satisfies ImportStatusResponse);
  });

  // Preview and apply run in the background and return at once: a full
  // backup's take minutes, and the browser gives up on a request after 30
  // seconds. Progress and the result land in backup.import.status.
  api.registerGatewayMethod("backup.import.preview", async ({ params, respond, context }) => {
    const { startPreview } = await loadBackupRuntime();
    configureBackupRuntime(context);
    const request = (params ?? {}) as Partial<ImportPreviewRequest>;
    try {
      startPreview(textFromUnknown(request.importId ?? ""));
      respond(true, { started: true } satisfies ImportPreviewResponse);
    } catch (err) {
      respond(false, undefined, {
        code: "preview_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  api.registerGatewayMethod("backup.import.plan", async ({ params, respond, context }) => {
    const { planImportV7 } = await loadBackupRuntime();
    configureBackupRuntime(context);
    const request = (params ?? {}) as Partial<ImportPlanRequest>;
    try {
      if (!request.resolution) {
        throw new Error("a resolution is required");
      }
      respond(
        true,
        planImportV7(textFromUnknown(request.importId ?? ""), request.resolution) satisfies ImportPlanResponse,
      );
    } catch (err) {
      respond(false, undefined, {
        code: "plan_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  api.registerGatewayMethod("backup.import.apply", async ({ params, respond, context, client }) => {
    const { startApply, RestoreRequestError } = await loadBackupRuntime();
    configureBackupRuntime(context);
    const request = (params ?? {}) as Partial<ImportApplyRequest>;
    const id = textFromUnknown(request.importId ?? "");
    try {
      const rec = getImport(id);
      if (!rec) {
        throw new RestoreRequestError("not_found", "import not found");
      }
      if (rec.status !== "previewed") {
        throw new RestoreRequestError("not_previewed", `import not previewed: ${rec.status}`);
      }
      if (!request.resolution || typeof request.planDigest !== "string") {
        throw new RestoreRequestError(
          "plan_required",
          "apply needs the resolution and the digest from backup.import.plan",
        );
      }
      // Every restore asks for the password again.
      const reauth = await verifyReauthProof({ proof: request.reauth, client: client as ReauthClient | undefined });
      if (!reauth.ok) {
        respond(false, undefined, { code: reauth.refusal, message: REAUTH_REFUSAL_MESSAGES[reauth.refusal] });
        return;
      }
      startApply(id, {
        resolution: request.resolution,
        planDigest: request.planDigest,
        actor: reauth.userId,
      });
      respond(true, { started: true } satisfies ImportApplyResponse);
    } catch (err) {
      respond(false, undefined, {
        code: "apply_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Go live: enable exactly what a full restore held.
  api.registerGatewayMethod("backup.import.golive", async ({ params, respond, context, client }) => {
    configureBackupRuntime(context);
    const request = (params ?? {}) as Partial<ImportGoLiveRequest>;
    try {
      const { goLive } = await import("./restore-golive.js");
      const actor = signedInUserId(client as ReauthClient | undefined) ?? "unknown";
      const answer = await goLive(textFromUnknown(request.importId ?? ""), actor);
      respond(true, answer satisfies ImportGoLiveResponse);
    } catch (err) {
      respond(false, undefined, {
        code: "golive_failed",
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
    if (rec.status === "applying") {
      respond(false, undefined, {
        code: "import_busy",
        message: "the restore is being applied; wait for it to finish",
      });
      return;
    }
    const { updateImportStatus } = await import("./registry.js");
    updateImportStatus(id, "cancelled");
    // A cancelled restore's parts are gigabytes nobody will read.
    const { discardImportStaging } = await loadBackupRuntime();
    discardImportStaging(id);
    // A cancelled import no longer needs its passphrase.
    (await import("./import-unlock.js")).forgetImportUnlock(id);
    const actor = connection?.principal?.id ?? "unknown";
    writeAudit(actor, "import.cancel", id);
    respond(true, { ok: true });
  });

  // The passphrase of an encrypted import: checked against a part's age header
  // (a staged part's, or the move listing's before any part arrives) and held in
  // memory for this import only (import-unlock.ts). Never logged, stored or echoed.
  api.registerGatewayMethod("backup.import.unlock", async ({ params, respond, connection, client }) => {
    const id = textFromUnknown(params?.importId ?? "");
    if (!getImport(id)) {
      respond(false, undefined, { code: "not_found", message: "import not found" });
      return;
    }
    const [{ unlockImport, UNLOCK_REFUSAL_MESSAGES }, { signedInUserId }] = await Promise.all([
      import("./import-unlock.js"),
      import("./reauth.js"),
    ]);
    try {
      const outcome = await unlockImport({
        importId: id,
        passphrase: params?.passphrase,
        ageHeaderBase64: params?.ageHeaderBase64,
        actor: signedInUserId(client) ?? connection?.principal?.id ?? "unknown",
      });
      if (outcome.ok) {
        const response: ImportUnlockResponse = { unlocked: true };
        respond(true, response);
      } else {
        respond(false, undefined, { code: outcome.refusal, message: UNLOCK_REFUSAL_MESSAGES[outcome.refusal] });
      }
    } catch {
      respond(false, undefined, { code: "unlock_failed", message: "The passphrase could not be checked." });
    }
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

  // The move between instances: backup.move.* on the old instance, backup.pull.* on the new.
  registerBackupMoveGatewayMethods(api);
}
