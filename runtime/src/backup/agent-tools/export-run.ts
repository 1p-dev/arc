/**
 * Core execution for agent backup exports (`backup_export`, `backup_export_discard`)
 * and host-CLI Vault-only exports (`backup.export.hostStart`, `backup.move.issueToVault`).
 *
 * Security invariants:
 * - Neither passphrases nor move codes are ever returned to callers, logged, audited
 *   or persisted in delivery metadata. Only opaque Vault refs (`vault:{id}`) and
 *   non-secret Vault item titles travel back.
 * - Agent and host exports disable the rolling window (`allowRollingWindow: false`),
 *   keeping all parts on disk as a whole set until pulled, discarded, or the 24 h
 *   prepared-set TTL expires (refusing `wont_fit` if disk space is insufficient).
 * - `for: "file"` writes parts directly from `preparedSetDir(exportId)` on disk via
 *   `export-file-writer.ts`; serve links are never generated or returned.
 * - Agent `for: "file"` exports and ALL host-CLI exports (`--for file` and `--for move`)
 *   ALWAYS encrypt with a freshly minted operator Vault passphrase even when `includeSecrets`
 *   is false, so no prompt-injected turn or local process can produce plaintext dumps.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listProjects } from "../../projects/store.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";
import type { VaultToolContext } from "../../vault/access.js";
import { VERSION } from "../../version.js";
import type { WorkspaceCallerContext } from "../../workspaces/access.js";
import { writeAudit } from "../audit.js";
import { countSelection } from "../estimate.js";
import { BackupStartError, cancelBackupStart, FULL_BACKUP_FLAGS, startBackup } from "../full-backup.js";
import type { EntityTypeV7 } from "../full-contracts.js";
import { notifyBackupJobEnded } from "../job-notice.js";
import type { ExportFlags, ExportScope, Selection } from "../manifest.js";
import { backupMove } from "../move/consumer.js";
import { MoveSourceError } from "../move/errors.js";
import type { MoveSource } from "../move/source.js";
import { discardPreparedSet, preparedSetEncrypted, preparedSetSummary } from "../prepared-set.js";
import {
  deleteExport,
  getExport,
  setExportAgentDelivery,
  type ExportAgentDelivery,
  type ExportRecord,
} from "../registry.js";
import type { SelectionExclusions } from "../scope.js";
import { scrubBackupStatusText } from "../status-tool.js";
import {
  ExportFileWriteError,
  validateAndPinHostOutDir,
  validateWorkspaceExportFolder,
  writeExportToHostOutDir,
  writeExportToWorkspaceFolder,
  type ExportFileWriterDeps,
} from "./export-file-writer.js";
import {
  nonZeroEntityCounts,
  resolveExportProjectsScope,
  type ProjectLookupEntry,
  type ProjectsExportScopeInput,
  type ResolvedExportProject,
} from "./export-project-scope.js";
import {
  deleteUnusedMintedItem,
  ExportVaultUnavailableError,
  mintExportUnlockCode,
  resolveExportInstanceName,
  resolveExportProjectId,
  storeExportMoveCode,
  type ExportVaultDeps,
} from "./export-vault.js";

export type { ProjectsExportScopeInput, ResolvedExportProject } from "./export-project-scope.js";

const log = createSubsystemLogger("backup");

export type ExportDeliveryTarget = "move" | "file";

export type ChosenExportScopeInput = {
  kind: "allProjects" | "project";
  projectId?: string;
  selection: Selection;
  exclude?: SelectionExclusions;
  includeDependencies?: boolean;
  includeWorkspaceFiles?: boolean;
  includeAgentSkills?: boolean;
};

export type ExportScopeInput = "full" | ChosenExportScopeInput | ProjectsExportScopeInput;

export type AgentExportInput = {
  /** Fresh export scope (`"full"`, `projects`, or chosen items). Mutually exclusive with `exportId`. */
  scope?: ExportScopeInput;
  /** Existing ready export id to mint a fresh move code for or write to a workspace folder. */
  exportId?: string;
  includeSecrets: boolean;
  for: ExportDeliveryTarget;
  workspaceId?: string;
  folder?: string;
  actor: string;
  sessionKey?: string;
  platformVersion?: string;
  vault?: VaultToolContext;
  workspaceCaller?: WorkspaceCallerContext;
};

export type AgentExportVaultRefInfo = {
  vaultRef: string;
  title: string;
  expiresAt?: string;
};

export type AgentExportOutcome =
  | {
      ok: true;
      exportId: string;
      status: string;
      for: ExportDeliveryTarget;
      mode: "wholeSet";
      includesSecrets: boolean;
      encrypted: boolean;
      projects?: ResolvedExportProject[];
      counts?: Partial<Record<EntityTypeV7, number>>;
      unlockCode?: AgentExportVaultRefInfo;
      moveCode?: AgentExportVaultRefInfo;
      workspaceId?: string;
      folder?: string;
      files?: string[];
      delivery: "pending" | "ready";
    }
  | {
      ok: false;
      code: string;
      message: string;
      matches?: ResolvedExportProject[];
    };

export type AgentExportDiscardOutcome =
  | { ok: true; exportId: string; status: "discarded"; moveRevoked: boolean }
  | { ok: false; code: string; message: string };

export type AgentExportRunDeps = {
  vault?: ExportVaultDeps;
  fileWriter?: ExportFileWriterDeps;
  moveSource?: () => Pick<MoveSource, "availability" | "issueForActor" | "revoke">;
  startBackupFn?: typeof startBackup;
  listProjectsFn?: () => readonly ProjectLookupEntry[];
  countSelectionFn?: typeof countSelection;
};

function pendingDeliveries(): Map<string, Promise<void>> {
  return resolveGlobalMap<string, Promise<void>>(Symbol.for("player-one.backup.agent-export.deliveries"));
}

/** Awaits any in-flight background post-export delivery (move-code mint or file copy) for `exportId`. */
export async function waitForAgentExportDelivery(exportId: string): Promise<void> {
  const pending = pendingDeliveries().get(exportId);
  if (pending) {
    await pending;
  }
}

function trackDelivery(exportId: string, work: () => Promise<void>): void {
  const promise = work().finally(() => {
    if (pendingDeliveries().get(exportId) === promise) {
      pendingDeliveries().delete(exportId);
    }
  });
  pendingDeliveries().set(exportId, promise);
}

function getMoveSource(deps: AgentExportRunDeps): Pick<MoveSource, "availability" | "issueForActor" | "revoke"> {
  return deps.moveSource ? deps.moveSource() : backupMove().source;
}

function safeErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ExportVaultUnavailableError || error instanceof ExportFileWriteError) {
    return scrubBackupStatusText(error.message);
  }
  if (error instanceof BackupStartError || error instanceof MoveSourceError) {
    return scrubBackupStatusText(error.message);
  }
  return fallback;
}

function safeErrorCode(error: unknown, fallback: string): string {
  if (
    error instanceof ExportVaultUnavailableError ||
    error instanceof ExportFileWriteError ||
    error instanceof BackupStartError ||
    error instanceof MoveSourceError
  ) {
    return error.code;
  }
  return fallback;
}

type ResolvedExportRequest =
  | {
      ok: true;
      scope: ExportScope;
      selection?: Selection;
      exclude?: SelectionExclusions;
      flags: ExportFlags;
      projects?: ResolvedExportProject[];
      counts?: Partial<Record<EntityTypeV7, number>>;
    }
  | {
      ok: false;
      code: string;
      message: string;
      matches?: ResolvedExportProject[];
    };

async function resolveScopeAndFlags(
  scopeInput: ExportScopeInput,
  includeSecrets: boolean,
  deps: AgentExportRunDeps,
): Promise<ResolvedExportRequest> {
  if (scopeInput === "full") {
    return {
      ok: true,
      scope: { kind: "instance" },
      flags: { ...FULL_BACKUP_FLAGS, includeSecrets }, // secret-scan-ok: a boolean flag name
    };
  }
  if (scopeInput.kind === "projects") {
    const liveProjects = (deps.listProjectsFn ?? listProjects)();
    const resolved = resolveExportProjectsScope(scopeInput, liveProjects, includeSecrets);
    if (!resolved.ok) {
      return resolved;
    }
    try {
      const rawCounts = await (deps.countSelectionFn ?? countSelection)(resolved.scope, resolved.selection);
      return {
        ok: true,
        scope: resolved.scope,
        selection: resolved.selection,
        flags: resolved.flags,
        projects: resolved.projects,
        counts: nonZeroEntityCounts(rawCounts),
      };
    } catch (error) {
      return {
        ok: false,
        code: "invalid_scope",
        message: safeErrorMessage(error, "Could not resolve items in the selected project scope."),
      };
    }
  }
  const exportScope: ExportScope =
    scopeInput.kind === "project"
      ? { kind: "project", projectId: scopeInput.projectId ?? "" }
      : { kind: "allProjects" };
  return {
    ok: true,
    scope: exportScope,
    selection: scopeInput.selection,
    ...(scopeInput.exclude ? { exclude: scopeInput.exclude } : {}),
    flags: {
      includeDependencies: scopeInput.includeDependencies !== false,
      includeWorkspaceFiles: scopeInput.includeWorkspaceFiles === true,
      includeAgentSkills: scopeInput.includeAgentSkills === true,
      includeSecrets, // secret-scan-ok: a boolean flag name
      skipOnError: true,
    },
  };
}

/**
 * A set packed on another build (an upgrade since) is in that build's shape;
 * one with no recorded build cannot be told apart, so it counts as different.
 */
function refuseOtherBuild(exportId: string): { ok: false; code: string; message: string } | null {
  if (preparedSetSummary(exportId)?.sourceRuntimeVersion === VERSION) {
    return null;
  }
  return {
    ok: false,
    code: "built_on_other_version",
    message: `Backup export ${exportId} was prepared on a different Arc build than this one. Start a fresh export with scope instead of reusing it.`,
  };
}

/** Re-mints a move code into Vault or writes files for an already-ready export (e.g. after restart or 1 h code expiry). */
async function deliverExistingReadyExport(
  params: AgentExportInput & { exportId: string },
  deps: AgentExportRunDeps,
): Promise<AgentExportOutcome> {
  const existing = getExport(params.exportId);
  if (!existing) {
    return { ok: false, code: "not_found", message: `No backup export ${params.exportId}.` };
  }
  if (existing.status !== "ready") {
    return {
      ok: false,
      code: "not_ready",
      message: `Backup export ${params.exportId} is ${existing.status}, not ready yet.`,
    };
  }
  const otherBuild = refuseOtherBuild(existing.id);
  if (otherBuild) {
    return otherBuild;
  }
  const prevDelivery = existing.agentDelivery;
  const unlockInfo: AgentExportVaultRefInfo | undefined =
    prevDelivery?.unlockCodeRef && prevDelivery?.unlockCodeTitle
      ? { vaultRef: prevDelivery.unlockCodeRef, title: prevDelivery.unlockCodeTitle }
      : undefined;
  const isEncrypted = preparedSetEncrypted(existing.id);
  const readySummary = preparedSetSummary(existing.id);
  const readyCounts = readySummary?.counts ? nonZeroEntityCounts(readySummary.counts) : undefined;

  if (params.for === "move") {
    const projectId = resolveExportProjectId(params.vault, params.sessionKey, deps.vault);
    const instanceName = await (deps.vault?.resolveInstanceName ?? resolveExportInstanceName)();
    try {
      const issued = await getMoveSource(deps).issueForActor({ exportId: existing.id, actor: params.actor });
      const stored = await storeExportMoveCode(
        {
          actor: params.actor,
          exportId: existing.id,
          code: issued.code,
          expiresAt: issued.expiresAt,
          projectId,
          sessionKey: params.sessionKey,
          instanceName,
        },
        deps.vault,
      );
      setExportAgentDelivery(existing.id, {
        ...(prevDelivery ?? { target: "move", state: "ready" }),
        target: "move",
        state: "ready",
        moveCodeRef: stored.vaultRef,
        moveCodeTitle: stored.title,
        moveCodeExpiresAt: stored.expiresAt,
        error: undefined,
      });
      return {
        ok: true,
        exportId: existing.id,
        status: "ready",
        for: "move",
        mode: "wholeSet",
        includesSecrets: existing.flags.includeSecrets, // secret-scan-ok: a flag name, not a credential
        encrypted: isEncrypted,
        ...(readyCounts ? { counts: readyCounts } : {}),
        ...(unlockInfo ? { unlockCode: unlockInfo } : {}),
        moveCode: { vaultRef: stored.vaultRef, title: stored.title, expiresAt: stored.expiresAt },
        delivery: "ready",
      };
    } catch (error) {
      return {
        ok: false,
        code: safeErrorCode(error, "move_issue_failed"),
        message: safeErrorMessage(error, "Could not issue a move code for this backup."),
      };
    }
  }

  // Agent file delivery only writes encrypted parts so an unencrypted export
  // (for example one started on the page without secrets) cannot be copied into
  // a workspace in plaintext.
  if (!isEncrypted) {
    return {
      ok: false,
      code: "encrypted_required",
      message:
        'Agent file exports only write encrypted backups, and this export is unencrypted. Start a fresh backup_export with for: "file" instead.',
    };
  }

  try {
    const written = await writeExportToWorkspaceFolder(
      {
        exportId: existing.id,
        workspaceId: params.workspaceId ?? "",
        folder: params.folder ?? "",
        workspaceCaller: params.workspaceCaller,
      },
      deps.fileWriter,
    );
    setExportAgentDelivery(existing.id, {
      ...(prevDelivery ?? { target: "file", state: "ready" }),
      target: "file",
      state: "ready",
      workspaceId: written.workspaceId,
      folder: written.folder,
      writtenFiles: written.files,
      error: undefined,
    });
    return {
      ok: true,
      exportId: existing.id,
      status: "ready",
      for: "file",
      mode: "wholeSet",
      includesSecrets: existing.flags.includeSecrets, // secret-scan-ok: a flag name, not a credential
      encrypted: true,
      ...(readyCounts ? { counts: readyCounts } : {}),
      ...(unlockInfo ? { unlockCode: unlockInfo } : {}),
      workspaceId: written.workspaceId,
      folder: written.folder,
      files: written.files,
      delivery: "ready",
    };
  } catch (error) {
    return {
      ok: false,
      code: safeErrorCode(error, "file_write_failed"),
      message: safeErrorMessage(error, "Could not write backup files into the workspace folder."),
    };
  }
}

/**
 * Starts an agent backup export (`for: "move"` or `for: "file"`) or completes delivery
 * for an already-ready `exportId`. Always uses whole-set retention (no rolling window)
 * and stores any secrets only as operator-owned Vault items.
 */
export async function startAgentExport(
  params: AgentExportInput,
  deps: AgentExportRunDeps = {},
): Promise<AgentExportOutcome> {
  if (params.for !== "move" && params.for !== "file") {
    return { ok: false, code: "invalid_for", message: 'for must be "move" or "file".' };
  }
  if (params.exportId && params.scope) {
    return {
      ok: false,
      code: "invalid_request",
      message: "Pass either scope (to start a new export) or exportId, not both.",
    };
  }
  if (params.exportId) {
    return await deliverExistingReadyExport({ ...params, exportId: params.exportId }, deps);
  }
  if (!params.scope) {
    return { ok: false, code: "scope_required", message: 'scope ("full" or chosen items) is required.' };
  }

  // Validate delivery target up front before minting any Vault item or starting work.
  let validatedWorkspace: { root: string; relativeFolder: string } | null = null;
  if (params.for === "move") {
    if (params.workspaceId || params.folder) {
      return {
        ok: false,
        code: "invalid_request",
        message: 'workspaceId and folder are only used with for: "file".',
      };
    }
    const avail = getMoveSource(deps).availability();
    if (!avail.available) {
      return {
        ok: false,
        code: avail.refusal ?? "unavailable",
        message:
          'This Arc has no public HTTPS address, so another Arc cannot pull from it. Export with for: "file" instead.',
      };
    }
  } else {
    try {
      validatedWorkspace = await validateWorkspaceExportFolder(
        {
          workspaceId: params.workspaceId ?? "",
          folder: params.folder ?? "",
          workspaceCaller: params.workspaceCaller,
        },
        deps.fileWriter,
      );
    } catch (error) {
      return {
        ok: false,
        code: safeErrorCode(error, "unsafe_path"),
        message: safeErrorMessage(error, "The destination workspace folder is invalid."),
      };
    }
  }

  // Resolve scope (including project lookup and counts) before minting any Vault item
  // so an unknown or ambiguous project name never leaves an unused Vault entry behind.
  const resolvedRequest = await resolveScopeAndFlags(params.scope, params.includeSecrets, deps);
  if (!resolvedRequest.ok) {
    return resolvedRequest;
  }
  const { scope, selection, exclude, flags, projects: resolvedProjects, counts } = resolvedRequest;

  // Capture projectId and instanceName synchronously in this turn, never from a later turn.
  const projectId = resolveExportProjectId(params.vault, params.sessionKey, deps.vault);
  const instanceName = await (deps.vault?.resolveInstanceName ?? resolveExportInstanceName)();

  // Always encrypt when secrets are included OR when writing parts into a workspace
  // folder (`for: "file"`), so no agent export ever writes plaintext chats/memory into
  // a workspace.
  const encryptWithVault = params.includeSecrets || params.for === "file";
  let minted: Awaited<ReturnType<typeof mintExportUnlockCode>> | null = null;
  if (encryptWithVault) {
    try {
      minted = await mintExportUnlockCode(
        { actor: params.actor, projectId, sessionKey: params.sessionKey, instanceName },
        deps.vault,
      );
    } catch (error) {
      return {
        ok: false,
        code: safeErrorCode(error, "vault_unavailable"),
        message: safeErrorMessage(
          error,
          "This Arc's Vault is not available, so an encrypted backup export cannot run.",
        ),
      };
    }
  }

  const baseDelivery: ExportAgentDelivery = {
    target: params.for,
    state: "pending",
    ...(minted ? { unlockCodeRef: minted.vaultRef, unlockCodeTitle: minted.title } : {}),
    ...(validatedWorkspace
      ? { workspaceId: params.workspaceId!.trim(), folder: validatedWorkspace.relativeFolder }
      : {}),
  };

  let passphrase: string | undefined;
  if (minted) {
    passphrase = minted.material.toString("utf8");
    minted.material.fill(0);
  }

  const startFn = deps.startBackupFn ?? startBackup;
  let started: { exportId: string };
  try {
    started = await startFn({
      actor: params.actor,
      scope,
      ...(selection ? { selection } : {}),
      ...(exclude ? { exclude } : {}),
      flags,
      ...(passphrase !== undefined ? { passphrase } : {}),
      ...(params.platformVersion ? { platformVersion: params.platformVersion } : {}),
      allowRollingWindow: false,
      ...(params.sessionKey ? { startedBySessionKey: params.sessionKey } : {}),
      onStartRefused: () => {
        if (minted) {
          void deleteUnusedMintedItem(
            { itemId: minted.itemId, actor: params.actor, projectId, sessionKey: params.sessionKey },
            deps.vault,
          );
        }
      },
      onComplete: (record: ExportRecord) => {
        trackDelivery(record.id, async () => {
          await handleExportFinished({
            record,
            forTarget: params.for,
            actor: params.actor,
            projectId,
            sessionKey: params.sessionKey,
            instanceName,
            workspaceId: params.workspaceId?.trim(),
            folder: validatedWorkspace?.relativeFolder,
            workspaceCaller: params.workspaceCaller,
            baseDelivery,
            deps,
          });
        });
      },
    });
  } catch (error) {
    if (minted) {
      await deleteUnusedMintedItem(
        { itemId: minted.itemId, actor: params.actor, projectId, sessionKey: params.sessionKey },
        deps.vault,
      );
    }
    return {
      ok: false,
      code: safeErrorCode(error, "start_failed"),
      message: safeErrorMessage(error, "Could not start the backup export."),
    };
  } finally {
    passphrase = undefined;
  }

  setExportAgentDelivery(started.exportId, baseDelivery);

  return {
    ok: true,
    exportId: started.exportId,
    status: "building",
    for: params.for,
    mode: "wholeSet",
    includesSecrets: params.includeSecrets, // secret-scan-ok: a flag name, not a credential
    encrypted: encryptWithVault,
    ...(resolvedProjects ? { projects: resolvedProjects } : {}),
    ...(counts ? { counts } : {}),
    ...(minted ? { unlockCode: { vaultRef: minted.vaultRef, title: minted.title } } : {}),
    ...(validatedWorkspace
      ? { workspaceId: params.workspaceId!.trim(), folder: validatedWorkspace.relativeFolder }
      : {}),
    delivery: "pending",
  };
}

async function handleExportFinished(params: {
  record: ExportRecord;
  forTarget: ExportDeliveryTarget;
  actor: string;
  projectId?: string;
  sessionKey?: string;
  instanceName: string;
  workspaceId?: string;
  folder?: string;
  workspaceCaller?: WorkspaceCallerContext;
  hostOutDir?: string;
  baseDelivery: ExportAgentDelivery;
  deps: AgentExportRunDeps;
}): Promise<void> {
  const { record, baseDelivery } = params;
  // If discarded before completion, leave nothing behind.
  const current = getExport(record.id);
  if (!current) {
    return;
  }
  if (record.status !== "ready") {
    setExportAgentDelivery(record.id, {
      ...baseDelivery,
      state: "failed",
      error: scrubBackupStatusText(record.error ?? "Backup export failed."),
    });
    return;
  }
  if (params.forTarget === "move") {
    try {
      const issued = await getMoveSource(params.deps).issueForActor({ exportId: record.id, actor: params.actor });
      const stored = await storeExportMoveCode(
        {
          actor: params.actor,
          exportId: record.id,
          code: issued.code,
          expiresAt: issued.expiresAt,
          projectId: params.projectId,
          sessionKey: params.sessionKey,
          instanceName: params.instanceName,
        },
        params.deps.vault,
      );
      if (!getExport(record.id)) {
        return;
      }
      setExportAgentDelivery(record.id, {
        ...baseDelivery,
        state: "ready",
        moveCodeRef: stored.vaultRef,
        moveCodeTitle: stored.title,
        moveCodeExpiresAt: stored.expiresAt,
      });
    } catch (error) {
      log.warn(`evt=backup_export_move_code_post_failed export=${record.id}`);
      if (getExport(record.id)) {
        setExportAgentDelivery(record.id, {
          ...baseDelivery,
          state: "failed",
          error: safeErrorMessage(error, "Backup finished, but issuing the move code failed."),
        });
      }
    }
    return;
  }

  try {
    if (params.hostOutDir) {
      const written = await writeExportToHostOutDir(
        { exportId: record.id, outDir: params.hostOutDir },
        params.deps.fileWriter,
      );
      if (!getExport(record.id)) {
        return;
      }
      setExportAgentDelivery(record.id, {
        ...baseDelivery,
        state: "ready",
        folder: written.outDir,
        writtenFiles: written.files,
      });
    } else {
      const written = await writeExportToWorkspaceFolder(
        {
          exportId: record.id,
          workspaceId: params.workspaceId ?? "",
          folder: params.folder ?? "",
          workspaceCaller: params.workspaceCaller,
        },
        params.deps.fileWriter,
      );
      if (!getExport(record.id)) {
        return;
      }
      setExportAgentDelivery(record.id, {
        ...baseDelivery,
        state: "ready",
        workspaceId: written.workspaceId,
        folder: written.folder,
        writtenFiles: written.files,
      });
    }
  } catch (error) {
    log.warn(`evt=backup_export_file_post_failed export=${record.id}`);
    if (getExport(record.id)) {
      setExportAgentDelivery(record.id, {
        ...baseDelivery,
        state: "failed",
        error: safeErrorMessage(error, "Backup finished, but writing the parts to the destination folder failed."),
      });
    }
  }
}

/**
 * Discards a prepared backup export, stops any in-flight sizing, revokes its live
 * move code (if any), removes its files and serve links, and deletes its row.
 */
export async function discardAgentExport(
  params: { id: string; actor: string },
  deps: AgentExportRunDeps = {},
): Promise<AgentExportDiscardOutcome> {
  const exportId = params.id.trim();
  if (!exportId) {
    return { ok: false, code: "not_found", message: "Export id is required." };
  }
  const record = getExport(exportId);
  if (!record) {
    return { ok: false, code: "not_found", message: `No backup export ${exportId}.` };
  }
  cancelBackupStart(exportId);
  const notifySessionKey = record.endNoticeSentAt == null ? (record.startedBySessionKey ?? null) : null;
  let moveRevoked = false;
  try {
    await getMoveSource(deps).revoke(exportId, params.actor);
    moveRevoked = true;
  } catch (error) {
    if (!(error instanceof MoveSourceError) || error.code !== "not_found") {
      log.warn(`evt=backup_export_discard_move_revoke_failed export=${exportId}`);
    }
  }
  discardPreparedSet(exportId);
  deleteExport(exportId);
  writeAudit(params.actor, "export.delete", exportId);
  if (notifySessionKey) {
    void notifyBackupJobEnded({ kind: "export", id: exportId, outcome: "discarded", sessionKey: notifySessionKey });
  }
  return { ok: true, exportId, status: "discarded", moveRevoked };
}

// ---------------------------------------------------------------------------
// Host CLI Vault-only server paths (`backup.export.hostStart`, `backup.move.issueToVault`)
// ---------------------------------------------------------------------------

export type HostStartExportInput = {
  actor: string;
  for: ExportDeliveryTarget;
  includeSecrets: boolean;
  outDir?: string;
  scope?: ExportScopeInput;
  platformVersion?: string;
};

/**
 * Server-side handler for `backup.export.hostStart` (used by `1p backup export`).
 * Never returns any secret value or serve link over WS.
 * - `for: "file"` ALWAYS encrypts with a freshly minted operator Vault passphrase
 *   (even without `includeSecrets`), and writes `.zip.age` parts directly into the
 *   validated 0700 `--out` dir with mode 0600 `wx`+`O_NOFOLLOW`.
 * - `for: "move"` mints passphrase (when `includeSecrets`) and move code straight
 *   into the operator's Vault, returning only refs and titles.
 */
export async function hostStartExport(
  params: HostStartExportInput,
  deps: AgentExportRunDeps = {},
): Promise<AgentExportOutcome> {
  if (params.for !== "move" && params.for !== "file") {
    return { ok: false, code: "invalid_for", message: 'for must be "move" or "file".' };
  }
  const scopeInput = params.scope ?? "full";

  let validatedOutDir: string | undefined;
  if (params.for === "move") {
    if (params.outDir?.trim()) {
      return {
        ok: false,
        code: "invalid_request",
        message: "--out is only used with --for file; move and unlock codes are stored in the Arc Vault.",
      };
    }
    const avail = getMoveSource(deps).availability();
    if (!avail.available) {
      return {
        ok: false,
        code: avail.refusal ?? "unavailable",
        message:
          "This Arc has no public HTTPS address, so another Arc cannot pull from it. Use --for file --out <dir> instead.",
      };
    }
  } else {
    if (!params.outDir?.trim()) {
      return { ok: false, code: "out_required", message: "--out <dir> is required with --for file." };
    }
    try {
      const checked = await validateAndPinHostOutDir(params.outDir, { createMissing: false }, deps.fileWriter);
      checked.pin?.close();
      validatedOutDir = checked.dirReal;
    } catch (error) {
      return {
        ok: false,
        code: safeErrorCode(error, "unsafe_path"),
        message: safeErrorMessage(error, "--out directory is invalid or has unsafe permissions."),
      };
    }
  }

  const resolvedRequest = await resolveScopeAndFlags(scopeInput, params.includeSecrets, deps);
  if (!resolvedRequest.ok) {
    return resolvedRequest;
  }
  const { scope, selection, exclude, flags, projects: resolvedProjects, counts } = resolvedRequest;

  // Per design ruling (option a + option i): EVERY hostStart export (both --for file
  // and --for move, with or without --secrets) ALWAYS encrypts with a Vault-minted
  // operator passphrase, so no local process can produce plaintext instance exports
  // without browser reauth (even if a second admin connection reads status links).
  // Never falls back to plaintext or raw code files when Vault is unavailable.
  const encryptWithVault = true;
  const instanceName = await (deps.vault?.resolveInstanceName ?? resolveExportInstanceName)();

  let minted: Awaited<ReturnType<typeof mintExportUnlockCode>> | null = null;
  if (encryptWithVault) {
    try {
      minted = await mintExportUnlockCode({ actor: params.actor, instanceName }, deps.vault);
    } catch (error) {
      return {
        ok: false,
        code: safeErrorCode(error, "vault_unavailable"),
        message: safeErrorMessage(
          error,
          "This Arc's Vault is not available, so encrypted host exports cannot store their unlock code.",
        ),
      };
    }
  }

  const baseDelivery: ExportAgentDelivery = {
    target: params.for,
    state: "pending",
    ...(minted ? { unlockCodeRef: minted.vaultRef, unlockCodeTitle: minted.title } : {}),
    ...(validatedOutDir ? { folder: validatedOutDir } : {}),
  };

  let passphrase: string | undefined;
  if (minted) {
    passphrase = minted.material.toString("utf8");
    minted.material.fill(0);
  }

  const startFn = deps.startBackupFn ?? startBackup;
  let started: { exportId: string };
  try {
    started = await startFn({
      actor: params.actor,
      scope,
      ...(selection ? { selection } : {}),
      ...(exclude ? { exclude } : {}),
      flags,
      ...(passphrase !== undefined ? { passphrase } : {}),
      ...(params.platformVersion ? { platformVersion: params.platformVersion } : {}),
      allowRollingWindow: false,
      onStartRefused: () => {
        if (minted) {
          void deleteUnusedMintedItem({ itemId: minted.itemId, actor: params.actor }, deps.vault);
        }
      },
      onComplete: (record: ExportRecord) => {
        trackDelivery(record.id, async () => {
          await handleExportFinished({
            record,
            forTarget: params.for,
            actor: params.actor,
            instanceName,
            hostOutDir: validatedOutDir,
            baseDelivery,
            deps,
          });
        });
      },
    });
  } catch (error) {
    if (minted) {
      await deleteUnusedMintedItem({ itemId: minted.itemId, actor: params.actor }, deps.vault);
    }
    return {
      ok: false,
      code: safeErrorCode(error, "start_failed"),
      message: safeErrorMessage(error, "Could not start the host backup export."),
    };
  } finally {
    passphrase = undefined;
  }

  setExportAgentDelivery(started.exportId, baseDelivery);

  return {
    ok: true,
    exportId: started.exportId,
    status: "building",
    for: params.for,
    mode: "wholeSet",
    includesSecrets: params.includeSecrets, // secret-scan-ok: a flag name, not a credential
    encrypted: encryptWithVault,
    ...(resolvedProjects ? { projects: resolvedProjects } : {}),
    ...(counts ? { counts } : {}),
    ...(minted ? { unlockCode: { vaultRef: minted.vaultRef, title: minted.title } } : {}),
    ...(validatedOutDir ? { folder: validatedOutDir } : {}),
    delivery: "pending",
  };
}

/**
 * Server-side handler for `backup.move.issueToVault` (used by `1p backup move-code <id>`).
 * Issues a 1-hour single-claim move code and stores it straight into an operator-owned
 * Vault item, returning only the Vault ref and title — never the code value.
 */
export async function hostIssueMoveCodeToVault(
  params: { actor: string; exportId: string },
  deps: AgentExportRunDeps = {},
): Promise<
  { ok: true; exportId: string; moveCode: AgentExportVaultRefInfo } | { ok: false; code: string; message: string }
> {
  const exportId = params.exportId.trim();
  if (!exportId) {
    return { ok: false, code: "not_found", message: "exportId is required." };
  }
  const existing = getExport(exportId);
  if (!existing) {
    return { ok: false, code: "not_found", message: `No backup export ${exportId}.` };
  }
  const otherBuild = refuseOtherBuild(exportId);
  if (otherBuild) {
    return otherBuild;
  }
  const instanceName = await (deps.vault?.resolveInstanceName ?? resolveExportInstanceName)();
  try {
    const issued = await getMoveSource(deps).issueForActor({ exportId, actor: params.actor });
    const stored = await storeExportMoveCode(
      {
        actor: params.actor,
        exportId,
        code: issued.code,
        expiresAt: issued.expiresAt,
        instanceName,
      },
      deps.vault,
    );
    const prev = existing.agentDelivery;
    setExportAgentDelivery(exportId, {
      ...(prev ?? { target: "move", state: "ready" }),
      target: "move",
      state: "ready",
      moveCodeRef: stored.vaultRef,
      moveCodeTitle: stored.title,
      moveCodeExpiresAt: stored.expiresAt,
      error: undefined,
    });
    return {
      ok: true,
      exportId,
      moveCode: { vaultRef: stored.vaultRef, title: stored.title, expiresAt: stored.expiresAt },
    };
  } catch (error) {
    return {
      ok: false,
      code: safeErrorCode(error, "move_issue_failed"),
      message: safeErrorMessage(error, "Could not issue and store the move code in the Vault."),
    };
  }
}
