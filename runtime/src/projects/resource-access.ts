export type EffectiveProjectResourceConnection = {
  access: "use" | "manage";
  projectIds: readonly string[];
  global: boolean;
};

export type EffectiveProjectResourceAccess = {
  use: boolean;
  manage: boolean;
  scope: "owner" | "global" | "project" | "none";
};

/**
 * Shared policy for project resources such as Workspaces. A resource's
 * canonical owning agent always retains full use; otherwise an effective
 * project/global connection grants use and `manage` upgrades mutation rights.
 */
export function resolveProjectResourceAccess(input: {
  owner: boolean;
  connection?: EffectiveProjectResourceConnection | null;
}): EffectiveProjectResourceAccess {
  if (input.owner) {
    return { use: true, manage: true, scope: "owner" };
  }
  const connection = input.connection;
  if (!connection) {
    return { use: false, manage: false, scope: "none" };
  }
  return {
    use: true,
    manage: connection.access === "manage",
    scope: connection.global ? "global" : "project",
  };
}
