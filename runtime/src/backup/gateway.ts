// Runtime RPC methods for backup export/import/audit.
//
// Wire into plugin/index.ts register() with:
//   import { registerBackupGatewayMethods } from "./src/backup/gateway.js";
//   registerBackupGatewayMethods(api, { platformVersion });

import { ADMIN_SCOPE } from "../gateway/method-scopes.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { textFromUnknown } from "../shared/unknown-text.js";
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
import { registerBackupPagingMethods } from "./gateway-paging.js";
import type { ExportFlags, ExportScope, Selection } from "./manifest.js";
import { registerBackupMoveGatewayMethods } from "./move/gateway.js";
import { endPullOfCancelledImport } from "./move/readers.js";
import { DEFAULT_PART_BYTES, discardPreparedSet, preparedSetStatus } from "./prepared-set.js";
import { REAUTH_REFUSAL_MESSAGES, signedInUserId, verifyReauthProof, type ReauthClient } from "./reauth.js";
import { deleteExport, getExport, getImport } from "./registry.js";
import { buildImportStatusResponse } from "./restore-state.js";
import { configureScheduledTaskAdapter, type ScheduledTaskAdapter } from "./scheduled-task-adapter.js";
import type { SelectionExclusions } from "./scope.js";

export interface GatewayApi {
  registerGatewayMethod: (
    name: string,
    handler: (ctx: {
      params?: Record<string, unknown>;
      respond: (ok: boolean, payload?: unknown, error?: { code: string; message: string }) => void;
      connection?: { principal?: { id?: string } };
      /** The requesting gateway connection: what core handlers actually receive (`connection` is never set there). */
      client?: (ReauthClient & { connect?: { scopes?: unknown } | null }) | null;
      context?: {
        cron?: ScheduledTaskAdapter;
        /** Starts one channel's accounts, as the boot does; Go live starts what the restore's hold kept down. */
        startChannel?: (channel: string) => Promise<void>;
      };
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

/**
 * Who asked, for the audit log: the user signed in on the requesting browser
 * device. Core handlers receive the connection as `client` and never as
 * `connection`, which only a plugin-registered handler is given.
 */
function actorOf(
  client: ReauthClient | null | undefined,
  connection: { principal?: { id?: string } } | undefined,
): string {
  return signedInUserId(client) ?? connection?.principal?.id ?? "unknown";
}

/**
 * True when the requesting connection holds `operator.admin`. A backup's
 * download links are the whole of its parts' protection, so only such a
 * caller is given them; `backup.export.status` itself is a read.
 */
function holdsAdmin(client: { connect?: { scopes?: unknown } | null } | null | undefined): boolean {
  const scopes = client?.connect?.scopes;
  return Array.isArray(scopes) && scopes.includes(ADMIN_SCOPE);
}

/**
 * Aborts when the requesting connection closes: its socket (the gateway's own
 * client carries one) reports `close`. A caller without one never aborts.
 */
export function connectionClosedSignal(client: unknown): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const socket = (client as { socket?: unknown } | null | undefined)?.socket as
    | {
        readyState?: number;
        once?: (event: "close", listener: () => void) => unknown;
        off?: (event: "close", listener: () => void) => unknown;
      }
    | undefined;
  if (!socket || typeof socket.once !== "function") {
    return { signal: controller.signal, dispose: () => undefined };
  }
  const onClose = (): void => controller.abort(new Error("backup: the connection that asked closed"));
  // CLOSING (2) or CLOSED (3): gone before the request was even read.
  if (typeof socket.readyState === "number" && socket.readyState >= 2) {
    onClose();
    return { signal: controller.signal, dispose: () => undefined };
  }
  socket.once("close", onClose);
  return { signal: controller.signal, dispose: () => socket.off?.("close", onClose) };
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
    let actor = actorOf(client, connection);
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
  // One with secrets measures the secret stores, so it asks for the scope an
  // export with secrets needs. The sizing is shared and cached, and stops when
  // every connection waiting for it has closed.
  api.registerGatewayMethod("backup.export.estimate", async ({ params, respond, context, client }) => {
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
    if (flags.includeSecrets && !holdsAdmin(client)) {
      respond(false, undefined, { code: "INVALID_REQUEST", message: `missing scope: ${ADMIN_SCOPE}` });
      return;
    }
    const closed = connectionClosedSignal(client);
    try {
      const { estimateExport, preparedSetPlanner } = await import("./estimate.js");
      const { response } = await estimateExport(
        { scope, selection: params?.selection as ExportEstimateRequest["selection"], flags },
        { plan: preparedSetPlanner(), partBytes: DEFAULT_PART_BYTES, signal: closed.signal },
      );
      const payload: ExportEstimateResponse = response;
      respond(true, payload);
    } catch (err) {
      respond(false, undefined, {
        code: "estimate_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      closed.dispose();
    }
  });

  // The prepared set as the contract's `ExportStatusResponse` (mode, phase,
  // progress, every part with its state, the links), plus the record and each
  // part's serve token. `skipped` is what the export deliberately left out: an
  // operator looking at a finished export should see it is not a complete
  // picture without opening the audit tab. The links (`downloadUrl`,
  // `manifestUrl`, `serveToken`) go only to an `operator.admin` caller; any
  // other caller reads them as null and empty, and its read serves no link.
  api.registerGatewayMethod("backup.export.status", async ({ params, respond, client }) => {
    const id = textFromUnknown(params?.exportId ?? "");
    const rec = getExport(id);
    const status = rec ? await preparedSetStatus(id, { links: holdsAdmin(client) }) : null;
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

  api.registerGatewayMethod("backup.export.delete", async ({ params, respond, connection, client }) => {
    const id = textFromUnknown(params?.exportId ?? "");
    const rec = getExport(id);
    if (!rec) {
      respond(false, undefined, { code: "not_found", message: "export not found" });
      return;
    }
    // Stop it being sized if it has not started, then withdraw the links and
    // delete the parts, then the rows: a deleted export must not stay
    // downloadable, nor leave its parts on the volume, nor start afterwards.
    const { cancelBackupStart } = await import("./full-backup.js");
    cancelBackupStart(id);
    discardPreparedSet(id);
    deleteExport(id);
    const actor = actorOf(client, connection);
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
    let actor = actorOf(client, connection);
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
  api.registerGatewayMethod("backup.import.create", async ({ params, respond, connection, client }) => {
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
    const actor = actorOf(client, connection);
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
      const reauth = await verifyReauthProof({ proof: request.reauth, client });
      if (!reauth.ok) {
        respond(false, undefined, { code: reauth.refusal, message: REAUTH_REFUSAL_MESSAGES[reauth.refusal] });
        return;
      }
      await startApply(id, {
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
  api.registerGatewayMethod("backup.import.golive", async ({ params, respond, connection, context, client }) => {
    configureBackupRuntime(context);
    const request = (params ?? {}) as Partial<ImportGoLiveRequest>;
    try {
      const { goLive } = await import("./restore-golive.js");
      const actor = actorOf(client, connection);
      const answer = await goLive(textFromUnknown(request.importId ?? ""), actor, {
        // What the hold marker kept down starts as the boot starts it: every channel plugin.
        startChannels: async () => {
          const startChannel = context?.startChannel;
          if (!startChannel) {
            return;
          }
          const { listChannelPlugins } = await import("../channels/plugins/index.js");
          for (const plugin of listChannelPlugins()) {
            await startChannel(plugin.id);
          }
        },
      });
      respond(true, answer satisfies ImportGoLiveResponse);
    } catch (err) {
      respond(false, undefined, {
        code: "golive_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  api.registerGatewayMethod("backup.import.cancel", async ({ params, respond, connection, client }) => {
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
    // A restore that still holds things down is released only by Go live:
    // cancelled, nothing could ever release its hold.
    const { unreleasedHold } = await import("./restore-state.js");
    if (rec.status === "awaiting_restart" || unreleasedHold(rec)) {
      respond(false, undefined, {
        code: "hold_unreleased",
        message:
          rec.status === "awaiting_restart"
            ? "The restore finishes when Easy restarts; wait for it, then press Go live."
            : "This restore keeps channels, schedules and other items switched off until Go live. Press Go live first.",
      });
      return;
    }
    const { updateImportStatus } = await import("./registry.js");
    updateImportStatus(id, "cancelled");
    // A pull feeding it ends too, awaiting confirmation or moving, and forgets the code's key.
    await endPullOfCancelledImport(id);
    // A cancelled restore's parts are gigabytes nobody will read.
    const { discardImportStaging } = await loadBackupRuntime();
    discardImportStaging(id);
    // A cancelled import no longer needs its passphrase.
    (await import("./import-unlock.js")).forgetImportUnlock(id);
    const actor = actorOf(client, connection);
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
    const { unlockImport, UNLOCK_REFUSAL_MESSAGES } = await import("./import-unlock.js");
    try {
      const outcome = await unlockImport({
        importId: id,
        passphrase: params?.passphrase,
        ageHeaderBase64: params?.ageHeaderBase64,
        actor: actorOf(client, connection),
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
  // Paged lists: export candidates, counts and list, import items, audit
  // -------------------------------------------------------------------------

  registerBackupPagingMethods(api);

  // The move between instances: backup.move.* on the old instance, backup.pull.* on the new.
  registerBackupMoveGatewayMethods(api);
}
