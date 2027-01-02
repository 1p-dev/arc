/**
 * The workspace runtime methods: named-workspace CRUD, the file browser,
 * mounts, sync, cloud remotes and the provider connect forms.
 *
 * Moved here from `plugin/src/rpc/workspace.ts` in chunk 08. Every handler body
 * is carried over VERBATIM -- plugin-registered and core methods take the same
 * `GatewayRequestHandler`, so `respond` is the same function on both sides and
 * a registration call became a table entry with nothing inside the braces
 * rewritten. That matters here more than usual: the UI renders these payloads
 * field by field and shows the refusal MESSAGES (it branches on no error code
 * at all), so the shapes and the sentences are the contract. They are pinned in
 * platform-tests/unit/workspace-rpc-{crud,files,mounts-sync}.test.ts.
 *
 * Two refusal shapes survive the move unchanged and deliberately: most answer
 * `respond(false, {error, message})` with the message in the PAYLOAD, while the
 * four protected-path guards use the frame's error argument as
 * `{code, message}`. The UI reads `payload?.message || res.error?.message`, so
 * both surface today; unifying them is a wire change, not a move.
 *
 * `workspace.cloudDrive.connect` (Google Drive, Dropbox, OneDrive and Box):
 * the connections and session-input runtimes it needs are process-global
 * slots the runtime reads through its own getters. It stays the one
 * ADMIN-scoped method here: it starts an owner-facing setup turn whose
 * `connections` tool is itself owner-only.
 */

import * as fs from "fs/promises";
import * as nodePath from "path";
import { workspaceFilePromptWarning, workspaceFileSaveRefusal } from "../../agents/always-on-workspace-files.js";
import { ENGRAM_AGENT_ID } from "../../agents/policy/system-agents.js";
import { emitWorkspaceFilesUpdated } from "../../infra/domain-events/publishers.js";
import { INSTRUCTION_FILE_TOO_LARGE } from "../../instructions/prompt-limit.js";
import { workspaceErrorMessage } from "../../jobs/model/coordination-context.js";
import { isOAuthProvider } from "../../orchestration/types.js";
import type { FormProvider, SyncDirection, Workspace } from "../../orchestration/types.js";
import { getGatewayConnectionsRuntime, getGatewaySessionInputRuntime } from "../../plugins/runtime/index.js";
import { listGlobalLinks } from "../../projects/store.js";
import { assignInitialSessionProject } from "../../sessions/session-project-change.js";
import { connectCloudDriveForWorkspace } from "../../workspaces/cloud-drive-connect.js";
import { configureWorkspaceConnectionRuntime } from "../../workspaces/connection-runtime-store.js";
import {
  assertWorkspacePathPhysicallyContained,
  copyWorkspacePath,
  crossMoveWorkspacePath,
  deleteWorkspacePath,
  getWorkspaceProtection,
  isProtectedPath,
  listWorkspaceDirectory,
  mkdirWorkspace,
  moveWorkspacePath,
  protectedPathsWithin,
  readWorkspaceFileForDownload,
  renameWorkspacePath,
  searchWorkspace,
  workspaceRelativeTarget,
  writeWorkspaceFileFromBase64,
} from "../../workspaces/files.js";
import { workspaceFormProvidersList, workspaceRemoteConnectForm } from "../../workspaces/form-providers.js";
import { base64ByteLength, maybeRecordUpload } from "../../workspaces/large-upload-tracker.js";
import { selectWorkspacesForList } from "../../workspaces/list-query.js";
import {
  WorkspaceMountCapacityError,
  workspaceCreate,
  workspaceDelete,
  workspaceGet,
  workspaceGetDefault,
  workspaceList,
  workspaceMountAdd,
  workspaceMountCapacityPreflight,
  workspaceMountList,
  workspaceMountRemove,
  workspaceSetDefault,
  workspaceSetPinned,
  workspaceSyncAll,
  workspaceTouch,
} from "../../workspaces/manager.js";
import { workspaceSharePointSiteAttach, workspaceSharePointSitesList } from "../../workspaces/sharepoint.js";
import {
  parseSyncError,
  workspaceConnectionRemoteConnect,
  workspaceProvidersList,
  workspaceRcloneStatus,
  workspaceRemoteListDir,
  workspaceRemoteMkdir,
  workspaceRemotesDisconnect,
  workspaceRemotesList,
  workspaceSync,
  workspaceSyncStatus,
} from "../../workspaces/sync.js";
import { lockKeyFor, revalidateWorkspaceCommit, workspaceFileLock } from "../../workspaces/tools/shared.js";
import { buildZipFromDir, summarizeDirForZip } from "../../workspaces/zip-builder.js";
import { signWorkspaceFileUrlForClient } from "../workspace-sign-url.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayClient, GatewayRequestHandlers, RespondFn } from "./types.js";

/**
 * Engram's agent workspace is fixed, and any agent workspace (`kind: "agent"` or `agentId`)
 * may only be mutated by an owner connection. Every file MUTATION refuses, and
 * `workspace.files.crossMove` checks both ends so files cannot be moved out either.
 */
function refuseEngramWorkspaceMutation(
  workspace: { kind?: string; agentId?: string | null },
  respond: RespondFn,
  client?: GatewayClient | null,
): boolean {
  if (workspace.agentId === ENGRAM_AGENT_ID) {
    respond(false, {
      error: "protected_system_agent",
      message: "Engram's agent workspace is fixed. Configure only its Model Router rule.",
    });
    return true;
  }
  if (client && !isOwnerOperatorCaller(client)) {
    respond(false, {
      error: "owner_only",
      message: "Only an owner connection may modify workspace files.",
    });
    return true;
  }
  return false;
}

function refuseNonOwnerAgentWorkspaceRead(
  workspace: { kind?: string; agentId?: string | null },
  respond: RespondFn,
  client?: GatewayClient | null,
): boolean {
  if (client && (workspace.kind === "agent" || Boolean(workspace.agentId)) && !isOwnerOperatorCaller(client)) {
    respond(false, {
      error: "owner_only",
      message: "Only an owner connection may read an agent workspace.",
    });
    return true;
  }
  return false;
}

/**
 * The protected-path refusal for a file-browser call that removes or relocates
 * what `rawPath` names, or null.
 *
 * Decided on the entry the operation will touch, not on the string the caller
 * sent. The guard used to match the raw string, so `x/../AGENTS.md` and
 * `x/../engram` were "not protected" until the files layer resolved them and
 * removed them (recursively, for a delete), and `x/..` or an empty path named
 * the Workspace root, which no list names and every list is inside. Both kinds
 * of entry count: the path itself is protected, sits in a protected tree, or
 * contains a protected entry. A path that leaves the root is left to the
 * operation, which refuses it in its own words.
 *
 * Fails CLOSED. `invalid_workspace_path` is the one throw it knows to be that
 * case; anything else it cannot decide is refused, because a guard that
 * answers "not protected" when it could not look is how `x/../AGENTS.md` was
 * removed in the first place.
 */
function destructiveProtectionRefusal(
  workspace: Workspace,
  rawPath: string,
  verb: "deleted" | "renamed" | "moved",
): { code: "protected_path"; message: string } | null {
  return guardedFileBrowserCheck(verb, () => {
    const target = fileBrowserTarget(workspace, rawPath);
    if (target === null) {
      return null;
    }
    if (!target) {
      return workspaceRootRefusal(verb);
    }
    const protection = getWorkspaceProtection(workspace);
    if (isProtectedPath(protection, target) || protectedPathsWithin(protection, target).length > 0) {
      return { code: "protected_path", message: `"${target}" is protected and cannot be ${verb}.` };
    }
    return null;
  });
}

/**
 * The refusal for a copy whose SOURCE is the Workspace root, or null.
 *
 * A copy removes nothing, so the protection lists do not apply to its source.
 * The root does: copying it carries every file in the Workspace, AGENTS.md and
 * engram/ included, into the destination, and a copy into the same Workspace
 * recurses into itself. `""`, `.` and `x/..` all name it. Fails closed, as the
 * destructive guard does.
 */
function copySourceRefusal(workspace: Workspace, rawPath: string): { code: "protected_path"; message: string } | null {
  return guardedFileBrowserCheck("copied", () =>
    fileBrowserTarget(workspace, rawPath) === "" ? workspaceRootRefusal("copied") : null,
  );
}

/**
 * The workspace-root-relative name a file-browser path touches: `""` for the
 * root itself, null for a path that leaves the root (the operation refuses it
 * in its own words). Throws anything else.
 */
function fileBrowserTarget(workspace: Workspace, rawPath: string): string | null {
  try {
    return workspaceRelativeTarget(workspace.localPath, { provider: "local", uri: workspace.localPath }, rawPath);
  } catch (error) {
    if (error instanceof Error && error.message === "invalid_workspace_path") {
      return null;
    }
    throw error;
  }
}

function workspaceRootRefusal(verb: string): { code: "protected_path"; message: string } {
  return { code: "protected_path", message: `The Workspace root itself cannot be ${verb}. Name a path inside it.` };
}

/** Runs a file-browser guard and refuses whatever it throws. */
function guardedFileBrowserCheck(
  verb: string,
  check: () => { code: "protected_path"; message: string } | null,
): { code: "protected_path"; message: string } | null {
  try {
    return check();
  } catch (error) {
    console.warn(
      `[workspace-guard] file browser refused: the protection check failed (${error instanceof Error ? error.message : String(error)})`,
    );
    return {
      code: "protected_path",
      message: `Could not check whether that path is protected, so it was not ${verb}. Try again, and if this repeats, report it.`,
    };
  }
}

export const workspaceHandlers: GatewayRequestHandlers = {
  "workspace.remotes.list": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may list workspace remotes." });
      return;
    }
    const { jobId, projectId } = (params ?? {}) as { jobId?: string; projectId?: string };
    try {
      const result = await workspaceRemotesList({ jobId, projectId });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_remotes_list_failed", message: parseSyncError(error) });
    }
  },
  "workspace.remotes.disconnect": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may disconnect workspace remotes." });
      return;
    }
    const { jobId, remoteId, removeConfig, projectId } = params as {
      jobId?: string;
      remoteId: string;
      removeConfig?: boolean;
      projectId?: string;
    };
    try {
      const result = await workspaceRemotesDisconnect({ jobId, remoteId, removeConfig, projectId });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_remotes_disconnect_failed", message: parseSyncError(error) });
    }
  },
  "workspace.sync": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may sync workspaces." });
      return;
    }
    const { jobId, remoteId, direction, subPath, projectId } = params as {
      jobId: string;
      remoteId: string;
      direction: SyncDirection;
      subPath?: string;
      projectId?: string;
    };
    try {
      const result = await workspaceSync({ jobId, remoteId, direction, subPath, projectId });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_sync_failed", message: parseSyncError(error) });
    }
  },
  "workspace.sync.status": async ({ params, respond }) => {
    const { operationId } = params as { operationId: string };
    try {
      const result = await workspaceSyncStatus({ operationId });
      if (!result) {
        respond(false, { error: "not_found", message: `Sync operation ${operationId} not found.` });
        return;
      }
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_sync_status_failed", message: parseSyncError(error) });
    }
  },
  "workspace.rclone.status": async ({ respond }) => {
    try {
      const result = await workspaceRcloneStatus();
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_rclone_status_failed", message: parseSyncError(error) });
    }
  },
  "workspace.providers.list": async ({ respond }) => {
    try {
      const result = [...(await workspaceProvidersList()), ...workspaceFormProvidersList()];
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_providers_list_failed", message: parseSyncError(error) });
    }
  },
  "workspace.remote.connectForm": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may connect workspace remotes." });
      return;
    }
    const { provider, values, label, jobId } = params as {
      provider: FormProvider;
      values: Record<string, string>;
      label?: string;
      jobId?: string;
    };
    try {
      const result = await workspaceRemoteConnectForm({ provider, values, label, jobId });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_connect_form_failed", message: parseSyncError(error) });
    }
  },
  "workspace.sharepoint.sites.list": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may list SharePoint sites." });
      return;
    }
    const { remoteId, query, projectId } = params as { remoteId: string; query?: string; projectId?: string };
    try {
      const result = await workspaceSharePointSitesList({ remoteId, query, projectId });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_sharepoint_sites_failed", message: parseSyncError(error) });
    }
  },
  "workspace.sharepoint.attach": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may attach SharePoint sites." });
      return;
    }
    const { remoteId, siteId, projectId } = params as { remoteId: string; siteId: string; projectId?: string };
    try {
      const result = await workspaceSharePointSiteAttach({ remoteId, siteId, projectId });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_sharepoint_attach_failed", message: parseSyncError(error) });
    }
  },
  "workspace.create": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may create workspaces." });
      return;
    }
    const { name, description, isManual, projectIds } = params as {
      name: string;
      description?: string;
      isManual?: boolean;
      projectIds?: string[];
    };
    try {
      const result = await workspaceCreate({ name, description, isManual: isManual ?? true, projectIds });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_create_failed", message: (error as Error).message });
    }
  },
  "workspace.list": async ({ params, respond }) => {
    try {
      const selection = selectWorkspacesForList(await workspaceList(), params);
      const globalAccessById = new Map(listGlobalLinks("workspace").map((link) => [link.entityId, link.access]));
      const enriched = selection.workspaces.map((ws) => ({
        ...ws,
        globalAccess: globalAccessById.get(ws.id) ?? null,
      }));
      respond(true, enriched);
    } catch (error) {
      respond(false, { error: "workspace_list_failed", message: (error as Error).message });
    }
  },
  "workspace.get": async ({ params, respond }) => {
    const { id } = params as { id: string };
    try {
      const result = await workspaceGet(id);
      if (!result) {
        respond(false, { error: "not_found", message: `Workspace ${id} not found.` });
        return;
      }
      const mounts = await workspaceMountList(id);
      const protection = getWorkspaceProtection(result);
      respond(true, {
        workspace: result,
        mounts,
        protectedPaths: protection.protectedPaths,
        protectedExact: protection.protectedExact,
        // The narrower set the file browser must not offer an EDITOR for, not
        // only a delete button: these are refused on write as well.
        immutablePaths: protection.immutablePaths,
      });
    } catch (error) {
      respond(false, { error: "workspace_get_failed", message: (error as Error).message });
    }
  },
  "workspace.getDefault": async ({ respond }) => {
    try {
      const result = await workspaceGetDefault();
      if (!result) {
        respond(false, { error: "not_found", message: "No default workspace configured." });
        return;
      }
      const mounts = await workspaceMountList(result.id);
      respond(true, { workspace: result, mounts });
    } catch (error) {
      respond(false, { error: "workspace_get_default_failed", message: (error as Error).message });
    }
  },
  "workspace.setDefault": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may set the default workspace." });
      return;
    }
    const { id } = params as { id: string };
    try {
      const result = await workspaceSetDefault(id);
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_set_default_failed", message: (error as Error).message });
    }
  },
  "workspace.pin": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may pin workspaces." });
      return;
    }
    const { id, pinned } = params as { id: string; pinned: boolean };
    try {
      const result = await workspaceSetPinned(id, pinned);
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_pin_failed", message: (error as Error).message });
    }
  },
  "workspace.touch": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may touch workspaces." });
      return;
    }
    const { id } = params as { id: string };
    try {
      await workspaceTouch(id);
      respond(true, { ok: true });
    } catch (error) {
      respond(false, { error: "workspace_touch_failed", message: (error as Error).message });
    }
  },
  "workspace.delete": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may delete workspaces." });
      return;
    }
    const { id } = params as { id: string };
    try {
      const result = await workspaceDelete(id);
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_delete_failed", message: (error as Error).message });
    }
  },
  "workspace.mount.preflight": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may check workspace mount preflight." });
      return;
    }
    const { workspaceId, remoteId, remotePaths, direction, projectId } = params as {
      workspaceId: string;
      remoteId: string;
      remotePaths: string[];
      direction?: SyncDirection;
      projectId?: string;
    };
    try {
      const result = await workspaceMountCapacityPreflight({
        workspaceId,
        remoteId,
        remotePaths,
        direction,
        projectId,
      });
      respond(true, result);
    } catch (error) {
      respond(false, {
        error: "workspace_mount_preflight_failed",
        message: error instanceof Error ? error.message : "Could not check workspace storage. No sync was started.",
      });
    }
  },
  "workspace.mount.add": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may add workspace mounts." });
      return;
    }
    const { workspaceId, remoteId, remotePath, localSubPath, direction, label, projectId, capacityConfirmed } =
      params as {
        workspaceId: string;
        remoteId: string;
        remotePath: string;
        localSubPath?: string;
        direction?: SyncDirection;
        label?: string;
        projectId?: string;
        capacityConfirmed?: boolean;
      };
    try {
      const result = await workspaceMountAdd({
        workspaceId,
        remoteId,
        remotePath,
        localSubPath,
        direction,
        label,
        projectId,
        capacityConfirmed,
      });
      respond(true, result);
    } catch (error) {
      if (error instanceof WorkspaceMountCapacityError) {
        respond(false, { error: error.code, message: error.message, capacity: error.capacity });
        return;
      }
      respond(false, { error: "workspace_mount_add_failed", message: (error as Error).message });
    }
  },
  "workspace.mount.remove": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may remove workspace mounts." });
      return;
    }
    const { workspaceId, mountId } = params as { workspaceId: string; mountId: string };
    try {
      const result = await workspaceMountRemove({ workspaceId, mountId });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_mount_remove_failed", message: (error as Error).message });
    }
  },
  "workspace.mount.list": async ({ params, respond }) => {
    const { workspaceId } = params as { workspaceId: string };
    try {
      const result = await workspaceMountList(workspaceId);
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_mount_list_failed", message: (error as Error).message });
    }
  },
  "workspace.syncAll": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may sync workspaces." });
      return;
    }
    const { workspaceId, jobId, mountId } = params as {
      workspaceId: string;
      jobId?: string;
      mountId?: string;
    };
    try {
      // jobId is used by the rclone sync engine to resolve the local path.
      // If not provided, fall back to workspaceId as a synthetic reference
      // (workspace-level sync doesn't need a specific job dir).
      const effectiveJobId = jobId || workspaceId;
      const result = await workspaceSyncAll({ workspaceId, jobId: effectiveJobId, mountId });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_sync_all_failed", message: parseSyncError(error) });
    }
  },
  "workspace.files.list": async ({ params, respond, client }) => {
    const { workspaceId, path, includeHidden } = params as {
      workspaceId: string;
      path?: string;
      includeHidden?: boolean;
    };
    const ws = await workspaceGet(workspaceId);
    if (!ws) {
      respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` });
      return;
    }
    if (refuseNonOwnerAgentWorkspaceRead(ws, respond, client)) {
      return;
    }
    try {
      const ref = { provider: "local" as const, uri: ws.localPath };
      const result = await listWorkspaceDirectory(ref, path, includeHidden === true, {
        enforcePhysicalContainment: true,
      });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
    }
  },
  "workspace.files.search": async ({ params, respond, client }) => {
    const { workspaceId, query, path, limit } = params as {
      workspaceId: string;
      query: string;
      path?: string;
      limit?: number;
    };
    const ws = await workspaceGet(workspaceId);
    if (!ws) {
      respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` });
      return;
    }
    if (refuseNonOwnerAgentWorkspaceRead(ws, respond, client)) {
      return;
    }
    try {
      const ref = { provider: "local" as const, uri: ws.localPath };
      const result = await searchWorkspace(ref, query, path, limit ?? 100, {
        enforcePhysicalContainment: true,
      });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
    }
  },
  "workspace.files.signUrl": async ({ params, respond, client }) => {
    const result = await signWorkspaceFileUrlForClient({ rawParams: params, client, scope: "project" });
    if (!result.ok) {
      respond(false, { error: result.error, message: result.message });
      return;
    }
    respond(true, { url: result.url });
  },
  // Instance-wide twin for All-projects inbox entries: refused to downloaded and pretend-project apps by the existing
  // fences; entry's own non-pretend projectId is resolved server-side from `requestId`.
  "workspace.files.signUrlAll": async ({ params, respond, client }) => {
    const result = await signWorkspaceFileUrlForClient({ rawParams: params, client, scope: "all" });
    if (!result.ok) {
      respond(false, { error: result.error, message: result.message });
      return;
    }
    respond(true, { url: result.url });
  },
  "workspace.files.download": async ({ params, respond, client }) => {
    const { workspaceId, path } = params as { workspaceId: string; path: string };
    const ws = await workspaceGet(workspaceId);
    if (!ws) {
      respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` });
      return;
    }
    if (refuseNonOwnerAgentWorkspaceRead(ws, respond, client)) {
      return;
    }
    try {
      const ref = { provider: "local" as const, uri: ws.localPath };
      // Physical containment: a symlinked component or leaf is refused, so a
      // link an agent planted (or a share's note talked it into planting)
      // never reads a file outside the root (sharing security review, finding 18).
      const result = await readWorkspaceFileForDownload(ref, path, { enforcePhysicalContainment: true });
      // The agent page shows an agent's AGENTS.md and ROLE.md through here; a
      // file the prompt cuts says so where the operator reads it (#859, #865).
      const warning = workspaceFilePromptWarning(path, () =>
        Buffer.from(result.contentBase64, "base64").toString("utf8"),
      );
      respond(true, warning ? { ...result, warning } : result);
    } catch (error) {
      respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
    }
  },
  "workspace.files.downloadDir": async ({ params, respond, client }) => {
    const { workspaceId, path: dirPath } = params as { workspaceId: string; path?: string };
    const ws = await workspaceGet(workspaceId);
    if (!ws) {
      respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` });
      return;
    }
    if (refuseNonOwnerAgentWorkspaceRead(ws, respond, client)) {
      return;
    }
    try {
      const root = nodePath.resolve(ws.localPath);
      const target = dirPath ? nodePath.resolve(root, dirPath) : root;
      const rootPrefix = `${root}${nodePath.sep}`;
      if (target !== root && !target.startsWith(rootPrefix)) {
        respond(false, { error: "invalid_path", message: "Path is outside workspace root." });
        return;
      }
      // The check above is on the path's text. A link inside the root can still
      // point outside it, so the physical target is checked too.
      await assertWorkspacePathPhysicallyContained({ provider: "local", uri: ws.localPath }, dirPath);
      const stat = await fs.stat(target);
      if (!stat.isDirectory()) {
        respond(false, { error: "not_a_directory", message: "Path is not a directory." });
        return;
      }
      const zipBuffer = await buildZipFromDir(target, root);
      const folderName = dirPath ? nodePath.basename(target) : nodePath.basename(root);
      respond(true, {
        fileName: `${folderName}.zip`,
        mimeType: "application/zip",
        contentBase64: zipBuffer.toString("base64"),
      });
    } catch {
      // These two resolve a path and stat it themselves, and both refuse a bad
      // one WITHOUT echoing it ("Path is outside workspace root.", "Path is not
      // a directory.") a few lines above. `workspaceErrorMessage` maps what it
      // knows and returns `error.message` for the rest, which for a failed
      // `fs.stat` is `ENOENT: ... stat '<absolute host path>'` -- the very
      // thing the refusals above are careful not to say. Code unchanged.
      respond(false, { error: "workspace_error", message: "The folder could not be read." });
    }
  },
  "workspace.files.dirSummary": async ({ params, respond, client }) => {
    const { workspaceId, path: dirPath } = params as { workspaceId: string; path?: string };
    const ws = await workspaceGet(workspaceId);
    if (!ws) {
      respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` });
      return;
    }
    if (refuseNonOwnerAgentWorkspaceRead(ws, respond, client)) {
      return;
    }
    try {
      const root = nodePath.resolve(ws.localPath);
      const target = dirPath ? nodePath.resolve(root, dirPath) : root;
      const rootPrefix = `${root}${nodePath.sep}`;
      if (target !== root && !target.startsWith(rootPrefix)) {
        respond(false, { error: "invalid_path", message: "Path is outside workspace root." });
        return;
      }
      // The check above is on the path's text. A link inside the root can still
      // point outside it, so the physical target is checked too.
      await assertWorkspacePathPhysicallyContained({ provider: "local", uri: ws.localPath }, dirPath);
      const stat = await fs.stat(target);
      if (!stat.isDirectory()) {
        respond(false, { error: "not_a_directory", message: "Path is not a directory." });
        return;
      }
      const summary = await summarizeDirForZip(target);
      respond(true, summary);
    } catch {
      // These two resolve a path and stat it themselves, and both refuse a bad
      // one WITHOUT echoing it ("Path is outside workspace root.", "Path is not
      // a directory.") a few lines above. `workspaceErrorMessage` maps what it
      // knows and returns `error.message` for the rest, which for a failed
      // `fs.stat` is `ENOENT: ... stat '<absolute host path>'` -- the very
      // thing the refusals above are careful not to say. Code unchanged.
      respond(false, { error: "workspace_error", message: "The folder could not be read." });
    }
  },
  "workspace.files.upload": async ({ params, respond, client }) => {
    const { workspaceId, path, contentBase64, overwrite, baseHash } = params as {
      workspaceId: string;
      path: string;
      contentBase64: string;
      overwrite?: boolean;
      baseHash?: unknown;
    };
    const ws = await workspaceGet(workspaceId);
    if (!ws) {
      respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` });
      return;
    }
    if (refuseEngramWorkspaceMutation(ws, respond, client)) {
      return;
    }
    // The agent page saves AGENTS.md and ROLE.md through here. An always-on
    // file over the limit is refused, not written, and the operator's edit
    // stays in the editor with the reason (operator decision of 2026-09-25).
    const tooLarge = workspaceFileSaveRefusal(path, () => Buffer.from(contentBase64, "base64").toString("utf8"));
    if (tooLarge) {
      respond(false, { error: INSTRUCTION_FILE_TOO_LARGE, message: tooLarge });
      return;
    }
    const expectedBaseHash =
      baseHash === undefined || baseHash === null
        ? baseHash
        : typeof baseHash === "string" && /^[0-9a-f]{64}$/i.test(baseHash)
          ? baseHash.toLowerCase()
          : undefined;
    if (baseHash !== undefined && expectedBaseHash === undefined) {
      respond(false, { error: "invalid_base_hash", message: "baseHash must be a 64-character hex SHA-256 or null." });
      return;
    }
    try {
      const ref = { provider: "local" as const, uri: ws.localPath };
      // The guarded commit: physical containment is re-checked and any linked
      // component refused immediately before the write, so a save never lands
      // on whatever a symlink points at. Send changes rides this save (sharing
      // security review, finding 18).
      const result = await workspaceFileLock.enqueue(lockKeyFor(ref, path), () =>
        writeWorkspaceFileFromBase64(ref, path, contentBase64, overwrite !== false, revalidateWorkspaceCommit, {
          baseHash: expectedBaseHash,
        }),
      );
      emitWorkspaceFilesUpdated(workspaceId, { action: "upload", origin: "user", path });
      // Flag oversized / archive uploads so the prompt builder can warn the
      // agent, and point it at the attachment skill, on its next turn.
      try {
        maybeRecordUpload({
          workspaceId,
          workspaceRoot: ws.localPath,
          path,
          sizeBytes: base64ByteLength(contentBase64),
        });
      } catch {
        /* best-effort -- never break the upload */
      }
      respond(true, result);
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      const refusal =
        code === "workspace_file_changed"
          ? { error: "file_changed", message: "The file changed since you read it, so nothing was written." }
          : code === "workspace_file_gone"
            ? { error: "file_gone", message: "The file is no longer there, so nothing was written." }
            : expectedBaseHash === null && code === "workspace_file_exists"
              ? { error: "file_exists", message: "The file already exists, so nothing was written." }
              : { error: "workspace_error", message: workspaceErrorMessage(error) };
      respond(false, refusal);
    }
  },
  "workspace.files.mkdir": async ({ params, respond, client }) => {
    const { workspaceId, path } = params as { workspaceId: string; path: string };
    const ws = await workspaceGet(workspaceId);
    if (!ws) {
      respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` });
      return;
    }
    if (refuseEngramWorkspaceMutation(ws, respond, client)) {
      return;
    }
    try {
      const ref = { provider: "local" as const, uri: ws.localPath };
      const result = await mkdirWorkspace(ref, path);
      emitWorkspaceFilesUpdated(workspaceId, { action: "mkdir", origin: "user", path });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
    }
  },
  "workspace.files.delete": async ({ params, respond, client }) => {
    const { workspaceId, path } = params as { workspaceId: string; path: string };
    const ws = await workspaceGet(workspaceId);
    if (!ws) {
      respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` });
      return;
    }
    if (refuseEngramWorkspaceMutation(ws, respond, client)) {
      return;
    }
    const protectedRefusal = destructiveProtectionRefusal(ws, path, "deleted");
    if (protectedRefusal) {
      respond(false, undefined, protectedRefusal);
      return;
    }
    try {
      const ref = { provider: "local" as const, uri: ws.localPath };
      await deleteWorkspacePath(ref, path);
      emitWorkspaceFilesUpdated(workspaceId, { action: "delete", origin: "user", path });
      respond(true, { deleted: true });
    } catch (error) {
      respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
    }
  },
  "workspace.files.rename": async ({ params, respond, client }) => {
    const { workspaceId, path, newName } = params as { workspaceId: string; path: string; newName: string };
    const ws = await workspaceGet(workspaceId);
    if (!ws) {
      respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` });
      return;
    }
    if (refuseEngramWorkspaceMutation(ws, respond, client)) {
      return;
    }
    const protectedRefusal = destructiveProtectionRefusal(ws, path, "renamed");
    if (protectedRefusal) {
      respond(false, undefined, protectedRefusal);
      return;
    }
    try {
      const ref = { provider: "local" as const, uri: ws.localPath };
      const result = await renameWorkspacePath(ref, path, newName);
      emitWorkspaceFilesUpdated(workspaceId, { action: "rename", origin: "user", path, newName });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
    }
  },
  "workspace.files.move": async ({ params, respond, client }) => {
    const { workspaceId, path, destPath } = params as { workspaceId: string; path: string; destPath: string };
    const ws = await workspaceGet(workspaceId);
    if (!ws) {
      respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` });
      return;
    }
    if (refuseEngramWorkspaceMutation(ws, respond, client)) {
      return;
    }
    const protectedRefusal = destructiveProtectionRefusal(ws, path, "moved");
    if (protectedRefusal) {
      respond(false, undefined, protectedRefusal);
      return;
    }
    try {
      const ref = { provider: "local" as const, uri: ws.localPath };
      const result = await moveWorkspacePath(ref, path, destPath);
      emitWorkspaceFilesUpdated(workspaceId, { action: "move", origin: "user", path, destPath });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
    }
  },
  "workspace.files.copy": async ({ params, respond, client }) => {
    const { sourceWorkspaceId, sourcePath, destWorkspaceId, destPath } = params as {
      sourceWorkspaceId: string;
      sourcePath: string;
      destWorkspaceId: string;
      destPath: string;
    };
    const srcWs = await workspaceGet(sourceWorkspaceId);
    if (!srcWs) {
      respond(false, { error: "not_found", message: `Source workspace ${sourceWorkspaceId} not found.` });
      return;
    }
    const destWs = await workspaceGet(destWorkspaceId);
    if (!destWs) {
      respond(false, { error: "not_found", message: `Destination workspace ${destWorkspaceId} not found.` });
      return;
    }
    if (refuseEngramWorkspaceMutation(destWs, respond, client)) {
      return;
    }
    const sourceRefusal = copySourceRefusal(srcWs, sourcePath);
    if (sourceRefusal) {
      respond(false, undefined, sourceRefusal);
      return;
    }
    try {
      const srcRef = { provider: "local" as const, uri: srcWs.localPath };
      const destRef = { provider: "local" as const, uri: destWs.localPath };
      const result = await copyWorkspacePath(srcRef, sourcePath, destRef, destPath);
      emitWorkspaceFilesUpdated(destWorkspaceId, { action: "copy", origin: "user", path: result.path });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
    }
  },
  "workspace.files.crossMove": async ({ params, respond, client }) => {
    const { sourceWorkspaceId, sourcePath, destWorkspaceId, destPath } = params as {
      sourceWorkspaceId: string;
      sourcePath: string;
      destWorkspaceId: string;
      destPath: string;
    };
    const srcWs = await workspaceGet(sourceWorkspaceId);
    if (!srcWs) {
      respond(false, { error: "not_found", message: `Source workspace ${sourceWorkspaceId} not found.` });
      return;
    }
    const destWs = await workspaceGet(destWorkspaceId);
    if (!destWs) {
      respond(false, { error: "not_found", message: `Destination workspace ${destWorkspaceId} not found.` });
      return;
    }
    if (
      refuseEngramWorkspaceMutation(srcWs, respond, client) ||
      refuseEngramWorkspaceMutation(destWs, respond, client)
    ) {
      return;
    }
    const protectedRefusal = destructiveProtectionRefusal(srcWs, sourcePath, "moved");
    if (protectedRefusal) {
      respond(false, undefined, protectedRefusal);
      return;
    }
    try {
      const srcRef = { provider: "local" as const, uri: srcWs.localPath };
      const destRef = { provider: "local" as const, uri: destWs.localPath };
      const result = await crossMoveWorkspacePath(srcRef, sourcePath, destRef, destPath);
      emitWorkspaceFilesUpdated(sourceWorkspaceId, { action: "move", origin: "user", path: sourcePath });
      emitWorkspaceFilesUpdated(destWorkspaceId, { action: "move", origin: "user", path: result.path });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
    }
  },
  "workspace.remote.listDir": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may browse remote directories." });
      return;
    }
    const { remoteId, path, projectId } = params as { remoteId: string; path?: string; projectId?: string };
    try {
      const remotes = await workspaceRemotesList({ jobId: undefined, projectId });
      const remote = remotes.find((r: any) => r.id === remoteId);
      if (!remote) {
        respond(false, { error: "not_found", message: `Remote ${remoteId} not found.` });
        return;
      }
      const entries = await workspaceRemoteListDir({ remoteId: remote.id, path, projectId });
      respond(true, { entries });
    } catch (error) {
      respond(false, {
        error: "remote_list_failed",
        message: error instanceof Error ? error.message : "Failed to list remote directory.",
      });
    }
  },
  "workspace.remote.mkdir": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may create remote directories." });
      return;
    }
    const { remoteId, path, projectId } = params as { remoteId: string; path: string; projectId?: string };
    try {
      const remotes = await workspaceRemotesList({ jobId: undefined, projectId });
      const remote = remotes.find((r: any) => r.id === remoteId);
      if (!remote) {
        respond(false, { error: "not_found", message: `Remote ${remoteId} not found.` });
        return;
      }
      await workspaceRemoteMkdir({ remoteId: remote.id, path, projectId });
      respond(true, { created: true });
    } catch (error) {
      respond(false, {
        error: "remote_mkdir_failed",
        message: error instanceof Error ? error.message : "Failed to create remote folder.",
      });
    }
  },
  "workspace.cloudDrive.connect": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may connect a cloud drive." });
      return;
    }
    const { provider, projectId, connectionId } = (params ?? {}) as {
      provider?: unknown;
      projectId?: string;
      connectionId?: string;
    };
    if (!isOAuthProvider(provider)) {
      respond(false, { error: "invalid_provider", message: "That cloud provider is not supported." });
      return;
    }
    if (!projectId?.trim()) {
      respond(false, { error: "project_id_required", message: "Choose a project first." });
      return;
    }
    try {
      const connections = getGatewayConnectionsRuntime();
      const sessionInput = getGatewaySessionInputRuntime();
      // The candidate store is a converged process-wide registry that dedups
      // by identity, so this handler-time configure is idempotent; the module
      // cannot configure at import time because the runtime slot is filled
      // later in boot.
      configureWorkspaceConnectionRuntime(connections);
      const result = await connectCloudDriveForWorkspace(
        {
          provider,
          projectId,
          ...(connectionId ? { connectionId } : {}),
          onPage: (params as { onPage?: unknown }).onPage === true,
        },
        {
          readiness: async (input) => await connections.cloudDriveReadiness(input),
          rcloneStatus: workspaceRcloneStatus,
          connectRemote: workspaceConnectionRemoteConnect,
          ensureSession: async (sessionKey) => {
            await sessionInput.ensureTarget({ sessionKey });
          },
          assignInitialSessionProject,
          deliver: async (input) => await sessionInput.deliver(input),
        },
      );
      respond(true, result);
    } catch (error) {
      respond(false, {
        error: "workspace_cloud_drive_connect_failed",
        message: parseSyncError(error),
      });
    }
  },
};
