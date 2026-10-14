import type { GatewayTestClient } from "player-one-test";

export const SHARED_SMOKE_WORKSPACE_NAME = "player-one-smoke-tests";

type WorkspaceSummary = {
  id?: string;
  workspaceId?: string;
  name?: string;
  slug?: string;
};

export async function getOrCreateSharedSmokeWorkspace(
  client: GatewayTestClient,
  options: {
    name?: string;
    description?: string;
  } = {},
): Promise<{ workspaceId: string; name: string }> {
  const name = options.name ?? SHARED_SMOKE_WORKSPACE_NAME;
  const description =
    options.description ?? "Reusable workspace for Player One smoke and live tests";

  const existing = (await listWorkspaces(client)).find(
    (workspace) => workspace.name === name || workspace.slug === name,
  );
  const existingId = existing?.id ?? existing?.workspaceId;
  if (existingId) {
    return { workspaceId: existingId, name: existing?.name ?? name };
  }

  const created = await client.invokeTool<{
    workspaceId?: string;
    name?: string;
  }>("workspace_create", {
    name,
    description,
  });

  if (!created.workspaceId) {
    throw new Error(`workspace_create did not return a workspaceId for ${name}`);
  }

  return { workspaceId: created.workspaceId, name: created.name ?? name };
}

async function listWorkspaces(client: GatewayTestClient): Promise<WorkspaceSummary[]> {
  try {
    const viaTool = await client.invokeTool<WorkspaceSummary[]>("workspace_list");
    if (Array.isArray(viaTool)) return viaTool;
  } catch {
    // Older runtime builds may expose only the RPC shape.
  }

  const viaRpc = await client.request<WorkspaceSummary[]>("workspace.list", {});
  return Array.isArray(viaRpc) ? viaRpc : [];
}
