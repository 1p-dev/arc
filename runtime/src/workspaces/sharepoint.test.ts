import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import {
  configureWorkspaceConnectionRuntime,
  resetWorkspaceConnectionRuntimeForTests,
} from "./connection-runtime-store.js";
import { workspaceSharePointSiteAttach, workspaceSharePointSitesList } from "./sharepoint.js";
import { CloudProviderRequestError, parseSyncError, workspaceRemotesList } from "./sync.js";

// SharePoint rides a OneDrive connection: the same Microsoft account and app,
// a different drive. These pin the Graph calls through the connection's
// short-lived access token, the logical remote an attach records, the project
// scoping, and the sentences a person reads when Microsoft refuses.

const GRAPH = "https://graph.microsoft.com/v1.0";

function stubGraph(graph: (url: string) => Response | undefined): string[] {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${url} ${new Headers(init?.headers).get("authorization") ?? ""}`);
    const response = graph(url);
    if (!response) {
      throw new Error(`unexpected fetch: ${url}`);
    }
    return response;
  });
  return calls;
}

const SITE_GRAPH = (url: string) => {
  if (url.startsWith(`${GRAPH}/sites?search=`)) {
    return Response.json({
      value: [
        { id: "contoso.sharepoint.com,1,2", displayName: "Finance", webUrl: "https://contoso.sharepoint.com/sites/f" },
        { id: "", displayName: "No id" },
      ],
    });
  }
  if (url.endsWith("/drive")) {
    return Response.json({ id: "b!finance-drive" });
  }
  if (url.startsWith(`${GRAPH}/sites/`)) {
    return Response.json({ displayName: "Finance" });
  }
  return undefined;
};

describe("SharePoint on a OneDrive connection", () => {
  let root = "";
  const accessToken = vi.fn(async () => ({ accessToken: "graph-access", expiresAt: Date.now() + 3_600_000 })); // secret-scan-ok: fixture

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "player-one-sharepoint-"));
    setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
    const now = new Date().toISOString();
    const insert = getOrchestrationDb().prepare(
      `INSERT INTO workspace_remotes (id, jobId, remoteName, provider, label, connectionRefId, connectionProjectId, connectionOptions, createdAt)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      "onedrive-1",
      "onedrive-global-1",
      "onedrive",
      "OneDrive",
      "vault-onedrive",
      "project-a",
      JSON.stringify({ drive_id: "b!own-drive", drive_type: "business" }),
      now,
    );
    insert.run("dropbox-1", "dropbox-global-1", "dropbox", "Dropbox", "vault-dropbox", "project-a", null, now);
    accessToken.mockClear();
    configureWorkspaceConnectionRuntime({
      googleWorkspaceDriveCredentials: vi.fn(),
      cloudDriveAccessToken: accessToken, // secret-scan-ok: fixture
    } as never);
  });

  afterEach(async () => {
    resetWorkspaceConnectionRuntimeForTests();
    vi.unstubAllGlobals();
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
  });

  it("lists sites with the connection's access token, dropping entries without an id", async () => {
    const calls = stubGraph(SITE_GRAPH);
    await expect(
      workspaceSharePointSitesList({ remoteId: "onedrive-1", query: "fin", projectId: "project-a" }),
    ).resolves.toEqual([
      { id: "contoso.sharepoint.com,1,2", name: "Finance", webUrl: "https://contoso.sharepoint.com/sites/f" },
    ]);
    expect(calls).toEqual([`${GRAPH}/sites?search=fin Bearer graph-access`]);
    expect(accessToken).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "onedrive",
        connectionId: "vault-onedrive",
        caller: expect.objectContaining({ agentId: "main", projectId: "project-a" }),
      }),
    );
  });

  it("records the site's library as a logical remote on the same connection, and again returns the same one", async () => {
    stubGraph(SITE_GRAPH);
    const attached = await workspaceSharePointSiteAttach({
      remoteId: "onedrive-1",
      siteId: "contoso.sharepoint.com,1,2",
      projectId: "project-a",
    });
    expect(attached).toMatchObject({
      provider: "onedrive",
      label: "Finance",
      connectionRefId: "vault-onedrive",
      connectionProjectId: "project-a",
      connectionOptions: { drive_id: "b!finance-drive", drive_type: "documentLibrary" },
    });
    const again = await workspaceSharePointSiteAttach({
      remoteId: "onedrive-1",
      siteId: "contoso.sharepoint.com,1,2",
      projectId: "project-a",
    });
    expect(again.id).toBe(attached.id);
    const remotes = await workspaceRemotesList({ projectId: "project-a" });
    expect(remotes.filter((remote) => remote.provider === "onedrive")).toHaveLength(2);
    const row = getOrchestrationDb().prepare("SELECT * FROM workspace_remotes WHERE id = ?").get(attached.id) as Record<
      string,
      unknown
    >;
    expect(JSON.stringify(row)).not.toContain("graph-access");
  });

  it("refuses another project's connection exactly as a missing one, and a non-OneDrive remote", async () => {
    stubGraph(SITE_GRAPH);
    await expect(workspaceSharePointSitesList({ remoteId: "onedrive-1", projectId: "project-b" })).rejects.toThrow(
      "remote_not_found",
    );
    await expect(workspaceSharePointSitesList({ remoteId: "onedrive-1" })).rejects.toThrow("remote_not_found");
    await expect(workspaceSharePointSitesList({ remoteId: "dropbox-1", projectId: "project-a" })).rejects.toThrow(
      /only be added through a OneDrive connection/u,
    );
    expect(accessToken).not.toHaveBeenCalled();
  });

  it("carries Microsoft's reason when Graph refuses, and says when a site has no library", async () => {
    stubGraph((url) =>
      url.startsWith(`${GRAPH}/sites?search=`)
        ? Response.json({ error: { message: "Access denied." } }, { status: 403 })
        : url.endsWith("/drive")
          ? Response.json({})
          : Response.json({ displayName: "Finance" }),
    );
    const refused = await workspaceSharePointSitesList({ remoteId: "onedrive-1", projectId: "project-a" }).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(CloudProviderRequestError);
    expect(parseSyncError(refused)).toBe("Microsoft refused the request (HTTP 403): Access denied.");
    const noLibrary = await workspaceSharePointSiteAttach({
      remoteId: "onedrive-1",
      siteId: "site-1",
      projectId: "project-a",
    }).catch((error: unknown) => error);
    expect(parseSyncError(noLibrary)).toBe("That SharePoint site has no document library this account can open.");
  });
});
