import type { WorkspaceRemote } from "../orchestration/types.js";
import { buildCloudDriveSetupSessionKey } from "./cloud-drive-setup.js";
import { withWorkspaceConnectionRuntime } from "./connection-runtime-store.js";
import { CloudProviderRequestError, workspaceConnectionRemoteConnect, workspaceRemoteGetForProject } from "./sync.js";

/**
 * SharePoint document libraries ride a OneDrive connection: the same Microsoft
 * account and app, a different drive. Adding a site lists the sites the
 * account can open through Microsoft Graph, then records the site's library as
 * another logical remote on the same connection, with its drive ID as a
 * non-secret backend option. Nothing is written to rclone.conf.
 */

const GRAPH = "https://graph.microsoft.com/v1.0";

export type SharePointSite = { id: string; name: string; webUrl: string };

function oneDriveConnection(remote: WorkspaceRemote): { connectionId: string; projectId: string } {
  if (remote.provider !== "onedrive") {
    throw new Error("SharePoint sites can only be added through a OneDrive connection.");
  }
  if (!remote.connectionRefId || !remote.connectionProjectId) {
    throw new Error("remote_not_found");
  }
  return { connectionId: remote.connectionRefId, projectId: remote.connectionProjectId };
}

async function graphAccessToken(connection: { connectionId: string; projectId: string }): Promise<string> {
  const token = await withWorkspaceConnectionRuntime(
    async (runtime) =>
      await runtime.cloudDriveAccessToken({
        provider: "onedrive",
        connectionId: connection.connectionId,
        caller: {
          sessionKey: buildCloudDriveSetupSessionKey("onedrive", connection.projectId),
          agentId: "main",
          projectId: connection.projectId,
        },
      }),
  );
  return token.accessToken;
}

async function graphGet<T>(accessToken: string, url: string): Promise<T> {
  const response = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` } }); // secret-scan-ok: short-lived request header
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const error = body?.error as { message?: string } | undefined;
    throw new CloudProviderRequestError(response.status, error?.message);
  }
  return body as T;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export async function workspaceSharePointSitesList(params: {
  remoteId: string;
  query?: string;
  projectId?: string;
}): Promise<SharePointSite[]> {
  const connection = oneDriveConnection(workspaceRemoteGetForProject(params.remoteId, params.projectId));
  const accessToken = await graphAccessToken(connection);
  const query = (params.query ?? "").trim() || "*";
  const data = await graphGet<{ value?: Array<Record<string, unknown>> }>(
    accessToken,
    `${GRAPH}/sites?search=${encodeURIComponent(query)}`,
  );
  return (data.value ?? [])
    .map((site) => ({
      id: text(site.id),
      name: text(site.displayName) || text(site.name),
      webUrl: text(site.webUrl),
    }))
    .filter((site) => site.id.length > 0 && site.name.length > 0);
}

/** Add a SharePoint site's default document library as a remote of its own, on the same OneDrive connection. */
export async function workspaceSharePointSiteAttach(params: {
  remoteId: string;
  siteId: string;
  projectId?: string;
}): Promise<WorkspaceRemote> {
  const connection = oneDriveConnection(workspaceRemoteGetForProject(params.remoteId, params.projectId));
  const accessToken = await graphAccessToken(connection);
  const siteUrl = `${GRAPH}/sites/${encodeURIComponent(params.siteId)}`;
  const site = await graphGet<{ displayName?: unknown; name?: unknown }>(accessToken, siteUrl);
  const drive = await graphGet<{ id?: unknown }>(accessToken, `${siteUrl}/drive`);
  if (typeof drive.id !== "string" || !drive.id) {
    throw new Error("sharepoint_drive_resolution_failed");
  }
  return workspaceConnectionRemoteConnect({
    provider: "onedrive",
    connectionId: connection.connectionId,
    projectId: connection.projectId,
    options: { drive_id: drive.id, drive_type: "documentLibrary" },
    label: text(site.displayName) || text(site.name) || "SharePoint site",
  });
}
