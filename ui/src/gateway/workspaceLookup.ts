import type { GatewayClient } from "./client";
import type { NamedWorkspace } from "./jobsApi";

export type WorkspaceLookup = {
  agentId?: string;
  description?: string;
  kind?: NamedWorkspace["kind"];
  name?: string;
};

export async function findWorkspace(
  gw: GatewayClient,
  lookup: WorkspaceLookup,
): Promise<NamedWorkspace | null> {
  const res = await gw.request("workspace.list", {
    ...lookup,
    includeGit: false,
    limit: 1,
  });
  if (!res.ok) {
    const payload = res.payload as { message?: string } | undefined;
    throw new Error(
      payload?.message ?? res.error?.message ?? "Failed to find workspace.",
    );
  }

  const workspaces = (res.payload as NamedWorkspace[] | undefined) ?? [];
  return workspaces[0] ?? null;
}
