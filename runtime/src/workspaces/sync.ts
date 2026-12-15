import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
import { CgroupReader } from "../infra/resource-cgroup.js";
import { truncateForModel } from "../infra/truncate-for-model.js";
import { getJob } from "../jobs/store/jobs.js";
import { OAUTH_PROVIDERS } from "../orchestration/types.js";
import type {
  OAuthProvider,
  StorageProvider,
  SyncDirection,
  SyncOperation,
  SyncOperationStatus,
  WorkspaceRemote,
} from "../orchestration/types.js";
import { getOrchestrationDb as getDb } from "../player-one-db/orchestration-store.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import {
  adoptLegacyBisyncListings,
  legacyStateDirLocalPaths,
  localBisyncWorkdir,
  type BisyncWorkdir,
} from "./bisync-listing-adoption.js";
import { releaseOperationLeases, resolveConnectionRemoteFs, type ResolvedRemoteFs } from "./cloud-drive-bridge.js";
import { CLOUD_DRIVE_PROVIDERS, normalizeRemoteOptions } from "./cloud-drive-providers.js";
import { bisyncSessionName, MOUNT_LISTING_WALK, WALK_FALLBACK_NOTE } from "./mounts.js";
import {
  assessRcloneHeadroom,
  clearRcloneMemoryWait,
  ensureRcloneChildDirs,
  recordRcloneMemoryWait,
  rcloneChildIsRunning,
  rcloneMemoryGuardArgs,
  rcloneMemoryPlan,
  resolveRcloneChildPaths,
  runRcloneChild,
  shouldFallBackToWalk,
  type RcloneChildOutcome,
  type RcloneChildPaths,
  type RcloneMemoryPlan,
  type RcloneMemoryWaitNote,
} from "./rclone-child.js";
import {
  hardenRcloneConfigMode,
  prepareRcloneChildState,
  prepareRcloneNamedConfig,
  removeRcloneConfigSection,
} from "./rclone-config.js";
import { redactRcloneSecrets } from "./rclone-redaction.js";
import {
  forgetSyncStateForRemote,
  hasSyncBaselineForMount,
  hasSyncBaselineForPair,
  recordSyncBaseline,
} from "./sync-baselines.js";
import { enqueueSync } from "./sync-queue.js";

type RcloneJobStatus = {
  finished?: boolean;
  success?: boolean;
  error?: string;
  output?: unknown;
  [key: string]: unknown;
};

type RcloneCoreCommandResult = {
  error?: boolean;
  result?: string;
};

type Logger = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
};

function toIsoNow(): string {
  return new Date().toISOString();
}

function optionalEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value && value.length > 0 ? value : undefined;
}

function resolveRcloneRcUrl(): string {
  const raw = optionalEnv("RCLONE_RC_URL") ?? "http://127.0.0.1:5572";
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("invalid_rclone_rc_url");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("invalid_rclone_rc_url");
  }
  parsed.pathname = parsed.pathname.replace(/\/$/, "");
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/$/, "");
}

export function makeRemoteName(provider: string, jobId?: string): string {
  const base = jobId ? `${provider}-job-${jobId}` : `${provider}-global`;
  const normalized = base
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const suffix = randomUUID().slice(0, 8);
  return `${normalized || provider}-${suffix}`;
}

function normalizeRemotePath(subPath?: string): string {
  if (!subPath) {
    return "";
  }
  return subPath.replaceAll("\\", "/").replace(/^\/+/, "");
}

/** Container folder for whole-drive job syncs: "<label or provider name>". */
function remoteContainerFolder(remote: WorkspaceRemote): string {
  const providerName = CLOUD_DRIVE_PROVIDERS[remote.provider as OAuthProvider]?.label;
  const base = (remote.label || providerName || remote.provider).trim() || "Cloud Drive";
  return base.replace(/[\\/]+/g, "-");
}

function resolveLocalWorkspacePath(
  job: { workspaces?: Array<{ provider: string; uri: string }> },
  subPath?: string,
): string {
  const localWorkspace = job.workspaces?.find(
    (workspace) => workspace.provider === "local" && workspace.uri.trim().length > 0,
  );
  if (!localWorkspace) {
    throw new Error("local_workspace_required");
  }
  const base = localWorkspace.uri;
  const relative = normalizeRemotePath(subPath);
  return relative ? path.join(base, relative) : base;
}

function rowToWorkspaceRemote(row: Record<string, unknown>): WorkspaceRemote {
  return {
    id: row.id as string,
    jobId: (row.jobId as string) || undefined,
    remoteName: row.remoteName as string,
    provider: row.provider as StorageProvider,
    label: (row.label as string) || undefined,
    connectionRefId: (row.connectionRefId as string) || undefined,
    connectionProjectId: (row.connectionProjectId as string) || undefined,
    ...connectionOptionsFromRow(row),
    createdAt: row.createdAt as string,
  };
}

/**
 * Stored options are validated strictly where they are used
 * (`normalizeRemoteOptions`). An unreadable column must not read as "no
 * options": a SharePoint library's row would then sync the account's own
 * OneDrive. It becomes a key no provider allows, so every use refuses it.
 */
function connectionOptionsFromRow(row: Record<string, unknown>): { connectionOptions?: Record<string, string> } {
  if (typeof row.connectionOptions !== "string" || !row.connectionOptions) {
    return {};
  }
  try {
    const parsed = JSON.parse(row.connectionOptions) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { connectionOptions: parsed as Record<string, string> };
    }
  } catch {
    // Falls through to the refusal below.
  }
  return { connectionOptions: { unreadable: "true" } };
}

function rowToSyncOperation(row: Record<string, unknown>): SyncOperation {
  const rcloneJobRaw = row.rcloneJobId;
  const rcloneJobId =
    typeof rcloneJobRaw === "number"
      ? rcloneJobRaw
      : typeof rcloneJobRaw === "string"
        ? Number.parseInt(rcloneJobRaw, 10)
        : undefined;

  return {
    id: row.id as string,
    jobId: row.jobId as string,
    remoteId: row.remoteId as string,
    resync: row.resync === 1 || row.resync === true,
    direction: row.direction as SyncDirection,
    status: row.status as SyncOperationStatus,
    startedAt: row.startedAt as string,
    completedAt: (row.completedAt as string) || undefined,
    error: (row.error as string) || undefined,
    bytesTransferred:
      typeof row.bytesTransferred === "number"
        ? row.bytesTransferred
        : typeof row.bytesTransferred === "string"
          ? Number.parseInt(row.bytesTransferred, 10)
          : undefined,
    rcloneJobId: Number.isFinite(rcloneJobId) ? rcloneJobId : undefined,
  };
}

export async function rcloneRc<T>(
  endpoint: string,
  payload: Record<string, unknown> = {},
  options: { redactions?: readonly string[] } = {},
): Promise<T> {
  const response = await fetch(`${resolveRcloneRcUrl()}/${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }

  if (!response.ok) {
    const message =
      typeof body === "object" && body && "error" in body
        ? textFromUnknown((body as { error?: unknown }).error ?? "rclone_request_failed")
        : `rclone_http_${response.status}`;
    throw new Error(redactRcloneSecrets(message, options.redactions ?? []));
  }

  return (body ?? {}) as T;
}

type RcloneCommandOption = string | boolean;

// core/command treats an empty opt value as a bare switch. Build explicit
// arguments so boolean switches and the required --config= stay distinct.
function encodeRcloneCommandOptions(options: Record<string, RcloneCommandOption>): string[] {
  return Object.entries(options).flatMap(([name, value]) => {
    if (value === false) {
      return [];
    }
    return [value === true ? `--${name}` : `--${name}=${value}`];
  });
}

function rcloneMemoryOnlyArgs(
  arg: string[],
  options: Record<string, RcloneCommandOption> = {},
  keepLowLevelRetries = false,
): string[] {
  return [
    ...encodeRcloneCommandOptions({
      ...options,
      // OAuth refreshes remain inside the short-lived child process. An empty
      // config path makes rclone's config memory-only, so neither the Google
      // refresh token nor a rotated access token can reach rclone.conf.
      config: "",
      // rclone still attempts its normal save after a refresh. With no config
      // path that save cannot succeed, so avoid retry delays; the refreshed
      // token remains usable in the child process for the rest of the command.
      // A brokered remote (Dropbox, OneDrive, Box) keeps rclone's own retries:
      // its refresh is the gateway's, and its providers throttle with 429s
      // that rclone's pacer retries only while low-level retries remain.
      ...(keepLowLevelRetries ? {} : { "low-level-retries": "0" }),
    }),
    ...arg,
  ];
}

async function rcloneMemoryOnlyCommand(input: {
  command: string;
  arg: string[];
  childArg?: string[];
  childEnv?: Readonly<Record<string, string>>;
  opt?: Record<string, RcloneCommandOption>;
  redactions?: readonly string[];
  keepLowLevelRetries?: boolean;
}): Promise<string> {
  if ((await resolveRcloneRunnerMode()) === "child") {
    // The same command the daemon would have run, in a process of our own, with
    // backend credentials passed via environment variables rather than argv.
    // These are one-shot reads (lsjson, size, mkdir) whose payload is stdout;
    // they carry the same ceiling as a transfer, which no listing of one
    // directory has any business reaching.
    const plan = resolveRcloneMemoryPlan();
    const outcome = await runRcloneChild({
      operationId: `cmd:${randomUUID()}`,
      args: [
        input.command,
        ...rcloneMemoryOnlyArgs(input.childArg ?? input.arg, input.opt ?? {}, input.keepLowLevelRetries),
      ],
      extraEnv: input.childEnv,
      ceilingBytes: plan.ceilingBytes,
      goMemLimitBytes: plan.goMemLimitBytes,
      sampleIntervalMs: rcloneSampleIntervalMs(),
    });
    if (!outcome.ok) {
      throw new Error(redactRcloneSecrets(outcome.error?.trim() || "rclone_command_failed", input.redactions ?? []));
    }
    return outcome.stdout;
  }
  const result = await rcloneRc<RcloneCoreCommandResult>(
    "core/command",
    {
      command: input.command,
      arg: rcloneMemoryOnlyArgs(input.arg, input.opt, input.keepLowLevelRetries),
    },
    { redactions: input.redactions },
  );
  if (result.error) {
    throw new Error(redactRcloneSecrets(result.result?.trim() || "rclone_command_failed", input.redactions ?? []));
  }
  return result.result ?? "";
}

/**
 * One rclone command against a NAMED remote, run as a child of the gateway.
 *
 * The configless Drive path above passes `--config=` so no token can ever reach
 * a file. A named remote is the opposite case: its token is already in a file,
 * ours, and the command has to be pointed at it. Everything else is the same
 * shape -- one shot, stdout is the payload, the same ceiling a transfer carries.
 *
 * The mode is re-asserted afterwards because rclone saves a refreshed OAuth
 * token back into the config file it was given, which is the behaviour that
 * makes a refresh survive the process.
 */
async function rcloneNamedRemoteCommand(input: {
  command: string;
  arg: string[];
  opt?: Record<string, RcloneCommandOption>;
  redactions?: readonly string[];
}): Promise<string> {
  const paths = resolveRcloneChildPaths();
  ensureRcloneChildDirs(paths);
  const configPath = await prepareRcloneNamedConfig({ paths });
  const plan = resolveRcloneMemoryPlan();
  const outcome = await runRcloneChild({
    operationId: `cmd:${randomUUID()}`,
    args: [
      input.command,
      ...encodeRcloneCommandOptions({
        ...input.opt,
        config: configPath,
        "cache-dir": paths.cacheDir,
      }),
      ...input.arg,
    ],
    ceilingBytes: plan.ceilingBytes,
    goMemLimitBytes: plan.goMemLimitBytes,
    sampleIntervalMs: rcloneSampleIntervalMs(),
  });
  await hardenRcloneConfigMode(configPath);
  if (!outcome.ok) {
    throw new Error(redactRcloneSecrets(outcome.error?.trim() || "rclone_command_failed", input.redactions ?? []));
  }
  return outcome.stdout;
}

function isRcloneMissingRemoteError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const message = error.message.toLowerCase();
  return message.includes("didn't find section in config file") || message.includes("not found");
}

async function deleteRcloneRemote(remoteName: string): Promise<void> {
  if ((await resolveRcloneRunnerMode()) === "child") {
    // Disconnect means the token leaves the disk. A section that was never
    // there is not an error, exactly as `config/delete` treats it.
    const paths = resolveRcloneChildPaths();
    const configPath = await prepareRcloneNamedConfig({ paths });
    await removeRcloneConfigSection({ configPath, name: remoteName });
    return;
  }
  try {
    await rcloneRc("config/delete", { name: remoteName });
  } catch (error) {
    if (isRcloneMissingRemoteError(error)) {
      return;
    }
    throw error;
  }
}

function extractRcloneJobId(payload: unknown): number | undefined {
  if (!payload || typeof payload !== "object") {
    return undefined;
  }
  const jobId = (payload as { jobid?: unknown }).jobid ?? (payload as { jobId?: unknown }).jobId;

  if (typeof jobId === "number") {
    return jobId;
  }
  if (typeof jobId === "string") {
    const parsed = Number.parseInt(jobId, 10);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function findBytesTransferred(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const direct = (value as { bytes?: unknown }).bytes;
  if (direct !== undefined) {
    const parsed = findBytesTransferred(direct);
    if (parsed !== undefined) {
      return parsed;
    }
  }

  for (const nested of Object.values(value as Record<string, unknown>)) {
    const parsed = findBytesTransferred(nested);
    if (parsed !== undefined) {
      return parsed;
    }
  }

  return undefined;
}

function rcloneCoreCommandFailure(output: unknown): string | undefined {
  if (!output || typeof output !== "object") {
    return undefined;
  }
  const result = output as RcloneCoreCommandResult;
  if (result.error !== true) {
    return undefined;
  }
  return truncateForModel(redactRcloneSecrets(result.result?.trim() || "sync_failed", []), 600, {
    what: "sync error",
  });
}

/**
 * A refusal from Microsoft Graph (the SharePoint site list and attach),
 * carrying Microsoft's reason so the person sees why.
 */
export class CloudProviderRequestError extends Error {
  readonly status: number;
  readonly reason: string | undefined;
  constructor(status: number, reason: string | undefined) {
    super(reason?.trim() || `graph_request_failed_${status}`);
    this.name = "CloudProviderRequestError";
    this.status = status;
    this.reason = reason?.trim() || undefined;
  }
}

/** The sync module's error codes as the sentences a person reads (the Cloud folders toasts). */
const SYNC_ERROR_SENTENCES: Record<string, string> = {
  invalid_rclone_rc_url: "RCLONE_RC_URL must be a valid http(s) URL.",
  local_workspace_required: "A local workspace is required for cloud sync.",
  unsupported_provider: "That cloud provider is not supported.",
  connection_id_required: "Choose a connection first.",
  project_id_required: "Choose a project first.",
  job_not_found: "That job no longer exists.",
  remote_not_found: "That cloud account is no longer connected. Connect it again from Cloud folders.",
  remote_job_mismatch: "That cloud account belongs to another job.",
  remote_options_invalid: "That cloud account's stored settings are invalid. Connect it again from Cloud folders.",
  sharepoint_drive_resolution_failed: "That SharePoint site has no document library this account can open.",
};

export function parseSyncError(error: unknown): string {
  if (!(error instanceof Error)) {
    return "workspace_sync_failed";
  }
  if (error instanceof CloudProviderRequestError) {
    const reason = error.reason?.replace(/[.\s]+$/, "");
    return `Microsoft refused the request (HTTP ${error.status})${reason ? `: ${reason}.` : "."}`;
  }
  return SYNC_ERROR_SENTENCES[error.message] ?? error.message;
}

export async function workspaceRemotesList(params: { jobId?: string; projectId?: string }): Promise<WorkspaceRemote[]> {
  const db = getDb();
  const rows = (
    params.jobId
      ? db
          .prepare("SELECT * FROM workspace_remotes WHERE jobId = ? OR jobId IS NULL ORDER BY createdAt DESC")
          .all(params.jobId)
      : db.prepare("SELECT * FROM workspace_remotes ORDER BY createdAt DESC").all()
  ) as Record<string, unknown>[];
  const projectId = params.projectId?.trim();
  return rows
    .map(rowToWorkspaceRemote)
    .filter((remote) => !remote.connectionRefId || Boolean(projectId && remote.connectionProjectId === projectId));
}

/**
 * The logical remote for a connected cloud drive in one project: the Vault
 * item, the project whose grant is rechecked on every use, and the drive's
 * non-secret backend options. One row per (drive, account, project, options),
 * so connecting again returns the same remote; a SharePoint document library
 * is the same OneDrive account with a different drive ID.
 */
export function workspaceConnectionRemoteConnect(params: {
  provider: OAuthProvider;
  connectionId: string;
  projectId: string;
  accountEmail?: string;
  options?: Record<string, string>;
  label?: string;
}): WorkspaceRemote {
  const connectionId = params.connectionId.trim();
  const projectId = params.projectId.trim();
  if (!connectionId) {
    throw new Error("connection_id_required");
  }
  if (!projectId) {
    throw new Error("project_id_required");
  }
  const options = normalizeRemoteOptions(params.provider, params.options);
  const storedOptions = Object.keys(options).length > 0 ? JSON.stringify(options) : null;
  const db = getDb();
  const existing = db
    .prepare(
      `SELECT * FROM workspace_remotes
       WHERE provider = ? AND connectionRefId = ? AND connectionProjectId = ? AND COALESCE(connectionOptions, '') = ?
       ORDER BY createdAt ASC LIMIT 1`,
    )
    .get(params.provider, connectionId, projectId, storedOptions ?? "") as Record<string, unknown> | undefined;
  if (existing) {
    return rowToWorkspaceRemote(existing);
  }

  const id = randomUUID();
  const remoteName = makeRemoteName(params.provider);
  const createdAt = toIsoNow();
  const accountEmail = params.accountEmail?.trim();
  const displayName = CLOUD_DRIVE_PROVIDERS[params.provider].label;
  const label = params.label?.trim() || (accountEmail ? `${displayName} (${accountEmail})` : displayName);
  db.prepare(
    `INSERT INTO workspace_remotes
      (id, jobId, remoteName, provider, label, connectionRefId, connectionProjectId, connectionOptions, createdAt)
     VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, remoteName, params.provider, label, connectionId, projectId, storedOptions, createdAt);
  return {
    id,
    remoteName,
    provider: params.provider,
    label,
    connectionRefId: connectionId,
    connectionProjectId: projectId,
    ...(storedOptions ? { connectionOptions: options } : {}),
    createdAt,
  };
}

export async function workspaceRemotesDisconnect(params: {
  jobId?: string;
  remoteId: string;
  removeConfig?: boolean;
  projectId?: string;
}): Promise<{ disconnected: true; remoteId: string; remoteName: string }> {
  const db = getDb();
  const remoteRow = db.prepare("SELECT * FROM workspace_remotes WHERE id = ?").get(params.remoteId) as
    | Record<string, unknown>
    | undefined;
  if (!remoteRow) {
    throw new Error("remote_not_found");
  }

  const remote = rowToWorkspaceRemote(remoteRow);
  requireWorkspaceRemoteProjectAccess(remote, params.projectId);
  if (params.jobId && remote.jobId && remote.jobId !== params.jobId) {
    throw new Error("remote_job_mismatch");
  }

  if (params.removeConfig !== false) {
    if (!remote.connectionRefId) {
      await deleteRcloneRemote(remote.remoteName);
    }
  }

  // Remove all mount points that reference this remote before deleting it
  db.prepare("DELETE FROM workspace_mount_points WHERE remoteId = ?").run(remote.id);
  // #467: the pair baseline and its sync history go with the remote.
  forgetSyncStateForRemote(remote.id);
  db.prepare("DELETE FROM workspace_remotes WHERE id = ?").run(remote.id);

  return {
    disconnected: true,
    remoteId: remote.id,
    remoteName: remote.remoteName,
  };
}

/**
 * The OAuth drives Workspaces offers. Every one is available: Google Drive
 * rides the Google Workspace connection and the others the user's own app, so
 * nothing about the server decides whether a tile works.
 */
export async function workspaceProvidersList(): Promise<
  Array<{ provider: OAuthProvider; displayName: string; configured: boolean; kind: "oauth" }>
> {
  return OAUTH_PROVIDERS.map((provider) => ({
    provider,
    displayName: CLOUD_DRIVE_PROVIDERS[provider].label,
    configured: true,
    kind: "oauth" as const,
  }));
}

export function getRemoteOrThrow(remoteId: string): WorkspaceRemote {
  const db = getDb();
  const row = db.prepare("SELECT * FROM workspace_remotes WHERE id = ?").get(remoteId) as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    throw new Error("remote_not_found");
  }
  return rowToWorkspaceRemote(row);
}

export function requireWorkspaceRemoteProjectAccess(remote: WorkspaceRemote, projectId?: string): void {
  if (!remote.connectionRefId) {
    return;
  }
  const callerProjectId = projectId?.trim();
  if (!callerProjectId || remote.connectionProjectId !== callerProjectId) {
    // Match a missing remote so callers cannot use this check to discover a
    // connection that belongs to a different project.
    throw new Error("remote_not_found");
  }
}

export function workspaceRemoteGetForProject(remoteId: string, projectId?: string): WorkspaceRemote {
  const remote = getRemoteOrThrow(remoteId);
  requireWorkspaceRemoteProjectAccess(remote, projectId);
  return remote;
}

let childRcloneVersion: { value?: string; checkedAt: number } | null = null;

/**
 * Is the sync engine usable, and which engine is it?
 *
 * In child mode there is no service to be up or down: the question becomes
 * whether the binary in this image runs, which is answered once and cached --
 * callers ask this on every cloud-status read and a spawn per read would be a
 * silly price for a constant.
 */
export async function workspaceRcloneStatus(): Promise<{
  running: boolean;
  version?: string;
  mode?: RcloneRunnerMode;
}> {
  if ((await resolveRcloneRunnerMode()) === "child") {
    if (childRcloneVersion && Date.now() - childRcloneVersion.checkedAt < 5 * 60 * 1000) {
      return { running: Boolean(childRcloneVersion.value), version: childRcloneVersion.value, mode: "child" };
    }
    try {
      const plan = resolveRcloneMemoryPlan();
      const outcome = await runRcloneChild({
        operationId: `version:${randomUUID()}`,
        args: ["version"],
        ceilingBytes: plan.ceilingBytes,
        goMemLimitBytes: plan.goMemLimitBytes,
        sampleIntervalMs: rcloneSampleIntervalMs(),
      });
      const version = outcome.ok ? /rclone\s+v?(\S+)/i.exec(outcome.stdout)?.[1] : undefined;
      childRcloneVersion = { value: outcome.ok ? (version ?? "unknown") : undefined, checkedAt: Date.now() };
      return { running: outcome.ok, version, mode: "child" };
    } catch {
      childRcloneVersion = { checkedAt: Date.now() };
      return { running: false, mode: "child" };
    }
  }
  try {
    const res = await rcloneRc<Record<string, unknown>>("core/version", {});
    const version = typeof res.version === "string" ? res.version : undefined;
    return { running: true, version, mode: "daemon" };
  } catch {
    return { running: false, mode: "daemon" };
  }
}

/**
 * Remove a file from the engine's own workdir (the stale bisync lock the
 * manager recovers from). The daemon reaches its container's filesystem over
 * the rc API; a child's workdir is ours already.
 */
export async function removeRcloneWorkdirFile(absolutePath: string): Promise<void> {
  if ((await resolveRcloneRunnerMode()) === "child") {
    await fs.rm(absolutePath, { force: true });
    return;
  }
  await rcloneRc("operations/deletefile", { fs: "/", remote: absolutePath.replace(/^\/+/, "") });
}

/**
 * Repository metadata never travels over a workspace sync, in either direction.
 *
 * A git directory is a content-addressed object store plus a binary index, and
 * bisync is non-atomic, eventually consistent, and renames on conflict. Pushing
 * one through the other corrupts it by construction: a pack file that arrives
 * without the objects it references, an index restored from the wrong side, or
 * a `.conflict1` copy of `HEAD` all leave a repository git can no longer open.
 * Issue #292 reported exactly that shape -- `.conflict1` files inside a linked
 * worktree, then thousands of unexplained status entries and a missing worktree
 * index.
 *
 * The bare `.git` rule matters as much as the directory ones: a linked
 * worktree's `.git` is a FILE holding an absolute gitdir pointer. That pointer
 * is meaningful only on the machine that wrote it, so copying it to a drive and
 * back hands git a path that does not exist. Excluding all three forms costs
 * nothing, and missing one costs a repository.
 *
 * Deliberately NOT excluded: `.gitignore`, `.gitattributes` and friends are
 * ordinary tracked files the operator edits, and they sync like any other text.
 *
 * Prompt captures (#730) are here for a different reason. Until 2026-09-14 the
 * runtime wrote a 150 to 200 KB dump of its own system prompt to
 * `<workspace>/captures/` and `<workspace>/.prompt-capture.json` on every model
 * call, and a synced workspace uploaded every one of them to the customer's
 * drive: Player One's own debug data, in their Google Drive, at their quota's
 * expense. The writer is gone (captures live under the agent's state directory
 * now) and `workspaces/prompt-capture-cleanup.ts` deletes what is left locally,
 * but the filter has to be here as well, and FIRST. Without it, the sweep's
 * deletions would read to bisync as deletions to propagate into the customer's
 * cloud storage, and a pair that later needs a re-baseline would copy the
 * remote captures back down. Filtered, both stop being possible: bisync treats
 * a filtered path as out of scope in either direction (verified against rclone
 * 1.72.1 on 2026-08-17, and no resync is forced for the same reason the git
 * rules force none). The copies already on the customer's drive stay there --
 * theirs to delete, not ours to reach into.
 *
 * The capture rules are ANCHORED and the git ones are not, and that difference
 * is the whole point of them. An rclone pattern without a leading `/` matches
 * at the end of any path element, so `captures/**` would also exclude a
 * customer's `project/captures/` folder -- their photographs, silently no
 * longer syncing. A `.git` directory anywhere is always repository metadata; a
 * directory called `captures` was only ever ours AT THE ROOT.
 */
const WORKSPACE_SYNC_EXCLUDES: readonly string[] = [
  ".git/**",
  ".git/",
  ".git",
  "/captures/**",
  "/.prompt-capture.json",
];

/**
 * Per-job rclone resource caps, applied to every transfer we start. rclone's
 * defaults (4 transfers / 8 checkers) are tuned for a dedicated CLI run, not
 * for a shared instance where several mounts sync in the background.
 */
function rcloneJobConfig(options: { fastList?: boolean } = {}): Record<string, unknown> {
  const transfersRaw = Number.parseInt(process.env.WORKSPACE_SYNC_TRANSFERS ?? "", 10);
  const checkersRaw = Number.parseInt(process.env.WORKSPACE_SYNC_CHECKERS ?? "", 10);
  const listCutoffRaw = Number.parseInt(process.env.WORKSPACE_SYNC_LIST_CUTOFF ?? "", 10);
  const config: Record<string, unknown> = {
    Transfers: Number.isFinite(transfersRaw) && transfersRaw > 0 ? transfersRaw : 2,
    Checkers: Number.isFinite(checkersRaw) && checkersRaw > 0 ? checkersRaw : 4,
    // Rclone's one-million-entry default can consume about 1 GB while sorting
    // one large directory. Spill to disk much sooner on the shared instance.
    ListCutoff: Number.isFinite(listCutoffRaw) && listCutoffRaw > 0 ? listCutoffRaw : 10_000,
    // Recursive listing (--fast-list). An rc-submitted bisync does NOT enable
    // ListR by itself, and without it the listing phase walks the remote one
    // directory per API call at round-trip latency -- on a 2.3k-dir Google
    // Drive that was ~3m40 of a ~3m42 pass; the identical pass with ListR is
    // ~21s (measured live on mai, 2026-07-07; directory sets verified
    // identical with and without). WORKSPACE_SYNC_FAST_LIST=0 opts out, for
    // remotes that hit rclone's empty-dir-on-ListR quirk.
    // A mount marked `listing: "walk"` has already been killed once for the
    // memory a recursive listing needs (see mounts.ts), so its passes opt out
    // whatever the instance default says.
    UseListR: options.fastList === false ? false : process.env.WORKSPACE_SYNC_FAST_LIST !== "0",
  };
  const bwLimit = optionalEnv("WORKSPACE_SYNC_BWLIMIT");
  if (bwLimit) {
    config.BwLimit = bwLimit;
  }
  return config;
}

function rcloneCliJobOptions(options: { fastList?: boolean } = {}): Record<string, RcloneCommandOption> {
  const config = rcloneJobConfig(options);
  return {
    transfers: String(config.Transfers),
    checkers: String(config.Checkers),
    "list-cutoff": String(config.ListCutoff),
    "fast-list": Boolean(config.UseListR),
    ...(config.BwLimit ? { bwlimit: textFromUnknown(config.BwLimit) } : {}),
  };
}

export function buildRcloneTransferRequest(input: {
  direction: SyncDirection;
  localPath: string;
  remotePath: string;
  resync?: boolean;
  memoryOnlyConfig: boolean;
  keepLowLevelRetries?: boolean;
  /** False for a mount marked `listing: "walk"` -- no recursive listing. */
  fastList?: boolean;
}): { endpoint: string; payload: Record<string, unknown> } {
  if (input.memoryOnlyConfig) {
    const source = input.direction === "pull" ? input.remotePath : input.localPath;
    const destination = input.direction === "pull" ? input.localPath : input.remotePath;
    const opt = rcloneCliJobOptions({ fastList: input.fastList });
    if (input.direction === "bisync") {
      opt["create-empty-src-dirs"] = true;
      // `--force` bypasses rclone's mass-delete abort, so it is set ONLY on the
      // re-baseline pass, which deletes nothing anyway. On an ordinary pass the
      // 50% abort stands: it is the one guard between a stale baseline and an
      // emptied folder (#557).
      if (input.resync) {
        opt.force = true;
        opt.resync = true;
      }
    }
    // `--exclude` repeats, so it cannot ride in the option map (one key, one
    // value) -- append the flags directly.
    const excludeArgs = WORKSPACE_SYNC_EXCLUDES.map((rule) => `--exclude=${rule}`);
    return {
      endpoint: "core/command",
      payload: {
        _async: true,
        command: input.direction === "bisync" ? "bisync" : "sync",
        arg: rcloneMemoryOnlyArgs([...excludeArgs, source, destination], opt, input.keepLowLevelRetries),
      },
    };
  }

  let endpoint = "sync/sync";
  const payload: Record<string, unknown> = {
    _async: true,
    _config: rcloneJobConfig({ fastList: input.fastList }),
    _filter: { ExcludeRule: [...WORKSPACE_SYNC_EXCLUDES] },
  };
  if (input.direction === "bisync") {
    endpoint = "sync/bisync";
    payload.path1 = input.localPath;
    payload.path2 = input.remotePath;
    payload.createEmptySrcDirs = true;
    // See the note on the CLI path: force only where nothing is deleted (#557).
    if (input.resync) {
      payload.force = true;
      payload.resync = true;
    }
  } else if (input.direction === "push") {
    payload.srcFs = input.localPath;
    payload.dstFs = input.remotePath;
  } else {
    payload.srcFs = input.remotePath;
    payload.dstFs = input.localPath;
  }
  return { endpoint, payload };
}

// ---------------------------------------------------------------------------
// Runner mode: the daemon where there is one, a child of the gateway otherwise
// ---------------------------------------------------------------------------

export type RcloneRunnerMode = "daemon" | "child";

/**
 * Decided once per process and held on the global, like the sync queue: the
 * plugin graph and the runtime graph must agree about which engine is running
 * the transfers, and a mid-life switch would strand a bisync pair between two
 * different workdirs.
 *
 * A configured, reachable daemon keeps precedence so this release is safe on
 * the pods that still carry the rclone-rcd sidecar; everywhere else -- a pod
 * whose sidecar has been removed, a dev box or bare-metal host -- the gateway runs rclone
 * itself. "Not reachable" is answered once, at first use rather than at boot,
 * so a tenant with no cloud folders does nothing at all.
 */
const rcloneRunnerState = resolveGlobalSingleton<{ mode?: RcloneRunnerMode; probe?: Promise<RcloneRunnerMode> }>(
  Symbol.for("player-one.workspaces.rclone-runner-mode"),
  () => ({}),
);

async function rcloneDaemonReachable(): Promise<boolean> {
  let url: string;
  try {
    url = resolveRcloneRcUrl();
  } catch {
    return false;
  }
  try {
    const response = await fetch(`${url}/core/version`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(2000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function resolveRcloneRunnerMode(): Promise<RcloneRunnerMode> {
  const forced = optionalEnv("WORKSPACE_SYNC_RCLONE_MODE")?.toLowerCase();
  if (forced === "child" || forced === "daemon") {
    return forced;
  }
  if (rcloneRunnerState.mode) {
    return rcloneRunnerState.mode;
  }
  if (!rcloneRunnerState.probe) {
    rcloneRunnerState.probe = (async () => {
      const mode: RcloneRunnerMode = (await rcloneDaemonReachable()) ? "daemon" : "child";
      rcloneRunnerState.mode = mode;
      console.info(`[workspace-sync] rclone runner mode=${mode}`);
      return mode;
    })();
  }
  return await rcloneRunnerState.probe;
}

export function resetRcloneRunnerModeForTests(): void {
  delete rcloneRunnerState.mode;
  delete rcloneRunnerState.probe;
}

// ---------------------------------------------------------------------------
// The container envelope a child runs inside
// ---------------------------------------------------------------------------

export type RcloneMemoryReading = { limitBytes: number | null; currentBytes: number | null };

let cgroupReader: CgroupReader | null = null;
let memoryReaderOverride: (() => RcloneMemoryReading) | null = null;

function readContainerMemory(): RcloneMemoryReading {
  if (memoryReaderOverride) {
    return memoryReaderOverride();
  }
  try {
    cgroupReader ??= new CgroupReader();
    const memory = cgroupReader.readMemory();
    return { limitBytes: memory?.limitBytes ?? null, currentBytes: memory?.currentBytes ?? null };
  } catch {
    return { limitBytes: null, currentBytes: null };
  }
}

/** Tests stand a fixture cgroup in for the container's own. */
export function setRcloneMemoryReaderForTests(reader: (() => RcloneMemoryReading) | null): void {
  memoryReaderOverride = reader;
  cgroupReader = null;
}

/**
 * The ceiling for the next child. An operator override exists because a tier
 * is a rule of thumb and an instance with an unusual envelope should not need a
 * release to change it; the tiers are what runs without one.
 */
export function resolveRcloneMemoryPlan(): RcloneMemoryPlan & { currentBytes: number | null } {
  const reading = readContainerMemory();
  const plan = rcloneMemoryPlan(reading.limitBytes);
  const overrideMb = Number.parseInt(process.env.WORKSPACE_SYNC_RCLONE_CEILING_MB ?? "", 10);
  if (Number.isFinite(overrideMb) && overrideMb > 0) {
    const ceilingBytes = overrideMb * 1024 * 1024;
    return {
      limitBytes: plan.limitBytes,
      ceilingBytes,
      goMemLimitBytes: Math.floor(ceilingBytes * 0.8),
      currentBytes: reading.currentBytes,
    };
  }
  return { ...plan, currentBytes: reading.currentBytes };
}

/**
 * Thrown instead of starting a child when the container has no room for one.
 * A postponement is not a sync failure: it must not count towards the failure
 * circuit, and the mount says what it is waiting for and how short it is.
 */
export class RcloneMemoryWaitError extends Error {
  readonly note: RcloneMemoryWaitNote;
  constructor(note: RcloneMemoryWaitNote) {
    super(note.message);
    this.name = "RcloneMemoryWaitError";
    this.note = note;
  }
}

export function isRcloneMemoryWaitError(error: unknown): error is RcloneMemoryWaitError {
  return error instanceof RcloneMemoryWaitError;
}

// ---------------------------------------------------------------------------
// The walk mark
// ---------------------------------------------------------------------------

/**
 * Record that this mount's recursive listing does not fit in the ceiling, so
 * every later pass walks the remote folder by folder instead. Persisted on the
 * mount because the condition is a property of that cloud folder's size, not of
 * the run that discovered it -- and strictly per mount: another mount on the
 * same account is a different size and keeps its fast listing.
 */
export function markMountListingWalk(mountId: string): void {
  getDb().prepare("UPDATE workspace_mount_points SET listing = ? WHERE id = ?").run(MOUNT_LISTING_WALK, mountId);
}

/** Clear the walk mark -- an operator asking for a full re-baseline tries again. */
export function clearMountListingMark(mountId: string): void {
  getDb().prepare("UPDATE workspace_mount_points SET listing = NULL WHERE id = ?").run(mountId);
}

export function mountListingMark(mountId: string): string | null {
  const row = getDb().prepare("SELECT listing FROM workspace_mount_points WHERE id = ?").get(mountId) as
    | { listing?: string | null }
    | undefined;
  return row?.listing ?? null;
}

// ---------------------------------------------------------------------------
// Running one transfer as a child
// ---------------------------------------------------------------------------

/**
 * The argv for one child transfer: the same command, the same caps and the same
 * exclusions the rc job carried, plus the memory guards and the JSON log the
 * gateway reads progress and errors from.
 */
export function buildRcloneChildInvocation(input: {
  direction: SyncDirection;
  localPath: string;
  remotePath: string;
  resync?: boolean;
  memoryOnlyConfig: boolean;
  keepLowLevelRetries?: boolean;
  fastList?: boolean;
  paths: RcloneChildPaths;
}): { args: string[] } {
  const source = input.direction === "pull" ? input.remotePath : input.localPath;
  const destination = input.direction === "pull" ? input.localPath : input.remotePath;
  const opt = rcloneCliJobOptions({ fastList: input.fastList });
  if (input.direction === "bisync") {
    opt["create-empty-src-dirs"] = true;
    // See buildRcloneTransferRequest: --force only on the pass that deletes
    // nothing anyway (#557).
    if (input.resync) {
      opt.force = true;
      opt.resync = true;
    }
    // Named explicitly rather than left to $HOME/.cache, so the prior listings
    // of a pair stay in one place whatever the container's home is.
    opt.workdir = input.paths.bisyncWorkdir;
  }
  opt["cache-dir"] = input.paths.cacheDir;
  // Progress, errors and the exit code all come off this stream.
  opt["use-json-log"] = true;
  opt["log-level"] = "INFO";
  opt.stats = "5s";
  const flags = input.memoryOnlyConfig
    ? rcloneMemoryOnlyArgs([], opt, input.keepLowLevelRetries)
    : encodeRcloneCommandOptions({ ...opt, config: input.paths.configPath });
  const excludeArgs = WORKSPACE_SYNC_EXCLUDES.map((rule) => `--exclude=${rule}`);
  return {
    args: [
      input.direction === "bisync" ? "bisync" : "sync",
      ...flags,
      ...rcloneMemoryGuardArgs(),
      ...excludeArgs,
      source,
      destination,
    ],
  };
}

/** Refuse the spawn while the container is short of room, and say by how much. */
function requireRcloneHeadroom(plan: ReturnType<typeof resolveRcloneMemoryPlan>, mountId?: string | null): void {
  const headroom = assessRcloneHeadroom({
    limitBytes: plan.limitBytes,
    currentBytes: plan.currentBytes,
    ceilingBytes: plan.ceilingBytes,
  });
  if (headroom.ok) {
    if (mountId) {
      clearRcloneMemoryWait(mountId);
    }
    return;
  }
  const note: RcloneMemoryWaitNote = {
    mountId: mountId ?? "",
    at: toIsoNow(),
    requiredBytes: headroom.requiredBytes,
    availableBytes: headroom.availableBytes,
    message: headroom.message ?? "Waiting for memory.",
  };
  if (mountId) {
    recordRcloneMemoryWait(note);
  }
  throw new RcloneMemoryWaitError(note);
}

type ChildTransferInput = {
  operationId: string;
  jobId: string;
  remoteId: string;
  mountId?: string | null;
  direction: SyncDirection;
  localPath: string;
  remotePath: string;
  childEnv?: Readonly<Record<string, string>>;
  resync: boolean;
  memoryOnlyConfig: boolean;
  keepLowLevelRetries: boolean;
  redactions: readonly string[];
  fastList: boolean;
};

/**
 * Run one transfer as a child and settle its `sync_operations` row exactly as
 * {@link refreshSyncOperation} settles the daemon's: the same statuses, the
 * same "a zero byte count means not measured" rule, the same baseline record on
 * success. Nothing downstream -- mount status, history, error classification,
 * the mirror warning -- can tell which engine ran the pass.
 */
async function runChildTransfer(input: ChildTransferInput): Promise<void> {
  const db = getDb();
  const paths = resolveRcloneChildPaths();
  ensureRcloneChildDirs(paths);
  // Once per process: the legacy config and the legacy bisync listings, if the
  // chart has mounted the sidecar's old volume. A configless Drive pass wants
  // this too -- the listing import is what stops the first pass of every pair
  // re-baselining at once after the switch.
  try {
    if (input.memoryOnlyConfig) {
      await prepareRcloneChildState({ paths });
    } else {
      await prepareRcloneNamedConfig({ paths });
    }
  } catch (error) {
    db.prepare(
      "UPDATE sync_operations SET status = ?, error = ?, completedAt = ? WHERE id = ? AND status = 'running'",
    ).run("failed", parseSyncError(error), toIsoNow(), input.operationId);
    return;
  }
  const plan = resolveRcloneMemoryPlan();
  const { args } = buildRcloneChildInvocation({
    direction: input.direction,
    localPath: input.localPath,
    remotePath: input.remotePath,
    resync: input.resync,
    memoryOnlyConfig: input.memoryOnlyConfig,
    keepLowLevelRetries: input.keepLowLevelRetries,
    fastList: input.fastList,
    paths,
  });

  let outcome: RcloneChildOutcome;
  try {
    outcome = await runRcloneChild({
      operationId: input.operationId,
      args,
      extraEnv: input.childEnv,
      ceilingBytes: plan.ceilingBytes,
      goMemLimitBytes: plan.goMemLimitBytes,
      sampleIntervalMs: rcloneSampleIntervalMs(),
    });
  } catch (error) {
    db.prepare(
      "UPDATE sync_operations SET status = ?, error = ?, completedAt = ? WHERE id = ? AND status = 'running'",
    ).run("failed", parseSyncError(error), toIsoNow(), input.operationId);
    return;
  }

  if (!input.memoryOnlyConfig) {
    // rclone saves a refreshed OAuth token back into the config it was given.
    // That is what we want; the mode staying owner-only is not rclone's job.
    await hardenRcloneConfigMode(paths.configPath);
  }

  const completedAt = toIsoNow();
  console.info(
    `[workspace-sync] child ${input.direction} operation=${input.operationId} ok=${outcome.ok} ` +
      `peakRssMb=${Math.round(outcome.peakRssBytes / (1024 * 1024))} ceilingMb=${Math.round(plan.ceilingBytes / (1024 * 1024))} ` +
      `phase=${outcome.phase}${outcome.killedForMemory ? " killed=ceiling" : ""}`,
  );

  if (outcome.ok) {
    db.prepare(
      `UPDATE sync_operations
       SET status = ?, completedAt = ?, error = NULL, bytesTransferred = ?
       WHERE id = ? AND status = 'running'`,
    ).run("done", completedAt, outcome.bytesTransferred ?? null, input.operationId);
    // The one place a child-run pass becomes 'done', so the one place it can
    // establish a baseline -- the twin of the rc path's record (#467).
    recordSyncBaseline({
      jobId: input.jobId,
      remoteId: input.remoteId,
      direction: input.direction,
      mountId: input.mountId ?? null,
      baselinedAt: completedAt,
    });
    return;
  }

  let errorText = redactRcloneSecrets(outcome.error ?? "sync_failed", input.redactions);
  if (input.mountId && shouldFallBackToWalk(outcome)) {
    markMountListingWalk(input.mountId);
    errorText = `${errorText} ${WALK_FALLBACK_NOTE}`;
  }
  db.prepare(
    `UPDATE sync_operations
     SET status = ?, completedAt = ?, error = ?, bytesTransferred = ?
     WHERE id = ? AND status = 'running'`,
  ).run(
    "failed",
    completedAt,
    truncateForModel(errorText, 600, { what: "sync error" }),
    outcome.bytesTransferred ?? null,
    input.operationId,
  );
}

function rcloneSampleIntervalMs(): number {
  const raw = Number.parseInt(process.env.WORKSPACE_SYNC_RCLONE_SAMPLE_MS ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 1000;
}

/** Wait until a sync operation leaves "running" (or the deadline passes). */
export async function pollOperationToCompletion(
  operationId: string,
  timeoutMs = 5 * 60 * 1000,
): Promise<SyncOperation | null> {
  const deadline = Date.now() + timeoutMs;
  let status = await refreshSyncOperation({ operationId });
  while (status?.status === "running" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    status = await refreshSyncOperation({ operationId });
  }
  return status;
}

export async function workspaceSync(params: {
  jobId: string;
  remoteId: string;
  direction: SyncDirection;
  subPath?: string;
  projectId?: string;
}): Promise<{ operationId: string }> {
  const job = await getJob(params.jobId);
  if (!job) {
    throw new Error("job_not_found");
  }

  const db = getDb();
  const remoteRow = db.prepare("SELECT * FROM workspace_remotes WHERE id = ?").get(params.remoteId) as
    | Record<string, unknown>
    | undefined;
  if (!remoteRow) {
    throw new Error("remote_not_found");
  }
  const remote = rowToWorkspaceRemote(remoteRow);
  requireWorkspaceRemoteProjectAccess(remote, params.projectId);

  if (remote.jobId && remote.jobId !== params.jobId) {
    throw new Error("remote_job_mismatch");
  }

  // Blank sub-path means "sync the whole drive". Never pair the job workspace
  // root itself with the drive root (bisync propagates deletions) — mirror the
  // named-workspace container convention and sync into a folder named after
  // the remote instead.
  const cleanSub = normalizeRemotePath(params.subPath ?? "");
  const localSub = cleanSub || remoteContainerFolder(remote);
  const localPath = resolveLocalWorkspacePath(job, localSub);
  await fs.mkdir(localPath, { recursive: true }).catch(() => {
    // best-effort; a real failure surfaces from the sync job itself
  });

  // Bisync's first run for a pair needs --resync to seed prior-listing state.
  // The job path has no mount row to track per-pair success, so use the
  // closest signal: no completed bisync for this job+remote yet. (A prior
  // success on a different sub-path can suppress a needed resync; the panels
  // surface rclone's real error text for that case.)
  //
  // Adding WORKSPACE_SYNC_EXCLUDES deliberately does NOT force a resync here.
  // Verified against rclone 1.72.1 on 2026-08-17: introducing the filter to an
  // already-baselined pair propagates nothing, leaves the excluded files intact
  // on both sides, and leaves the pair syncing normally afterwards. bisync
  // treats filtered paths as out of scope rather than as deletions. Forcing a
  // resync would have imposed resync's own path1-wins conflict resolution on
  // every existing mount, which is a real risk taken against an imagined one.
  // #467 phase 2: sync_baselines is the record. The log row it used to be
  // inferred from is disposable now, and a missing row here is only the FIRST
  // of two absences a re-baseline needs -- rclone's own listing is asked next
  // (#559). A database error throws rather than answering "not baselined":
  // false is the direction that leads to a resync.
  let firstBisync = false;
  if (params.direction === "bisync") {
    firstBisync = !hasSyncBaselineForPair(params.jobId, params.remoteId, "bisync");
  }

  const runnerMode = await resolveRcloneRunnerMode();

  const submit = async (): Promise<{ operationId: string; completion?: Promise<void> }> => {
    const operationId = randomUUID();
    const startedAt = toIsoNow();
    if (runnerMode === "child") {
      // No mount row on the job path, so no per-mount wait note -- the caller
      // still gets the postponement and its numbers as the thrown error.
      requireRcloneHeadroom(resolveRcloneMemoryPlan());
    }

    db.prepare(
      `INSERT INTO sync_operations (id, jobId, remoteId, direction, status, startedAt, resync, runner)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      operationId,
      params.jobId,
      params.remoteId,
      params.direction,
      "running",
      startedAt,
      firstBisync ? 1 : 0,
      runnerMode,
    );

    let resolvedRemote: ResolvedRemoteFs | undefined;
    try {
      resolvedRemote = await resolveConnectionRemoteFs(remote, cleanSub, { operationId });
      const remotePath = resolvedRemote.fs;
      const sessionFs = resolvedRemote.sessionFs;
      // The pair's listings follow the state dir's move to `~/.1p` first, as on
      // the mount path.
      if (params.direction === "bisync") {
        await adoptLegacyBisyncListingsForPair({ localPath, remoteFsPath: sessionFs });
      }
      // Our records say this pair has never baselined, but a pass whose outcome
      // we could not read leaves exactly that trace, so ask rclone before
      // re-baselining -- the same probe and the same fail-safe as the mount path
      // (#559, finishing #556). `firstBisync` here is always inferred: this path
      // has no operator-forced re-baseline to protect.
      let effectiveResync = Boolean(firstBisync);
      if (effectiveResync && (await rcloneHasBisyncBaseline({ localPath, remoteFsPath: sessionFs }))) {
        effectiveResync = false;
        // The row was written before the remote was resolved; keep it honest
        // about what was actually submitted (the flag #492 added).
        db.prepare("UPDATE sync_operations SET resync = 0 WHERE id = ?").run(operationId);
      }
      if (runnerMode === "child") {
        // Resolve to the caller as soon as the child is started, exactly as the
        // rc path resolves on submission; the queue slot is held by the
        // completion promise below.
        const leased = resolvedRemote;
        return {
          operationId,
          completion: runChildTransfer({
            operationId,
            jobId: params.jobId,
            remoteId: params.remoteId,
            direction: params.direction,
            localPath,
            remotePath: resolvedRemote.childFs,
            childEnv: resolvedRemote.childEnv,
            resync: effectiveResync,
            memoryOnlyConfig: resolvedRemote.memoryOnlyConfig,
            keepLowLevelRetries: resolvedRemote.keepLowLevelRetries,
            redactions: resolvedRemote.redactions,
            fastList: true,
          }).finally(() => leased.release()),
        };
      }
      const { endpoint, payload } = buildRcloneTransferRequest({
        direction: params.direction,
        localPath,
        remotePath,
        resync: effectiveResync,
        memoryOnlyConfig: resolvedRemote.memoryOnlyConfig,
        keepLowLevelRetries: resolvedRemote.keepLowLevelRetries,
      });
      const rc = await rcloneRc<Record<string, unknown>>(endpoint, payload, {
        redactions: resolvedRemote.redactions,
      });
      const rcloneJobId = extractRcloneJobId(rc);
      db.prepare("UPDATE sync_operations SET rcloneJobId = ? WHERE id = ?").run(rcloneJobId ?? null, operationId);
      // The daemon runs the pass after this returns; its lease ends when refreshSyncOperation settles it.
      return { operationId };
    } catch (error) {
      resolvedRemote?.release();
      db.prepare("UPDATE sync_operations SET status = ?, error = ?, completedAt = ? WHERE id = ?").run(
        "failed",
        parseSyncError(error),
        toIsoNow(),
        operationId,
      );
      throw error;
    }
  };

  // Queue the transfer, but resolve as soon as the rclone job is SUBMITTED so
  // the caller can start polling the operation. The queue slot stays held
  // until the job finishes — that is what bounds concurrent transfers.
  return await new Promise<{ operationId: string }>((resolveOuter, rejectOuter) => {
    void enqueueSync(`job:${params.remoteId}:${cleanSub}`, "manual", async () => {
      let submitted: { operationId: string; completion?: Promise<void> };
      try {
        submitted = await submit();
      } catch (error) {
        rejectOuter(error);
        return;
      }
      resolveOuter({ operationId: submitted.operationId });
      await (submitted.completion ?? pollOperationToCompletion(submitted.operationId));
    });
  });
}

// Sync a named-workspace mount point directly (no job context needed).
export async function workspaceSyncMount(params: {
  workspaceId: string;
  localBasePath: string; // workspace.localPath
  remoteId: string;
  mountId?: string; // workspace_mount_points.id -- recorded so callers can
  // tell "this mount has never finished a successful sync"
  // and force --resync on the first attempt.
  remotePath: string; // mount.remotePath  (cloud folder)
  localSubPath: string; // mount.localSubPath (workspace sub-folder, may be "")
  direction: SyncDirection;
  resync?: boolean; // pass true to force bisync --resync (first-run initialisation)
  /**
   * The caller inferred `resync` from our own records rather than being told to
   * by an operator, so it is worth asking rclone whether the pair is already
   * baselined before re-baselining it needlessly (#556). Never set for an
   * operator's explicit Full resync, which must always do what it says.
   */
  probeExistingBaseline?: boolean;
  /**
   * The mount's persisted listing mode. "walk" means a recursive listing has
   * already been killed for memory on this folder, so this pass and every later
   * one lists folder by folder (see markMountListingWalk).
   */
  listing?: string | null;
}): Promise<{ operationId: string }> {
  const db = getDb();
  const remoteRow = db.prepare("SELECT * FROM workspace_remotes WHERE id = ?").get(params.remoteId) as
    | Record<string, unknown>
    | undefined;
  if (!remoteRow) {
    throw new Error("remote_not_found");
  }
  const remote = rowToWorkspaceRemote(remoteRow);

  const cleanLocal = normalizeRemotePath(params.localSubPath);
  const localPath = cleanLocal ? path.join(params.localBasePath, cleanLocal) : params.localBasePath;
  const cleanRemote = normalizeRemotePath(params.remotePath);
  const operationId = randomUUID();
  const resolvedRemote = await resolveConnectionRemoteFs(remote, cleanRemote, { operationId });
  let handedToDaemon = false;
  try {
    const submitted = await submitMountTransfer({
      params,
      operationId,
      localPath,
      resolvedRemote,
    });
    handedToDaemon = submitted.handedToDaemon;
    return { operationId };
  } finally {
    // A child pass has finished by now; a daemon pass keeps its lease until refreshSyncOperation settles it.
    if (!handedToDaemon) {
      resolvedRemote.release();
    }
  }
}

async function submitMountTransfer(input: {
  params: Parameters<typeof workspaceSyncMount>[0];
  operationId: string;
  localPath: string;
  resolvedRemote: ResolvedRemoteFs;
}): Promise<{ handedToDaemon: boolean }> {
  const { params, operationId, localPath, resolvedRemote } = input;
  const db = getDb();
  const remoteFsPath = resolvedRemote.fs;
  const sessionFs = resolvedRemote.sessionFs;

  // After the state dir moved to `~/.1p` the pair has a new session name, and
  // its listings must follow it before anything asks rclone about them.
  if (params.direction === "bisync") {
    await adoptLegacyBisyncListingsForPair({ localPath, remoteFsPath: sessionFs });
  }

  // Our log says this pair has never baselined, but a pass whose outcome we
  // could not read leaves exactly that trace, so ask the system that knows
  // before re-baselining (#556). A "no" here is the answer we would have given
  // anyway, so this can only ever avoid an unnecessary re-baseline.
  let resync = params.resync === true;
  if (resync && params.probeExistingBaseline) {
    if (await rcloneHasBisyncBaseline({ localPath, remoteFsPath: sessionFs })) {
      resync = false;
    }
  }

  const runnerMode = await resolveRcloneRunnerMode();
  // Ask the container for room BEFORE writing an operation row: a postponement
  // is not a pass, and a pass that never started must not appear in the mount's
  // history as one.
  if (runnerMode === "child") {
    requireRcloneHeadroom(resolveRcloneMemoryPlan(), params.mountId);
  }
  const fastList = params.listing !== MOUNT_LISTING_WALK;
  const startedAt = toIsoNow();

  db.prepare(
    `INSERT INTO sync_operations (id, jobId, remoteId, mountId, direction, status, startedAt, resync, runner)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    operationId,
    params.workspaceId,
    params.remoteId,
    params.mountId ?? null,
    params.direction,
    "running",
    startedAt,
    resync ? 1 : 0,
    runnerMode,
  );

  if (runnerMode === "child") {
    // The mount path is already inside the sync queue's slot, so the pass runs
    // to completion here; the caller's poll then settles immediately.
    await runChildTransfer({
      operationId,
      jobId: params.workspaceId,
      remoteId: params.remoteId,
      mountId: params.mountId ?? null,
      direction: params.direction,
      localPath,
      remotePath: resolvedRemote.childFs,
      childEnv: resolvedRemote.childEnv,
      resync,
      memoryOnlyConfig: resolvedRemote.memoryOnlyConfig,
      keepLowLevelRetries: resolvedRemote.keepLowLevelRetries,
      redactions: resolvedRemote.redactions,
      fastList,
    });
    return { handedToDaemon: false };
  }

  const { endpoint, payload } = buildRcloneTransferRequest({
    direction: params.direction,
    localPath,
    remotePath: remoteFsPath,
    resync,
    memoryOnlyConfig: resolvedRemote.memoryOnlyConfig,
    keepLowLevelRetries: resolvedRemote.keepLowLevelRetries,
    fastList,
  });

  try {
    const rc = await rcloneRc<Record<string, unknown>>(endpoint, payload, {
      redactions: resolvedRemote.redactions,
    });
    const rcloneJobId = extractRcloneJobId(rc);
    db.prepare("UPDATE sync_operations SET rcloneJobId = ? WHERE id = ?").run(rcloneJobId ?? null, operationId);
    return { handedToDaemon: true };
  } catch (error) {
    db.prepare("UPDATE sync_operations SET status = ?, error = ?, completedAt = ? WHERE id = ?").run(
      "failed",
      parseSyncError(error),
      toIsoNow(),
      operationId,
    );
    throw error;
  }
}

/**
 * Before a bisync pass of this pair: adopt the listings it left under an old
 * state-dir spelling (`bisync-listing-adoption.ts`), so the move to `~/.1p`
 * never costs a re-baseline. Runs before the baseline probe, which then finds
 * the adopted listing. Never throws: a failure leaves the pass exactly as it
 * would have been without this step.
 */
export async function adoptLegacyBisyncListingsForPair(params: {
  localPath: string;
  remoteFsPath: string;
}): Promise<void> {
  if (legacyStateDirLocalPaths(params.localPath).length === 0) {
    return;
  }
  try {
    let workdir: BisyncWorkdir | null;
    if ((await resolveRcloneRunnerMode()) === "child") {
      const paths = resolveRcloneChildPaths();
      // The sidecar's listings come across first (once per process), so a pair
      // whose old listings are still only in the sidecar's cache is adopted too.
      await prepareRcloneChildState({ paths });
      workdir = localBisyncWorkdir(paths.bisyncWorkdir);
    } else {
      workdir = await daemonBisyncWorkdir();
    }
    if (workdir) {
      await adoptLegacyBisyncListings({ ...params, workdir });
    }
  } catch (error) {
    console.warn(
      `[workspace-sync] bisync listings under the old state dir not adopted: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * The daemon's bisync workdir, reached over rc the way the baseline probe and
 * the stale-lock recovery reach it: `config/paths` names the cache root and
 * `fs: "/"` addresses the rclone container's own filesystem.
 */
async function daemonBisyncWorkdir(): Promise<BisyncWorkdir | null> {
  const paths = await rcloneRc<{ cache?: unknown }>("config/paths", {});
  const cache = typeof paths?.cache === "string" ? paths.cache.trim() : "";
  if (!cache) {
    return null;
  }
  const dir = `${cache.replace(/\/+$/, "")}/bisync`.replace(/^\/+/, "");
  const modifiedAt = new Map<string, number>();
  return {
    async list() {
      const listed = await rcloneRc<{ list?: unknown }>("operations/list", { fs: "/", remote: dir });
      const names: string[] = [];
      for (const item of Array.isArray(listed?.list) ? listed.list : []) {
        const entry = item as { Name?: unknown; IsDir?: unknown; ModTime?: unknown };
        if (typeof entry.Name !== "string" || entry.IsDir === true) {
          continue;
        }
        names.push(entry.Name);
        const time = typeof entry.ModTime === "string" ? Date.parse(entry.ModTime) : Number.NaN;
        modifiedAt.set(entry.Name, Number.isFinite(time) ? time : 0);
      }
      return names;
    },
    async modifiedAt(name) {
      return modifiedAt.get(name) ?? 0;
    },
    async rename(from, to) {
      await rcloneRc("operations/movefile", {
        srcFs: "/",
        srcRemote: `${dir}/${from}`,
        dstFs: "/",
        dstRemote: `${dir}/${to}`,
      });
    },
  };
}

// Has this mount point ever recorded a successful sync? Bisync's first run
// always needs --resync, so callers consult this to decide whether to force it.
/**
 * Does rclone itself hold a baseline for this pair?
 *
 * Our own answer to that question is "is there a `done` row", and a pass whose
 * outcome was never read leaves none — so a pair that HAS baselined can look
 * unbaselined to us for ever, and every pass then re-baselines, which copies
 * missing files back instead of propagating deletions (#556). rclone knows the
 * truth: bisync writes its prior listings into the workdir and they persist in
 * the cache volume across restarts, which is why that volume exists.
 *
 * Both the cache location and the listing name come from rclone rather than
 * from us guessing: `config/paths` reports the cache root, and the session name
 * is derived by {@link bisyncSessionName}. That derivation mirrors rclone's
 * internals and is NOT a stable API, so **every failure here answers `false`**:
 * an rc call that errors, a missing endpoint, an unreadable listing, an rclone
 * whose layout has changed. `false` means "not baselined", which is exactly the
 * behaviour we had before asking — a re-baseline. The cost of being wrong is
 * therefore one extra re-baseline, never a two-way sync deleting on the
 * strength of a listing that is not there.
 */
export async function rcloneHasBisyncBaseline(params: { localPath: string; remoteFsPath: string }): Promise<boolean> {
  const session = bisyncSessionName(params.localPath, params.remoteFsPath);
  if ((await resolveRcloneRunnerMode()) === "child") {
    // The child's workdir is a local directory, so the listing is a stat away.
    // Every failure still answers false -- the session derivation is rclone's
    // internal shape, not an API, and "not baselined" is the answer we gave
    // before asking at all.
    try {
      await fs.stat(path.join(resolveRcloneChildPaths().bisyncWorkdir, `${session}.path1.lst`));
      return true;
    } catch {
      return false;
    }
  }
  try {
    const paths = await rcloneRc<{ cache?: unknown }>("config/paths", {});
    const cache = typeof paths?.cache === "string" ? paths.cache.trim() : "";
    if (!cache) {
      return false;
    }
    // `fs: "/"` addresses the rclone container's own filesystem, the same way
    // the stale-lock recovery reaches the workdir.
    const listing = `${cache.replace(/\/+$/, "")}/bisync/${session}.path1.lst`;
    const stat = await rcloneRc<{ item?: unknown }>("operations/stat", {
      fs: "/",
      remote: listing.replace(/^\/+/, ""),
    });
    // rclone answers `item: null` for a path that does not exist.
    return Boolean(stat && stat.item);
  } catch {
    return false;
  }
}

export function workspaceMountHasSuccessfulSync(mountId: string): boolean {
  // #467 phase 2: answered from sync_baselines, not from whether a `done` log
  // row happens to have survived retention. Throws on a database error -- see
  // sync-baselines.ts for why false must come from a genuinely absent row.
  return hasSyncBaselineForMount(mountId);
}

export async function workspaceSyncStatus(params: { operationId: string }): Promise<SyncOperation | null> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM sync_operations WHERE id = ?").get(params.operationId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToSyncOperation(row) : null;
}

/**
 * Recorded when an operation's rclone job was reaped before its outcome was
 * read. Legacy rows carry the misnamed "rclone_job_evicted_before_completion"
 * with status "failed"; both spellings mean the same lost-outcome event and
 * the streak/pacing logic in workspace-manager treats them alike.
 */
export const RCLONE_JOB_REAPED_OUTCOME_UNKNOWN = "rclone_job_reaped_outcome_unknown";

/**
 * How long a child-run row may sit "running" with no live child before it is
 * called lost. Covers the microseconds between the insert and the spawn, and
 * anything slower than that is a process that is no longer here.
 */
const CHILD_LOST_OUTCOME_GRACE_MS = 60_000;

/**
 * Reconcile one persisted operation with rclone's authoritative job state.
 * Safe to call concurrently from the service timer, a waiting sync and the UI:
 * terminal writes only win while the row is still marked running.
 */
export async function refreshSyncOperation(
  params: { operationId: string },
  logger?: Logger,
): Promise<SyncOperation | null> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM sync_operations WHERE id = ?").get(params.operationId) as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    return null;
  }

  const operation = rowToSyncOperation(row);
  if (operation.status !== "running") {
    return operation;
  }
  if (row.runner === "child") {
    // A child settles its own row when it exits, so there is nothing to
    // reconcile while it is alive. A row still running with no live child means
    // the gateway restarted mid-pass: the transfer ended with the process and
    // its outcome went with it, which is the same lost outcome a reaped rc job
    // leaves -- "unknown", never "failed" (#417).
    if (rcloneChildIsRunning(operation.id)) {
      return operation;
    }
    const startedMs = Date.parse(operation.startedAt);
    if (Number.isFinite(startedMs) && Date.now() - startedMs < CHILD_LOST_OUTCOME_GRACE_MS) {
      return operation;
    }
    db.prepare(
      `UPDATE sync_operations
       SET status = ?, completedAt = ?, error = ?
       WHERE id = ? AND status = 'running'`,
    ).run("unknown", toIsoNow(), RCLONE_JOB_REAPED_OUTCOME_UNKNOWN, operation.id);
    logger?.info?.(
      `[workspace-sync] operation ${operation.id} was running in a child this process no longer has; recorded as unknown`,
    );
    return await workspaceSyncStatus({ operationId: operation.id });
  }
  if (!operation.rcloneJobId && operation.rcloneJobId !== 0) {
    return operation;
  }

  try {
    const status = await rcloneRc<RcloneJobStatus>("job/status", { jobid: operation.rcloneJobId });
    if (!status.finished) {
      return operation;
    }
    // The pass is over, so its broker lease (a Dropbox, OneDrive or Box remote) is too.
    releaseOperationLeases(operation.id);

    const commandFailure = rcloneCoreCommandFailure(status.output);
    const success = status.success !== false && !status.error && !commandFailure;
    let bytes = findBytesTransferred(status.output);
    if (bytes === undefined) {
      // A core/command run reports only {error, result}, so the counters have to
      // come from the job's stats group.
      //
      // That group is NOT a reliable zero: a bisync verified as having copied
      // two files to Drive still reported 0 there, and recording that zero told
      // an agent the transfer had failed when it had not. So a zero from this
      // source means "not measured", never "nothing moved". Only a positive
      // count is worth storing; an emptiness claim comes from checking the
      // folder itself, which is exact.
      try {
        const stats = await rcloneRc<{ bytes?: unknown }>("core/stats", {
          group: `job/${operation.rcloneJobId}`,
        });
        const measured = findBytesTransferred(stats?.bytes);
        bytes = measured !== undefined && measured > 0 ? measured : undefined;
      } catch {
        // The group expires once the job is reaped; leave the count unknown.
      }
    }
    let errorText: string | null = null;
    if (!success) {
      errorText = redactRcloneSecrets(commandFailure ?? status.error ?? "sync_failed", []);
      // The job error alone is often just "bisync aborted". The transfer
      // group's stats carry rclone's last real error (e.g. permission
      // denied on a path) -- append it while the group still exists.
      try {
        const stats = await rcloneRc<{ lastError?: string }>("core/stats", { group: `job/${operation.rcloneJobId}` });
        const lastError = typeof stats?.lastError === "string" ? redactRcloneSecrets(stats.lastError.trim(), []) : "";
        if (lastError && !errorText.includes(lastError)) {
          errorText = truncateForModel(`${errorText}: ${lastError}`, 600, {
            what: "sync error",
          });
        }
      } catch {
        // stats group may already be expired; keep the terse error
      }
    }
    const completedAt = toIsoNow();
    db.prepare(
      `UPDATE sync_operations
       SET status = ?, completedAt = ?, error = ?, bytesTransferred = ?
       WHERE id = ? AND status = 'running'`,
    ).run(success ? "done" : "failed", completedAt, errorText, bytes ?? null, operation.id);
    if (success) {
      // #467: this is the ONLY place a sync_operations row becomes 'done'
      // (verified: the other status writers set 'failed' or 'unknown'), so it is
      // the only place a baseline is established. Both resync deciders read it.
      recordSyncBaseline({
        jobId: operation.jobId,
        remoteId: operation.remoteId,
        direction: operation.direction,
        mountId: (row.mountId as string | null | undefined) ?? null,
        baselinedAt: completedAt,
      });
    }
  } catch (error) {
    // rclone's rc registry only ever expires FINISHED jobs (measured against
    // 1.72.1: a running job answers finished=false however long it runs, and
    // expiry lands ~60-75s after the job ends -- the default 60s
    // --rc-job-expire-duration plus its 10s reaper). So "job not found" means
    // the transfer ENDED and we asked too late: after a runtime restart with
    // the row left running, or a poll tick that overran the window. The
    // outcome cannot be recovered either -- the job's stats group dies with
    // it and reads back as zeros, indistinguishable from "nothing measured".
    //
    // That makes the honest terminal state "unknown", never "failed".
    // Recording these as failures showed operators failures that never
    // happened and fed the scheduling failure circuit until it paused
    // perfectly healthy mounts (#417; the same false verdict sent #292's
    // corruption hunt after a runaway transfer that never existed).
    const message = parseSyncError(error);
    if (/job not found/i.test(message)) {
      releaseOperationLeases(operation.id);
      db.prepare(
        `UPDATE sync_operations
         SET status = ?, completedAt = ?, error = ?
         WHERE id = ? AND status = 'running'`,
      ).run("unknown", toIsoNow(), RCLONE_JOB_REAPED_OUTCOME_UNKNOWN, operation.id);
      logger?.info?.(
        `[workspace-sync] operation ${operation.id} (rclone job ${operation.rcloneJobId}) finished before its outcome was read; recorded as unknown`,
      );
    } else {
      logger?.warn?.(`[workspace-sync] poll failed for operation ${operation.id}: ${message}`);
    }
  }

  return await workspaceSyncStatus({ operationId: operation.id });
}

export async function pollRunningSyncOperations(logger?: Logger): Promise<void> {
  const db = getDb();
  const rows = db.prepare("SELECT id FROM sync_operations WHERE status = 'running'").all() as Array<{ id: string }>;
  for (const row of rows) {
    await refreshSyncOperation({ operationId: row.id }, logger);
  }
}

export type WorkspaceRemoteSize = {
  bytes: number;
  files: number;
  sizelessFiles: number;
};

type WorkspaceRemoteSizeCacheEntry = WorkspaceRemoteSize & { expiresAt: number };

const WORKSPACE_REMOTE_SIZE_CACHE_TTL_MS = 30_000;
const WORKSPACE_REMOTE_SIZE_CACHE_MAX = 256;
/**
 * The remote-size cache, held on the process rather than in module scope.
 *
 * Plugin code reaches this module through `player-one/plugin-sdk/player-one-workspaces`,
 * which the plugin loader evaluates in its own graph, while the runtime's own
 * callers import it directly. Two caches would mean two windows over the same
 * 30-second TTL: the attach preflight and the sync path could read DIFFERENT
 * sizes for one remote inside that window, and the capacity decision that gates
 * an oversized mount would depend on which graph asked. It would also double
 * the `about`/`size` calls a provider sees, which is what the cache exists to
 * avoid.
 */
const workspaceRemoteSizeCache = resolveGlobalSingleton(
  Symbol.for("player-one.workspaces.remote-size-cache"),
  () => new Map<string, WorkspaceRemoteSizeCacheEntry>(),
);

function normaliseRemoteSize(value: unknown): WorkspaceRemoteSize {
  const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const bytes = Number(record.bytes ?? 0);
  const files = Number(record.count ?? 0);
  const sizelessFiles = Number(record.sizeless ?? 0);
  if (![bytes, files, sizelessFiles].every((entry) => Number.isFinite(entry) && entry >= 0)) {
    throw new Error("Cloud folder returned an invalid size.");
  }
  return { bytes, files, sizelessFiles };
}

function cacheWorkspaceRemoteSize(key: string, size: WorkspaceRemoteSize): void {
  const now = Date.now();
  for (const [candidate, entry] of workspaceRemoteSizeCache) {
    if (entry.expiresAt <= now) {
      workspaceRemoteSizeCache.delete(candidate);
    }
  }
  while (workspaceRemoteSizeCache.size >= WORKSPACE_REMOTE_SIZE_CACHE_MAX) {
    const oldest = workspaceRemoteSizeCache.keys().next().value;
    if (!oldest) {
      break;
    }
    workspaceRemoteSizeCache.delete(oldest);
  }
  workspaceRemoteSizeCache.set(key, { ...size, expiresAt: now + WORKSPACE_REMOTE_SIZE_CACHE_TTL_MS });
}

export function resetWorkspaceRemoteSizeCacheForTests(): void {
  workspaceRemoteSizeCache.clear();
}

export async function workspaceRemoteSize(params: {
  remoteId: string;
  path?: string;
  projectId?: string;
}): Promise<WorkspaceRemoteSize> {
  const remote = getRemoteOrThrow(params.remoteId);
  requireWorkspaceRemoteProjectAccess(remote, params.projectId);
  const remotePath = params.path ? params.path.replace(/^\/+|\/+$/g, "") : "";
  const cacheKey = `${remote.id}\0${remotePath}`;
  const cached = workspaceRemoteSizeCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { bytes: cached.bytes, files: cached.files, sizelessFiles: cached.sizelessFiles };
  }

  const size = await withResolvedRemote(remote, remotePath, async (resolved) => await sizeOf(remote, resolved));
  cacheWorkspaceRemoteSize(cacheKey, size);
  return size;
}

/** Resolve a remote for one short command and end its broker lease when the command does. */
async function withResolvedRemote<T>(
  remote: WorkspaceRemote,
  remotePath: string | undefined,
  run: (resolved: ResolvedRemoteFs) => Promise<T>,
): Promise<T> {
  const resolved = await resolveConnectionRemoteFs(remote, remotePath);
  try {
    return await run(resolved);
  } finally {
    resolved.release();
  }
}

function providerLabel(remote: WorkspaceRemote): string {
  return CLOUD_DRIVE_PROVIDERS[remote.provider as OAuthProvider]?.label ?? "The cloud folder";
}

async function sizeOf(remote: WorkspaceRemote, resolved: ResolvedRemoteFs): Promise<WorkspaceRemoteSize> {
  let size: WorkspaceRemoteSize;
  if (resolved.memoryOnlyConfig) {
    const output = await rcloneMemoryOnlyCommand({
      command: "size",
      arg: [resolved.fs],
      childArg: [resolved.childFs],
      childEnv: resolved.childEnv,
      opt: { json: true, "log-level": "OFF" },
      redactions: resolved.redactions,
      keepLowLevelRetries: resolved.keepLowLevelRetries,
    });
    try {
      size = normaliseRemoteSize(JSON.parse(output) as unknown);
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error(`${providerLabel(remote)} returned an invalid folder size`, { cause: error });
      }
      throw error;
    }
  } else if ((await resolveRcloneRunnerMode()) === "child") {
    // A named remote, sized by a child against our own config -- the same
    // answer `operations/size` gave, in rclone's own JSON.
    const output = await rcloneNamedRemoteCommand({
      command: "size",
      arg: [resolved.fs],
      opt: { json: true, "log-level": "OFF" },
    });
    try {
      size = normaliseRemoteSize(JSON.parse(output) as unknown);
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error("The cloud folder returned an invalid folder size", { cause: error });
      }
      throw error;
    }
  } else {
    const result = await rcloneRc<Record<string, unknown>>("operations/size", { fs: resolved.fs, remote: "" });
    size = normaliseRemoteSize(result);
  }
  return size;
}

async function listRemoteDirEntries(
  remote: WorkspaceRemote,
  remotePath: string,
): Promise<Array<Record<string, unknown>>> {
  return await withResolvedRemote(remote, remotePath, async (resolved) => await listEntries(remote, resolved));
}

async function listEntries(
  remote: WorkspaceRemote,
  resolved: ResolvedRemoteFs,
): Promise<Array<Record<string, unknown>>> {
  let entries: Array<Record<string, unknown>>;
  if (resolved.memoryOnlyConfig) {
    const output = await rcloneMemoryOnlyCommand({
      command: "lsjson",
      arg: [resolved.fs],
      childArg: [resolved.childFs],
      childEnv: resolved.childEnv,
      opt: {
        "dirs-only": true,
        "log-level": "OFF",
        "no-modtime": true,
        "no-mimetype": true,
      },
      redactions: resolved.redactions,
      keepLowLevelRetries: resolved.keepLowLevelRetries,
    });
    try {
      const parsed = JSON.parse(output) as unknown;
      if (!Array.isArray(parsed)) {
        throw new Error("not_an_array");
      }
      entries = parsed as Array<Record<string, unknown>>;
    } catch {
      throw new Error(`${providerLabel(remote)} returned an invalid folder listing`);
    }
  } else if ((await resolveRcloneRunnerMode()) === "child") {
    const output = await rcloneNamedRemoteCommand({
      command: "lsjson",
      arg: [resolved.fs],
      opt: {
        "dirs-only": true,
        "log-level": "OFF",
        "no-modtime": true,
        "no-mimetype": true,
      },
    });
    try {
      const parsed = JSON.parse(output) as unknown;
      if (!Array.isArray(parsed)) {
        throw new Error("not_an_array");
      }
      entries = parsed as Array<Record<string, unknown>>;
    } catch {
      throw new Error("The cloud folder returned an invalid folder listing");
    }
  } else {
    const result = await rcloneRc<{ list?: Array<Record<string, unknown>> }>("operations/list", {
      fs: resolved.fs,
      remote: "",
      opt: { dirsOnly: true, noModTime: true, noMimeType: true },
    });
    entries = result.list ?? [];
  }
  return entries;
}

/** Browse a remote's folders (files are not listed), as the folder picker shows them. */
export async function workspaceRemoteBrowse(params: { remoteId: string; path?: string; projectId?: string }): Promise<{
  folders: Array<{ name: string; path: string }>;
}> {
  const remote = getRemoteOrThrow(params.remoteId);
  requireWorkspaceRemoteProjectAccess(remote, params.projectId);
  const { path } = params;
  const remotePath = path ? path.replace(/^\/+|\/+$/g, "") : "";
  const entries = await listRemoteDirEntries(remote, remotePath);
  const folders = entries
    .filter((item) => item.IsDir)
    .map((item) => ({
      name: item.Name as string,
      path: remotePath ? `${remotePath}/${item.Name as string}` : (item.Name as string),
    }));
  return { folders };
}

export async function workspaceRemoteListDir(params: {
  remoteId: string;
  path?: string;
  projectId?: string;
}): Promise<Array<{ name: string; path: string }>> {
  return (await workspaceRemoteBrowse(params)).folders;
}

export async function workspaceRemoteMkdir(params: {
  remoteId: string;
  path: string;
  projectId?: string;
}): Promise<void> {
  const remote = getRemoteOrThrow(params.remoteId);
  requireWorkspaceRemoteProjectAccess(remote, params.projectId);
  const cleanPath = params.path.replace(/^\/+|\/+$/g, "");
  if (remote.connectionRefId) {
    await withResolvedRemote(remote, cleanPath, async (resolved) => {
      await rcloneMemoryOnlyCommand({
        command: "mkdir",
        arg: [resolved.fs],
        childArg: [resolved.childFs],
        childEnv: resolved.childEnv,
        redactions: resolved.redactions,
        keepLowLevelRetries: resolved.keepLowLevelRetries,
      });
    });
    return;
  }
  if ((await resolveRcloneRunnerMode()) === "child") {
    // The CLI takes one `remote:path`; a named remote resolves with no credential fetched.
    const target = await resolveConnectionRemoteFs(remote, cleanPath);
    await rcloneNamedRemoteCommand({
      command: "mkdir",
      arg: [target.fs],
      redactions: target.redactions,
    });
    return;
  }
  // The rc endpoint takes the remote and the path apart.
  const root = await resolveConnectionRemoteFs(remote);
  await rcloneRc("operations/mkdir", { fs: root.fs, remote: cleanPath });
}
