import type { Workspace } from "../types.js";

export type WorkspaceListParams = {
  agentId?: string;
  description?: string;
  kind?: Workspace["kind"];
  name?: string;
  includeGit?: boolean;
  limit?: number;
};

export function selectWorkspacesForList(
  workspaces: Workspace[],
  rawParams: unknown,
): { workspaces: Workspace[]; includeGit: boolean } {
  const params =
    rawParams && typeof rawParams === "object"
      ? (rawParams as WorkspaceListParams)
      : {};
  const agentId =
    typeof params.agentId === "string" && params.agentId.trim()
      ? params.agentId.trim()
      : undefined;
  const description =
    typeof params.description === "string" ? params.description : undefined;
  const kind =
    params.kind === "agent" ||
    params.kind === "files" ||
    params.kind === "workspace"
      ? params.kind
      : undefined;
  const name = typeof params.name === "string" ? params.name : undefined;
  const limit =
    typeof params.limit === "number" && Number.isFinite(params.limit)
      ? Math.max(0, Math.min(1_000, Math.floor(params.limit)))
      : undefined;

  let selected = workspaces;
  if (agentId !== undefined) {
    selected = selected.filter((workspace) => workspace.agentId === agentId);
  }
  if (description !== undefined) {
    selected = selected.filter(
      (workspace) => workspace.description === description,
    );
  }
  if (kind !== undefined) {
    selected = selected.filter((workspace) => workspace.kind === kind);
  }
  if (name !== undefined) {
    selected = selected.filter((workspace) => workspace.name === name);
  }
  if (limit !== undefined) {
    selected = selected.slice(0, limit);
  }

  return {
    workspaces: selected,
    includeGit: params.includeGit !== false,
  };
}
