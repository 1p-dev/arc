import { resolveGlobalSingleton } from "../shared/global-singleton.js";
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

export type AgentExecVaultImportHandler = (input: AgentExecVaultImportInput) => Promise<AgentExecVaultImport>;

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

export type AgentExecVaultReferenceUseHandler = (input: AgentExecVaultReferenceUseInput) => Promise<AgentExecVaultUse>;

export type AgentExecVaultReferenceSecretsInput = {
  itemIds: string[];
  agentId: string;
  sessionKey?: string;
  workspaceRoot: string;
  runtimeIdentity: string;
};

export type AgentExecVaultReferenceSecrets = {
  /** Open use sessions, to be released once the command that holds them settles. */
  sessionIds: string[];
  /** Item id to resolved value. Held in memory for the life of one call. */
  values: Map<string, string>;
};

export type AgentExecVaultReferenceSecretsHandler = (
  input: AgentExecVaultReferenceSecretsInput,
) => Promise<AgentExecVaultReferenceSecrets>;

export type AgentExecVaultUseHandler = (input: AgentExecVaultUseInput) => Promise<AgentExecVaultUse>;

export type AgentExecVaultReleaseInput = {
  sessionIds: string[];
  agentId: string;
  sessionKey?: string;
  workspaceRoot: string;
  workdir: string;
  runtimeIdentity: string;
};

export type AgentExecVaultReleaseHandler = (input: AgentExecVaultReleaseInput) => Promise<void>;

/**
 * The key files of one coding-harness turn: the Vault items the harness was
 * started with (`teammate` start, `keys`), each written by the launcher to a
 * file that exists for the turn. The harness is the Vault recipient, and the
 * starter never holds the value (`vault/harness-key-delivery.ts`).
 */
export type AgentExecHarnessKeyFilesInput = {
  /** The harness session (`agent:claude:acp:<uuid>`). */
  sessionKey: string;
  /** The harness (`claude`, `codex`). */
  harness: string;
  /** The folder the turn works in, for the audit row only. */
  workdir: string;
};

export type AgentExecHarnessKeyFiles = {
  /** One `NAME=vault:{id}` argument of the launcher's file mode for each key still granted, in order. */
  bindings: string[];
  /** The broker capabilities the launcher resolves the files with; it removes them from its child's environment. */
  environment: Record<string, string>;
  /** Open broker sessions, released once the turn's process has settled. */
  sessionIds: string[];
  /** One plain line for the harness about keys it was started with and has no file for this turn, when there are any. */
  notice?: string;
};

export type AgentExecHarnessKeyFilesHandler = (
  input: AgentExecHarnessKeyFilesInput,
) => Promise<AgentExecHarnessKeyFiles | undefined>;

export type AgentExecHarnessKeyReleaseInput = { sessionIds: string[] };

export type AgentExecHarnessKeyReleaseHandler = (input: AgentExecHarnessKeyReleaseInput) => Promise<void>;

/**
 * One agent's request to run a command the process-inspection guard caught.
 *
 * Carries no command text on purpose: the gateway logs the command, and the
 * operator's approval is for the capability rather than for one command, so a
 * transcript of what the agent tried to read does not belong in a durable
 * Vault row.
 */
export type AgentExecCapabilityCheckInput = {
  agentId: string;
  sessionKey?: string;
  workspaceDir?: string;
  /** Why the guard fired, for the request the operator reads. */
  reason: string;
};

export type AgentExecCapabilityCheck = {
  granted: boolean;
  /** True when this call left a pending request for the operator. */
  requested: boolean;
};

export type AgentExecCapabilityCheckHandler = (
  input: AgentExecCapabilityCheckInput,
) => Promise<AgentExecCapabilityCheck>;

type AgentExecVaultBridges = {
  processInspection?: AgentExecCapabilityCheckHandler;
  use?: AgentExecVaultUseHandler;
  reference?: AgentExecVaultReferenceUseHandler;
  referenceSecrets?: AgentExecVaultReferenceSecretsHandler;
  connection?: AgentExecVaultConnectionHandler;
  import?: AgentExecVaultImportHandler;
  release?: AgentExecVaultReleaseHandler;
  harnessKeyFiles?: AgentExecHarnessKeyFilesHandler;
  harnessKeyRelease?: AgentExecHarnessKeyReleaseHandler;
};

/**
 * The orchestration plugin registers these bridges through
 * `player-one/plugin-sdk/vault`, and `src/agents/bash-tools.exec.ts` consumes them
 * from core. The plugin loader may compile the SDK into its own module registry,
 * so module-level handlers would leave the consumer looking at an empty copy and
 * reporting "the broker bridge is not registered". Keep them on `globalThis`.
 */
const AGENT_EXEC_VAULT_BRIDGES_KEY = Symbol.for("player-one.vault.agentExecBridges");

const bridges = resolveGlobalSingleton<AgentExecVaultBridges>(AGENT_EXEC_VAULT_BRIDGES_KEY, () => ({}));

const PLAYER_ONE_VAULT_COMMAND_PATTERN =
  /(?:^|[\s;&|()])['"]?(?:\/usr\/local\/bin\/)?player-one-vault['"]?(?=$|[\s;&|()])/u;
const VAULT_COMMAND_REF_PATTERN =
  /vault:\{([^{}\r\n]{1,200})\}|vault:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gu;

function isBareVaultRefContinuation(value: string | undefined): boolean {
  return value !== undefined && /[A-Za-z0-9_{}-]/u.test(value);
}

/** Find literal Vault reference occurrences without deciding which command owns them. */
export function findVaultReferenceOccurrences(input: string): string[] {
  return findVaultReferenceTokens(input).map((ref) => ref.itemId);
}

export type VaultReferenceToken = {
  /** The reference exactly as written, for example `vault:{k1}`. */
  token: string;
  itemId: string;
};

/**
 * Find literal Vault reference occurrences together with the text that produced
 * them.
 *
 * Substitution on a Sidekick computer replaces the literal token in the
 * command text and in environment values, so a caller on that path needs the
 * token and not only the item id: the same item can be written
 * `vault:{<uuid>}` or bare `vault:<uuid>`, and only an exact replacement is
 * honest about what the computer will actually run.
 */
export function findVaultReferenceTokens(input: string): VaultReferenceToken[] {
  const refs: VaultReferenceToken[] = [];
  for (const match of input.matchAll(VAULT_COMMAND_REF_PATTERN)) {
    if (match[2] && isBareVaultRefContinuation(input[(match.index ?? 0) + match[0].length])) {
      continue;
    }
    const itemId = (match[1] ?? match[2])?.trim();
    if (itemId && !itemId.includes("\u0000")) {
      refs.push({ token: match[0], itemId });
    }
  }
  return refs;
}

/** Find immutable refs only when the command explicitly uses player-one-vault. */
export function findVaultCommandRefs(command: string): string[] {
  if (!PLAYER_ONE_VAULT_COMMAND_PATTERN.test(command)) {
    return [];
  }
  return [...new Set(findVaultReferenceOccurrences(command))];
}

function registerBridge<TKey extends keyof AgentExecVaultBridges>(
  key: TKey,
  next: NonNullable<AgentExecVaultBridges[TKey]>,
): () => void {
  bridges[key] = next;
  return () => {
    if (bridges[key] === next) {
      bridges[key] = undefined;
    }
  };
}

/** Register the bridge that answers whether an agent holds process inspection. */
export function registerAgentExecProcessInspectionHandler(next: AgentExecCapabilityCheckHandler): () => void {
  return registerBridge("processInspection", next);
}

/**
 * Ask whether this agent may read another process, and raise the operator's
 * request when it may not.
 *
 * Fails closed. An unregistered bridge is a gateway that cannot reach the
 * Vault, and a guard that cannot check a grant must refuse rather than run the
 * command; the caller reports the refusal either way, so the agent sees one
 * sentence and not two different ones.
 */
export async function checkAgentExecProcessInspection(
  input: AgentExecCapabilityCheckInput,
): Promise<AgentExecCapabilityCheck> {
  if (!bridges.processInspection) {
    return { granted: false, requested: false };
  }
  return await bridges.processInspection(input);
}

/** Register the trusted in-process bridge that opens broker sessions for exec. */
export function registerAgentExecVaultUseHandler(next: AgentExecVaultUseHandler): () => void {
  return registerBridge("use", next);
}

export function registerAgentExecVaultReferenceUseHandler(next: AgentExecVaultReferenceUseHandler): () => void {
  return registerBridge("reference", next);
}

export function registerAgentExecVaultReferenceSecretsHandler(next: AgentExecVaultReferenceSecretsHandler): () => void {
  return registerBridge("referenceSecrets", next);
}

export function registerAgentExecVaultConnectionHandler(next: AgentExecVaultConnectionHandler): () => void {
  return registerBridge("connection", next);
}

export function registerAgentExecVaultImportHandler(next: AgentExecVaultImportHandler): () => void {
  return registerBridge("import", next);
}

export function registerAgentExecVaultReleaseHandler(next: AgentExecVaultReleaseHandler): () => void {
  return registerBridge("release", next);
}

/** Prepare an approved broker binding without exposing item material to exec. */
export async function prepareAgentExecVaultUse(input: AgentExecVaultUseInput): Promise<AgentExecVaultUse> {
  if (!bridges.use) {
    throw new Error("Secure vault use is unavailable because the broker bridge is not registered");
  }
  return await bridges.use(input);
}

export async function prepareAgentExecVaultReferenceUse(
  input: AgentExecVaultReferenceUseInput,
): Promise<AgentExecVaultUse> {
  if (!bridges.reference) {
    throw new Error("Secure vault use is unavailable because the reference bridge is not registered");
  }
  return await bridges.reference(input);
}

/**
 * Resolve the values behind command references for a computer that has no
 * `player-one-vault` launcher.
 *
 * The gateway path never sees material: the launcher fetches it from the broker
 * inside the child process. A Sidekick computer substitutes the values
 * itself, so the gateway has to resolve them and put them on the wire. Every
 * gate is the same one the launcher path uses -- the same grant check, the same
 * use binding, the same session open and audit record -- and the sessions stay
 * open until the run settles, exactly as a local command's do.
 */
export async function prepareAgentExecVaultReferenceSecrets(
  input: AgentExecVaultReferenceSecretsInput,
): Promise<AgentExecVaultReferenceSecrets> {
  if (!bridges.referenceSecrets) {
    throw new Error("Secure vault use is unavailable because the reference bridge is not registered");
  }
  return await bridges.referenceSecrets(input);
}

/** Resolve metadata for one accessible connected account without opening its material. */
export async function prepareAgentExecVaultConnection(
  input: AgentExecVaultConnectionInput,
): Promise<AgentExecVaultConnection> {
  if (!bridges.connection) {
    throw new Error("Connected exec use is unavailable because the vault bridge is not registered");
  }
  return await bridges.connection(input);
}

/** Prepare a one-use, write-only capture for command-generated secret material. */
export async function prepareAgentExecVaultImport(input: AgentExecVaultImportInput): Promise<AgentExecVaultImport> {
  if (!bridges.import) {
    throw new Error("Secure vault import is unavailable because the capture bridge is not registered");
  }
  return await bridges.import(input);
}

export function registerAgentExecHarnessKeyFilesHandler(
  next: AgentExecHarnessKeyFilesHandler,
  release: AgentExecHarnessKeyReleaseHandler,
): () => void {
  const unregisterFiles = registerBridge("harnessKeyFiles", next);
  const unregisterRelease = registerBridge("harnessKeyRelease", release);
  return () => {
    unregisterFiles();
    unregisterRelease();
  };
}

/**
 * Prepare the key files of one harness turn: undefined when the session was
 * started with none. The gateway registers the bridge at boot, before any
 * turn runs; a process without one has no Vault (a test fixture, a provider
 * fork) and so no key to deliver, and the turn runs without a file.
 */
export async function prepareAgentExecHarnessKeyFiles(
  input: AgentExecHarnessKeyFilesInput,
): Promise<AgentExecHarnessKeyFiles | undefined> {
  return await bridges.harnessKeyFiles?.(input);
}

/** Close the broker sessions of a harness turn once its process has settled. */
export async function releaseAgentExecHarnessKeyFiles(input: AgentExecHarnessKeyReleaseInput): Promise<void> {
  await bridges.harnessKeyRelease?.(input);
}

/** Close broker sessions after their owning process has actually settled. */
export async function releaseAgentExecVaultUse(input: AgentExecVaultReleaseInput): Promise<void> {
  if (!bridges.release) {
    throw new Error("Secure vault cleanup is unavailable because the broker bridge is not registered");
  }
  await bridges.release(input);
}

/** Keep internal Vault authority alive until the owning process settles, then close it once. */
export async function settleAgentExecVaultUse<T>(process: Promise<T>, cleanup: () => Promise<void>): Promise<T> {
  try {
    return await process;
  } finally {
    await cleanup();
  }
}

export function resetAgentExecVaultUseHandlerForTests(): void {
  bridges.use = undefined;
  bridges.reference = undefined;
  bridges.referenceSecrets = undefined;
  bridges.connection = undefined;
  bridges.import = undefined;
  bridges.release = undefined;
  bridges.harnessKeyFiles = undefined;
  bridges.harnessKeyRelease = undefined;
}
