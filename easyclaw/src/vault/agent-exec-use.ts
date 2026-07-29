import type { VaultItemKind, VaultRef } from "./types.js";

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

export type AgentExecVaultImportMetadata = {
  name: string;
  title?: string;
  description?: string;
  kind?: VaultItemKind;
  tags?: string[];
  aliases?: string[];
};

export type AgentExecVaultImportInput = {
  metadata: AgentExecVaultImportMetadata;
  agentId: string;
  sessionKey?: string;
  workspaceRoot: string;
  workdir: string;
  runtimeIdentity: string;
};

export type AgentExecVaultImport = {
  environment: Record<string, string>;
};

export type AgentExecVaultImportHandler = (
  input: AgentExecVaultImportInput,
) => Promise<AgentExecVaultImport>;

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

export type AgentExecVaultReleaseInput = {
  sessionIds: string[];
  agentId: string;
  sessionKey?: string;
  workspaceRoot: string;
  workdir: string;
  runtimeIdentity: string;
};

export type AgentExecVaultReleaseHandler = (input: AgentExecVaultReleaseInput) => Promise<void>;

let handler: AgentExecVaultUseHandler | undefined;
let referenceHandler: AgentExecVaultReferenceUseHandler | undefined;
let connectionHandler: AgentExecVaultConnectionHandler | undefined;
let importHandler: AgentExecVaultImportHandler | undefined;
let releaseHandler: AgentExecVaultReleaseHandler | undefined;

const EASY_VAULT_COMMAND_PATTERN =
  /(?:^|[\s;&|()])['"]?(?:\/usr\/local\/bin\/)?easy-vault['"]?(?=$|[\s;&|()])/u;
const VAULT_COMMAND_REF_PATTERN =
  /vault:\{([^{}\r\n]{1,200})\}|vault:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gu;

function isBareVaultRefContinuation(value: string | undefined): boolean {
  return value !== undefined && /[A-Za-z0-9_{}-]/u.test(value);
}

/** Find literal Vault reference occurrences without deciding which command owns them. */
export function findVaultReferenceOccurrences(input: string): string[] {
  const refs: string[] = [];
  for (const match of input.matchAll(VAULT_COMMAND_REF_PATTERN)) {
    if (match[2] && isBareVaultRefContinuation(input[(match.index ?? 0) + match[0].length])) {
      continue;
    }
    const itemId = (match[1] ?? match[2])?.trim();
    if (itemId && !itemId.includes("\u0000")) {
      refs.push(itemId);
    }
  }
  return refs;
}

/** Find immutable refs only when the command explicitly uses easy-vault. */
export function findVaultCommandRefs(command: string): string[] {
  if (!EASY_VAULT_COMMAND_PATTERN.test(command)) {
    return [];
  }
  return [...new Set(findVaultReferenceOccurrences(command))];
}

/** Register the trusted in-process bridge that opens broker sessions for exec. */
export function registerAgentExecVaultUseHandler(next: AgentExecVaultUseHandler): () => void {
  handler = next;
  return () => {
    if (handler === next) {
      handler = undefined;
    }
  };
}

export function registerAgentExecVaultReferenceUseHandler(
  next: AgentExecVaultReferenceUseHandler,
): () => void {
  referenceHandler = next;
  return () => {
    if (referenceHandler === next) {
      referenceHandler = undefined;
    }
  };
}

export function registerAgentExecVaultConnectionHandler(
  next: AgentExecVaultConnectionHandler,
): () => void {
  connectionHandler = next;
  return () => {
    if (connectionHandler === next) {
      connectionHandler = undefined;
    }
  };
}

export function registerAgentExecVaultImportHandler(next: AgentExecVaultImportHandler): () => void {
  importHandler = next;
  return () => {
    if (importHandler === next) {
      importHandler = undefined;
    }
  };
}

export function registerAgentExecVaultReleaseHandler(
  next: AgentExecVaultReleaseHandler,
): () => void {
  releaseHandler = next;
  return () => {
    if (releaseHandler === next) {
      releaseHandler = undefined;
    }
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

/** Prepare a one-use, write-only capture for command-generated secret material. */
export async function prepareAgentExecVaultImport(
  input: AgentExecVaultImportInput,
): Promise<AgentExecVaultImport> {
  if (!importHandler) {
    throw new Error(
      "Secure vault import is unavailable because the capture bridge is not registered",
    );
  }
  return await importHandler(input);
}

/** Close broker sessions after their owning process has actually settled. */
export async function releaseAgentExecVaultUse(input: AgentExecVaultReleaseInput): Promise<void> {
  if (!releaseHandler) {
    throw new Error(
      "Secure vault cleanup is unavailable because the broker bridge is not registered",
    );
  }
  await releaseHandler(input);
}

/** Keep internal Vault authority alive until the owning process settles, then close it once. */
export async function settleAgentExecVaultUse<T>(
  process: Promise<T>,
  cleanup: () => Promise<void>,
): Promise<T> {
  try {
    return await process;
  } finally {
    await cleanup();
  }
}

export function resetAgentExecVaultUseHandlerForTests(): void {
  handler = undefined;
  referenceHandler = undefined;
  connectionHandler = undefined;
  importHandler = undefined;
  releaseHandler = undefined;
}
