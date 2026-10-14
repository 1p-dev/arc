/**
 * A line's two secrets live in the vault, never in a receipt, a row or a
 * transcript: the `ek_` key the provider presents, and the webhook secret it
 * sends with end-of-call events. Both are minted straight into vault items
 * owned by the line's agent in the chat's project (the same path `oc_vault
 * generate` uses), so the agent can hand them to the provider with
 * `player-one-vault env NAME='vault:{id}' ...` and never sees the value; and each
 * item grants `use` to an integration principal named for the line, so the
 * runtime can read the value back at use time (the webhook check, a control
 * recipe header) through the trusted integration path.
 */
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getVaultService } from "../../vault/runtime.js";
import type { VaultAuthorizationContext, VaultRef } from "../../vault/types.js";
import { saveAgentImportedVaultCredential } from "../../vault/user-prompt-vault.js";

const log = createSubsystemLogger("phone-lines");

export type PhoneLineSecretRole = "key" | "webhook-secret";

export type MintedPhoneLineSecret = {
  ref: VaultRef;
  /** The form an agent puts in a command: `vault:{id}`. */
  commandRef: string;
  name: string;
};

export function phoneLineIntegrationPrincipal(lineId: string): string {
  return `phone-line:${lineId}`;
}

/** The runtime's own authority over a line's items: an integration principal, one per line. */
export function phoneLineIntegrationContext(lineId: string): VaultAuthorizationContext {
  const principalId = phoneLineIntegrationPrincipal(lineId);
  return {
    principalType: "integration",
    principalId,
    consumer: principalId,
    purpose: "telephone line request",
  };
}

export function vaultCommandRef(ref: VaultRef): string {
  return `vault:{${ref.id}}`;
}

export function vaultRefFromItemId(id: string): VaultRef {
  return { source: "vault", provider: "player-one", id };
}

const COMMAND_REF_RE = /^vault:\{([^{}\s]+)\}$/;

/** The item id inside a `vault:{id}` command reference, or undefined for any other string. */
export function parseVaultCommandRef(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const match = COMMAND_REF_RE.exec(value.trim());
  return match ? match[1] : undefined;
}

export function phoneLineSecretName(lineId: string, role: PhoneLineSecretRole): string {
  return `phone-line-${lineId}-${role}`;
}

/**
 * Persist a freshly minted value as a vault item owned by the agent, and let
 * the line's integration principal use it. Returns references only.
 */
export async function mintPhoneLineSecret(params: {
  lineId: string;
  agentId: string;
  projectId: string;
  role: PhoneLineSecretRole;
  value: string;
  title: string;
  description: string;
}): Promise<MintedPhoneLineSecret> {
  const name = phoneLineSecretName(params.lineId, params.role);
  const saved = await saveAgentImportedVaultCredential({
    name,
    value: params.value,
    agentId: params.agentId,
    projectId: params.projectId,
    kind: "api-key",
    title: params.title,
    description: params.description,
    tags: ["phone-line", params.lineId, params.role],
    importedAt: Date.now(),
  });
  // The grant to the runtime's integration principal. The persistence context
  // the mint path uses is the agent's with operator authority (it is the
  // trusted gateway writing on the agent's behalf), and an integration
  // principal can only be granted with that authority.
  const service = await getVaultService();
  await service.grantItem(
    {
      principalType: "agent",
      principalId: params.agentId,
      agentId: params.agentId,
      projectId: params.projectId,
      consumer: "phone-line",
      purpose: "let the runtime read the line's secret at use time",
      operator: true,
      sandboxed: false,
      passthrough: false,
    },
    {
      itemId: saved.ref.id,
      principalType: "integration",
      principalId: phoneLineIntegrationPrincipal(params.lineId),
      actions: ["use"],
    },
  );
  return { ref: saved.ref, commandRef: vaultCommandRef(saved.ref), name: saved.name };
}

/**
 * The value behind one of the line's items, for the runtime's own use.
 * Undefined, never a throw, when the item is gone or the grant is missing:
 * the callers (a webhook check, a control header) fail closed on undefined.
 */
export async function readPhoneLineSecret(lineId: string, itemId: string | undefined): Promise<string | undefined> {
  if (!itemId) {
    return undefined;
  }
  try {
    const service = await getVaultService();
    const material = await service.resolveForIntegration(phoneLineIntegrationContext(lineId), itemId);
    const value = material.toString("utf8");
    material.fill(0);
    return value || undefined;
  } catch (error) {
    log.warn(
      `phone line ${lineId}: vault item ${itemId} could not be read (${error instanceof Error ? error.message : String(error)})`,
    );
    return undefined;
  }
}

/**
 * Control recipe headers may carry `vault:{id}` references; they are resolved
 * here, at use time, through the line's integration principal. A reference
 * that cannot be resolved drops its header rather than sending the literal.
 */
export async function resolveVaultRefsInHeaders(
  lineId: string,
  headers: Record<string, string> | undefined,
): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const itemId = parseVaultCommandRef(value);
    if (!itemId) {
      resolved[name] = value;
      continue;
    }
    const secret = await readPhoneLineSecret(lineId, itemId);
    if (secret) {
      resolved[name] = secret;
    } else {
      log.warn(`phone line ${lineId}: header ${name} references a vault item this line may not use; header dropped`);
    }
  }
  return resolved;
}

/** Best effort: remove the line's items when the line is removed. */
export async function deletePhoneLineSecrets(params: {
  lineId: string;
  agentId: string;
  itemIds: string[];
}): Promise<void> {
  if (params.itemIds.length === 0) {
    return;
  }
  try {
    const service = await getVaultService();
    const context: VaultAuthorizationContext = {
      principalType: "operator",
      principalId: "phone-line",
      agentId: params.agentId,
      consumer: "phone-line",
      purpose: "remove a line's secrets with the line",
      operator: true,
    };
    for (const itemId of params.itemIds) {
      await service.deleteItem(context, itemId);
    }
  } catch (error) {
    log.warn(
      `phone line ${params.lineId}: vault items not removed (${error instanceof Error ? error.message : String(error)}); remove them in the Vault UI`,
    );
  }
}
