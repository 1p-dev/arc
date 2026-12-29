/**
 * Operator-only Vault validation and server-side secret reads for router
 * management keys (A-1128-06 Step 4).
 *
 * The router's management key is strictly separate from its inference client
 * API key: it lives in its own operator-managed Vault item, is never granted
 * to agents or models, and is read strictly server-side per proxied request.
 */

import {
  isUserPromptCapturedVaultItem,
  listVaultProvenanceSources,
  vaultItemExposureOf,
} from "../../vault/provenance.js";
import { isProviderApiKeyItem } from "../../vault/provider-key.js";
import { getVaultService } from "../../vault/runtime.js";
import type { VaultService } from "../../vault/service.js";
import type { VaultAuthorizationContext, VaultItemKind, VaultStoredItem } from "../../vault/types.js";

export interface RouterManagementKeySummary {
  id: string;
  name: string;
  title?: string;
}

export type RouterVaultFailureCode =
  | "not_found"
  | "disabled"
  | "unsupported_kind"
  | "unsafe_provenance"
  | "locked"
  | "empty"
  | "placeholder"
  | "unavailable";

/** Common unresolved placeholders that must never be linked or sent as a Bearer management key. */
const PLACEHOLDER_MANAGEMENT_KEY_RE = /^(?:undefined|null|\$\{[^}]*\}|vault:.*)$/iu;

export function isPlaceholderRouterManagementKey(trimmedKey: string): boolean {
  return PLACEHOLDER_MANAGEMENT_KEY_RE.test(trimmedKey);
}

function validateRouterManagementKeyMaterial(
  secret: string,
): { ok: true } | { ok: false; code: "empty" | "placeholder"; message: string } {
  if (!secret) {
    return { ok: false, code: "empty", message: "Router management key is empty: relink it on Accounts & Pools" };
  }
  if (isPlaceholderRouterManagementKey(secret)) {
    return {
      ok: false,
      code: "placeholder",
      message: "Router management key looks like an unresolved placeholder: relink it on Accounts & Pools",
    };
  }
  return { ok: true };
}

/** What the item is, for a confirm step's facts and binding. Never the secret. */
export interface RouterManagementKeyFacts {
  projectId?: string;
  /** The item's kind (`api-key`, `secret-text`, `password`), so a confirm shows what was picked. */
  kind: string;
  /** The item's provenance source type (`agent-import`, `operator-ui`, ...), when it has one. */
  sourceType?: string;
  version: number;
  /** The Vault's opaque equality token for the item's current material: a new secret is a new token. */
  materialFingerprint: string;
}

export type RouterVaultValidationResult =
  | { ok: true; item: RouterManagementKeySummary; facts?: RouterManagementKeyFacts }
  | { ok: false; code: RouterVaultFailureCode; message: string };

/**
 * Which items may serve as a router's management key, by who links it:
 * - `operator-link`: the operator links an item on Admin → Accounts. Only operator and UI provenance (the source types
 *   below), as before.
 * - `owner-held`: a trusted agent links an item the owner already holds, after the confirm step (T-4c1e8a7d2b90, "don't
 *   lock agents down, confirm instead"). Any provenance, an agent's own import included, but only an item of the
 *   chat's own project: the Vault keeps its per-project approvals.
 * - `linked`: an item already linked, checked again for the panel and the usage read. Its provenance was checked when
 *   it was linked (`meta.routerPanel` is server-owned), so only what can change since is checked again.
 * Every mode refuses: an inactive, expiring or unsupported-kind item, a legacy-exposed one, a provider inference key,
 * and an item named for another provider. `operator-link` also refuses a secret-field capture (its own source list);
 * `owner-held` and `linked` take the operator's permanent one (review-750 P1-2).
 */
export type RouterManagementKeyCheck =
  | { mode: "operator-link" }
  /** `noProjectId`: the project an item without one counts as (the default project), so it never passes everywhere. */
  | { mode: "owner-held"; projectId: string; noProjectId: string }
  | { mode: "linked" };

export type RouterVaultReadResult =
  | { ok: true; secret: string }
  | { ok: false; code: RouterVaultFailureCode; message: string };

/** Plain-string secret kinds valid for a CLIProxyAPI management key (rejects bundles, PEM keys, certs, notes). */
export const ALLOWED_MANAGEMENT_KEY_KINDS: ReadonlySet<VaultItemKind> = new Set(["secret-text", "api-key", "password"]);

/** Provenance source types permitted on a router management key (when provenance is present). */
export const ALLOWED_MANAGEMENT_KEY_SOURCE_TYPES: ReadonlySet<string> = new Set([
  "provider-ui-capture",
  "router-panel-ui-capture",
  "operator-ui",
  "manual",
  // An item an operator extension made for its own router (`vault/operator-secrets.ts`, T-992c9b4b8aec).
  "operator-extension",
]);

function routerPanelOperatorContext(purpose: string): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "routers.panel",
    operator: true,
    consumer: "routers.panel",
    purpose,
  };
}

function summaryOf(item: VaultStoredItem): RouterManagementKeySummary {
  const title = item.metadata.title?.trim() || item.id;
  return {
    id: item.id,
    name: title,
    ...(item.metadata.title ? { title: item.metadata.title } : {}),
  };
}

function isVaultLockedError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return /\bvault\b.*\blocked\b/i.test(String(err));
  }
  return err.name === "VaultLockedError" || /\bvault\b.*\blocked\b/i.test(err.message);
}

function classifyVaultError(
  err: unknown,
  itemId: string,
): { ok: false; code: RouterVaultFailureCode; message: string } {
  if (isVaultLockedError(err)) {
    return {
      ok: false,
      code: "locked",
      message: "Vault is locked. Unlock the Vault before using the router management panel.",
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.toLowerCase().includes("not found")) {
    return { ok: false, code: "not_found", message: `Vault item not found: ${itemId}` };
  }
  return {
    ok: false,
    code: "unavailable",
    message: "Vault is currently unavailable.",
  };
}

function hasProviderConsumer(item: VaultStoredItem): boolean {
  return (item.metadata.provenance?.consumers ?? []).some((consumer) => consumer.trim().startsWith("provider:"));
}

function hasDisallowedSourceType(item: VaultStoredItem): string | undefined {
  const provenance = item.metadata.provenance;
  if (!provenance) {
    return undefined;
  }
  const primary = provenance.sourceType?.trim();
  if (primary && !ALLOWED_MANAGEMENT_KEY_SOURCE_TYPES.has(primary)) {
    return primary;
  }
  for (const source of listVaultProvenanceSources(provenance)) {
    const sourceType = source.sourceType.trim();
    if (sourceType && !ALLOWED_MANAGEMENT_KEY_SOURCE_TYPES.has(sourceType)) {
      return sourceType;
    }
  }
  return undefined;
}

/**
 * Validates that a Vault item may serve as a router management key:
 * - exists, is active, and is permanent (no expiry),
 * - has an allowed secret kind (`secret-text`, `api-key`, or `password`),
 * - is not `legacy-exposed` (including implicit env/config/legacy imports),
 * - is not a `user-prompt` capture or provider inference credential,
 * - carries only allowed operator/UI provenance source types, and
 * - if a provider is named in provenance, it must be `"cliproxy"`.
 */
export async function validateRouterManagementKeyVaultItem(
  itemId: string,
  deps: { getService?: () => Promise<VaultService> } = {},
  check: RouterManagementKeyCheck = { mode: "operator-link" },
): Promise<RouterVaultValidationResult> {
  const trimmed = itemId.trim();
  if (!trimmed) {
    return { ok: false, code: "not_found", message: "Vault item id is required" };
  }
  let service: VaultService;
  try {
    service = await (deps.getService ?? getVaultService)();
  } catch (err) {
    return classifyVaultError(err, trimmed);
  }
  let item: VaultStoredItem;
  try {
    item = await service.getManagedItem(routerPanelOperatorContext("validate router management key"), trimmed);
  } catch (err) {
    return classifyVaultError(err, trimmed);
  }
  if (item.status !== "active") {
    return { ok: false, code: "disabled", message: `Vault item is ${item.status}` };
  }
  if (item.expiresAt !== undefined) {
    return {
      ok: false,
      code: "unsafe_provenance",
      message: "Temporary or expiring Vault items cannot be used as a router management key",
    };
  }
  if (!ALLOWED_MANAGEMENT_KEY_KINDS.has(item.metadata.kind)) {
    return {
      ok: false,
      code: "unsupported_kind",
      message: `Vault item kind "${item.metadata.kind}" is not supported for a router management key`,
    };
  }
  if (vaultItemExposureOf(item.metadata) === "legacy-exposed") {
    return {
      ok: false,
      code: "unsafe_provenance",
      message: "Legacy-exposed Vault items cannot be used as a router management key; store a fresh Vault secret",
    };
  }
  // The operator's own secret-field capture is their key, typed by them: an owner-held link (after its confirm) and the
  // reads of a linked key take it (review-750 P1-2, cliproxy-setup's remote router). The operator's Accounts link keeps
  // its own list of sources. Expiring, legacy-exposed, inference and other projects' items stay refused above and below.
  if (isUserPromptCapturedVaultItem(item.metadata) && check.mode === "operator-link") {
    return {
      ok: false,
      code: "unsafe_provenance",
      message: "Prompt-captured Vault items cannot be used as a router management key",
    };
  }
  if (isProviderApiKeyItem(item.metadata) || hasProviderConsumer(item)) {
    return {
      ok: false,
      code: "unsafe_provenance",
      message:
        "Provider inference API keys cannot be linked as a router management key; store a dedicated management key",
    };
  }
  if (check.mode === "owner-held" && (item.projectId ?? check.noProjectId) !== check.projectId) {
    return {
      ok: false,
      code: "unsafe_provenance",
      message: "This Vault item belongs to another project; only an item of this chat's project can be linked here",
    };
  }
  const disallowedSource = check.mode === "operator-link" ? hasDisallowedSourceType(item) : undefined;
  if (disallowedSource) {
    return {
      ok: false,
      code: "unsafe_provenance",
      message: `Vault item provenance "${disallowedSource}" is not supported for a router management key`,
    };
  }
  const namedProvider = item.metadata.provenance?.provider?.trim().toLowerCase();
  if (namedProvider && namedProvider !== "cliproxy") {
    return {
      ok: false,
      code: "unsafe_provenance",
      message: `Vault item belongs to provider "${namedProvider}" and cannot be linked as a router management key`,
    };
  }
  if (check.mode !== "linked") {
    let material: Buffer;
    try {
      material = await service.readManagedMaterialForValidation(
        routerPanelOperatorContext("validate router management key material"),
        item.id,
      );
    } catch (err) {
      return classifyVaultError(err, item.id);
    }
    try {
      const secret = material.toString("utf8").trim(); // secret-scan-ok -- decrypted Vault buffer validated server-side
      const materialCheck = validateRouterManagementKeyMaterial(secret);
      if (!materialCheck.ok) {
        return materialCheck;
      }
    } finally {
      material.fill(0);
    }
  }
  const sourceType = item.metadata.provenance?.sourceType?.trim();
  return {
    ok: true,
    item: summaryOf(item),
    facts: {
      ...(item.projectId ? { projectId: item.projectId } : {}),
      kind: item.metadata.kind,
      ...(sourceType ? { sourceType } : {}),
      version: item.currentVersion,
      materialFingerprint: item.materialFingerprint,
    },
  };
}

/**
 * Reads the plaintext management key strictly server-side, returning a trimmed
 * string and zeroing the intermediate Buffer in `finally`. Never throws on
 * locked or unavailable Vault state; callers receive a structured failure.
 */
export async function readRouterManagementKeySecret(
  itemId: string,
  deps: {
    getService?: () => Promise<VaultService>;
    /** What the read is for, as the Vault's audit records it. Defaults to the panel proxy's request. */
    purpose?: string;
  } = {},
): Promise<RouterVaultReadResult> {
  // The item was checked for its provenance when it was linked; check what can change since.
  const validation = await validateRouterManagementKeyVaultItem(itemId, deps, { mode: "linked" });
  if (!validation.ok) {
    return { ok: false, code: validation.code, message: validation.message };
  }
  let service: VaultService;
  try {
    service = await (deps.getService ?? getVaultService)();
  } catch (err) {
    return classifyVaultError(err, validation.item.id);
  }
  let material: Buffer;
  try {
    material = await service.readManagedMaterialForValidation(
      routerPanelOperatorContext(deps.purpose ?? "proxy router management UI request"),
      validation.item.id,
    );
  } catch (err) {
    return classifyVaultError(err, validation.item.id);
  }
  try {
    const secret = material.toString("utf8").trim(); // secret-scan-ok -- decrypted Vault buffer read server-side
    const materialCheck = validateRouterManagementKeyMaterial(secret);
    if (!materialCheck.ok) {
      return materialCheck;
    }
    return { ok: true, secret };
  } finally {
    material.fill(0);
  }
}
