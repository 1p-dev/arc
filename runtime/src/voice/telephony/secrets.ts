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
import { VaultAccessDeniedError } from "../../vault/service.js";
import type { VaultAuthorizationContext, VaultItemMetadata, VaultRef } from "../../vault/types.js";
import { saveAgentImportedVaultCredential } from "../../vault/user-prompt-vault.js";
import { deletePhoneLinesSetting, getPhoneLinesSetting, setPhoneLinesSetting } from "./line-store.js";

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

// ---------------------------------------------------------------------------
// Telephony owner PIN: one operator-owned Vault password item per install,
// with no agent grants and operator-only sharing (`operator-managed`).
// Only the telephony bridge's integration principal may read it, and its
// value is never logged or returned to any agent or client.

export const OWNER_PIN_ITEM_ALIAS = "telephony-owner-pin";
export const OWNER_PIN_INTEGRATION_PRINCIPAL = "phone-line:owner-pin";
export const OWNER_PIN_SETTING_KEY = "owner_pin";

type OwnerPinSetting = {
  itemId: string;
  updatedAt: number;
};

/** The telephony bridge's own Vault authority for reading the operator's spoken phone PIN. */
export function ownerPinIntegrationContext(): VaultAuthorizationContext {
  return {
    principalType: "integration",
    principalId: OWNER_PIN_INTEGRATION_PRINCIPAL,
    consumer: OWNER_PIN_INTEGRATION_PRINCIPAL,
    purpose: "verify spoken phone PIN",
  };
}

function ownerPinOperatorContext(purpose: string): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "phone-lines-pin",
    consumer: "phone-lines-pin",
    purpose,
    operator: true,
  };
}

function ownerPinItemMetadata(): VaultItemMetadata {
  return {
    kind: "password",
    title: "Telephony owner PIN",
    description:
      "Spoken phone PIN required before owner tools run on a telephone call. Operator-only; never shared with agents.",
    tags: ["phone-line", OWNER_PIN_ITEM_ALIAS],
    aliases: [OWNER_PIN_ITEM_ALIAS],
    provenance: { sourceType: OWNER_PIN_ITEM_ALIAS },
  };
}

function readOwnerPinSetting(): OwnerPinSetting | undefined {
  const raw = getPhoneLinesSetting(OWNER_PIN_SETTING_KEY);
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const record = raw as { itemId?: unknown; updatedAt?: unknown };
  if (typeof record.itemId !== "string" || !record.itemId.trim()) {
    return undefined;
  }
  const updatedAt = typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) ? record.updatedAt : 0;
  return { itemId: record.itemId.trim(), updatedAt };
}

function isVaultNotFoundError(error: unknown): boolean {
  return error instanceof VaultAccessDeniedError && error.reason === "not_visible";
}

/**
 * Create or rotate the install's spoken phone PIN in the Vault under an
 * operator context, with no agent grants and operator-only sharing. Rotation
 * updates the existing Vault item in place so the item id stays stable.
 * Only falls back to creating a fresh item if the stored item no longer exists
 * (`not_visible`), never on transient errors (P3-4).
 */
export async function setOwnerPin(
  pin: string,
  now: number = Date.now(),
): Promise<{ itemId: string; updatedAt: number }> {
  const service = await getVaultService();
  const operatorCtx = ownerPinOperatorContext("set or rotate telephony owner PIN");
  const metadata = ownerPinItemMetadata();
  const existing = readOwnerPinSetting();
  const material = Buffer.from(pin, "utf8");
  let newlyCreatedId: string | undefined;
  try {
    let itemId: string | undefined;
    if (existing?.itemId) {
      try {
        const rotated = await service.replaceItem(operatorCtx, existing.itemId, { metadata, material });
        itemId = rotated.id;
      } catch (error) {
        if (!isVaultNotFoundError(error)) {
          throw error;
        }
        // Item was deleted externally: mint a fresh one below.
        itemId = undefined;
      }
    }
    if (!itemId) {
      const created = await service.createItem(operatorCtx, {
        metadata,
        material,
        accessMode: "operator-managed",
        initialAccess: "none",
      });
      itemId = created.id;
      newlyCreatedId = created.id;
    }
    try {
      await service.grantItem(operatorCtx, {
        itemId,
        principalType: "integration",
        principalId: OWNER_PIN_INTEGRATION_PRINCIPAL,
        actions: ["use"],
      });
      setPhoneLinesSetting(OWNER_PIN_SETTING_KEY, { itemId, updatedAt: now } satisfies OwnerPinSetting);
    } catch (error) {
      if (newlyCreatedId) {
        await service.deleteItem(operatorCtx, newlyCreatedId, { force: true }).catch(() => {});
      }
      throw error;
    }
    return { itemId, updatedAt: now };
  } finally {
    material.fill(0);
  }
}

/**
 * Remove the install's spoken phone PIN from the Vault and settings.
 * Deletes the Vault item first and fails loudly on non-not-found errors so
 * the Vault item is never orphaned behind a cleared setting (P3-4).
 */
export async function clearOwnerPin(): Promise<{ cleared: boolean }> {
  const existing = readOwnerPinSetting();
  if (!existing?.itemId) {
    deletePhoneLinesSetting(OWNER_PIN_SETTING_KEY);
    return { cleared: false };
  }
  const service = await getVaultService();
  try {
    await service.deleteItem(ownerPinOperatorContext("remove telephony owner PIN"), existing.itemId, { force: true });
  } catch (error) {
    if (!isVaultNotFoundError(error)) {
      throw error;
    }
  }
  deletePhoneLinesSetting(OWNER_PIN_SETTING_KEY);
  return { cleared: true };
}

/**
 * Whether a spoken phone PIN is currently configured, and when it was last set.
 * Never reads or returns the PIN value.
 */
export async function getOwnerPinMetadata(): Promise<{ set: boolean; updatedAt?: number }> {
  const existing = readOwnerPinSetting();
  if (!existing?.itemId) {
    return { set: false };
  }
  try {
    const service = await getVaultService();
    const item = await service.getManagedItem(
      ownerPinOperatorContext("check telephony owner PIN status"),
      existing.itemId,
    );
    if (item.status !== "active") {
      return { set: false };
    }
    return { set: true, ...(existing.updatedAt > 0 ? { updatedAt: existing.updatedAt } : {}) };
  } catch {
    return { set: false };
  }
}

/**
 * Read the operator's spoken phone PIN for verification inside the telephony
 * bridge. Returns undefined (never throws) when unset or unreadable; never
 * logged.
 */
export async function readOwnerPin(): Promise<string | undefined> {
  const existing = readOwnerPinSetting();
  if (!existing?.itemId) {
    return undefined;
  }
  try {
    const service = await getVaultService();
    const material = await service.resolveForIntegration(ownerPinIntegrationContext(), existing.itemId);
    try {
      const value = material.toString("utf8").trim();
      return value || undefined;
    } finally {
      material.fill(0);
    }
  } catch (error) {
    log.warn(`phone PIN: vault item could not be read (${error instanceof Error ? error.message : String(error)})`);
    return undefined;
  }
}
