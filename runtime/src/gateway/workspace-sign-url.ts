/**
 * `workspace.files.signUrl({ workspaceId, path }) -> { url }`
 *
 * Signs a relative `/__jobs__/workspace-file?...` URL for an app frame (or
 * operator connection) so `<img>`, `<audio>`, `<video>` and file previews
 * inside an opaque-origin Arc app frame load workspace files directly from the
 * instance without holding a device token in the frame.
 *
 * Security invariants:
 * - Operator or this installation's own owner-minted app only (`isOperatorDismissCaller`);
 *   downloaded apps, API keys, platform callers, and local-runtime capabilities are refused.
 * - Project-scoped (`pin("projectId")` in `method-project-scope-declarations.ts`):
 *   an app only ever signs files in workspaces belonging to its own project
 *   (the project's `defaultWorkspaceId` or an explicit `project_links` workspace link).
 *   Fails closed when the project cannot be verified or the workspace is outside it.
 * - Signed with the minting paired device's live operator token (or the calling
 *   device's token for a direct operator connection). Fails closed if the device
 *   is missing, unknown, or revoked (`revokedAtMs` set).
 * - Path traversal, absolute paths, control characters, and symlink escapes
 *   outside the workspace root are refused.
 */

import { getAppCredentialStore, type AppCredentialStore } from "../apps/app-credential.js";
import { appConnectionOf, appIsThisInstallations } from "../apps/permissions/index.js";
import { getOperatorRequest, type OperatorRequest } from "../channels/operator/registry.js";
import { getPairedDevice } from "../infra/device-pairing.js";
import { projectIdForOperatorRequest } from "../projects/notification-projects.js";
import { DEFAULT_PROJECT_ID, getProject, getProjectLink } from "../projects/store.js";
import { signWorkspaceFileQuery, WORKSPACE_FILE_ROUTE } from "../ui-cards/media.js";
import { assertWorkspacePathPhysicallyContained } from "../workspaces/files.js";
import { workspaceGet } from "../workspaces/manager.js";
import { isOperatorDismissCaller } from "./server-methods/operator-answer-origin.js";
import type { GatewayClient } from "./server-methods/types.js";

const MAX_SIGN_URL_PATH_CHARS = 512;

export type WorkspaceSignUrlDeps = {
  appCredentials?: () => AppCredentialStore;
  getWorkspace?: (workspaceId: string) => Promise<{ id: string; localPath: string } | null | undefined>;
  workspaceBelongsToProject?: (workspaceId: string, projectId: string) => boolean;
  assertPhysicalContainment?: (localPath: string, relPath: string) => Promise<void>;
  getDeviceOperatorToken?: (deviceId: string) => Promise<{ deviceId: string; token: string } | null>;
  getOperatorRequest?: (requestId: string) => OperatorRequest | null | undefined;
  nowSeconds?: () => number;
};

export type WorkspaceSignUrlResult = { ok: true; url: string } | { ok: false; error: string; message: string };

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) < 0x20 || value.charCodeAt(i) === 0x7f) {
      return true;
    }
  }
  return false;
}

/** Validate and normalize a workspace-relative file path (no traversal, no control chars). */
export function normalizeSignUrlPath(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_SIGN_URL_PATH_CHARS ||
    trimmed.startsWith("/") ||
    trimmed.includes("\\") ||
    hasControlChar(trimmed) ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    return null;
  }
  const segments = trimmed.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    return null;
  }
  return segments.join("/");
}

function defaultWorkspaceBelongsToProject(workspaceId: string, projectId: string): boolean {
  try {
    const project = getProject(projectId);
    if (!project) {
      return false;
    }
    if (project.defaultWorkspaceId === workspaceId) {
      return true;
    }
    return getProjectLink(projectId, "workspace", workspaceId) !== null;
  } catch {
    return false;
  }
}

/**
 * Resolve the effective project scope for a gateway client (used by operator handlers
 * that must not inspect the app connection mark directly, per `permissions.guard.test.ts`).
 */
export function resolveScopedProjectIdForClient(
  client: GatewayClient | null | undefined,
  explicitProjectId?: string,
): { isApp: boolean; projectId?: string } {
  const app = appConnectionOf(client);
  const explicit = typeof explicitProjectId === "string" ? explicitProjectId.trim() : "";
  if (explicit) {
    return { isApp: Boolean(app), projectId: explicit };
  }
  if (app) {
    return { isApp: true, projectId: app.currentProjectId ?? app.scopeProjectId };
  }
  return { isApp: false, projectId: undefined };
}

/**
 * Verify that workspace attachments sent with `operator.replyToRequest` by an app
 * connection belong to that app's project. Direct operator connections pass through.
 */
export function assertReplyAttachmentsAllowedForClient(
  client: GatewayClient | null | undefined,
  attachments: ReadonlyArray<{ workspaceId: string }> | undefined,
  checkMembership: (workspaceId: string, projectId: string) => boolean = defaultWorkspaceBelongsToProject,
): { ok: true } | { ok: false; error: "outside_project"; message: string } {
  if (!attachments || attachments.length === 0) {
    return { ok: true };
  }
  const app = appConnectionOf(client);
  if (!app) {
    return { ok: true };
  }
  const appProjectId = app.currentProjectId ?? app.scopeProjectId;
  for (const attachment of attachments) {
    if (!appProjectId || !checkMembership(attachment.workspaceId, appProjectId)) {
      return {
        ok: false,
        error: "outside_project",
        message: "An app may attach workspace files only from its own project.",
      };
    }
  }
  return { ok: true };
}

async function defaultGetDeviceOperatorToken(deviceId: string): Promise<{ deviceId: string; token: string } | null> {
  try {
    const device = await getPairedDevice(deviceId);
    const operator = device?.tokens?.operator;
    if (!device || typeof operator?.token !== "string" || !operator.token || operator.revokedAtMs) {
      return null;
    }
    return { deviceId: device.deviceId, token: operator.token }; // secret-scan-ok -- reads live paired device token from store
  } catch {
    return null;
  }
}

/**
 * Resolve the reader's paired signing device id for a gateway client (used by
 * operator handlers resolving `ui_show` card media without reading the app mark
 * directly, per `permissions.guard.test.ts`).
 */
export function resolveReaderDeviceIdForClient(
  client: GatewayClient | null | undefined,
  appCredentials?: () => AppCredentialStore,
): string | undefined {
  const direct = client?.connect?.device?.id?.trim();
  if (direct) {
    return direct;
  }
  const app = appConnectionOf(client);
  if (!app) {
    return undefined;
  }
  const store = (appCredentials ?? getAppCredentialStore)();
  return store.get(app.credential)?.mintedByDeviceId?.trim() || undefined;
}

/**
 * Resolve the minting device id for an app belonging to this installation
 * (Arc's own or a project's), or undefined for any other connection.
 */
export function resolveOwnAppMintingDeviceId(
  client: GatewayClient | null | undefined,
  appCredentials?: () => AppCredentialStore,
): string | undefined {
  const app = appConnectionOf(client);
  if (!app || !appIsThisInstallations(app)) {
    return undefined;
  }
  const store = (appCredentials ?? getAppCredentialStore)();
  return store.get(app.credential)?.mintedByDeviceId?.trim() || undefined;
}

function resolveRequestProjectId(request: OperatorRequest): string {
  const actionProjectId = request.action?.kind === "open_chat" ? request.action.projectId : undefined;
  const fromSource = actionProjectId ?? projectIdForOperatorRequest(request.source);
  if (fromSource && fromSource !== DEFAULT_PROJECT_ID) {
    return fromSource;
  }
  const tagged = request.tags?.find((tag) => tag.startsWith("project:"))?.slice("project:".length);
  return tagged || fromSource || DEFAULT_PROJECT_ID;
}

/**
 * Core handler for `workspace.files.signUrl` (`scope: "project"`) and
 * `workspace.files.signUrlAll` (`scope: "all"`).
 *
 * In `scope: "all"` (instance-wide, refused to downloaded and pretend-project apps
 * by the existing fences), `requestId` is required and the entry's own projectId is
 * resolved server-side from the non-pretend `operator_requests` row; client-supplied
 * `projectId` is ignored.
 */
export async function signWorkspaceFileUrlForClient(params: {
  rawParams: unknown;
  client: GatewayClient | null | undefined;
  scope?: "project" | "all";
  deps?: WorkspaceSignUrlDeps;
}): Promise<WorkspaceSignUrlResult> {
  const { rawParams, client, scope = "project", deps } = params;
  if (!isOperatorDismissCaller(client)) {
    return {
      ok: false,
      error: "operator_only",
      message: "Only the operator or this installation's owner-minted Arc apps may sign workspace file URLs.",
    };
  }

  const input =
    rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
      ? (rawParams as Record<string, unknown>)
      : {};
  const workspaceId = typeof input.workspaceId === "string" ? input.workspaceId.trim() : "";
  if (!workspaceId || workspaceId.length > 128 || /[\s/\\]/.test(workspaceId) || hasControlChar(workspaceId)) {
    return { ok: false, error: "invalid_workspace_id", message: "workspaceId must be a valid workspace id." };
  }
  const normalizedPath = normalizeSignUrlPath(input.path);
  if (!normalizedPath) {
    return {
      ok: false,
      error: "invalid_path",
      message: "path must be a non-empty relative path inside the workspace.",
    };
  }

  const app = appConnectionOf(client);
  let projectId: string | undefined;

  if (scope === "all") {
    const requestId = typeof input.requestId === "string" ? input.requestId.trim() : "";
    if (!requestId) {
      return { ok: false, error: "missing_param", message: "requestId is required for cross-project URL signing." };
    }
    const readReq = deps?.getOperatorRequest ?? getOperatorRequest;
    const req = readReq(requestId);
    if (!req || req.pretend === true || req.heldUntil) {
      return { ok: false, error: "not_found", message: "Inbox entry not found." };
    }
    projectId = resolveRequestProjectId(req);
    if (!projectId) {
      return { ok: false, error: "outside_project", message: "Entry project could not be verified." };
    }
  } else {
    projectId =
      typeof input.projectId === "string" && input.projectId.trim()
        ? input.projectId.trim()
        : app
          ? (app.currentProjectId ?? app.scopeProjectId)
          : undefined;

    // App connections MUST always be held to their project's workspaces (fail closed if project missing).
    if (app && !projectId) {
      return {
        ok: false,
        error: "outside_project",
        message: "An app connection must be scoped to a project to sign workspace files.",
      };
    }
  }

  const checkMembership = deps?.workspaceBelongsToProject ?? defaultWorkspaceBelongsToProject;
  if (projectId && !checkMembership(workspaceId, projectId)) {
    return {
      ok: false,
      error: "outside_project",
      message: "Workspace does not belong to this project.",
    };
  }

  const getWs = deps?.getWorkspace ?? workspaceGet;
  const ws = await getWs(workspaceId);
  if (!ws) {
    return { ok: false, error: "not_found", message: `Workspace ${workspaceId} not found.` };
  }

  // Enforce physical containment so symlinks inside a project workspace cannot escape the root.
  try {
    const checkContainment =
      deps?.assertPhysicalContainment ??
      ((localPath: string, relPath: string) =>
        assertWorkspacePathPhysicallyContained({ provider: "local", uri: localPath }, relPath));
    await checkContainment(ws.localPath, normalizedPath);
  } catch {
    return { ok: false, error: "invalid_path", message: "Path escapes workspace root." };
  }

  // Resolve the signing paired device:
  // - for an app connection: the live AppCredentialRecord's `mintedByDeviceId`;
  // - for a direct operator connection: `client.connect.device.id`.
  let deviceId: string | undefined;
  if (app) {
    const store = (deps?.appCredentials ?? getAppCredentialStore)();
    const record = store.get(app.credential);
    if (!record) {
      return {
        ok: false,
        error: "credential_ended",
        message: "App session has ended; open the app again.",
      };
    }
    deviceId = record.mintedByDeviceId?.trim() || undefined;
  } else {
    deviceId = client?.connect?.device?.id?.trim() || undefined;
  }

  if (!deviceId) {
    return {
      ok: false,
      error: "no_signing_device",
      message: "Connection has no paired signing device.",
    };
  }

  const resolveSigner = deps?.getDeviceOperatorToken ?? defaultGetDeviceOperatorToken;
  const signer = await resolveSigner(deviceId);
  if (!signer) {
    return {
      ok: false,
      error: "device_revoked",
      message: "The signing device is unknown or has been revoked.",
    };
  }

  const nowSeconds = deps?.nowSeconds ? deps.nowSeconds() : Math.floor(Date.now() / 1000);
  const query = signWorkspaceFileQuery({
    workspaceId,
    path: normalizedPath,
    signer,
    nowSeconds,
  });
  return {
    ok: true,
    url: `${WORKSPACE_FILE_ROUTE}?${query}`,
  };
}
