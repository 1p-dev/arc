import { randomUUID } from "node:crypto";
import { connectionOwnerAgentId } from "../connections/owner-agent.js";
import { isOAuthProvider, type WorkspaceRemote } from "../orchestration/types.js";
import { CLOUD_DRIVE_PROVIDERS, normalizeRemoteOptions } from "./cloud-drive-providers.js";
import { buildCloudDriveSetupSessionKey } from "./cloud-drive-setup.js";
import { withWorkspaceConnectionRuntime } from "./connection-runtime-store.js";
import { buildRcloneBrokeredChildEnv, buildRcloneBrokeredConnection } from "./rclone-connection-string.js";
import { RcloneTokenBroker, type BrokerLeaseScope } from "./rclone-token-broker.js";

/**
 * The rclone filesystem for a workspace remote.
 *
 * A remote with a `connectionRefId` is logical: its row holds only the Vault
 * item, the project whose grant is rechecked on every use, and non-secret
 * backend options. Each use resolves it to an in-memory connection string for
 * one memory-only child (`--config=`), so no credential reaches rclone.conf or
 * the database. Each carries a short-lived access token and a broker lease, and
 * refreshes through the gateway, so no child holds a client secret or a refresh
 * token. A remote without one is a named section in the
 * gateway's own rclone config (WebDAV, S3, SFTP).
 */

export type ResolvedRemoteFs = {
  /** Full remote specification for daemon mode (`rcloneRc` over HTTP). */
  fs: string;
  /**
   * Credential-free remote specification for child-mode argv (`:<backend>:<path>`
   * for brokered cloud drives, or `<remoteName>:<path>` for named remotes).
   * Credentials travel in {@link childEnv} instead of process arguments.
   */
  childFs: string;
  /**
   * Backend environment variables (`RCLONE_<BACKEND>_*`) supplying the
   * short-lived token, broker lease, and backend options to a child process.
   */
  childEnv?: Readonly<Record<string, string>>;
  /**
   * The filesystem as bisync names its session: rclone names the pair after
   * the Fs, `:<backend>{hash}:<path>` for a connection string, and drops the
   * `{hash}` that stands for the parameters. So the baseline probe and the
   * listing adoption name a connection remote by its backend and path alone,
   * never by the token, lease or broker port in `fs`.
   */
  sessionFs: string;
  /** Exact strings to strip from anything rclone says about this command. */
  redactions: string[];
  memoryOnlyConfig: boolean;
  /** Brokered remotes keep rclone's own retries: OneDrive and Box answer 429 under load and rclone's pacer retries them. */
  keepLowLevelRetries: boolean;
  /** Ends the operation's broker lease. Safe to call more than once. */
  release: () => void;
};

function normalizedRemotePath(remotePath?: string): string {
  return (remotePath ?? "").replaceAll("\\", "/").replace(/^\/+|\/+$/gu, "");
}

function callerFor(provider: Parameters<typeof buildCloudDriveSetupSessionKey>[0], projectId: string) {
  return {
    sessionKey: buildCloudDriveSetupSessionKey(provider, projectId),
    agentId: connectionOwnerAgentId(),
    projectId,
  };
}

async function brokerAccessToken(scope: BrokerLeaseScope, forceRefresh: boolean) {
  if (!isOAuthProvider(scope.provider)) {
    throw new Error("remote_not_found");
  }
  const provider = scope.provider;
  return await withWorkspaceConnectionRuntime(
    async (runtime) =>
      await runtime.cloudDriveAccessToken({
        provider,
        connectionId: scope.connectionId,
        caller: callerFor(provider, scope.projectId),
        ...(forceRefresh ? { forceRefresh: true } : {}),
      }),
  );
}

let broker: RcloneTokenBroker | undefined;

function tokenBroker(): RcloneTokenBroker {
  broker ??= new RcloneTokenBroker({ refresh: brokerAccessToken });
  return broker;
}

/** End every lease an operation holds (a daemon-run transfer settles long after it was submitted). */
export function releaseOperationLeases(operationId: string): void {
  broker?.releaseOperation(operationId);
}

export async function resetCloudDriveBrokerForTests(): Promise<void> {
  await broker?.close();
  broker = undefined;
}

export async function resolveConnectionRemoteFs(
  remote: WorkspaceRemote,
  remotePath?: string,
  options: { operationId?: string } = {},
): Promise<ResolvedRemoteFs> {
  const path = normalizedRemotePath(remotePath);
  if (!remote.connectionRefId) {
    return {
      fs: `${remote.remoteName}:${path}`,
      childFs: `${remote.remoteName}:${path}`,
      sessionFs: `${remote.remoteName}:${path}`,
      redactions: [],
      memoryOnlyConfig: false,
      keepLowLevelRetries: true,
      release: () => undefined,
    };
  }
  const projectId = remote.connectionProjectId;
  if (!isOAuthProvider(remote.provider) || !projectId) {
    throw new Error("cloud drive remote metadata is invalid");
  }
  const connectionId = remote.connectionRefId;
  const provider = remote.provider;
  const remoteOptions = normalizeRemoteOptions(provider, remote.connectionOptions);
  const scope = { provider, connectionId, projectId, operationId: options.operationId ?? `cmd:${randomUUID()}` };
  const token = await brokerAccessToken(scope, false);
  const { lease, tokenUrl } = await tokenBroker().issue({ ...scope, initialAccessToken: token.accessToken }); // secret-scan-ok: short-lived projection, no literal secret
  const { backend, fixedOptions } = CLOUD_DRIVE_PROVIDERS[provider];
  const brokeredInput = {
    backend,
    accessToken: token.accessToken, // secret-scan-ok: short-lived projection, no literal secret
    expiresAt: token.expiresAt,
    lease,
    tokenUrl,
    options: { ...fixedOptions, ...remoteOptions },
  };
  const root = buildRcloneBrokeredConnection(brokeredInput);
  const childEnv = buildRcloneBrokeredChildEnv(brokeredInput);
  return {
    fs: `${root}${path}`,
    childFs: `:${backend}:${path}`,
    childEnv,
    sessionFs: `:${backend}:${path}`,
    redactions: [root, token.accessToken, lease],
    memoryOnlyConfig: true,
    // Moving Drive onto the lease changed how it signs in, not how it retries.
    keepLowLevelRetries: provider !== "gdrive",
    release: () => tokenBroker().release(lease),
  };
}
