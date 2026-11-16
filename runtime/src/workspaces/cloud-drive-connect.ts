import { connectionOwnerAgentId } from "../connections/owner-agent.js";
import type { CloudDriveReadiness } from "../connections/types.js";
import type { OAuthProvider, WorkspaceRemote } from "../orchestration/types.js";
import { CLOUD_DRIVE_PROVIDERS } from "./cloud-drive-providers.js";
import {
  buildCloudDriveSetupSessionKey,
  cloudDriveSetupIdempotencyKey,
  cloudDriveSetupInstruction,
} from "./cloud-drive-setup.js";

/**
 * What a Workspaces cloud-drive tile does when clicked: check the drive's
 * readiness for this project, then connect a logical remote (ready), ask which
 * account (several), or hand the setup to the project's deterministic setup
 * chat and send the user there.
 */

/**
 * The step after readiness that the tile and the agent's `workspace_cloud_connect`
 * share: connect when ready, otherwise say what stands in the way. Only what
 * each does with `setup` differs (the tile opens the setup chat, the tool names
 * the skill in the agent's own chat).
 */
export type CloudDriveReadinessStep =
  | { status: "connected"; remote: WorkspaceRemote }
  | { status: "choose_account"; accounts: Array<{ connectionId: string; accountEmail?: string }> }
  | { status: "error"; reason: "sync_unavailable" | "temporarily_unavailable"; message: string }
  | { status: "setup"; readiness: CloudDriveReadiness };

export type CloudDriveConnectResult =
  | Exclude<CloudDriveReadinessStep, { status: "setup" }>
  | { status: "setup_required"; reason: string; sessionKey: string }
  | { status: "connect_on_page"; adapter: string };

export type CloudDriveConnectDependencies = {
  readiness(input: {
    provider: OAuthProvider;
    connectionId?: string;
    caller: { sessionKey: string; agentId: string; projectId: string };
  }): Promise<CloudDriveReadiness>;
  rcloneStatus(): Promise<{ running: boolean }>;
  connectRemote(input: {
    provider: OAuthProvider;
    connectionId: string;
    projectId: string;
    accountEmail?: string;
    options?: Record<string, string>;
  }): WorkspaceRemote;
  ensureSession(sessionKey: string): Promise<void>;
  assignInitialSessionProject(sessionKey: string, projectId: string): Promise<unknown>;
  deliver(input: {
    sessionKey: string;
    idempotencyKey: string;
    input: {
      kind: "system";
      type: "connection-setup";
      text: string;
      severity: "info";
      rollupKey: string;
      modelContextLimit: number;
      data: Record<string, unknown>;
    };
  }): Promise<{ status: "queued" | "duplicate" | "processed" | "dropped" }>;
};

export async function connectWhenCloudDriveReady(
  input: { provider: OAuthProvider; projectId: string; readiness: CloudDriveReadiness },
  dependencies: Pick<CloudDriveConnectDependencies, "rcloneStatus" | "connectRemote">,
): Promise<CloudDriveReadinessStep> {
  const { provider, projectId, readiness } = input;
  if (readiness.status === "choose_account") {
    return { status: "choose_account", accounts: readiness.accounts ?? [] };
  }
  if (readiness.status === "ready" && readiness.connectionId) {
    if (!(await dependencies.rcloneStatus()).running) {
      return {
        status: "error",
        reason: "sync_unavailable",
        message: "Cloud file sync is temporarily unavailable. Try again shortly.",
      };
    }
    return {
      status: "connected",
      remote: dependencies.connectRemote({
        provider,
        connectionId: readiness.connectionId,
        projectId,
        ...(readiness.accountEmail ? { accountEmail: readiness.accountEmail } : {}),
        ...(readiness.remoteOptions ? { options: readiness.remoteOptions } : {}),
      }),
    };
  }
  if (readiness.status === "temporarily_unavailable") {
    return {
      status: "error",
      reason: "temporarily_unavailable",
      message: `${CLOUD_DRIVE_PROVIDERS[provider].label} could not be checked just now. Try again shortly.`,
    };
  }
  return { status: "setup", readiness };
}

export async function connectCloudDriveForWorkspace(
  input: { provider: OAuthProvider; projectId: string; connectionId?: string; onPage?: boolean },
  dependencies: CloudDriveConnectDependencies,
): Promise<CloudDriveConnectResult> {
  const { provider } = input;
  const { label, adapter } = CLOUD_DRIVE_PROVIDERS[provider];
  const projectId = input.projectId.trim();
  if (!projectId) {
    throw new Error("project_id_required");
  }
  const connectionId = input.connectionId?.trim();
  const sessionKey = buildCloudDriveSetupSessionKey(provider, projectId);
  const readiness = await dependencies.readiness({
    provider,
    ...(connectionId ? { connectionId } : {}),
    caller: { sessionKey, agentId: connectionOwnerAgentId(), projectId },
  });

  const step = await connectWhenCloudDriveReady({ provider, projectId, readiness }, dependencies);
  if (step.status !== "setup") {
    return step;
  }
  // A person at the storage picker with nothing connected yet goes to the Connections page, which
  // runs these steps itself. Anything subtler, such as a connection missing Drive, still needs the chat.
  if (input.onPage && readiness.status === "missing_connection") {
    return { status: "connect_on_page", adapter };
  }

  await dependencies.assignInitialSessionProject(sessionKey, projectId);
  await dependencies.ensureSession(sessionKey);
  const delivery = await dependencies.deliver({
    sessionKey,
    idempotencyKey: cloudDriveSetupIdempotencyKey({
      provider,
      sessionKey,
      readiness: readiness.status,
      connectionId: readiness.connectionId,
    }),
    input: {
      kind: "system",
      type: "connection-setup",
      text: cloudDriveSetupInstruction(provider),
      severity: "info",
      rollupKey: `connection-setup:${adapter}:drive`,
      modelContextLimit: 1,
      data: {
        adapter,
        ...(provider === "gdrive" ? { service: "drive" } : { provider }),
        access: "readwrite",
        source: provider === "gdrive" ? "workspace-add-drive" : "workspace-add-cloud-drive",
        readiness: readiness.status,
        ...(readiness.connectionId ? { connectionId: readiness.connectionId } : {}),
      },
    },
  });
  if (delivery.status === "dropped") {
    throw new Error(`${label} setup could not be delivered to the setup chat`);
  }
  return { status: "setup_required", reason: readiness.status, sessionKey };
}
