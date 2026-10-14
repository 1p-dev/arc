// Agent-facing tools for workspace cloud sync (workspace_cloud_* family).
// Thin wrappers over the existing engine: OAuth/remotes/rclone plumbing lives
// in workspace-sync.ts,
// mount lifecycle + safety rules live in workspace-manager.ts, and the pure
// classification/path helpers in workspace-mounts.ts. No new sync logic here:
// every invariant (no workspace-root mounts, no nested shares, collision
// guard, stale-lock recovery) is enforced by the wrapped functions.
//
// Credentials NEVER pass through agents: connect returns a browser consent
// URL for the USER to open; the OAuth secret exchange stays in the
// relay/gateway. See planning/cloud-drives/agent-cloud-tools.md for the full design.

import { readdir } from "node:fs/promises";
import nodePath from "node:path";
import {
  jsonToolResult as ok,
  toolErrorResult as err,
  // The mount-capacity guard is the platform refusing a storage commitment and
  // naming what to do next; it is marked as a refusal rather than trusted to a
  // vocabulary that has to be told about it. Same family as the Workspace
  // structural guard the 0.3.213 probe caught (abnormality 1).
  toolRefusalResult as refuse,
} from "../agents/tools/registry/tool-result.js";
import {
  WorkspaceCloudAttachInput,
  WorkspaceCloudBrowseInput,
  WorkspaceCloudConnectInput,
  WorkspaceCloudConnectStatusInput,
  WorkspaceCloudDetachInput,
  WorkspaceCloudHistoryInput,
  WorkspaceCloudMkdirInput,
  WorkspaceCloudStatusInput,
  WorkspaceCloudSyncInput,
} from "../agents/tools/registry/tool-schemas.js";
import { getOrchestrationDb as getDb } from "../player-one-db/orchestration-store.js";
import { isOAuthProvider, type SyncDirection, type Workspace, type WorkspaceRemote } from "../orchestration/types.js";
import {
  listAccessibleWorkspaces,
  requireWorkspaceAccess,
  resolveWorkspaceCallerProjectId,
  type WorkspaceAccessRequirement,
  type WorkspaceCallerContext,
} from "./access.js";
import {
  ensureDefaultWorkspace,
  workspaceMountAdd,
  WorkspaceMountCapacityError,
  workspaceMountList,
  workspaceMountRemove,
  workspaceSyncAll,
} from "./manager.js";
import { classifySyncError, defaultLocalSubPathFor } from "./mounts.js";
import {
  dropboxNamespaceNote,
  parseSyncError,
  workspaceOAuthStart,
  workspaceOAuthStatus,
  workspaceProvidersList,
  workspaceRcloneStatus,
  workspaceRemoteBrowse,
  workspaceRemoteMkdir,
  workspaceRemotesList,
} from "./sync.js";

// ---------------------------------------------------------------------------
// Shared helpers (same ok/err result convention as workspace-files.ts)
// ---------------------------------------------------------------------------

/** Resolve a workspace by id or slug; omitted means the default workspace. */
async function resolveWorkspace(
  idOrSlug: string | undefined,
  context: WorkspaceCallerContext,
  requirement: WorkspaceAccessRequirement,
): Promise<Workspace> {
  if (idOrSlug && idOrSlug.trim()) {
    return (await requireWorkspaceAccess(idOrSlug.trim(), context, requirement)).workspace;
  }
  const fallback = await ensureDefaultWorkspace();
  try {
    return (await requireWorkspaceAccess(fallback.id, context, requirement)).workspace;
  } catch (error) {
    // A caller working inside a Project usually cannot reach the global default
    // workspace, so falling back to it turned "which workspace?" into a bare
    // workspace_not_found_or_inaccessible. Use what this caller can actually
    // reach: one candidate is unambiguous, several means we must ask.
    const accessible = (await listAccessibleWorkspaces(context)).filter((entry) =>
      requirement === "manage" ? entry.access.manage : entry.access.use,
    );
    if (accessible.length === 1) {
      return accessible[0].workspace;
    }
    if (accessible.length > 1) {
      throw new Error(
        `workspace_required: name the workspace -- you can use ${accessible
          .map((entry) => entry.workspace.slug)
          .join(", ")}`,
        { cause: error },
      );
    }
    throw error;
  }
}

async function findRemote(remoteId: string, context: WorkspaceCallerContext): Promise<WorkspaceRemote> {
  const remotes = await workspaceRemotesList({ projectId: resolveWorkspaceCallerProjectId(context) ?? undefined });
  const remote = remotes.find((r) => r.id === remoteId);
  if (!remote) {
    throw new Error(`Cloud account '${remoteId}' not found. Use workspace_cloud_status to list connected accounts.`);
  }
  return remote;
}

/**
 * Does this local folder hold anything a sync could upload?
 *
 * Short-circuits on the first file, so a populated folder costs one readdir.
 * A missing or unreadable folder returns false: we only report emptiness we
 * are sure about, and never turn a permissions problem into a content claim.
 */
export async function localFolderHasFiles(localPath: string): Promise<boolean> {
  let entries;
  try {
    entries = await readdir(localPath, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isFile() || entry.isSymbolicLink()) {
      return true;
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (await localFolderHasFiles(nodePath.join(localPath, entry.name))) {
      return true;
    }
  }
  return false;
}

/**
 * A push or two-way sync of an empty folder succeeds having moved nothing,
 * which reads exactly like a real transfer. Say so, and name the absolute path,
 * because the usual cause is files written somewhere else -- a relative path
 * inside a job resolves against the job directory, not the mount.
 */
export function emptySourceNote(params: {
  direction: SyncDirection;
  localFullPath: string;
  hasFiles: boolean;
  shadowCopy?: { path: string; files: number };
}): string | undefined {
  if (params.hasFiles) {
    return undefined;
  }
  if (params.direction !== "push" && params.direction !== "bisync") {
    return undefined;
  }
  const opening = `Nothing was uploaded: ${params.localFullPath} is empty.`;
  if (params.shadowCopy) {
    const count = params.shadowCopy.files === 1 ? "1 file" : `${params.shadowCopy.files} files`;
    return (
      `${opening} A folder of the same name holding ${count} is at ${params.shadowCopy.path}, ` +
      `which is NOT synced -- that is almost certainly where these files were meant to go. ` +
      `Move them to ${params.localFullPath} and sync again.`
    );
  }
  return `${opening} Files to upload must be written to that exact path -- a relative path resolves against your current directory, which may be elsewhere.`;
}

/** Count files under a directory, stopping once the cap is reached. */
async function countFilesBounded(dir: string, cap: number): Promise<number> {
  let total = 0;
  const queue = [dir];
  while (queue.length > 0 && total < cap) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        queue.push(nodePath.join(current, entry.name));
      } else {
        total += 1;
      }
      if (total >= cap) {
        break;
      }
    }
  }
  return total;
}

/**
 * Find a populated folder elsewhere in the workspace whose trailing path
 * segments match the mount's own, i.e. the copy an agent built by accident.
 *
 * This exists because guarding every way a file can be written is hopeless --
 * a shell redirect bypasses any tool-level check. Looking at the outcome
 * catches all of them, and it only runs when the mounted folder is already
 * known to be empty, so the cost lands solely in the failure case. The walk is
 * bounded in both depth and directories visited so a large workspace cannot
 * turn a status call into a filesystem crawl.
 */
export async function findShadowedCopy(params: {
  workspaceRoot: string;
  localSubPath: string;
  maxDirs?: number;
  maxDepth?: number;
}): Promise<{ path: string; files: number } | undefined> {
  const wanted = params.localSubPath
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment.length > 0);
  if (wanted.length === 0) {
    return undefined;
  }

  const mountPath = nodePath.join(params.workspaceRoot, ...wanted);
  const maxDirs = params.maxDirs ?? 400;
  const maxDepth = params.maxDepth ?? 8;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: params.workspaceRoot, depth: 0 }];
  let visited = 0;

  while (queue.length > 0 && visited < maxDirs) {
    const { dir, depth } = queue.shift()!;
    visited += 1;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const child = nodePath.join(dir, entry.name);
      if (child === mountPath) {
        continue;
      }
      const segments = child.slice(params.workspaceRoot.length + 1).split(nodePath.sep);
      const tail = segments.slice(-wanted.length);
      if (tail.length === wanted.length && tail.every((segment, i) => segment === wanted[i])) {
        const files = await countFilesBounded(child, 500);
        if (files > 0) {
          return { path: child, files };
        }
        continue;
      }
      if (depth + 1 <= maxDepth) {
        queue.push({ dir: child, depth: depth + 1 });
      }
    }
  }
  return undefined;
}

/** Friendly per-mount sync line for lastSync / sync summaries. */
function friendlySyncStatus(status: string, rawError?: string): string | undefined {
  if (status === "running") {
    return "Sync in progress.";
  }
  if (status === "done") {
    return "Synced OK.";
  }
  const classified = classifySyncError(rawError);
  if (classified?.message) {
    return classified.message;
  }
  if (status === "failed") {
    return "Failed.";
  }
  // The rclone job finished but was reaped before its outcome was read; the
  // transfer very likely succeeded and the next sync confirms it either way.
  if (status === "unknown") {
    return "Finished, result unconfirmed.";
  }
  return undefined;
}

/** Resolve a mount's absolute local folder from its workspace. */
function mountLocalFullPath(workspace: Workspace, localSubPath: string): string {
  return localSubPath ? nodePath.join(workspace.localPath, localSubPath) : workspace.localPath;
}

// ---------------------------------------------------------------------------
// workspace_cloud_status — THE entry point: providers, accounts, mounts, health
// ---------------------------------------------------------------------------

export function createWorkspaceCloudStatusTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_cloud_status",
    label: "Cloud Sync Status",
    description:
      "Cloud sync overview for a workspace: available storage providers (and whether each is configured on this server), " +
      "connected cloud accounts, sync daemon health, and every attached cloud folder with its last sync result. " +
      "Call this FIRST for any cloud-drive request — it tells you what is possible and what already exists. " +
      "errorKind 'collision' on a mount means a benign skip (another sync of that folder was already running), not a real failure. " +
      "errorKind 'mass_delete_guard' means the sync stopped itself because more than half the files on one side had gone and " +
      "changed nothing — the guard working, not a breakage; syncing again lets an intended deletion through. " +
      "A mount's listing of 'walk' means that folder is listed piece by piece because listing it all at once needed more memory than a sync is allowed: " +
      "syncs are slower but correct, and a full resync clears the mark. waitingForMemory means the last pass was postponed for lack of memory on the instance, not that it failed. " +
      "A mount's mirrorWarning means that folder has never finished a normal two-way sync, so every pass re-baselines it: " +
      "deletions do not propagate and the folder is a growing superset of both sides, not a mirror. Use it to answer " +
      '"why did the files I deleted come back".',
    parameters: WorkspaceCloudStatusInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspace } = params as { workspace?: string };
      try {
        const ws = await resolveWorkspace(workspace, context, "use");
        const [providers, remotes, rclone, mounts] = await Promise.all([
          workspaceProvidersList(),
          workspaceRemotesList({ projectId: resolveWorkspaceCallerProjectId(context) ?? undefined }),
          workspaceRcloneStatus().catch(() => ({ running: false as const, mode: undefined, version: undefined })),
          workspaceMountList(ws.id),
        ]);
        const response: Record<string, unknown> = {
          workspace: { id: ws.id, slug: ws.slug, name: ws.name },
          syncDaemon: rclone.running
            ? { running: true, mode: rclone.mode }
            : {
                running: false,
                mode: rclone.mode,
                note:
                  rclone.mode === "child"
                    ? "The sync engine (rclone) could not be run on this instance — syncs will fail until an operator checks the image."
                    : "The sync service (rclone) is not reachable — connects and syncs will fail until an operator starts it.",
              },
          providers,
          accounts: remotes.map((r) => ({
            remoteId: r.id,
            provider: r.provider,
            label: r.label || undefined,
            connectedAt: r.createdAt,
          })),
          mounts: await Promise.all(
            mounts.map(async (m) => {
              const localFullPath = mountLocalFullPath(ws, m.localSubPath);
              const hasFiles = await localFolderHasFiles(localFullPath);
              const note = emptySourceNote({
                direction: m.direction,
                localFullPath,
                hasFiles,
                shadowCopy: hasFiles
                  ? undefined
                  : await findShadowedCopy({ workspaceRoot: ws.localPath, localSubPath: m.localSubPath }),
              });
              return {
                mountId: m.id,
                remoteId: m.remoteId,
                cloudPath: m.remotePath || "(entire drive)",
                workspaceFolder: m.localSubPath,
                workspacePath: localFullPath,
                direction: m.direction,
                label: m.label || undefined,
                warning: note,
                // Both of these are memory facts about THIS folder, and an
                // agent asked "why is this sync slow" or "why has it not run"
                // can answer from them without an operator.
                listing: m.listing,
                waitingForMemory: m.waitingForMemory?.message,
                lastSync: m.lastSync
                  ? {
                      status: m.lastSync.status,
                      startedAt: m.lastSync.startedAt,
                      completedAt: m.lastSync.completedAt,
                      bytesTransferred: m.lastSync.bytesTransferred,
                      summary: [
                        friendlySyncStatus(m.lastSync.status, m.lastSync.error),
                        m.lastSync.status === "done" ? note : undefined,
                      ]
                        .filter(Boolean)
                        .join(" "),
                      errorKind: m.lastSync.errorKind,
                      resync: m.lastSync.resync,
                    }
                  : undefined,
                // The folder is a growing superset rather than a mirror: say so
                // here, because every pass reports success (#492).
                mirrorWarning: m.mirrorWarning
                  ? {
                      kind: m.mirrorWarning.kind,
                      resyncPasses: m.mirrorWarning.resyncPasses,
                      message: m.mirrorWarning.message,
                    }
                  : undefined,
              };
            }),
          ),
        };
        if (remotes.length === 0) {
          response.hint =
            "No cloud accounts connected yet. Use workspace_cloud_connect to start the browser consent flow (only for providers with configured: true).";
        }
        return ok(response);
      } catch (error) {
        return err("workspace_cloud_status_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_cloud_connect — start OAuth; the USER completes it in the browser
// ---------------------------------------------------------------------------

export function createWorkspaceCloudConnectTool() {
  return {
    name: "workspace_cloud_connect",
    label: "Connect Cloud Account",
    description:
      "Start connecting a cloud storage account (OAuth). Returns an authUrl the USER must open in their browser to grant access — " +
      "send it to them as a markdown link, then poll workspace_cloud_connect_status with the returned stateToken. " +
      "NEVER ask the user for passwords or tokens; the browser consent flow is the only way credentials enter the system. " +
      "Fails when the provider has no OAuth app configured on this server (workspace_cloud_status shows configured flags).",
    parameters: WorkspaceCloudConnectInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { provider } = params as { provider: string };
      try {
        if (!isOAuthProvider(provider)) {
          return err(
            "unsupported_provider",
            `'${provider}' is not a supported cloud provider. Use workspace_cloud_status to list providers.`,
          );
        }
        const providers = await workspaceProvidersList();
        const entry = providers.find((p) => p.provider === provider);
        if (!entry?.configured) {
          return err(
            "provider_not_configured",
            `${entry?.displayName ?? provider} has no OAuth app configured on this server, so accounts cannot be connected. An operator must register the app (client id/secret) first.`,
          );
        }
        const { authUrl, stateToken } = await workspaceOAuthStart({ provider: provider });
        return ok({
          provider,
          authUrl,
          stateToken,
          message:
            `Send the user this link to connect their ${entry.displayName} account: [Connect ${entry.displayName}](${authUrl}). ` +
            "After they finish the browser consent, poll workspace_cloud_connect_status with the stateToken (every 10-20 seconds; it stays 'pending' until they complete it).",
        });
      } catch (error) {
        return err("workspace_cloud_connect_failed", parseSyncError(error));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_cloud_connect_status — poll the OAuth session
// ---------------------------------------------------------------------------

export function createWorkspaceCloudConnectStatusTool() {
  return {
    name: "workspace_cloud_connect_status",
    label: "Cloud Connect Status",
    description:
      "Check whether a cloud-account connection started with workspace_cloud_connect has completed. " +
      "Returns 'pending' until the user finishes the browser consent — wait and poll again (every 10-20 seconds, don't spam). " +
      "On success returns the new remoteId for workspace_cloud_browse / workspace_cloud_attach.",
    parameters: WorkspaceCloudConnectStatusInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { stateToken } = params as { stateToken: string };
      try {
        const result = await workspaceOAuthStatus({ stateToken });
        if (result.status === "not_found") {
          return err(
            "connect_session_not_found",
            "No connection attempt matches that stateToken. Start again with workspace_cloud_connect.",
          );
        }
        if (result.status === "pending") {
          return ok({
            status: "pending",
            message: "The user has not finished the browser consent yet. Wait and poll again.",
          });
        }
        if (result.status === "failed") {
          return ok({
            status: "failed",
            error: result.error,
            message: `The connection failed: ${result.error ?? "unknown error"}. Start again with workspace_cloud_connect.`,
          });
        }
        // complete — resolve the freshly-created remote to its id
        const remotes = await workspaceRemotesList({});
        const remote = result.remoteName ? remotes.find((r) => r.remoteName === result.remoteName) : undefined;
        return ok({
          status: "complete",
          remoteId: remote?.id,
          provider: remote?.provider,
          label: remote?.label || undefined,
          message: remote
            ? `Account connected. Use workspace_cloud_browse with remoteId '${remote.id}' to pick a folder, then workspace_cloud_attach.`
            : "Account connected, but the new account row was not found yet — call workspace_cloud_status to list accounts.",
        });
      } catch (error) {
        return err("workspace_cloud_connect_status_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_cloud_browse — list folders in a connected account
// ---------------------------------------------------------------------------

export function createWorkspaceCloudBrowseTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_cloud_browse",
    label: "Browse Cloud Folders",
    description:
      "List folders in a connected cloud account (folders only, same as the UI picker). " +
      "Use path '' (or omit) for the drive root, then descend using the returned paths. Use it to find the folder to attach.",
    parameters: WorkspaceCloudBrowseInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { remoteId, path } = params as { remoteId: string; path?: string };
      try {
        const projectId = resolveWorkspaceCallerProjectId(context) ?? undefined;
        const remote = await findRemote(remoteId, context);
        const { folders, dropboxNamespace } = await workspaceRemoteBrowse({
          remoteId: remote.id,
          path,
          projectId,
        });
        // A namespace or permission problem must never read as "this folder is
        // empty": that sentence sent issue #296 round three times.
        const namespaceNote = dropboxNamespaceNote(dropboxNamespace);
        const note =
          namespaceNote ?? (folders.length === 0 ? "No sub-folders here (files are not listed)." : undefined);
        return ok({
          remoteId: remote.id,
          provider: remote.provider,
          path: path || "",
          folders,
          ...(note ? { note } : {}),
        });
      } catch (error) {
        return err("workspace_cloud_browse_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_cloud_mkdir — create a folder in the cloud account
// ---------------------------------------------------------------------------

export function createWorkspaceCloudMkdirTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_cloud_mkdir",
    label: "Create Cloud Folder",
    description:
      "Create a folder in a connected cloud account, from the drive root (parents are created too). " +
      "Use it before attaching a two-way or pull mount to a folder that does not exist yet: those directions need the " +
      "cloud folder to be there already, while a push creates it on first sync. Works for every provider.",
    parameters: WorkspaceCloudMkdirInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { remoteId, path } = params as { remoteId: string; path: string };
      try {
        const cleanPath = (path ?? "").trim().replace(/^\/+|\/+$/gu, "");
        if (!cleanPath) {
          return err("invalid_params", "path is required -- the drive root already exists.");
        }
        const projectId = resolveWorkspaceCallerProjectId(context) ?? undefined;
        const remote = await findRemote(remoteId, context);
        await workspaceRemoteMkdir({ remoteId: remote.id, path: cleanPath, projectId });
        return ok({
          remoteId: remote.id,
          provider: remote.provider,
          path: cleanPath,
          message: `Created '${cleanPath}' in the cloud account.`,
          hint: "Attach it with workspace_cloud_attach using this same path as remotePath.",
        });
      } catch (error) {
        return err("workspace_cloud_mkdir_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_cloud_attach — attach a cloud folder to a workspace sub-folder
// ---------------------------------------------------------------------------

export function createWorkspaceCloudAttachTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_cloud_attach",
    label: "Attach Cloud Folder",
    description:
      "Attach a cloud folder to a workspace so it syncs (two-way by default). The local side defaults to " +
      "'<Account>/<cloud path>' inside the workspace — the container convention that keeps shares tidy; pass localSubPath " +
      "only when the user explicitly wants a different sub-folder. Syncing onto the workspace ROOT is not allowed, and " +
      "shares can never nest (a share inside or containing another share is rejected with the reason). " +
      "remotePath '' (or omitted) means the entire drive. Download and two-way shares are measured before attachment: " +
      "more than 20% of available storage needs user confirmation, and 95% or more is blocked. " +
      "The initial sync starts automatically in the background.",
    parameters: WorkspaceCloudAttachInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspace, remoteId, remotePath, localSubPath, direction, confirmLargeSync } = params as {
        workspace?: string;
        remoteId: string;
        remotePath?: string;
        localSubPath?: string;
        direction?: SyncDirection;
        confirmLargeSync?: boolean;
      };
      try {
        const ws = await resolveWorkspace(workspace, context, "manage");
        const projectId = resolveWorkspaceCallerProjectId(context) ?? undefined;
        const remote = await findRemote(remoteId, context);
        const cloudPath = remotePath ?? "";
        const effectiveLocal =
          localSubPath && localSubPath.trim() ? localSubPath : defaultLocalSubPathFor(remote, cloudPath);
        const mount = await workspaceMountAdd({
          workspaceId: ws.id,
          remoteId: remote.id,
          remotePath: cloudPath,
          localSubPath: effectiveLocal,
          direction,
          projectId,
          capacityConfirmed: confirmLargeSync,
        });
        return ok({
          mountId: mount.id,
          cloudPath: mount.remotePath || "(entire drive)",
          workspaceFolder: mount.localSubPath,
          direction: mount.direction,
          warnings: mount.warnings,
          message:
            `Attached: '${mount.remotePath || "entire drive"}' now syncs into '${mount.localSubPath}' (${mount.direction}). ` +
            "The initial sync started in the background — check progress with workspace_cloud_status.",
        });
      } catch (error) {
        if (error instanceof WorkspaceMountCapacityError) {
          const nextStep =
            error.code === "workspace_mount_capacity_confirmation_required"
              ? " Ask the user to confirm this storage use, then call this tool again with confirmLargeSync=true."
              : " This limit cannot be overridden.";
          return refuse(error.code, `${error.message}${nextStep}`);
        }
        return err("workspace_cloud_attach_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_cloud_detach — remove a mount; local + cloud files are kept
// ---------------------------------------------------------------------------

export function createWorkspaceCloudDetachTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_cloud_detach",
    label: "Detach Cloud Folder",
    description:
      "Detach a synced cloud folder from a workspace. Stops future syncs only: files already in the workspace are KEPT, " +
      "and nothing is deleted in the cloud. Get mountId from workspace_cloud_status.",
    parameters: WorkspaceCloudDetachInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspace, mountId } = params as { workspace?: string; mountId: string };
      try {
        const ws = await resolveWorkspace(workspace, context, "manage");
        const mount = (await workspaceMountList(ws.id)).find((m) => m.id === mountId);
        if (!mount) {
          return err(
            "mount_not_found",
            `No attached cloud folder '${mountId}' in workspace '${ws.slug}'. Use workspace_cloud_status to list mounts.`,
          );
        }
        await workspaceMountRemove({ workspaceId: ws.id, mountId });
        return ok({
          removed: true,
          mountId,
          message: `Detached '${mount.remotePath || "entire drive"}' from '${mount.localSubPath}'. Local files were kept; cloud files are untouched.`,
        });
      } catch (error) {
        return err("workspace_cloud_detach_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_cloud_sync — trigger a sync now (or a background full re-baseline)
// ---------------------------------------------------------------------------

export function createWorkspaceCloudSyncTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_cloud_sync",
    label: "Sync Cloud Folders",
    description:
      "Trigger a sync now for one attached cloud folder (mountId) or every one in the workspace. Normal syncs are " +
      "incremental — the call waits and returns per-mount results. With fullResync=true it instead STARTS a slow full " +
      "re-baseline in the background (two-way mounts only) and returns immediately — use only when a sync looks wrong, " +
      "and follow progress via workspace_cloud_status. Status 'running' back means a sync of that folder was already " +
      "in progress — that's fine, don't retry.",
    parameters: WorkspaceCloudSyncInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspace, mountId, fullResync } = params as {
        workspace?: string;
        mountId?: string;
        fullResync?: boolean;
      };
      try {
        const ws = await resolveWorkspace(workspace, context, "manage");
        if (mountId) {
          const mount = (await workspaceMountList(ws.id)).find((m) => m.id === mountId);
          if (!mount) {
            return err(
              "mount_not_found",
              `No attached cloud folder '${mountId}' in workspace '${ws.slug}'. Use workspace_cloud_status to list mounts.`,
            );
          }
        }
        if (fullResync) {
          // Same fire-and-forget contract as the UI's Full resync button: a
          // re-baseline of a big folder runs far longer than a tool call
          // should block. Outcome lands in sync_operations either way.
          workspaceSyncAll({ workspaceId: ws.id, jobId: ws.id, mountId, forceResync: true }).catch(() => {});
          return ok({
            started: true,
            fullResync: true,
            message:
              "Full re-baseline started in the background. It can take a long time on big folders — check workspace_cloud_status / workspace_cloud_history for the outcome.",
          });
        }
        const summaries = await workspaceSyncAll({ workspaceId: ws.id, jobId: ws.id, mountId });
        if (summaries.length === 0) {
          return ok({ results: [], message: "No cloud folders are attached to this workspace." });
        }
        const mounts = await workspaceMountList(ws.id);
        return ok({
          results: await Promise.all(
            summaries.map(async (s) => {
              const mount = mounts.find((m) => m.id === s.mountId);
              const localFullPath = mount ? mountLocalFullPath(ws, mount.localSubPath) : undefined;
              let note: string | undefined;
              if (mount && localFullPath && s.status === "done") {
                const hasFiles = await localFolderHasFiles(localFullPath);
                note = emptySourceNote({
                  direction: mount.direction,
                  localFullPath,
                  hasFiles,
                  shadowCopy: hasFiles
                    ? undefined
                    : await findShadowedCopy({ workspaceRoot: ws.localPath, localSubPath: mount.localSubPath }),
                });
              }
              return {
                mountId: s.mountId,
                status: s.status,
                bytesTransferred: s.bytesTransferred,
                workspacePath: localFullPath,
                warning: note,
                summary: [
                  s.status === "running"
                    ? "Already syncing — a sync of this folder was in progress."
                    : friendlySyncStatus(s.status, s.error),
                  note,
                ]
                  .filter(Boolean)
                  .join(" "),
              };
            }),
          ),
        });
      } catch (error) {
        return err("workspace_cloud_sync_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_cloud_history — recent sync runs for one mount
// ---------------------------------------------------------------------------

export function createWorkspaceCloudHistoryTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_cloud_history",
    label: "Cloud Sync History",
    description:
      "Recent sync runs for one attached cloud folder: status, when, duration, bytes moved, and a client-friendly error " +
      "line for failures. A run with resync: true was a re-baseline: it copies what is missing from either side and " +
      "deletes nothing, so it propagated no deletion however successful it looks. " +
      "Use it to answer 'why isn't my folder syncing'. errorKind 'mass_delete_guard' means that run stopped on purpose " +
      "because more than half the files on one side had gone, and changed nothing. errorKind 'collision' means a benign skip " +
      "(another sync was already running), not a real failure.",
    parameters: WorkspaceCloudHistoryInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspace, mountId, limit } = params as { workspace?: string; mountId: string; limit?: number };
      try {
        const ws = await resolveWorkspace(workspace, context, "use");
        const db = getDb();
        // Ownership check + query shape mirror the workspace.mount.history RPC
        // (gateway/server-methods/workspace-mount-actions.ts) -- duplicated rather than
        // imported to keep the tools <-> rpc layering flat.
        const mount = db
          .prepare("SELECT id FROM workspace_mount_points WHERE id = ? AND workspaceId = ?")
          .get(mountId, ws.id);
        if (!mount) {
          return err(
            "mount_not_found",
            `No attached cloud folder '${mountId}' in workspace '${ws.slug}'. Use workspace_cloud_status to list mounts.`,
          );
        }
        const cappedLimit = Math.min(Math.max(Number(limit) || 10, 1), 50);
        const rows = db
          .prepare(
            "SELECT id, status, startedAt, completedAt, error, bytesTransferred, resync FROM sync_operations WHERE mountId = ? ORDER BY startedAt DESC LIMIT ?",
          )
          .all(mountId, cappedLimit) as Array<Record<string, unknown>>;
        const runs = rows.map((row) => {
          const classified = classifySyncError((row.error as string) || undefined);
          const startedMs = Date.parse(row.startedAt as string);
          const completedMs = row.completedAt ? Date.parse(row.completedAt as string) : NaN;
          return {
            status: row.status as string,
            startedAt: row.startedAt as string,
            completedAt: (row.completedAt as string) || undefined,
            durationMs:
              Number.isFinite(startedMs) && Number.isFinite(completedMs)
                ? Math.max(0, completedMs - startedMs)
                : undefined,
            bytesTransferred: typeof row.bytesTransferred === "number" ? row.bytesTransferred : undefined,
            summary: friendlySyncStatus(row.status as string, (row.error as string) || undefined),
            errorKind: classified?.kind,
            // A re-baseline copies what is missing from either side and deletes
            // nothing, so this pass propagated no deletion whatever its status
            // says (#492).
            resync: row.resync === 1 || row.resync === true,
          };
        });
        return ok({ mountId, runs });
      } catch (error) {
        return err("workspace_cloud_history_failed", (error as Error).message);
      }
    },
  };
}
