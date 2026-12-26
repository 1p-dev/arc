import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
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
};

export const VAULT_EXEC_BRIDGE_EVENTS = {
  registrationRefused: "vault-exec-bridge-registration-refused",
} as const;

const bridgeLog = createTaggedLogger(createSubsystemLogger("vault/agent-exec-use"), "vault-exec-bridge");

type AgentExecVaultBridgeRefusalLogger = (
  fields: { bridge: string; action?: "dispose" | "reset" },
  message: string,
) => void;

type AgentExecVaultBridgeState = {
  bridges: AgentExecVaultBridges;
  frozen: boolean;
  logRefusal?: AgentExecVaultBridgeRefusalLogger;
};

const defaultLogRefusal: AgentExecVaultBridgeRefusalLogger = (fields, message) => {
  bridgeLog.warn({ evt: VAULT_EXEC_BRIDGE_EVENTS.registrationRefused, ...fields }, message);
};

function logBridgeRefusal(fields: { bridge: string; action?: "dispose" | "reset" }, message: string): void {
  (state.logRefusal ?? defaultLogRefusal)(fields, message);
}

/**
 * Core registers these bridges at boot (`registerVaultExecUseBridge`) and
 * `src/agents/bash-tools.exec.ts` consumes them from core. The plugin loader
 * compiles `player-one/plugin-sdk/vault` into its own jiti module graph, so
 * both the handlers and the boot freeze flag live on `globalThis` to ensure
 * core and plugin graphs see one state.
 */
const AGENT_EXEC_VAULT_BRIDGES_KEY = Symbol.for("player-one.vault.agentExecBridges");

const state = resolveGlobalSingleton<AgentExecVaultBridgeState>(AGENT_EXEC_VAULT_BRIDGES_KEY, () => ({
  bridges: {},
  frozen: false,
}));

const PLAYER_ONE_VAULT_COMMAND_PATTERN =
  /(?:^|[\s;&|()])['"]?(?:\/usr\/local\/bin\/)?player-one-vault['"]?(?=$|[\s;&|()])/u;
const VAULT_COMMAND_REF_PATTERN =
  /vault:\{([^{}\r\n]{1,200})\}|vault:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gu;

/**
 * The names the docs, skills and tool descriptions write where an item's id
 * goes (`vault:{id}`, `vault:{item-id}`). No item has such an id, so text
 * holding one names no item: a command that writes a guide about the Vault
 * asks for nothing. The launcher still refuses one used as a real reference.
 */
const DOCUMENTED_ID_PLACEHOLDERS: ReadonlySet<string> = new Set(["id", "item-id"]);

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
    if (itemId && !itemId.includes("\u0000") && !DOCUMENTED_ID_PLACEHOLDERS.has(itemId)) {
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
  if (state.frozen) {
    logBridgeRefusal({ bridge: key }, "refused exec Vault bridge registration after boot freeze");
    return () => {};
  }
  state.bridges[key] = next;
  return () => {
    if (state.frozen) {
      logBridgeRefusal({ bridge: key, action: "dispose" }, "refused exec Vault bridge dispose after boot freeze");
      return;
    }
    if (state.bridges[key] === next) {
      state.bridges[key] = undefined;
    }
  };
}

/**
 * Fix the registered exec Vault bridges at boot as defence in depth against
 * accidental or later plugin overrides (in-process code shares the process, so
 * this is a guard against mistakes rather than an isolation boundary). Any
 * subsequent registration or dispose attempt is refused and logged.
 */
export function freezeAgentExecVaultBridges(): void {
  if (state.frozen) {
    return;
  }
  state.bridges = Object.freeze({ ...state.bridges });
  state.logRefusal = defaultLogRefusal;
  state.frozen = true;
}

/** Whether core's exec Vault bridge registrations have been frozen at boot. */
export function areAgentExecVaultBridgesFrozen(): boolean {
  return state.frozen;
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
  if (!state.bridges.processInspection) {
    return { granted: false, requested: false };
  }
  return await state.bridges.processInspection(input);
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
  if (!state.bridges.use) {
    throw new Error("Secure vault use is unavailable because the broker bridge is not registered");
  }
  return await state.bridges.use(input);
}

export async function prepareAgentExecVaultReferenceUse(
  input: AgentExecVaultReferenceUseInput,
): Promise<AgentExecVaultUse> {
  if (!state.bridges.reference) {
    throw new Error("Secure vault use is unavailable because the reference bridge is not registered");
  }
  return await state.bridges.reference(input);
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
  if (!state.bridges.referenceSecrets) {
    throw new Error("Secure vault use is unavailable because the reference bridge is not registered");
  }
  return await state.bridges.referenceSecrets(input);
}

/** Resolve metadata for one accessible connected account without opening its material. */
export async function prepareAgentExecVaultConnection(
  input: AgentExecVaultConnectionInput,
): Promise<AgentExecVaultConnection> {
  if (!state.bridges.connection) {
    throw new Error("Connected exec use is unavailable because the vault bridge is not registered");
  }
  return await state.bridges.connection(input);
}

/** Prepare a one-use, write-only capture for command-generated secret material. */
export async function prepareAgentExecVaultImport(input: AgentExecVaultImportInput): Promise<AgentExecVaultImport> {
  if (!state.bridges.import) {
    throw new Error("Secure vault import is unavailable because the capture bridge is not registered");
  }
  return await state.bridges.import(input);
}

/** Close broker sessions after their owning process has actually settled. */
export async function releaseAgentExecVaultUse(input: AgentExecVaultReleaseInput): Promise<void> {
  if (!state.bridges.release) {
    throw new Error("Secure vault cleanup is unavailable because the broker bridge is not registered");
  }
  await state.bridges.release(input);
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
  if (state.frozen && !process.env.VITEST) {
    logBridgeRefusal(
      { bridge: "all", action: "reset" },
      "refused exec Vault bridge reset outside test runner after boot freeze",
    );
    return;
  }
  state.bridges = {};
  state.logRefusal = undefined;
  state.frozen = false;
}
