import {
  VaultAccessDeniedError,
  getVaultService,
  registerAgentExecVaultConnectionHandler,
  registerAgentExecVaultImportHandler,
  registerAgentExecVaultReleaseHandler,
  registerAgentExecVaultReferenceUseHandler,
  registerAgentExecVaultUseHandler,
  type AgentExecVaultConnection,
  type AgentExecVaultConnectionInput,
  type AgentExecVaultImport,
  type AgentExecVaultImportInput,
  type AgentExecVaultReleaseInput,
  type AgentExecVaultUse,
  type AgentExecVaultReferenceUseInput,
  type AgentExecVaultUseInput,
  type VaultUseBinding,
} from "openclaw/plugin-sdk/vault";
import { createVaultAgentContext } from "./vault-access.js";
import { getVaultBrokerControl } from "./vault-broker-control.js";
import { vaultAgentImportStore, type VaultAgentImportStore } from "./vault-capture.js";
import { assertValidUserPromptCredentialName } from "./user-prompt-credentials.js";

type VaultExecUseDependencies = {
  getService?: typeof getVaultService;
  broker?: Pick<ReturnType<typeof getVaultBrokerControl>, "register" | "revoke">;
  importStore?: Pick<VaultAgentImportStore, "begin">;
  gatewayPort?: number;
};

const COMMAND_CONSUMER = "exec";
const COMMAND_PURPOSE = "run agent-authored commands with vault references";
const GOOGLE_WORKSPACE_CONSUMER = "google-workspace";
const GOOGLE_WORKSPACE_PURPOSE = "prepare isolated Google Workspace CLI state";
const MAX_COMMAND_REFS = 32;
const DEFAULT_GATEWAY_PORT = 18789;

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
        !value.startsWith("EASY_VAULT_"),
    );
}

function resolveGatewayPort(override?: number): number {
  const configured = process.env.OPENCLAW_GATEWAY_PORT?.trim() ?? "";
  const value = override ?? (/^\d{1,5}$/u.test(configured) ? Number(configured) : Number.NaN);
  return Number.isSafeInteger(value) && value > 0 && value <= 65_535 ? value : DEFAULT_GATEWAY_PORT;
}

export async function prepareVaultExecImport(
  input: AgentExecVaultImportInput,
  dependencies: VaultExecUseDependencies = {},
): Promise<AgentExecVaultImport> {
  assertValidUserPromptCredentialName(input.metadata.name);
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
      EASY_VAULT_IMPORT_URL: `http://127.0.0.1:${resolveGatewayPort(dependencies.gatewayPort)}/__jobs__/vault/import`,
      EASY_VAULT_IMPORT_CAPABILITY: opened.capability,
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

  const marker = `easy-vault:${opened.session.id}`;
  const environment: Record<string, string> = {
    EASY_VAULT_CAPABILITY: opened.capability,
    EASY_VAULT_SESSION_ID: opened.session.id,
    EASY_VAULT_BINDING_ID: opened.binding.id,
    EASY_VAULT_DATA_SOCKET: "/run/easy-vault/data.sock",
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
  if (ref.source !== "vault" || ref.provider !== "easy" || !ref.id.trim()) {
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
  const access = await service
    .checkItemAccess(authorization, { itemId: ref.id.trim(), mode: "use" })
    .catch((error) => {
      if (error instanceof VaultAccessDeniedError) return undefined;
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

export async function prepareVaultExecReferenceUse(
  input: AgentExecVaultReferenceUseInput,
  dependencies: VaultExecUseDependencies = {},
): Promise<AgentExecVaultUse> {
  const itemIds = [...new Set(input.itemIds.map((value) => value.trim()).filter(Boolean))];
  if (itemIds.length === 0 || itemIds.length > MAX_COMMAND_REFS) {
    throw new Error("easy-vault command references are invalid");
  }
  const context = {
    agentId: input.agentId,
    sessionKey: input.sessionKey,
    workspaceDir: input.workspaceRoot,
  };
  const service = await (dependencies.getService ?? getVaultService)();
  const requestContext = createVaultAgentContext(context, {
    consumer: COMMAND_CONSUMER,
    purpose: COMMAND_PURPOSE,
  });
  const bindings: VaultUseBinding[] = [];
  const deniedItemIds: string[] = [];
  for (const itemId of itemIds) {
    const access = await service
      .checkItemAccess(requestContext, { itemId, mode: "use" })
      .catch((error) => {
        if (error instanceof VaultAccessDeniedError) return undefined;
        throw error;
      });
    if (!access?.allowed) {
      deniedItemIds.push(itemId);
      continue;
    }
    const result = await service.requestUse(requestContext, {
      itemId,
      policy: { protocol: "command" },
    });
    bindings.push(result.binding);
  }
  if (deniedItemIds.length > 0) {
    throw new Error(
      `Vault command use is not granted for ${deniedItemIds.join(", ")}. Request durable access with oc_vault action=access_request, or ask Main to search all projects if the right item is not visible, then retry the same easy-vault command. Load vault-router for help.`,
    );
  }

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
  if (!first) throw new Error("easy-vault command references could not be prepared");
  const capabilities = Object.fromEntries(
    openedUses.map((opened) => [opened.itemId, opened.capability]),
  );
  return {
    bindingId: first.bindingId,
    sessionId: first.sessionId,
    bindingIds: openedUses.map((opened) => opened.bindingId),
    sessionIds: openedUses.map((opened) => opened.sessionId),
    environment: {
      EASY_VAULT_REF_CAPABILITIES: JSON.stringify(capabilities),
    },
  };
}

export async function releaseVaultExecUse(
  input: AgentExecVaultReleaseInput,
  dependencies: VaultExecUseDependencies = {},
): Promise<void> {
  const sessionIds = [...new Set(input.sessionIds.map((value) => value.trim()).filter(Boolean))];
  if (sessionIds.length === 0) return;
  const authorization = createVaultAgentContext(
    {
      agentId: input.agentId,
      sessionKey: input.sessionKey,
      workspaceDir: input.workspaceRoot,
    },
    {
      consumer: "easy-vault",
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

export function registerVaultExecUseBridge(): void {
  registerAgentExecVaultUseHandler(prepareVaultExecUse);
  registerAgentExecVaultReferenceUseHandler(prepareVaultExecReferenceUse);
  registerAgentExecVaultConnectionHandler(prepareVaultExecConnection);
  registerAgentExecVaultImportHandler(prepareVaultExecImport);
  registerAgentExecVaultReleaseHandler(releaseVaultExecUse);
}
