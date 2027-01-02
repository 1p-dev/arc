/**
 * Live Flowdown facts and approval-request helpers for connected-account grants.
 *
 * Bridges Flowdown builds and Vault without importing Flowdown into Vault:
 * `install.ts` registers `lookupFlowConnectionFacts` at gateway boot, mirroring
 * `flow-webhook-facts.ts`.
 *
 * Access level (`View only` vs `Can view and change` vs `Use this connected
 * account`) is derived strictly from what the connected account itself was
 * authorized for — never from the flow's binding, because an agent that can
 * edit the flow can change what the flow requests from the account after
 * approval.
 */

import { resolveAgentLocalResourcePrincipal } from "../../agents/policy/local-resource-principal.js";
import { askOperator } from "../../channels/operator/registry.js";
import { isBrokeredConnectionBundle, parseBrokeredConnectionBundle } from "../../connections/brokered/bundle.js";
import { parseByoOAuthBundle } from "../../connections/byo-oauth/bundle.js";
import { parseCustomOAuthBundle } from "../../connections/custom-oauth/bundle.js";
import { CUSTOM_OAUTH_ADAPTER_ID } from "../../connections/custom-oauth/config.js";
import { GOOGLE_WORKSPACE_ADAPTER_ID } from "../../connections/google-workspace-config.js";
import { parseGoogleWorkspaceOAuthBundle } from "../../connections/google-workspace-oauth.js";
import { MICROSOFT_365_ADAPTER_ID, parseMicrosoft365OAuthBundle } from "../../connections/microsoft-365-oauth.js";
import { isConnectionOwnerAgent } from "../../connections/owner-agent.js";
import { flowProjectEntityId, listProjectsForEntity } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { vaultReviewPath } from "../../vault/approval-entries.js";
import {
  flowConnectionPrincipalId,
  type FlowConnectionAccessLevel,
  type FlowConnectionFacts,
  type FlowConnectionPrincipal,
} from "../../vault/flow-connection-grant.js";
import { getVaultService } from "../../vault/runtime.js";
import { VaultAccessDeniedError, type VaultService } from "../../vault/service.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import { getLatestSuccessfulFlowBuild } from "../builds/registry.js";
import { readFlowBuildVaultBindings, type FlowVaultBindingDefinition } from "./vault-binding-defs.js";

const DROPBOX_ADAPTER_ID = "dropbox";
const ONEDRIVE_ADAPTER_ID = "onedrive";

const GOOGLE_IDENTITY_SCOPES = new Set([
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
]);

const MICROSOFT_IDENTITY_SCOPES = new Set(["offline_access", "openid", "profile", "email"]);

function brokeredCapabilitiesAccessLevel(capabilities: readonly string[]): FlowConnectionAccessLevel {
  if (capabilities.length === 0) {
    return "unknown";
  }
  const canWrite = capabilities.some((capability) => !/\.readonly$/iu.test(capability.trim()));
  return canWrite ? "readwrite" : "readonly";
}

/**
 * Fail-closed Google Workspace scope classifier:
 * - Returns `"readonly"` ONLY when at least one non-identity scope is present
 *   AND every single non-identity scope is an explicit `https://www.googleapis.com/auth/*.readonly` scope.
 * - Returns `"readwrite"` if any non-identity scope is `https://mail.google.com/`
 *   or any `https://www.googleapis.com/auth/*` scope that is not `.readonly`
 *   (including `gmail.send`, `gmail.compose`, `gmail.modify`, `drive.file`,
 *   partial admin write scopes, etc.).
 * - Returns `"unknown"` for empty or unrecognized non-identity scopes (never `"readonly"`).
 */
export function googleScopesAccessLevel(scopes: readonly string[]): FlowConnectionAccessLevel {
  let sawReadOnly = false;
  let sawUnknown = false;
  for (const rawScope of scopes) {
    const scope = rawScope.trim();
    if (!scope) {
      continue;
    }
    const lower = scope.toLowerCase();
    if (GOOGLE_IDENTITY_SCOPES.has(lower)) {
      continue;
    }
    if (lower === "https://mail.google.com/" || lower === "https://mail.google.com") {
      return "readwrite";
    }
    if (lower.startsWith("https://www.googleapis.com/auth/")) {
      if (lower.endsWith(".readonly")) {
        sawReadOnly = true;
      } else {
        return "readwrite";
      }
      continue;
    }
    sawUnknown = true;
  }
  if (sawUnknown) {
    return "unknown";
  }
  return sawReadOnly ? "readonly" : "unknown";
}

/**
 * Fail-closed Microsoft Graph / Outlook scope classifier:
 * - Returns `"readonly"` ONLY when at least one non-identity scope is present
 *   AND every single non-identity scope matches an explicit read-only allowlist
 *   (`*.read`, `*.read.all`, `*.read.shared`, `*.readbasic.all`).
 * - Returns `"readwrite"` when any scope grants write, send, modify, delete,
 *   create, manage, update, or IMAP/POP/SMTP mailbox access.
 * - Returns `"unknown"` when any non-identity scope is unrecognized (never `"readonly"`).
 */
export function microsoftScopesAccessLevel(scopes: readonly string[]): FlowConnectionAccessLevel {
  let sawReadOnly = false;
  let sawUnknown = false;
  for (const rawScope of scopes) {
    const trimmed = rawScope.trim().toLowerCase();
    if (!trimmed || MICROSOFT_IDENTITY_SCOPES.has(trimmed)) {
      continue;
    }
    const normalized = trimmed.replace(
      /^https:\/\/(?:graph\.microsoft\.com|outlook\.office\.com|outlook\.office365\.com)\//u,
      "",
    );
    if (MICROSOFT_IDENTITY_SCOPES.has(normalized)) {
      continue;
    }
    if (
      /(?:readwrite|\.send(?:\.|$)|write|modify|delete|imap\.accessasuser|smtp\.send|pop\.accessasuser|\.create(?:\.|$)|\.manage(?:\.|$)|\.update(?:\.|$)|\.add(?:\.|$)|full_access)/u.test(
        normalized,
      )
    ) {
      return "readwrite";
    }
    if (/^(?:[a-z0-9_]+\.)+(?:read|readbasic)(?:\.all|\.shared)?$/u.test(normalized)) {
      sawReadOnly = true;
      continue;
    }
    sawUnknown = true;
  }
  if (sawUnknown) {
    return "unknown";
  }
  return sawReadOnly ? "readonly" : "unknown";
}

/**
 * Fail-closed Dropbox scope classifier:
 * - `"readwrite"` when any scope grants write/delete/modify access.
 * - `"readonly"` ONLY when at least one scope is present and every scope ends in `.read`.
 * - `"unknown"` otherwise.
 */
export function dropboxScopesAccessLevel(scopes: readonly string[]): FlowConnectionAccessLevel {
  let sawReadOnly = false;
  let sawUnknown = false;
  for (const rawScope of scopes) {
    const scope = rawScope.trim().toLowerCase();
    if (!scope) {
      continue;
    }
    if (/(?:\.write$|write|delete|modify)/u.test(scope)) {
      return "readwrite";
    }
    if (/^[a-z0-9_.]+\.read$/u.test(scope)) {
      sawReadOnly = true;
      continue;
    }
    sawUnknown = true;
  }
  if (sawUnknown) {
    return "unknown";
  }
  return sawReadOnly ? "readonly" : "unknown";
}

/**
 * Determine whether the connected account itself is read-only, can make
 * changes, or cannot tell. Reads only the connected account's own stored
 * provenance provider and bundle/scopes — never the flow's binding declaration.
 */
export async function resolveConnectedAccountAccessLevel(params: {
  itemId: string;
  /** Ignored for classification; kept optional for signature compatibility. */
  adapter?: string;
  projectId?: string;
  vault: VaultService;
}): Promise<FlowConnectionAccessLevel> {
  if (typeof params.vault.inspectConnectedAccountMaterial !== "function") {
    return "unknown";
  }
  let material: Buffer | undefined;
  try {
    const inspectContext: VaultAuthorizationContext = {
      principalType: "operator",
      principalId: "flowdown:access-level",
      projectId: params.projectId,
      consumer: "flowdown",
      purpose: "determine connected account access level for approval card",
      operator: true,
    };
    const inspected = await params.vault.inspectConnectedAccountMaterial(inspectContext, params.itemId);
    material = inspected.material;
    const adapter = inspected.provider.trim().toLowerCase();
    if (adapter === GOOGLE_WORKSPACE_ADAPTER_ID) {
      if (isBrokeredConnectionBundle(material)) {
        const bundle = parseBrokeredConnectionBundle(material, GOOGLE_WORKSPACE_ADAPTER_ID);
        return brokeredCapabilitiesAccessLevel(bundle.capabilities);
      }
      const bundle = parseGoogleWorkspaceOAuthBundle(material);
      return googleScopesAccessLevel(bundle.scopes);
    }
    if (adapter === MICROSOFT_365_ADAPTER_ID) {
      if (isBrokeredConnectionBundle(material)) {
        const bundle = parseBrokeredConnectionBundle(material, MICROSOFT_365_ADAPTER_ID);
        return brokeredCapabilitiesAccessLevel(bundle.capabilities);
      }
      const bundle = parseMicrosoft365OAuthBundle(material);
      return microsoftScopesAccessLevel(bundle.scopes);
    }
    if (adapter === DROPBOX_ADAPTER_ID) {
      if (isBrokeredConnectionBundle(material)) {
        const bundle = parseBrokeredConnectionBundle(material, DROPBOX_ADAPTER_ID);
        return brokeredCapabilitiesAccessLevel(bundle.capabilities);
      }
      const bundle = parseByoOAuthBundle(material, DROPBOX_ADAPTER_ID);
      return dropboxScopesAccessLevel(bundle.scopes);
    }
    if (adapter === ONEDRIVE_ADAPTER_ID) {
      if (isBrokeredConnectionBundle(material)) {
        const bundle = parseBrokeredConnectionBundle(material, ONEDRIVE_ADAPTER_ID);
        return brokeredCapabilitiesAccessLevel(bundle.capabilities);
      }
      const bundle = parseByoOAuthBundle(material, ONEDRIVE_ADAPTER_ID);
      return microsoftScopesAccessLevel(bundle.scopes);
    }
    if (adapter === CUSTOM_OAUTH_ADAPTER_ID) {
      const bundle = parseCustomOAuthBundle(material);
      if (bundle.access === "readonly" || bundle.access === "readwrite") {
        return bundle.access;
      }
      return "unknown";
    }
    // Any other account, Box among them, does not say what it was connected for.
    return "unknown";
  } catch {
    return "unknown";
  } finally {
    material?.fill(0);
  }
}

/**
 * Resolve the project(s) a flow build is allowed to access connected accounts in.
 * When `executionProjectId` is sealed on the build, that single execution project
 * is the sole authority — project links are visibility-only and never widen
 * execution scope. Only legacy builds without `executionProjectId` fall back to
 * project links or the default project.
 */
export function resolveFlowAllowedProjectIds(params: {
  workspaceId: string;
  flowName: string;
  executionProjectId?: string | null;
}): string[] {
  const executionProjectId = params.executionProjectId?.trim();
  if (executionProjectId) {
    return [executionProjectId];
  }
  const projects = new Set<string>();
  try {
    for (const membership of listProjectsForEntity("flow", flowProjectEntityId(params.workspaceId, params.flowName))) {
      const id = membership.id?.trim();
      if (id) {
        projects.add(id);
      }
    }
  } catch {
    // Ignore when the project store is unavailable in isolated unit tests.
  }
  if (projects.size === 0) {
    projects.add(DEFAULT_PROJECT_ID);
  }
  return [...projects];
}

/**
 * Look up live connected-account facts for a flow principal (`flow:<ws>:<flow>`).
 * Returns null when the flow has no live accepted build (including after deletion).
 */
export async function lookupFlowConnectionFacts(
  principal: FlowConnectionPrincipal,
  deps: { getVaultService?: () => Promise<VaultService> } = {},
): Promise<FlowConnectionFacts | null> {
  const build = getLatestSuccessfulFlowBuild({
    workspaceId: principal.workspaceId,
    flowName: principal.flowName,
  });
  if (!build) {
    return null;
  }
  let bindings: FlowVaultBindingDefinition[];
  try {
    bindings = readFlowBuildVaultBindings(build.artifact);
  } catch {
    return null;
  }
  const projectIds = resolveFlowAllowedProjectIds({
    workspaceId: build.workspaceId,
    flowName: build.flowName,
    executionProjectId: build.executionProjectId,
  });
  const connectionAdaptersByItemId = new Map<string, Set<string>>();
  for (const binding of bindings) {
    if (binding.connectionRef) {
      const itemId = binding.connectionRef.id;
      const adapter = binding.connectionRef.adapter.trim().toLowerCase();
      let adapters = connectionAdaptersByItemId.get(itemId);
      if (!adapters) {
        adapters = new Set<string>();
        connectionAdaptersByItemId.set(itemId, adapters);
      }
      adapters.add(adapter);
    }
  }
  const connectionItemIds = [...connectionAdaptersByItemId.keys()];
  const adaptersRecord: Record<string, string[]> = {};
  for (const [itemId, adapters] of connectionAdaptersByItemId) {
    adaptersRecord[itemId] = [...adapters];
  }
  const accountAccessByItemId: Record<string, FlowConnectionAccessLevel> = {};
  if (connectionItemIds.length > 0) {
    try {
      const vault = await (deps.getVaultService ?? getVaultService)();
      for (const itemId of connectionItemIds) {
        accountAccessByItemId[itemId] = await resolveConnectedAccountAccessLevel({
          itemId,
          projectId: build.executionProjectId ?? projectIds[0],
          vault,
        });
      }
    } catch {
      // Fall back to "unknown" when Vault cannot be inspected.
    }
  }
  return {
    projectIds,
    connectionItemIds,
    connectionAdaptersByItemId: adaptersRecord,
    accountAccessByItemId,
  };
}

export type FlowConnectionApprovalRequestOutcome = {
  itemId: string;
  adapter: string;
  requestId: string;
  deduplicated: boolean;
};

export type RequestFlowConnectionApprovalsResult = {
  pending: FlowConnectionApprovalRequestOutcome[];
  alreadyGranted: string[];
  errors: Array<{ itemId: string; message: string }>;
};

function uniqueConnectionBindings(definitions: readonly FlowVaultBindingDefinition[]): Array<{
  itemId: string;
  adapter: string;
  names: string[];
}> {
  const byId = new Map<string, { itemId: string; adapter: string; names: string[] }>();
  for (const definition of definitions) {
    const ref = definition.connectionRef;
    if (!ref) {
      continue;
    }
    const existing = byId.get(ref.id);
    if (existing) {
      existing.names.push(definition.name);
      continue;
    }
    byId.set(ref.id, { itemId: ref.id, adapter: ref.adapter, names: [definition.name] });
  }
  return [...byId.values()];
}

/**
 * Find declared connected accounts on a flow build that the flow principal
 * (`flow:<workspaceId>:<flowName>`) does not yet have Vault `use` access to.
 */
export async function findUngrantedFlowConnections(params: {
  workspaceId: string;
  flowName: string;
  projectId: string;
  definitions: readonly FlowVaultBindingDefinition[];
  getVaultService?: () => Promise<VaultService>;
}): Promise<Array<{ itemId: string; adapter: string; names: string[] }>> {
  const connections = uniqueConnectionBindings(params.definitions);
  if (connections.length === 0) {
    return [];
  }
  const vault = await (params.getVaultService ?? getVaultService)();
  const principalId = flowConnectionPrincipalId(params.workspaceId, params.flowName);
  const flowContext: VaultAuthorizationContext = {
    principalType: "agent",
    principalId,
    agentId: principalId,
    projectId: params.projectId,
    sessionKey: `flow-check:${params.workspaceId}:${params.flowName}`,
    consumer: "connections",
    purpose: "check flow connected-account approval",
    mainAgent: false,
    sandboxed: false,
    passthrough: false,
  };
  const missing: Array<{ itemId: string; adapter: string; names: string[] }> = [];
  for (const connection of connections) {
    let allowed = false;
    try {
      const access = await vault.checkItemAccess(flowContext, { itemId: connection.itemId, mode: "use" });
      allowed = access.allowed;
    } catch (error) {
      if (!(error instanceof VaultAccessDeniedError)) {
        throw error;
      }
    }
    if (!allowed) {
      missing.push(connection);
    }
  }
  return missing;
}

async function resolveConnectionItemTitle(
  vault: VaultService,
  itemId: string,
  fallbackAdapter: string,
): Promise<string> {
  try {
    const item = await vault.getManagedItem(
      {
        principalType: "operator",
        principalId: "flowdown:approval-notice",
        consumer: "flowdown",
        purpose: "resolve connected account title for approval notification",
        operator: true,
      },
      itemId,
    );
    const title = item.metadata.title?.trim();
    if (title) {
      return title;
    }
  } catch {
    // Fall back to a plain label when the item title cannot be read.
  }
  return fallbackAdapter.trim() ? `${fallbackAdapter} account` : "connected account";
}

/**
 * Raise deduplicated Vault approval requests (and Inbox notifications) for any
 * connected account declared by a flow that has not yet been approved by a
 * person. Used at flow build, trigger switch-on, and run-time refusal fallback.
 */
export async function requestFlowConnectionApprovals(params: {
  workspaceId: string;
  flowName: string;
  projectId: string;
  definitions: readonly FlowVaultBindingDefinition[];
  requesterAgentId?: string;
  sessionKey?: string;
  sandboxed?: boolean;
  passthrough?: boolean;
  reason?: string;
  getVaultService?: () => Promise<VaultService>;
  notifyOperator?: typeof askOperator;
}): Promise<RequestFlowConnectionApprovalsResult> {
  const connections = uniqueConnectionBindings(params.definitions);
  const result: RequestFlowConnectionApprovalsResult = {
    pending: [],
    alreadyGranted: [],
    errors: [],
  };
  if (connections.length === 0) {
    return result;
  }

  const principalId = flowConnectionPrincipalId(params.workspaceId, params.flowName);
  // Attribute the request to the calling agent when known; otherwise attribute
  // it to the flow principal itself.
  const requesterAgentId = params.requesterAgentId?.trim() || principalId;
  const sessionKey = params.sessionKey?.trim() || undefined;
  const passthrough = params.passthrough === true || requesterAgentId === "passthrough";
  const sandboxed =
    params.sandboxed === true ||
    (requesterAgentId !== principalId &&
      resolveAgentLocalResourcePrincipal(requesterAgentId, { sessionKey }) !== "local");
  if (sandboxed || passthrough) {
    return {
      pending: [],
      alreadyGranted: [],
      errors: connections.map((connection) => ({
        itemId: connection.itemId,
        message: "Vault access requests are not allowed from sandboxed or passthrough contexts",
      })),
    };
  }

  let vault: VaultService;
  try {
    vault = await (params.getVaultService ?? getVaultService)();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      pending: [],
      alreadyGranted: [],
      errors: connections.map((connection) => ({ itemId: connection.itemId, message })),
    };
  }

  const requesterContext: VaultAuthorizationContext = {
    principalType: "agent",
    principalId: requesterAgentId,
    agentId: requesterAgentId,
    projectId: params.projectId,
    ...(sessionKey ? { sessionKey } : {}),
    consumer: "flowdown",
    purpose: "request operator approval for a flow to use a connected account",
    mainAgent: isConnectionOwnerAgent(requesterAgentId),
    sandboxed,
    passthrough,
  };
  const notify = params.notifyOperator ?? askOperator;

  for (const connection of connections) {
    try {
      const requested = await vault.requestAccess(requesterContext, {
        itemId: connection.itemId,
        target: {
          principalType: "agent",
          principalId,
          projectId: params.projectId,
        },
        effect: "allow",
        actions: ["discover", "use"],
        reason: params.reason?.trim() || `Let the flow ${params.flowName} use this connected account`,
      });
      if (requested.status === "already-granted") {
        result.alreadyGranted.push(connection.itemId);
        continue;
      }
      const accountTitle = await resolveConnectionItemTitle(vault, connection.itemId, connection.adapter);
      const ref = { source: "vault" as const, provider: "player-one" as const, id: connection.itemId };
      const asked = await notify({
        question: `Approve the flow ${params.flowName} to use ${accountTitle}? Review in Vault: ${vaultReviewPath(requested.request.id)}`,
        context: JSON.stringify({ request: requested.request, ref }),
        source: {
          kind: "agent",
          agentId: requesterAgentId,
          ...(params.sessionKey?.trim() ? { sessionKey: params.sessionKey.trim() } : {}),
        },
        urgency: "normal",
        expectReply: false,
        action: {
          kind: "open_path",
          path: vaultReviewPath(requested.request.id),
          label: "Review in Vault",
        },
        dedupeKey: `vault-access:${requested.request.id}`,
      });
      result.pending.push({
        itemId: connection.itemId,
        adapter: connection.adapter,
        requestId: requested.request.id,
        deduplicated: asked.deduplicated,
      });
    } catch (error) {
      result.errors.push({
        itemId: connection.itemId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return result;
}

/**
 * Gate for switching a flow trigger to `active`: if the flow's latest accepted
 * build declares connected accounts that have not yet been approved for this
 * flow principal, raise the approval card(s) to Inbox/chat and refuse
 * activation with a clear reason. Fails closed if Vault cannot be checked.
 */
export async function assertFlowTriggerConnectionsApproved(params: {
  workspaceId: string;
  flowName: string;
  state: string;
  requesterAgentId?: string;
  sessionKey?: string;
  sandboxed?: boolean;
  passthrough?: boolean;
  getVaultService?: () => Promise<VaultService>;
  notifyOperator?: typeof askOperator;
}): Promise<void> {
  if (params.state !== "active") {
    return;
  }
  const build = getLatestSuccessfulFlowBuild({
    workspaceId: params.workspaceId,
    flowName: params.flowName,
  });
  if (!build) {
    return;
  }
  let definitions: FlowVaultBindingDefinition[];
  try {
    definitions = readFlowBuildVaultBindings(build.artifact);
  } catch (error) {
    throw new Error(
      `flow_connection_approval_unavailable: could not inspect connected-account bindings for flow '${build.flowName}': ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const connectionDefs = definitions.filter((definition) => Boolean(definition.connectionRef));
  if (connectionDefs.length === 0) {
    return;
  }
  const projectId =
    build.executionProjectId?.trim() ||
    resolveFlowAllowedProjectIds({
      workspaceId: build.workspaceId,
      flowName: build.flowName,
      executionProjectId: build.executionProjectId,
    })[0] ||
    DEFAULT_PROJECT_ID;
  let missing: Array<{ itemId: string; adapter: string; names: string[] }>;
  try {
    missing = await findUngrantedFlowConnections({
      workspaceId: build.workspaceId,
      flowName: build.flowName,
      projectId,
      definitions: connectionDefs,
      getVaultService: params.getVaultService,
    });
  } catch (error) {
    throw new Error(
      `flow_connection_approval_unavailable: Vault could not verify connected-account approval for flow '${build.flowName}': ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (missing.length === 0) {
    return;
  }
  const missingIds = new Set(missing.map((entry) => entry.itemId));
  const missingDefs = connectionDefs.filter(
    (definition) => definition.connectionRef && missingIds.has(definition.connectionRef.id),
  );
  const requested = await requestFlowConnectionApprovals({
    workspaceId: build.workspaceId,
    flowName: build.flowName,
    projectId,
    definitions: missingDefs,
    requesterAgentId: params.requesterAgentId,
    sessionKey: params.sessionKey,
    sandboxed: params.sandboxed,
    passthrough: params.passthrough,
    reason: `Switch on the flow ${build.flowName} using its connected account`,
    getVaultService: params.getVaultService,
    notifyOperator: params.notifyOperator,
  });
  const cardDetail =
    requested.pending.length > 0
      ? "an approval card has been sent to Inbox."
      : "review this flow in Vault once Vault is unlocked.";
  throw new Error(
    `flow_connection_approval_required: flow '${build.flowName}' needs operator approval to use its connected account before switching on; ${cardDetail}`,
  );
}
