import { capabilityRequestQuestion, vaultReviewPath } from "../agents/tools/oc-vault-tool.prompts.js";
import { askOperator } from "../channels/operator/registry.js";
import { logWarn } from "../logger.js";
import { getProject } from "../projects/store.js";
import { createVaultAgentContext } from "./access.js";
import {
  areAgentExecVaultBridgesFrozen,
  freezeAgentExecVaultBridges,
  registerAgentExecProcessInspectionHandler,
  registerAgentExecVaultConnectionHandler,
  registerAgentExecVaultImportHandler,
  registerAgentExecVaultReleaseHandler,
  registerAgentExecVaultReferenceSecretsHandler,
  registerAgentExecVaultReferenceUseHandler,
  registerAgentExecVaultUseHandler,
  type AgentExecVaultConnection,
  type AgentExecVaultConnectionInput,
  type AgentExecVaultImport,
  type AgentExecVaultImportInput,
  type AgentExecVaultReleaseInput,
  type AgentExecVaultUse,
  type AgentExecVaultReferenceSecrets,
  type AgentExecVaultReferenceSecretsInput,
  type AgentExecVaultReferenceUseInput,
  type AgentExecVaultUseInput,
  type AgentExecCapabilityCheck,
  type AgentExecCapabilityCheckInput,
} from "./agent-exec-use.js";
import { getVaultBrokerControl } from "./broker-control.js";
import { vaultAgentImportStore, type VaultAgentImportStore } from "./capture.js";
import { assertNoReservedImportTags } from "./provenance.js";
import { getVaultService } from "./runtime.js";
import { VaultAccessDeniedError } from "./service.js";
import { PROCESS_INSPECTION_CAPABILITY, VAULT_CAPABILITY_LABELS } from "./types.js";
import type { VaultCapabilityRequest, VaultUseBinding } from "./types.js";
import { assertValidUserPromptCredentialName } from "./user-prompt-credentials.js";

type VaultExecUseDependencies = {
  getService?: typeof getVaultService;
  broker?: Pick<ReturnType<typeof getVaultBrokerControl>, "register" | "revoke">;
  importStore?: Pick<VaultAgentImportStore, "begin">;
  gatewayPort?: number;
  /** Test seam for the operator's notifications. */
  notifyOperator?: (input: Parameters<typeof askOperator>[0]) => Promise<unknown>;
};

const COMMAND_CONSUMER = "exec";
const COMMAND_PURPOSE = "run agent-authored commands with vault references";
const NODE_COMMAND_PURPOSE = "substitute vault references into a command on a paired computer";
const GOOGLE_WORKSPACE_CONSUMER = "google-workspace";
const GOOGLE_WORKSPACE_PURPOSE = "prepare isolated Google Workspace CLI state";
const MAX_COMMAND_REFS = 32;
const DEFAULT_GATEWAY_PORT = 18789;
// Local `player-one-vault` commands keep their session open until the command
// settles, so a step that waits or runs again later must not expire under the
// 5-minute/15-minute defaults. Bounded to the broker contract ceilings so a
// crashed gateway never leaves a session or binding open without an end.
export const COMMAND_EXEC_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const COMMAND_EXEC_ABSOLUTE_TIMEOUT_MS = 24 * 60 * 60 * 1000;

const SAFE_ALIAS = /^[A-Z][A-Z0-9_]{1,127}$/u;
const DENIED_ALIASES = new Set([
  "PATH",
  "HOME",
  "SHELL",
  "USER",
  "LOGNAME",
  "NODE_OPTIONS",
  "PYTHONPATH",
  "PYTHONHOME",
  "RUBYOPT",
  "PERL5OPT",
  "BASH_ENV",
  "ENV",
  "IFS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
]);

function safeAliases(values: readonly string[]): string[] {
  return [...new Set(values)]
    .map((value) => value.trim().toUpperCase())
    .filter(
      (value) =>
        SAFE_ALIAS.test(value) &&
        !DENIED_ALIASES.has(value) &&
        !value.startsWith("LD_") &&
        !value.startsWith("DYLD_") &&
        !value.startsWith("PLAYER_ONE_VAULT_"),
    );
}

function resolveGatewayPort(override?: number): number {
  const configured = process.env.PLAYER_ONE_GATEWAY_PORT?.trim() ?? "";
  const value = override ?? (/^\d{1,5}$/u.test(configured) ? Number(configured) : Number.NaN);
  return Number.isSafeInteger(value) && value > 0 && value <= 65_535 ? value : DEFAULT_GATEWAY_PORT;
}

export async function prepareVaultExecImport(
  input: AgentExecVaultImportInput,
  dependencies: VaultExecUseDependencies = {},
): Promise<AgentExecVaultImport> {
  assertValidUserPromptCredentialName(input.metadata.name);
  // Refused here, before the command runs, so its output is not produced only to be thrown away at the save.
  assertNoReservedImportTags(input.metadata.tags);
  const context = createVaultAgentContext(
    {
      agentId: input.agentId,
      sessionKey: input.sessionKey,
      workspaceDir: input.workspaceRoot,
    },
    {
      consumer: "vault-import",
      purpose: "store command-generated secret material",
      runtimeIdentity: input.runtimeIdentity,
    },
  );
  const opened = (dependencies.importStore ?? vaultAgentImportStore).begin({
    context,
    runtimeIdentity: input.runtimeIdentity,
    metadata: input.metadata,
  });
  return {
    environment: {
      PLAYER_ONE_VAULT_IMPORT_URL: `http://127.0.0.1:${resolveGatewayPort(dependencies.gatewayPort)}/__jobs__/vault/import`,
      PLAYER_ONE_VAULT_IMPORT_CAPABILITY: opened.capability,
    },
  };
}

export async function prepareVaultExecUse(
  input: AgentExecVaultUseInput,
  dependencies: VaultExecUseDependencies = {},
): Promise<AgentExecVaultUse> {
  const context = {
    agentId: input.agentId,
    sessionKey: input.sessionKey,
    workspaceDir: input.workspaceRoot,
  };
  const service = await (dependencies.getService ?? getVaultService)();
  const discovery = createVaultAgentContext(context, {
    consumer: "exec",
    purpose: "select an approved vault binding",
  });
  const binding = await service.getAvailableUseBinding(discovery, input.bindingId);
  if (binding.policy.protocol !== "http" || binding.policy.transport !== "proxy") {
    throw new Error("Normal exec requires an approved HTTP compatibility-proxy vault binding.");
  }

  const authorization = createVaultAgentContext(context, {
    consumer: binding.consumer,
    purpose: binding.purpose,
    runtimeIdentity: input.runtimeIdentity,
  });
  const opened = await service.openUseSession(authorization, { bindingId: binding.id });
  const openedPolicy = opened.binding.policy;
  if (openedPolicy.protocol !== "http" || openedPolicy.transport !== "proxy") {
    service.releaseUseSession(authorization, opened.session.id);
    throw new Error("Normal exec requires an approved HTTP compatibility-proxy vault binding.");
  }
  try {
    await (dependencies.broker ?? getVaultBrokerControl()).register(opened, authorization);
  } catch (error) {
    service.releaseUseSession(authorization, opened.session.id);
    throw error;
  }

  const marker = `player-one-vault:${opened.session.id}`;
  const environment: Record<string, string> = {
    PLAYER_ONE_VAULT_CAPABILITY: opened.capability,
    PLAYER_ONE_VAULT_SESSION_ID: opened.session.id,
    PLAYER_ONE_VAULT_BINDING_ID: opened.binding.id,
    PLAYER_ONE_VAULT_DATA_SOCKET: "/run/player-one-vault/data.sock",
  };
  for (const alias of safeAliases(openedPolicy.envAliases)) {
    environment[alias] = marker;
  }
  return {
    bindingId: opened.binding.id,
    sessionId: opened.session.id,
    itemId: opened.session.itemId,
    consumer: opened.binding.consumer,
    environment,
  };
}

export async function prepareVaultExecConnection(
  input: AgentExecVaultConnectionInput,
  dependencies: VaultExecUseDependencies = {},
): Promise<AgentExecVaultConnection> {
  const ref = input.connectionRef;
  if (ref.source !== "vault" || ref.provider !== "player-one" || !ref.id.trim()) {
    throw new Error("Google Workspace connection ref is invalid");
  }
  const context = {
    agentId: input.agentId,
    sessionKey: input.sessionKey,
    workspaceDir: input.workspaceRoot,
  };
  const service = await (dependencies.getService ?? getVaultService)();
  const authorization = createVaultAgentContext(context, {
    consumer: GOOGLE_WORKSPACE_CONSUMER,
    purpose: GOOGLE_WORKSPACE_PURPOSE,
  });
  const access = await service.checkItemAccess(authorization, { itemId: ref.id.trim(), mode: "use" }).catch((error) => {
    if (error instanceof VaultAccessDeniedError) {
      return undefined;
    }
    throw error;
  });
  if (!access?.allowed) {
    throw new Error(
      "Google Workspace connection use is not granted for this agent. Restore access to the same Vault item, then retry once.",
    );
  }
  const item = access.item;
  if (
    item.kind !== "oauth-bundle" ||
    !item.tags.includes("google-workspace") ||
    item.provenance?.provider !== GOOGLE_WORKSPACE_CONSUMER
  ) {
    throw new Error("The selected Vault item is not a connected Google Workspace OAuth bundle.");
  }
  return { itemId: item.id, consumer: GOOGLE_WORKSPACE_CONSUMER };
}

export type DeniedVaultCommandRef = {
  itemId: string;
  /** The Project the item itself lives in, when the item was visible enough to say. */
  projectId?: string;
};

export type VaultCommandDenialDeps = {
  resolveProjectName?: (projectId: string) => string | undefined;
};

function defaultProjectName(projectId: string): string | undefined {
  try {
    return getProject(projectId)?.name ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Explain a command-grant denial in terms the agent can act on.
 *
 * The common cause is not a missing grant but a mismatch: a run judged to be in
 * one Project asking for an item that lives in another, most often because the
 * flow was built from a different Project than the one the items were shared
 * to. Naming both sides is what lets the agent untangle that itself. Project
 * names and item ids only, never item contents.
 */
export function buildVaultCommandDenialMessage(params: {
  denied: readonly DeniedVaultCommandRef[];
  callerProjectId?: string;
  deps?: VaultCommandDenialDeps;
}): string {
  const name = params.deps?.resolveProjectName ?? defaultProjectName;
  const describe = (projectId: string | undefined): string =>
    projectId ? `"${name(projectId) ?? projectId}"` : "no Project";
  const ids = params.denied.map((entry) => entry.itemId).join(", ");
  const caller = `This run is judged to be in Project ${describe(params.callerProjectId)}.`;
  const homes = params.denied
    .filter((entry) => entry.projectId && entry.projectId !== params.callerProjectId)
    .map((entry) => `${entry.itemId} is in Project ${describe(entry.projectId)}`);
  const mismatch = homes.length > 0 ? ` ${homes.join("; ")}.` : "";
  return (
    `Vault command use is not granted for ${ids}. ${caller}${mismatch}` +
    " Request durable access with oc_vault action=access_request, or ask Main to search all" +
    " projects if the right item is not visible, then retry the same player-one-vault command." +
    " If access_request answers use_held, a block holds the key between jobs and a retry is refused the same way:" +
    " ask whoever lends it (Main, or the operator) to lend it to you for this job instead." +
    " Load vault-router for help."
  );
}

type VaultCommandUseContext = {
  agentId: string;
  sessionKey?: string;
  workspaceDir: string;
};

function normalizeCommandRefIds(itemIds: readonly string[]): string[] {
  const normalized = [...new Set(itemIds.map((value) => value.trim()).filter(Boolean))];
  if (normalized.length === 0 || normalized.length > MAX_COMMAND_REFS) {
    throw new Error("player-one-vault command references are invalid");
  }
  return normalized;
}

/**
 * The one grant gate for command references, whatever runs the command.
 *
 * Both the launcher path and the Sidekick path ask exactly this question --
 * is every referenced item granted to this caller for use, and mint the command
 * binding for the ones that are -- so it lives once. A denial names every
 * refused id together, because a partial answer sends the agent round the loop
 * one item at a time.
 */
async function resolveVaultCommandUseBindings(params: {
  itemIds: readonly string[];
  service: Awaited<ReturnType<typeof getVaultService>>;
  requestContext: ReturnType<typeof createVaultAgentContext>;
  timeouts?: { idleTimeoutMs?: number; absoluteTimeoutMs?: number };
}): Promise<VaultUseBinding[]> {
  const bindings: VaultUseBinding[] = [];
  const denied: DeniedVaultCommandRef[] = [];
  for (const itemId of params.itemIds) {
    const access = await params.service
      .checkItemAccess(params.requestContext, { itemId, mode: "use" })
      .catch((error) => {
        if (error instanceof VaultAccessDeniedError) {
          return undefined;
        }
        throw error;
      });
    if (!access?.allowed) {
      denied.push({ itemId, projectId: access?.item.projectId });
      continue;
    }
    const result = await params.service.requestUse(params.requestContext, {
      itemId,
      policy: { protocol: "command" },
      ...params.timeouts,
    });
    bindings.push(result.binding);
  }
  if (denied.length > 0) {
    throw new Error(buildVaultCommandDenialMessage({ denied, callerProjectId: params.requestContext.projectId }));
  }
  return bindings;
}

export async function prepareVaultExecReferenceUse(
  input: AgentExecVaultReferenceUseInput,
  dependencies: VaultExecUseDependencies = {},
): Promise<AgentExecVaultUse> {
  const itemIds = normalizeCommandRefIds(input.itemIds);
  const context: VaultCommandUseContext = {
    agentId: input.agentId,
    sessionKey: input.sessionKey,
    workspaceDir: input.workspaceRoot,
  };
  const service = await (dependencies.getService ?? getVaultService)();
  const requestContext = createVaultAgentContext(context, {
    consumer: COMMAND_CONSUMER,
    purpose: COMMAND_PURPOSE,
  });
  const bindings = await resolveVaultCommandUseBindings({
    itemIds,
    service,
    requestContext,
    timeouts: {
      idleTimeoutMs: COMMAND_EXEC_IDLE_TIMEOUT_MS,
      absoluteTimeoutMs: COMMAND_EXEC_ABSOLUTE_TIMEOUT_MS,
    },
  });

  const broker = dependencies.broker ?? getVaultBrokerControl();
  const openedUses: Array<{
    authorization: ReturnType<typeof createVaultAgentContext>;
    bindingId: string;
    sessionId: string;
    itemId: string;
    capability: string;
  }> = [];
  try {
    for (const binding of bindings) {
      const authorization = createVaultAgentContext(context, {
        consumer: COMMAND_CONSUMER,
        purpose: COMMAND_PURPOSE,
        runtimeIdentity: input.runtimeIdentity,
      });
      const opened = await service.openUseSession(authorization, { bindingId: binding.id });
      await broker.register(opened, authorization);
      openedUses.push({
        authorization,
        bindingId: opened.binding.id,
        sessionId: opened.session.id,
        itemId: opened.session.itemId,
        capability: opened.capability,
      });
    }
  } catch (error) {
    await Promise.allSettled(
      openedUses.map(async (opened) => {
        service.releaseUseSession(opened.authorization, opened.sessionId);
        await broker.revoke("session", opened.sessionId);
      }),
    );
    throw error;
  }
  const first = openedUses[0];
  if (!first) {
    throw new Error("player-one-vault command references could not be prepared");
  }
  const capabilities = Object.fromEntries(openedUses.map((opened) => [opened.itemId, opened.capability]));
  return {
    bindingId: first.bindingId,
    sessionId: first.sessionId,
    bindingIds: openedUses.map((opened) => opened.bindingId),
    sessionIds: openedUses.map((opened) => opened.sessionId),
    environment: {
      PLAYER_ONE_VAULT_REF_CAPABILITIES: JSON.stringify(capabilities),
    },
  };
}

export async function releaseVaultExecUse(
  input: AgentExecVaultReleaseInput,
  dependencies: VaultExecUseDependencies = {},
): Promise<void> {
  const sessionIds = [...new Set(input.sessionIds.map((value) => value.trim()).filter(Boolean))];
  if (sessionIds.length === 0) {
    return;
  }
  const authorization = createVaultAgentContext(
    {
      agentId: input.agentId,
      sessionKey: input.sessionKey,
      workspaceDir: input.workspaceRoot,
    },
    {
      consumer: "player-one-vault",
      purpose: "close completed command sessions",
      runtimeIdentity: input.runtimeIdentity,
    },
  );
  const service = await (dependencies.getService ?? getVaultService)();
  const broker = dependencies.broker ?? getVaultBrokerControl();
  await Promise.all(
    sessionIds.map(async (sessionId) => {
      try {
        service.releaseUseSession(authorization, sessionId);
      } finally {
        await broker.revoke("session", sessionId).catch(() => undefined);
      }
    }),
  );
}

/**
 * Resolve reference values for a command that will run on a paired computer.
 *
 * Same gate, same binding, same audit trail as the launcher path above; the
 * difference is only that the material comes back here instead of to a broker
 * socket, because a Sidekick computer substitutes the values itself. The
 * sessions are returned open: the caller releases them through
 * `releaseVaultExecUse` when the run settles, so a revoked grant still ends the
 * session and the audit shows the same open/release pair a local command shows.
 */
export async function prepareVaultExecReferenceSecrets(
  input: AgentExecVaultReferenceSecretsInput,
  dependencies: VaultExecUseDependencies = {},
): Promise<AgentExecVaultReferenceSecrets> {
  const itemIds = normalizeCommandRefIds(input.itemIds);
  const context: VaultCommandUseContext = {
    agentId: input.agentId,
    sessionKey: input.sessionKey,
    workspaceDir: input.workspaceRoot,
  };
  const service = await (dependencies.getService ?? getVaultService)();
  const requestContext = createVaultAgentContext(context, {
    consumer: COMMAND_CONSUMER,
    purpose: NODE_COMMAND_PURPOSE,
  });
  const bindings = await resolveVaultCommandUseBindings({ itemIds, service, requestContext });

  const opened: Array<{
    authorization: ReturnType<typeof createVaultAgentContext>;
    sessionId: string;
  }> = [];
  const values = new Map<string, string>();
  try {
    for (const binding of bindings) {
      const authorization = createVaultAgentContext(context, {
        consumer: COMMAND_CONSUMER,
        purpose: NODE_COMMAND_PURPOSE,
        runtimeIdentity: input.runtimeIdentity,
      });
      const session = await service.openUseSession(authorization, { bindingId: binding.id });
      opened.push({ authorization, sessionId: session.session.id });
      const authorized = await service.authorizeUseSession(session.capability, authorization);
      const value = authorized.material.toString("utf8");
      // Substitution happens in command text and environment values, both of
      // which are text on the wire. A value that is not UTF-8 cannot survive
      // that trip, so refuse it here rather than sending a mangled credential.
      if (!Buffer.from(value, "utf8").equals(authorized.material)) {
        throw new Error(
          `Vault item ${session.session.itemId} holds material that is not text, so it cannot be substituted into a command on a paired computer.`,
        );
      }
      values.set(session.session.itemId, value);
    }
  } catch (error) {
    await Promise.allSettled(
      opened.map(async (entry) => {
        service.releaseUseSession(entry.authorization, entry.sessionId);
      }),
    );
    values.clear();
    throw error;
  }
  return { sessionIds: opened.map((entry) => entry.sessionId), values };
}

const PROCESS_INSPECTION_CONSUMER = "exec";
const PROCESS_INSPECTION_PURPOSE = "read another process's environment or memory on the gateway host";

/**
 * Put a pending capability request in the operator's notifications, as an item
 * request is (#753 E): until then the row reached only the Vault page, and
 * nobody was told to look there. The dedupe key is the one the capability
 * decision cancels on, so a repeat of the same request adds no second entry and
 * deciding it takes the entry out of the bell.
 */
async function notifyCapabilityRequest(
  request: VaultCapabilityRequest,
  input: AgentExecCapabilityCheckInput,
  dependencies: VaultExecUseDependencies,
): Promise<void> {
  await (dependencies.notifyOperator ?? askOperator)({
    question: capabilityRequestQuestion({
      requesterAgentId: input.agentId,
      projectId: request.target.projectId,
      capabilityLabel: VAULT_CAPABILITY_LABELS[request.capabilityId],
      reason: request.reason,
      requestId: request.id,
    }),
    context: JSON.stringify({ request }),
    source: { kind: "agent", agentId: input.agentId, sessionKey: input.sessionKey },
    urgency: "normal",
    expectReply: false,
    action: { kind: "open_path", path: vaultReviewPath(request.id), label: "Review in Vault" },
    dedupeKey: `vault-capability:${request.id}`,
  });
}

/**
 * Answer the gateway's process-inspection guard, and ask the operator when the
 * answer is no.
 *
 * One call raises at most one request: `requestCapabilityAccess` returns the
 * row already pending for this agent and project rather than adding another,
 * so an agent that retries the same command does not fill the operator's queue.
 *
 * `requested` is true when a request is pending, which is what the agent is
 * told. It stays true when the notification cannot be written, because the row
 * is still on the Vault page's Requests tab; that failure is logged.
 */
export async function checkVaultExecProcessInspection(
  input: AgentExecCapabilityCheckInput,
  dependencies: VaultExecUseDependencies = {},
): Promise<AgentExecCapabilityCheck> {
  const service = await (dependencies.getService ?? getVaultService)();
  const context = createVaultAgentContext(
    {
      agentId: input.agentId,
      sessionKey: input.sessionKey,
      workspaceDir: input.workspaceDir,
    },
    { consumer: PROCESS_INSPECTION_CONSUMER, purpose: PROCESS_INSPECTION_PURPOSE },
  );
  if (await service.authorizeCapability(context, PROCESS_INSPECTION_CAPABILITY)) {
    return { granted: true, requested: false };
  }
  const result = await service.requestCapabilityAccess(context, {
    capabilityId: PROCESS_INSPECTION_CAPABILITY,
    reason: input.reason,
  });
  if (result.status === "pending" && result.request) {
    await notifyCapabilityRequest(result.request, input, dependencies).catch((error: unknown) => {
      logWarn(
        `vault: capability request ${result.request?.id} for ${input.agentId} has no notification: ${String(error)}`,
      );
    });
  }
  return { granted: result.status === "already-granted", requested: result.status === "pending" };
}

export function registerVaultExecUseBridge(): void {
  if (areAgentExecVaultBridgesFrozen()) {
    return;
  }
  registerAgentExecProcessInspectionHandler(checkVaultExecProcessInspection);
  registerAgentExecVaultUseHandler(prepareVaultExecUse);
  registerAgentExecVaultReferenceUseHandler(prepareVaultExecReferenceUse);
  registerAgentExecVaultReferenceSecretsHandler(prepareVaultExecReferenceSecrets);
  registerAgentExecVaultConnectionHandler(prepareVaultExecConnection);
  registerAgentExecVaultImportHandler(prepareVaultExecImport);
  registerAgentExecVaultReleaseHandler(releaseVaultExecUse);
  freezeAgentExecVaultBridges();
}
