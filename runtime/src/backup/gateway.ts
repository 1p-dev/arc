// Runtime RPC methods for backup export/import/audit.
//
// Wire into plugin/index.ts register() with:
//   import { registerBackupGatewayMethods } from "./src/backup/gateway.js";
//   registerBackupGatewayMethods(api, { platformVersion });

import { ADMIN_SCOPE } from "../gateway/method-scopes.js";
import {
  isPlatformCallerClient,
  redactBackupExportForPlatformCaller,
  type PlatformCallerConnection,
} from "../gateway/platform-caller.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { writeAudit } from "./audit.js";
import type {
  ExportEstimateReleaseResponse,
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
import { holdsAdmin, registerBackupPagingMethods } from "./gateway-paging.js";
import { notifyBackupJobEnded } from "./job-notice.js";
import type { ExportFlags, ExportScope, Selection } from "./manifest.js";
import { registerBackupMoveGatewayMethods } from "./move/gateway.js";
import { DEFAULT_PART_BYTES, discardPreparedSet, preparedSetStatus } from "./prepared-set.js";
import {
  REAUTH_REFUSAL_MESSAGES,
  signedInUserId,
  verifyReauthProof,
  verifySignedInAdminBrowser,
  verifySignedInAdminRestoreCaller,
  type ReauthClient,
} from "./reauth.js";
import { deleteExport, getExport, getImport } from "./registry.js";
import { buildImportStatusResponse, redactImportStatusForPlatformCaller } from "./restore-state.js";
import type { SelectionExclusions } from "./scope.js";

export interface GatewayApi {
  registerGatewayMethod: (
    name: string,
    handler: (ctx: {
      params?: Record<string, unknown>;
      respond: (ok: boolean, payload?: unknown, error?: { code: string; message: string }) => void;
      connection?: { principal?: { id?: string } };
      /** The requesting gateway connection: what core handlers actually receive (`connection` is never set there). */
      client?:
        | (ReauthClient & {
            connId?: string;
            connect?: { scopes?: unknown } | null;
            internal?: {
              apiKeyCaller?: unknown;
              app?: { id?: string; name?: string; actsAsOwner?: boolean } | null;
              localHostOperator?: boolean;
              localRuntimeCapability?: unknown;
              platformToken?: unknown;
              platformCaller?: PlatformCallerConnection;
            } | null;
          })
        | null;
      context?: {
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

/**
 * Who asked, for the audit log: the user signed in on the requesting browser
 * device. Core handlers receive the connection as `client` and never as
 * `connection`, which only a plugin-registered handler is given. A connection
 * with no signed-in user (a token or CLI caller) is named by the client id it
 * declared, labelled `client:` so the row never reads as a user's id.
 */
export function actorOf(
  client: (ReauthClient & { connect?: { client?: { id?: unknown } | null } | null }) | null | undefined,
  connection: { principal?: { id?: string } } | undefined,
): string {
  const declared = client?.connect?.client?.id;
  const clientId = typeof declared === "string" ? declared.trim() : "";
  return (
    signedInUserId(client) ?? connection?.principal?.id ?? (clientId ? `client:${clientId.slice(0, 128)}` : "unknown")
  );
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

  api.registerGatewayMethod("backup.export.start", async ({ params, respond, connection, client }) => {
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
  // Answered at once: the size when it is measured, else how far the
  // measuring has got; the page asks again until it is ready. The measuring
  // is shared and cached, and stops once every connection that asked has
  // closed. One with secrets measures the secret stores, so it asks for the
  // scope an export with secrets needs.
  api.registerGatewayMethod("backup.export.estimate", async ({ params, respond, client, connection }) => {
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
    try {
      const { lookAtBackupSizing, planEstimate, preparedSetPlanner } = await import("./estimate.js");
      const { exportSelectionFor } = await import("./scope.js");
      const request: ExportEstimateRequest = {
        scope,
        selection: params?.selection as ExportEstimateRequest["selection"],
        flags,
      };
      // One run per person however many pages they have open, and an
      // administrator's estimate ahead of anyone else's (estimate.ts).
      const look = lookAtBackupSizing(
        { scope, flags, selection: exportSelectionFor(scope, request.selection) },
        DEFAULT_PART_BYTES,
        client,
        {
          owner: signedInUserId(client) ?? connection?.principal?.id ?? null,
          admin: holdsAdmin(client),
          retry: params?.retry === true,
        },
      );
      const payload: ExportEstimateResponse =
        look.state === "ready"
          ? (await planEstimate(request, look.value, preparedSetPlanner())).response
          : { state: "measuring", progress: look.progress };
      respond(true, payload);
    } catch (err) {
      respond(false, undefined, {
        code: "estimate_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // The Backup tab is closed, or asks for another backup: the measuring it
  // asked for over this connection is let go, and stops unless another page
  // still follows it. The app keeps its connection open across pages, so the
  // connection closing cannot say this (estimate.ts, `releaseBackupSizing`).
  api.registerGatewayMethod("backup.export.estimate.release", async ({ params, respond, client, connection }) => {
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
      const { releaseBackupSizing } = await import("./estimate.js");
      const { exportSelectionFor } = await import("./scope.js");
      const released = releaseBackupSizing(
        {
          scope,
          flags,
          selection: exportSelectionFor(scope, params?.selection as ExportEstimateRequest["selection"]),
        },
        DEFAULT_PART_BYTES,
        client,
        { owner: signedInUserId(client) ?? connection?.principal?.id ?? null },
      );
      respond(true, { released } satisfies ExportEstimateReleaseResponse);
    } catch (err) {
      respond(false, undefined, {
        code: "estimate_failed",
        message: err instanceof Error ? err.message : String(err),
      });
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
    const admin = holdsAdmin(client);
    // Keep serve links off the host-CLI stand-in connection; CLI reads only non-secret status and Vault refs.
    const includeLinks = admin && client?.internal?.localHostOperator !== true;
    const status = rec ? await preparedSetStatus(id, { links: includeLinks, paths: includeLinks }) : null;
    if (!rec || !status) {
      // A backup refused while it was sized is gone; the page waiting on it hears why.
      const refused = rec ? null : (await import("./full-backup.js")).startRefusal(id);
      respond(false, undefined, refused ?? { code: "not_found", message: "export not found" });
      return;
    }
    // A backup still being prepared says how far its sizing has got.
    const measuring = status.phase === "preparing" ? (await import("./full-backup.js")).startSizingProgress(id) : null;
    const parseVaultId = (ref: string | undefined): string | null => {
      const m = ref ? /^vault:\{([^}]+)\}$/u.exec(ref.trim()) : null;
      return m?.[1]?.trim() || null;
    };
    const unlockId = parseVaultId(rec.agentDelivery?.unlockCodeRef);
    const moveId = parseVaultId(rec.agentDelivery?.moveCodeRef);
    const backupCodes =
      includeLinks && (unlockId || moveId)
        ? {
            ...(unlockId
              ? { unlock: { itemId: unlockId, title: rec.agentDelivery?.unlockCodeTitle || "Backup unlock code" } }
              : {}),
            ...(moveId
              ? {
                  move: {
                    itemId: moveId,
                    title: rec.agentDelivery?.moveCodeTitle || "Backup move code",
                    ...(rec.agentDelivery?.moveCodeExpiresAt ? { expiresAt: rec.agentDelivery.moveCodeExpiresAt } : {}),
                  },
                }
              : {}),
          }
        : null;
    const exportRecord = { ...rec, error: status.error };
    respond(true, {
      ...status,
      measuring,
      backupCodes,
      // The record's error is the status's: a reader is told the store, not the file (reader-view.ts).
      export: isPlatformCallerClient(client) ? redactBackupExportForPlatformCaller(exportRecord) : exportRecord,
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
    const notifySessionKey = rec.endNoticeSentAt == null ? (rec.startedBySessionKey ?? null) : null;
    discardPreparedSet(id);
    deleteExport(id);
    const actor = actorOf(client, connection);
    writeAudit(actor, "export.delete", id);
    if (notifySessionKey) {
      void notifyBackupJobEnded({ kind: "export", id, outcome: "discarded", sessionKey: notifySessionKey });
    }
    respond(true, { ok: true });
  });

  // A re-run takes the same path and the same checks as a new backup: the
  // passphrase is never kept, so a re-run of an encrypted one asks for it again.
  api.registerGatewayMethod("backup.export.rerun", async ({ params, respond, connection, client }) => {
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

  // Host-CLI Vault-only export start (`1p backup export`, D-1207):
  // Accepts ONLY a verified direct loopback host-CLI operator connection with admin
  // scope (never browser, remote, token-only or app connections). Never returns any
  // passphrase, move code or serve link over WS: secrets go straight into the
  // operator's Vault, and `--for file` always encrypts with a Vault-minted passphrase.
  api.registerGatewayMethod("backup.export.hostStart", async ({ params, respond, connection, client }) => {
    if (!holdsAdmin(client) || client?.internal?.localHostOperator !== true) {
      respond(false, undefined, {
        code: "reauth_unavailable",
        message: "backup.export.hostStart requires a local host CLI operator connection with admin scope.",
      });
      return;
    }
    const forTarget = params?.for;
    if (forTarget !== "move" && forTarget !== "file") {
      respond(false, undefined, { code: "invalid_for", message: 'for must be "move" or "file".' });
      return;
    }
    const { hostStartExport } = await import("./agent-tools/export-run.js");
    const outcome = await hostStartExport({
      actor: actorOf(client, connection),
      for: forTarget,
      includeSecrets: params?.includeSecrets === true, // secret-scan-ok: a boolean flag name
      ...(typeof params?.outDir === "string" ? { outDir: params.outDir } : {}),
      platformVersion,
    });
    if (!outcome.ok) {
      respond(false, undefined, { code: outcome.code, message: outcome.message });
      return;
    }
    respond(true, {
      exportId: outcome.exportId,
      status: outcome.status,
      for: outcome.for,
      mode: outcome.mode,
      includesSecrets: outcome.includesSecrets, // secret-scan-ok: a flag name, not a credential
      encrypted: outcome.encrypted,
      delivery: outcome.delivery,
      ...(outcome.unlockCode ? { unlockCode: outcome.unlockCode } : {}),
      ...(outcome.folder !== undefined ? { folder: outcome.folder } : {}),
    });
  });

  // Operator-browser-only reveal for minted backup unlock and move codes
  // (`VaultItemDetails.tsx` and finished export screen on Backups, D-1207):
  // Accepts ONLY a signed-in administrator's browser device session (with none
  // of localHostOperator, localRuntimeCapability, app, apiKeyCaller, or platformToken)
  // and reveals ONLY live Vault items minted as backup codes (`backup-export` /
  // `backup-move` provenance + matching tag). Unreachable from agent tools or oc_vault_manage.
  const auditRevealRefusal = async (params: {
    client: Parameters<Parameters<GatewayApi["registerGatewayMethod"]>[1]>[0]["client"];
    code: string;
    rawItemId?: unknown;
  }): Promise<void> => {
    try {
      const { recordBackupCodeRevealRefusal } = await import("./reveal-audit.js");
      await recordBackupCodeRevealRefusal(params);
    } catch {
      // Never let an audit write failure alter the refusal or throw out of the handler.
    }
  };

  api.registerGatewayMethod("backup.export.revealCode", async ({ params, respond, client }) => {
    if (!holdsAdmin(client)) {
      await auditRevealRefusal({
        client,
        code: "INVALID_REQUEST",
        rawItemId: params?.itemId,
      });
      respond(false, undefined, { code: "INVALID_REQUEST", message: `missing scope: ${ADMIN_SCOPE}` });
      return;
    }
    const browser = verifySignedInAdminBrowser({ client });
    if (!browser.ok) {
      await auditRevealRefusal({
        client,
        code: browser.code,
        rawItemId: params?.itemId,
      });
      respond(false, undefined, { code: browser.code, message: browser.message });
      return;
    }
    const itemId = textFromUnknown(params?.itemId ?? "").trim();
    if (!itemId) {
      await auditRevealRefusal({
        client,
        code: "invalid_request",
      });
      respond(false, undefined, { code: "invalid_request", message: "A backup code item id is required." });
      return;
    }
    const [{ getVaultService }, { VaultAccessDeniedError }] = await Promise.all([
      import("../vault/runtime.js"),
      import("../vault/service.js"),
    ]);
    let buf: Buffer | undefined;
    try {
      const vault = await getVaultService();
      buf = await vault.readBackupCodeForOperator(
        {
          principalType: "operator",
          principalId: browser.userId,
          consumer: "backup-code-reveal",
          purpose: "operator reveal backup code",
          operator: true,
        },
        itemId,
      );
      const value = buf.toString("utf8");
      respond(true, { value });
    } catch (error) {
      if (error instanceof VaultAccessDeniedError) {
        if (error.reason === "not_found") {
          respond(false, undefined, { code: "not_found", message: "Backup code item was not found." });
          return;
        }
        if (error.reason === "not_backup_code") {
          respond(false, undefined, {
            code: "not_backup_code",
            message: "Only minted backup unlock and move codes can be revealed here.",
          });
          return;
        }
        if (error.reason === "expired") {
          respond(false, undefined, {
            code: "expired",
            message: "This backup move code has expired and can no longer be revealed.",
          });
          return;
        }
        respond(false, undefined, { code: "access_denied", message: "This backup code cannot be revealed." });
        return;
      }
      await auditRevealRefusal({
        client,
        code: "vault_unavailable",
        rawItemId: itemId,
      });
      respond(false, undefined, { code: "vault_unavailable", message: "The Vault is not available." });
    } finally {
      buf?.fill(0);
    }
  });

  // -------------------------------------------------------------------------
  // Import
  // -------------------------------------------------------------------------

  // `expectedBytes` (the sum of the parts about to be sent) lets the server
  // refuse before anything moves, under the same storage policy each part's
  // upload is admitted by; `freeBytes` is what the staging area has now.
  api.registerGatewayMethod("backup.import.create", async ({ params, respond, client }) => {
    const admin = verifySignedInAdminRestoreCaller({ client });
    if (!admin.ok) {
      respond(false, undefined, { code: admin.code, message: admin.message });
      return;
    }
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
    const rec = createImportRecord(admin.userId);
    const response: ImportCreateResponse & {
      uploadTarget: { type: "backup-import"; importId: string };
    } = {
      importId: rec.id,
      uploadTarget: { type: "backup-import", importId: rec.id },
      freeBytes: (await stagingFreeBytes()) ?? 0,
    };
    respond(true, response);
  });

  // Restore status for one import (phase, progress, preview summary, hold, and checklist);
  // handler enforces `operator.admin` and a signed-in administrator browser session.
  // The Restore tab follows one import through this (`ImportStatusResponse`).
  api.registerGatewayMethod("backup.import.status", async ({ params, respond, client }) => {
    const admin = verifySignedInAdminRestoreCaller({ client });
    if (!admin.ok) {
      respond(false, undefined, { code: admin.code, message: admin.message });
      return;
    }
    const id = textFromUnknown(params?.importId ?? "");
    const rec = getImport(id);
    if (!rec) {
      respond(false, undefined, { code: "not_found", message: "import not found" });
      return;
    }
    const { listImportParts } = await loadBackupRuntime();
    const status: ImportStatusResponse = {
      ...(await buildImportStatusResponse(rec)),
      parts: listImportParts(id),
    };
    respond(true, isPlatformCallerClient(client) ? redactImportStatusForPlatformCaller(status) : status);
  });

  // Preview and apply run in the background and return at once: a full
  // backup's take minutes, and the browser gives up on a request after 30
  // seconds. Progress and the result land in backup.import.status.
  api.registerGatewayMethod("backup.import.preview", async ({ params, respond, client }) => {
    const admin = verifySignedInAdminRestoreCaller({ client });
    if (!admin.ok) {
      respond(false, undefined, { code: admin.code, message: admin.message });
      return;
    }
    const { startPreview } = await loadBackupRuntime();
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

  api.registerGatewayMethod("backup.import.plan", async ({ params, respond, client }) => {
    const admin = verifySignedInAdminRestoreCaller({ client });
    if (!admin.ok) {
      respond(false, undefined, { code: admin.code, message: admin.message });
      return;
    }
    const { planImportV7 } = await loadBackupRuntime();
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

  api.registerGatewayMethod("backup.import.apply", async ({ params, respond, client }) => {
    const admin = verifySignedInAdminRestoreCaller({ client });
    if (!admin.ok) {
      respond(false, undefined, { code: admin.code, message: admin.message });
      return;
    }
    const { startApply, RestoreRequestError, resolveGatewayApplyApprovingTurn } = await loadBackupRuntime();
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
      const approvingTurn = resolveGatewayApplyApprovingTurn(client, reauth.ok);
      await startApply(id, {
        resolution: request.resolution,
        planDigest: request.planDigest,
        actor: reauth.userId,
        ...(approvingTurn ? { approvingTurn } : {}),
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
    const admin = verifySignedInAdminRestoreCaller({ client });
    if (!admin.ok) {
      respond(false, undefined, { code: admin.code, message: admin.message });
      return;
    }
    const request = (params ?? {}) as Partial<ImportGoLiveRequest>;
    try {
      const { goLive } = await import("./restore-golive.js");
      const answer = await goLive(textFromUnknown(request.importId ?? ""), admin.userId, {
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

  api.registerGatewayMethod("backup.import.cancel", async ({ params, respond, client }) => {
    const admin = verifySignedInAdminRestoreCaller({ client });
    if (!admin.ok) {
      respond(false, undefined, { code: admin.code, message: admin.message });
      return;
    }
    const { discardImport } = await loadBackupRuntime();
    const outcome = await discardImport({
      importId: textFromUnknown(params?.importId ?? ""),
      actor: admin.userId,
    });
    if (!outcome.ok) {
      respond(false, undefined, { code: outcome.refusal, message: outcome.message });
      return;
    }
    respond(true, { ok: true });
  });

  // The passphrase of an encrypted import: checked against a part's age header
  // (a staged part's, or the move listing's before any part arrives) and held in
  // memory for this import only (import-unlock.ts). Never logged, stored or echoed.
  api.registerGatewayMethod("backup.import.unlock", async ({ params, respond, client }) => {
    const admin = verifySignedInAdminRestoreCaller({ client });
    if (!admin.ok) {
      respond(false, undefined, { code: admin.code, message: admin.message });
      return;
    }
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
        actor: admin.userId,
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
  registerBackupMoveGatewayMethods(api, { actorOf });
}
