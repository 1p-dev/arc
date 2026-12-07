/**
 * Operator-held secrets an operator extension makes and removes (router for hosted customers, T-992c9b4b8aec).
 *
 * `generateOperatorSecret` makes a `secret-text` item owned by the operator, with no agent, project or integration
 * granted use (`initialAccess: "none"`), stamped `operator-extension` with a source id scoped to the extension. Its
 * value is handed back once, in process, to the extension that asked, which writes it where its service reads it (the
 * router's own config). It is never logged, never put in an error and never put in any other result: only the ref is
 * kept. An item that already exists is answered with its ref alone; its value is never given again.
 *
 * `deleteOperatorSecret` removes only an item the same extension made, and refuses while anything still references it.
 *
 * The caller's operator check is the bridge's (`gateway/host-apps-operator.ts`); this module trusts `pluginId`. The
 * grants above decide what agents and integrations may use; they do not keep the item from code inside the gateway's
 * process, which shares the live Vault (`vault/runtime.ts`).
 */

import type {
  HostAppSecretDeleteResult,
  HostAppSecretGenerateParams,
  HostAppSecretGenerateResult,
  HostAppVaultRef,
} from "../plugins/host-apps-bridge.js";
import { generateVaultSecretValue, type VaultGenerateFormat } from "./generate.js";
import { getVaultService } from "./runtime.js";
import { VaultItemInUseError, type VaultService } from "./service.js";
import type { VaultAuthorizationContext, VaultStoredItem } from "./types.js";

/** Provenance source type of an item an operator extension made (allowed as a router management key). */
export const OPERATOR_EXTENSION_SOURCE_TYPE = "operator-extension";

const SOURCE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ALLOWED_FORMATS: ReadonlySet<VaultGenerateFormat> = new Set(["hex", "base64url", "alphanumeric"]);
const MIN_LENGTH = 16;
const MAX_LENGTH = 256;
const DEFAULT_LENGTH = 48;

export type OperatorSecretDeps = {
  service?: VaultService;
  generate?: (spec: { length: number; format: VaultGenerateFormat }) => string;
};

/** The operator context an extension's own items are made and removed under. */
function extensionContext(pluginId: string): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: `operator-extension:${pluginId}`,
    operator: true,
    consumer: `operator-extension:${pluginId}`,
    purpose: "an operator extension's own secret",
  };
}

/** The provenance source id, scoped to the extension so two extensions never share an item. */
export function operatorSecretSourceId(pluginId: string, sourceId: string): string {
  return `${OPERATOR_EXTENSION_SOURCE_TYPE}:${pluginId}:${sourceId}`;
}

function refOf(item: VaultStoredItem): HostAppVaultRef {
  return { source: "vault", provider: "player-one", id: item.id };
}

function itemIdOf(ref: unknown): string {
  if (typeof ref === "string") {
    return ref.trim();
  }
  if (ref && typeof ref === "object" && !Array.isArray(ref)) {
    const candidate = ref as Record<string, unknown>;
    if ((candidate.source === undefined || candidate.source === "vault") && typeof candidate.id === "string") {
      return candidate.id.trim();
    }
  }
  return "";
}

/** A Vault failure as a refusal, with no detail that could carry material. */
function vaultUnavailable(action: string, error: unknown): { ok: false; code: "vault_unavailable"; message: string } {
  const name = error instanceof Error ? error.name : "Error";
  return { ok: false, code: "vault_unavailable", message: `The Vault could not ${action} (${name}).` };
}

function ownedBy(item: VaultStoredItem, pluginId: string): boolean {
  const provenance = item.metadata.provenance;
  return (
    provenance?.sourceType === OPERATOR_EXTENSION_SOURCE_TYPE &&
    typeof provenance.sourceId === "string" &&
    provenance.sourceId.startsWith(`${OPERATOR_EXTENSION_SOURCE_TYPE}:${pluginId}:`)
  );
}

/**
 * Whether the Vault item `itemId` is one `pluginId` made with `generateOperatorSecret`: `"unavailable"` when the
 * Vault can't be read. Used to keep the extension's router disconnect to a router it set up itself.
 */
export async function isOperatorSecretOwnedBy(
  pluginId: string,
  itemId: string,
  deps: OperatorSecretDeps = {},
): Promise<boolean | "unavailable"> {
  const id = itemId.trim();
  if (!id) {
    return false;
  }
  try {
    const service = deps.service ?? (await getVaultService());
    const item = (await service.listItems(extensionContext(pluginId))).find((candidate) => candidate.id === id);
    return item !== undefined && ownedBy(item, pluginId);
  } catch {
    return "unavailable";
  }
}

export async function generateOperatorSecret(
  pluginId: string,
  params: HostAppSecretGenerateParams,
  deps: OperatorSecretDeps = {},
): Promise<HostAppSecretGenerateResult> {
  const name = typeof params?.name === "string" ? params.name.trim() : "";
  const sourceId = typeof params?.sourceId === "string" ? params.sourceId.trim() : "";
  if (!name || name.length > 200) {
    return { ok: false, code: "invalid_params", message: "name is required (at most 200 characters)" };
  }
  if (!SOURCE_ID_RE.test(sourceId)) {
    return { ok: false, code: "invalid_params", message: "sourceId must match /^[a-z0-9][a-z0-9._-]{0,63}$/" };
  }
  const length = params.length ?? DEFAULT_LENGTH;
  if (!Number.isSafeInteger(length) || length < MIN_LENGTH || length > MAX_LENGTH) {
    return {
      ok: false,
      code: "invalid_params",
      message: `length must be an integer from ${MIN_LENGTH} to ${MAX_LENGTH}`,
    };
  }
  const format = params.format ?? "hex";
  if (!ALLOWED_FORMATS.has(format)) {
    return { ok: false, code: "invalid_params", message: "format must be hex, base64url or alphanumeric" };
  }
  const context = extensionContext(pluginId);
  const scopedSourceId = operatorSecretSourceId(pluginId, sourceId);
  let service: VaultService;
  try {
    service = deps.service ?? (await getVaultService());
    const existing = await service.findImportedItem(context, scopedSourceId);
    if (existing) {
      return { ok: true, created: false, ref: refOf(existing) };
    }
  } catch (error) {
    return vaultUnavailable("be read", error);
  }
  const value = (deps.generate ?? generateVaultSecretValue)({ length, format });
  const material = Buffer.from(value, "utf8");
  let item: VaultStoredItem;
  try {
    item = await service.createItem(context, {
      metadata: {
        kind: "secret-text",
        title: name,
        description: `Made by the operator extension ${pluginId} for its own use. No agent holds it.`,
        tags: ["operator-extension", pluginId],
        aliases: [],
        provenance: {
          sourceType: OPERATOR_EXTENSION_SOURCE_TYPE,
          sourceId: scopedSourceId,
          sourceName: name,
          importedAt: Date.now(),
        },
      },
      material,
      initialAccess: "none",
    });
  } catch (error) {
    return vaultUnavailable("store the item", error);
  } finally {
    material.fill(0);
  }
  return { ok: true, created: true, ref: refOf(item), value };
}

export async function deleteOperatorSecret(
  pluginId: string,
  ref: HostAppVaultRef | string,
  deps: OperatorSecretDeps = {},
): Promise<HostAppSecretDeleteResult> {
  const itemId = itemIdOf(ref);
  if (!itemId) {
    return { ok: false, code: "invalid_params", message: "ref must be a Vault ref or an item id" };
  }
  const context = extensionContext(pluginId);
  let service: VaultService;
  let item: VaultStoredItem | undefined;
  try {
    service = deps.service ?? (await getVaultService());
    item = (await service.listItems(context)).find((candidate) => candidate.id === itemId);
  } catch (error) {
    return vaultUnavailable("be read", error);
  }
  if (!item) {
    return { ok: true, removed: false };
  }
  if (!ownedBy(item, pluginId)) {
    return { ok: false, code: "not_owner", message: `Vault item ${itemId} was not made by this extension.` };
  }
  try {
    await service.deleteItem(context, itemId);
  } catch (error) {
    if (error instanceof VaultItemInUseError) {
      return {
        ok: false,
        code: "in_use",
        message: `Vault item ${itemId} is still in use (for example linked as a router's management key); disconnect first.`,
      };
    }
    return vaultUnavailable("delete the item", error);
  }
  return { ok: true, removed: true };
}
