import type { VaultRef } from "./types.js";

export type AgentExecVaultUseInput = {
  bindingId: string;
  agentId: string;
  sessionKey?: string;
  workspaceRoot: string;
  workdir: string;
  runtimeIdentity: string;
};

export type AgentExecVaultUse = {
  bindingId: string;
  sessionId: string;
  itemId?: string;
  consumer?: string;
  bindingIds?: string[];
  sessionIds?: string[];
  environment: Record<string, string>;
};

export type AgentExecVaultConnectionInput = {
  connectionRef: VaultRef;
  agentId: string;
  sessionKey?: string;
  workspaceRoot: string;
  workdir: string;
};

export type AgentExecVaultConnection = {
  itemId: string;
  consumer: string;
};

export type AgentExecVaultConnectionHandler = (
  input: AgentExecVaultConnectionInput,
) => Promise<AgentExecVaultConnection>;

export type AgentExecVaultReferenceUseInput = {
  itemIds: string[];
  command: string;
  agentId: string;
  mainAgentId: string;
  sessionKey?: string;
  workspaceRoot: string;
  workdir: string;
  runtimeIdentity: string;
};

export type AgentExecVaultReferenceUseHandler = (
  input: AgentExecVaultReferenceUseInput,
) => Promise<AgentExecVaultUse>;

export type AgentExecVaultUseHandler = (
  input: AgentExecVaultUseInput,
) => Promise<AgentExecVaultUse>;

let handler: AgentExecVaultUseHandler | undefined;
let referenceHandler: AgentExecVaultReferenceUseHandler | undefined;
let connectionHandler: AgentExecVaultConnectionHandler | undefined;

const EASY_VAULT_COMMAND_PATTERN =
  /(?:^|[\s;&|()])['"]?(?:\/usr\/local\/bin\/)?easy-vault['"]?(?=$|[\s;&|()])/u;
const VAULT_COMMAND_REF_PATTERN = /vault:\{([^{}\0\r\n]{1,200})\}/gu;

/** Find immutable refs only when the command explicitly uses easy-vault. */
export function findVaultCommandRefs(command: string): string[] {
  if (!EASY_VAULT_COMMAND_PATTERN.test(command)) return [];
  const refs = new Set<string>();
  for (const match of command.matchAll(VAULT_COMMAND_REF_PATTERN)) {
    const itemId = match[1]?.trim();
    if (itemId) refs.add(itemId);
  }
  return [...refs];
}

/** Register the trusted in-process bridge that opens broker sessions for exec. */
export function registerAgentExecVaultUseHandler(next: AgentExecVaultUseHandler): () => void {
  handler = next;
  return () => {
    if (handler === next) handler = undefined;
  };
}

export function registerAgentExecVaultReferenceUseHandler(
  next: AgentExecVaultReferenceUseHandler,
): () => void {
  referenceHandler = next;
  return () => {
    if (referenceHandler === next) referenceHandler = undefined;
  };
}

export function registerAgentExecVaultConnectionHandler(
  next: AgentExecVaultConnectionHandler,
): () => void {
  connectionHandler = next;
  return () => {
    if (connectionHandler === next) connectionHandler = undefined;
  };
}

/** Prepare an approved broker binding without exposing item material to exec. */
export async function prepareAgentExecVaultUse(
  input: AgentExecVaultUseInput,
): Promise<AgentExecVaultUse> {
  if (!handler) {
    throw new Error("Secure vault use is unavailable because the broker bridge is not registered");
  }
  return await handler(input);
}

export async function prepareAgentExecVaultReferenceUse(
  input: AgentExecVaultReferenceUseInput,
): Promise<AgentExecVaultUse> {
  if (!referenceHandler) {
    throw new Error(
      "Secure vault use is unavailable because the reference bridge is not registered",
    );
  }
  return await referenceHandler(input);
}

/** Resolve metadata for one accessible connected account without opening its material. */
export async function prepareAgentExecVaultConnection(
  input: AgentExecVaultConnectionInput,
): Promise<AgentExecVaultConnection> {
  if (!connectionHandler) {
    throw new Error("Connected exec use is unavailable because the vault bridge is not registered");
  }
  return await connectionHandler(input);
}

export function resetAgentExecVaultUseHandlerForTests(): void {
  handler = undefined;
  referenceHandler = undefined;
  connectionHandler = undefined;
}
