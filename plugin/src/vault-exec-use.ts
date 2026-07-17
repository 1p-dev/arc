import {
  getVaultService,
  registerAgentExecVaultUseHandler,
  type AgentExecVaultUse,
  type AgentExecVaultUseInput,
} from "openclaw/plugin-sdk/vault";
import { createVaultAgentContext } from "./vault-access.js";
import { getVaultBrokerControl } from "./vault-broker-control.js";

type VaultExecUseDependencies = {
  getService?: typeof getVaultService;
  broker?: Pick<ReturnType<typeof getVaultBrokerControl>, "register">;
};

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
    throw new Error(
      "Normal exec requires an approved HTTP compatibility-proxy vault binding.",
    );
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
    throw new Error(
      "Normal exec requires an approved HTTP compatibility-proxy vault binding.",
    );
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
    environment,
  };
}

export function registerVaultExecUseBridge(): void {
  registerAgentExecVaultUseHandler(prepareVaultExecUse);
}
