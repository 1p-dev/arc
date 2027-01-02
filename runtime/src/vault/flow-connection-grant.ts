/**
 * Whether a request for a flow's connected-account grant may stand: the check
 * VaultService runs when a request is raised and again when the operator
 * approves it, since the flow may have changed or been deleted in between.
 *
 * Pure: the facts about the flow come in through a lookup registered at
 * gateway boot, keeping Flowdown out of Vault's module graph (the same
 * boundary as `flow-webhook-grant.ts` and `approval-entries.ts`).
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { VaultAction } from "./types.js";

export const FLOW_CONNECTION_PRINCIPAL_PREFIX = "flow:";

/**
 * Connected-account provenance providers that may be bound to a Flowdown flow
 * via `connectionRef`. Keeps non-connection `oauth-bundle` items (such as LLM
 * provider sign-ins or hand-added Vault bundles) out of the flow-connection
 * approval and grant path.
 */
export const CONNECTED_ACCOUNT_ADAPTER_IDS: ReadonlySet<string> = new Set([
  "google-workspace",
  "microsoft-365",
  "custom-oauth",
  "dropbox",
  "onedrive",
  "box",
  "player-one-test-service",
]);

/** True when `adapter` names a known connected-account provenance provider. */
export function isKnownConnectedAccountAdapter(adapter: string | undefined): adapter is string {
  const normalized = adapter?.trim().toLowerCase();
  return Boolean(normalized && CONNECTED_ACCOUNT_ADAPTER_IDS.has(normalized));
}

export type FlowConnectionPrincipal = {
  workspaceId: string;
  flowName: string;
};

/** Format `flow:<workspaceId>:<flowName>`. */
export function flowConnectionPrincipalId(workspaceId: string, flowName: string): string {
  const ws = workspaceId.trim();
  const flow = flowName.trim();
  if (!ws || !flow) {
    throw new Error("workspaceId and flowName are required for a flow principal");
  }
  return `${FLOW_CONNECTION_PRINCIPAL_PREFIX}${ws}:${flow}`;
}

/**
 * Plain-word access summary for a connected account, derived strictly from
 * what the connected account itself was authorized for — never from the flow's
 * current binding, because an agent that can edit the flow can change what the
 * flow asks of the account after approval.
 */
export type FlowConnectionAccessLevel = "readonly" | "readwrite" | "unknown";

/** What Vault needs to know about one flow, read from its live build. */
export type FlowConnectionFacts = {
  /** Allowed project ID(s) for this flow build. */
  projectIds: readonly string[];
  /** Connected-account Vault item IDs bound as `connectionRef` on the flow's live build. */
  connectionItemIds: readonly string[];
  /**
   * Every distinct normalized `connectionRef.adapter` declared on the flow's
   * live build for each bound Vault item ID. Every binding referencing an item
   * must match the Vault item's own `provenance.provider`.
   */
  connectionAdaptersByItemId?: Readonly<Record<string, readonly string[]>>;
  /**
   * Access level of each connected account by item ID, read from the connected
   * account itself (never from the flow's binding).
   */
  accountAccessByItemId?: Readonly<Record<string, FlowConnectionAccessLevel>>;
};

export type FlowConnectionLookup = (principal: FlowConnectionPrincipal) => Promise<FlowConnectionFacts | null>;

export type FlowConnectionGrantRefusal =
  | "flow_connection_use_only"
  | "flow_connection_not_found"
  | "flow_connection_project_mismatch"
  | "flow_connection_item_mismatch"
  | "flow_connection_item_not_connected";

export type FlowConnectionGrantCheck =
  | { ok: true; accountAccess: FlowConnectionAccessLevel }
  | { ok: false; reason: FlowConnectionGrantRefusal; detail: string };

const ALLOWED_FLOW_CONNECTION_ACTIONS = new Set<VaultAction>(["discover", "use"]);

/** Parse `flow:<workspaceId>:<flowName>` into its workspace and flow name, or null. */
export function parseFlowConnectionPrincipalId(value: string | undefined): FlowConnectionPrincipal | null {
  if (!value?.startsWith(FLOW_CONNECTION_PRINCIPAL_PREFIX)) {
    return null;
  }
  const rest = value.slice(FLOW_CONNECTION_PRINCIPAL_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) {
    return null;
  }
  const workspaceId = rest.slice(0, sep);
  const flowName = rest.slice(sep + 1);
  if (!workspaceId || workspaceId.trim() !== workspaceId || !flowName || flowName.trim() !== flowName) {
    return null;
  }
  return { workspaceId, flowName };
}

/** True when the principal ID identifies a Flowdown flow runtime principal. */
export function isFlowConnectionPrincipalId(value: string | undefined): boolean {
  return parseFlowConnectionPrincipalId(value) !== null;
}

/**
 * A flow principal may be granted `discover` and `use` (never `read`, `manage`,
 * `share`, or `delete`) on an active connected account that the flow's live
 * build declares in one of its allowed projects.
 */
export function checkFlowConnectionGrant(input: {
  facts: FlowConnectionFacts | null;
  itemId: string;
  itemIsConnectedAccount: boolean;
  itemProvider?: string;
  projectId: string | undefined;
  effect: "allow" | "deny";
  actions: readonly VaultAction[];
}): FlowConnectionGrantCheck {
  if (
    input.effect !== "allow" ||
    input.actions.length === 0 ||
    !input.actions.includes("use") ||
    input.actions.some((action) => !ALLOWED_FLOW_CONNECTION_ACTIONS.has(action))
  ) {
    return refuse(
      "flow_connection_use_only",
      "a flow is granted discover and use on a connected account only, never read, manage, share, or delete",
    );
  }
  const normalizedItemProvider = input.itemProvider?.trim().toLowerCase();
  if (!input.itemIsConnectedAccount || !isKnownConnectedAccountAdapter(normalizedItemProvider)) {
    return refuse("flow_connection_item_not_connected", "the requested Vault item is not an active connected account");
  }
  const { facts } = input;
  if (!facts) {
    return refuse("flow_connection_not_found", "no accepted flow build of that name exists in that workspace");
  }
  if (!input.projectId || !facts.projectIds.includes(input.projectId)) {
    return refuse(
      "flow_connection_project_mismatch",
      facts.projectIds.length > 0
        ? `the flow runs in project ${facts.projectIds.join(", ")}`
        : "the flow has no allowed project",
    );
  }
  if (!facts.connectionItemIds.includes(input.itemId)) {
    return refuse("flow_connection_item_mismatch", "the flow's accepted build does not declare this connected account");
  }
  const declaredAdapters = facts.connectionAdaptersByItemId?.[input.itemId];
  if (
    !declaredAdapters ||
    declaredAdapters.length === 0 ||
    declaredAdapters.some((adapter) => adapter.trim().toLowerCase() !== normalizedItemProvider)
  ) {
    return refuse(
      "flow_connection_item_mismatch",
      "the flow's accepted build does not match this connected account's provider",
    );
  }
  const accountAccess = facts.accountAccessByItemId?.[input.itemId] ?? "unknown";
  return { ok: true, accountAccess };
}

function refuse(reason: FlowConnectionGrantRefusal, detail: string): FlowConnectionGrantCheck {
  return { ok: false, reason, detail };
}

const registry = resolveGlobalSingleton<{ current?: FlowConnectionLookup }>(
  Symbol.for("player-one.vault.flowConnectionLookup"),
  () => ({}),
);

/** Install the gateway's flow-connection lookup. Returns an unregister function. */
export function registerVaultFlowConnectionLookup(next: FlowConnectionLookup): () => void {
  registry.current = next;
  return () => {
    if (registry.current === next) {
      registry.current = undefined;
    }
  };
}

/** The registered flow-connection lookup, or undefined where no gateway registered one. */
export function registeredFlowConnectionLookup(): FlowConnectionLookup | undefined {
  return registry.current;
}
