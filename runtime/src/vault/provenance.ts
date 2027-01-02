import { LEGACY_CONFIG_VAULT_SOURCE_TYPE } from "../canon/legacy-names.js";
import { PLAYER_ONE_PLAN_SOURCE_TYPE } from "../canon/player-one-plans.js";
import {
  isPlatformManagedVaultItem,
  isPlatformSignInCustodyVaultItem,
  MANAGED_INFRASTRUCTURE_SOURCE_TYPE,
  PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE,
} from "./managed-items.js";
import type { VaultItemExposure, VaultItemMetadata, VaultItemProvenance, VaultItemProvenanceSource } from "./types.js";

function normalizedSource(source: VaultItemProvenanceSource): VaultItemProvenanceSource | undefined {
  const sourceType = source.sourceType.trim();
  const sourceId = source.sourceId.trim();
  const sourceName = source.sourceName?.trim() || undefined;
  if (!sourceType || !sourceId) {
    return undefined;
  }
  return { sourceType, sourceId, sourceName };
}

export function listVaultProvenanceSources(provenance: VaultItemProvenance | undefined): VaultItemProvenanceSource[] {
  if (!provenance) {
    return [];
  }
  const candidates: VaultItemProvenanceSource[] = [];
  if (provenance.sourceId?.trim() && provenance.sourceType.trim()) {
    candidates.push({
      sourceType: provenance.sourceType,
      sourceId: provenance.sourceId,
      sourceName: provenance.sourceName,
    });
  }
  candidates.push(...(provenance.sources ?? []));
  const unique = new Map<string, VaultItemProvenanceSource>();
  for (const candidate of candidates) {
    const source = normalizedSource(candidate);
    if (source && !unique.has(source.sourceId)) {
      unique.set(source.sourceId, source);
    }
  }
  return [...unique.values()];
}

/** The provenance source type a browser capture for a user_prompt secret field writes. */
export const USER_PROMPT_CAPTURE_SOURCE_TYPE = "user-prompt";

/**
 * The provenance source type written exclusively by the operator Connections page when binding an existing
 * owner-captured Vault client to custom OAuth endpoints. Accepted only by custom-oauth (never by
 * `hasUserPromptCaptureSource` or any other connection adapter) and protected as operator-only on metadata edits.
 */
export const CUSTOM_OAUTH_BOUND_SOURCE_TYPE = "custom-oauth-bound";

/**
 * The provenance source type of a router client key the gateway made itself (`providers` action=connect_router,
 * T-ed83194ae649). Such an item names one provider and one `boundEndpoint`, is granted to no agent, and goes to no other
 * endpoint (`provider-credential-destination.ts`). Only the gateway writes it: an agent's metadata edit to it, or to
 * `boundEndpoint`, is the operator's alone.
 */
export const ROUTER_MINTED_SOURCE_TYPE = "router-minted";

/**
 * Provenance source types and tags written exclusively by `VaultService.mintBackupPassphrase`
 * and `VaultService.storeBackupMoveCode` (`backup/agent-tools/export-vault.ts`, D-1207).
 * Only items carrying BOTH a backup-code `sourceType` and its matching tag may be revealed
 * to the signed-in operator via `backup.export.revealCode`. No caller may create, edit,
 * replace, or restore an item into either `sourceType`.
 */
export const BACKUP_EXPORT_SOURCE_TYPE = "backup-export";
export const BACKUP_MOVE_SOURCE_TYPE = "backup-move";
export const BACKUP_UNLOCK_CODE_TAG = "backup-unlock-code";
export const BACKUP_MOVE_CODE_TAG = "backup-move-code";

const BACKUP_CODE_SOURCE_TYPES: ReadonlySet<string> = new Set([BACKUP_EXPORT_SOURCE_TYPE, BACKUP_MOVE_SOURCE_TYPE]);

const REVEAL_AUDIT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REVEAL_AUDIT_SAFE_SHORT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const REVEAL_AUDIT_SAFE_DETAIL_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** Normalizes a refusal code for `backup_code_reveal` audit rows, preserving exact caller codes. */
export function normalizeRevealRefusalDetailCode(code: unknown): string {
  if (typeof code !== "string") {
    return "refused";
  }
  const trimmed = code.trim();
  return REVEAL_AUDIT_SAFE_DETAIL_CODE_RE.test(trimmed) ? trimmed : "refused";
}

/**
 * Validates and bounds an item id for `backup_code_reveal` refusal audit rows.
 * Accepts a strict UUID directly (real Vault item ids are UUIDs; 32-char
 * base64url passphrases, move codes, tokens, and hostile strings never match),
 * or resolves a safe short id only when it names an existing Vault item.
 * Returns `undefined` for anything else so hostile or secret-like inputs are
 * never echoed into `vault_audit`.
 */
export function sanitizeRevealAuditItemId(
  raw: unknown,
  resolveExistingItemId?: (candidate: string) => string | undefined,
): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  if (REVEAL_AUDIT_UUID_RE.test(trimmed)) {
    return trimmed;
  }
  if (resolveExistingItemId && REVEAL_AUDIT_SAFE_SHORT_ID_RE.test(trimmed)) {
    const resolved = resolveExistingItemId(trimmed);
    if (resolved && (REVEAL_AUDIT_UUID_RE.test(resolved) || REVEAL_AUDIT_SAFE_SHORT_ID_RE.test(resolved))) {
      return resolved;
    }
  }
  return undefined;
}

/** True when an item's primary or secondary provenance claims to be a minted backup code. */
export function hasBackupCodeSourceType(metadata: Pick<VaultItemMetadata, "provenance">): boolean {
  const provenance = metadata.provenance;
  if (!provenance) {
    return false;
  }
  if (BACKUP_CODE_SOURCE_TYPES.has(provenance.sourceType.trim())) {
    return true;
  }
  return (provenance.sources ?? []).some((source) => BACKUP_CODE_SOURCE_TYPES.has(source.sourceType.trim()));
}

/** True only for a Vault item minted as a backup unlock code or move code (both sourceType and tag match). */
export function isBackupCodeVaultItem(metadata: Pick<VaultItemMetadata, "provenance" | "tags">): boolean {
  const sourceType = metadata.provenance?.sourceType.trim();
  const tags = metadata.tags ?? [];
  if (sourceType === BACKUP_EXPORT_SOURCE_TYPE) {
    return tags.includes(BACKUP_UNLOCK_CODE_TAG);
  }
  if (sourceType === BACKUP_MOVE_SOURCE_TYPE) {
    return tags.includes(BACKUP_MOVE_CODE_TAG);
  }
  return false;
}

/** Strips minted backup-code provenance from archive-imported Vault items so a backup cannot plant a revealable item. */
export function stripBackupCodeProvenance(metadata: VaultItemMetadata): VaultItemMetadata {
  if (!hasBackupCodeSourceType(metadata) || !metadata.provenance) {
    return metadata;
  }
  const provenance = metadata.provenance;
  const remainingSources = (provenance.sources ?? []).filter(
    (source) => !BACKUP_CODE_SOURCE_TYPES.has(source.sourceType.trim()),
  );
  const nextSourceType = BACKUP_CODE_SOURCE_TYPES.has(provenance.sourceType.trim())
    ? "backup-restored"
    : provenance.sourceType;
  return {
    ...metadata,
    provenance: {
      ...provenance,
      sourceType: nextSourceType,
      ...(provenance.sources ? { sources: remainingSources } : {}),
    },
  };
}

/**
 * The tags a user_prompt capture writes beside its provenance. They are labels for search, never proof: an agent's
 * import could once carry them (`exec` `vaultImport` tags), so a check reads `hasUserPromptCaptureSource` instead,
 * an agent's import refuses them, and adding one to an item that is not a capture is the operator's alone.
 */
export const USER_PROMPT_CAPTURE_TAGS: readonly string[] = ["user-prompt", "user-supplied"];

/** The capture tags among these, as the store keeps them (trimmed). */
export function captureTagsIn(tags: readonly string[] | undefined): string[] {
  return (tags ?? []).map((tag) => tag.trim()).filter((tag) => USER_PROMPT_CAPTURE_TAGS.includes(tag));
}

/**
 * An agent's import named a tag only a user_prompt capture writes. The tags are labels, not proof (the capture's
 * provenance is), but an imported item wearing them would read as typed by the user, so the import is refused
 * before it is stored rather than silently relabelled.
 */
export class VaultReservedTagError extends Error {
  readonly tags: string[];

  constructor(tags: string[]) {
    super(
      `Vault import cannot carry the tag${tags.length === 1 ? "" : "s"} ${tags.map((tag) => `"${tag}"`).join(", ")}: only a secure browser capture writes ${tags.length === 1 ? "it" : "them"}. Choose other tags.`,
    );
    this.name = "VaultReservedTagError";
    this.tags = tags;
  }
}

/** Refuse an agent's import that names a capture tag (`USER_PROMPT_CAPTURE_TAGS`). */
export function assertNoReservedImportTags(tags: readonly string[] | undefined): void {
  const reserved = [...new Set(captureTagsIn(tags))];
  if (reserved.length > 0) {
    throw new VaultReservedTagError(reserved);
  }
}

/**
 * Was this item created by a user_prompt capture, the gateway's secure browser form? The primary provenance source
 * says so, and only the capture route writes it (an agent's import writes `agent-import`; relabelling a source to it
 * is operator-only, `operatorOnlyMetadataChange`). Tags are not read: an agent chooses those. The connection setups
 * (Google Workspace, Microsoft 365, the bring-your-own-app drives) take a client secret only from such an item.
 */
export function hasUserPromptCaptureSource(metadata: Pick<VaultItemMetadata, "provenance">): boolean {
  return metadata.provenance?.sourceType.trim() === USER_PROMPT_CAPTURE_SOURCE_TYPE;
}

/**
 * Was this item's material typed into a user_prompt secret field?
 *
 * The user chose that field precisely so the agent never sees the value, so
 * such an item is write-only for the model whatever kind the prompt named; the
 * service refuses every model read on it and never issues a read grant for it.
 * The marker is the provenance the capture wrote, and the service keeps it on
 * the item for life (`#requireMetadataTransition`), so a later metadata edit
 * cannot turn a captured note into a readable one.
 */
export function isUserPromptCapturedVaultItem(metadata: VaultItemMetadata): boolean {
  const provenance = metadata.provenance;
  if (!provenance) {
    return false;
  }
  return (
    provenance.sourceType.trim() === USER_PROMPT_CAPTURE_SOURCE_TYPE ||
    listVaultProvenanceSources(provenance).some((source) => source.sourceType === USER_PROMPT_CAPTURE_SOURCE_TYPE)
  );
}

export function hasVaultProvenanceSource(metadata: VaultItemMetadata, sourceId: string, sourceType?: string): boolean {
  const normalizedId = sourceId.trim();
  const normalizedType = sourceType?.trim();
  if (!normalizedId) {
    return false;
  }
  return listVaultProvenanceSources(metadata.provenance).some(
    (source) =>
      source.sourceId === normalizedId && (normalizedType === undefined || source.sourceType === normalizedType),
  );
}

export function mergeVaultProvenanceSources(
  ...groups: Array<readonly VaultItemProvenanceSource[]>
): VaultItemProvenanceSource[] {
  const unique = new Map<string, VaultItemProvenanceSource>();
  for (const source of groups.flat()) {
    const normalized = normalizedSource(source);
    if (normalized && !unique.has(normalized.sourceId)) {
      unique.set(normalized.sourceId, normalized);
    }
  }
  return [...unique.values()];
}

export function removeVaultProvenanceSource(metadata: VaultItemMetadata, sourceId: string): VaultItemMetadata {
  const provenance = metadata.provenance;
  if (!provenance) {
    return metadata;
  }
  const sources = listVaultProvenanceSources(provenance).filter((source) => source.sourceId !== sourceId);
  const primary = sources[0];
  if (!primary) {
    return { ...metadata, provenance: undefined };
  }
  return {
    ...metadata,
    provenance: {
      ...provenance,
      sourceType: primary.sourceType,
      sourceId: primary.sourceId,
      sourceName: primary.sourceName,
      sources,
    },
  };
}

/**
 * An item's exposure when its metadata names none: an environment or config import is `legacy-exposed` (a model may
 * have read it), anything else `secure-only`. The store writes it so (`store.ts`).
 */
export function vaultItemExposureOf(metadata: VaultItemMetadata): VaultItemExposure {
  if (metadata.exposure) {
    return metadata.exposure;
  }
  const sourceType = metadata.provenance?.sourceType;
  return sourceType === "process-env" ||
    sourceType === "config-env" ||
    sourceType === "player-one-config" ||
    sourceType === LEGACY_CONFIG_VAULT_SOURCE_TYPE ||
    sourceType?.startsWith("legacy-")
    ? "legacy-exposed"
    : "secure-only";
}

/** Where an item came from when that makes it the platform's (`managed-items.ts`). */
const PLATFORM_SOURCE_TYPES: ReadonlySet<string> = new Set([
  PLAYER_ONE_PLAN_SOURCE_TYPE,
  MANAGED_INFRASTRUCTURE_SOURCE_TYPE,
  PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE,
]);

/** Where an item came from when that makes it a provider's own: its card on Accounts, or a link to it there. */
export const PROVIDER_OWN_SOURCE_TYPES: ReadonlySet<string> = new Set(["provider-ui-capture", "provider-connect"]);

/**
 * Why a metadata change is the operator's alone, or undefined when an agent may make it. What an item says about where
 * it came from decides whether it links to a provider's account where only attributed items link (GitHub Copilot's
 * `attributedKeysOnly`, `provider-credential-destination.ts`), so an agent never writes it (re-review of lane O, B):
 *
 * - `provider`: naming a provider where the item named none, or a different one;
 * - `source`: saying the item was typed on a provider's card or linked to it on Accounts, or typed into a user_prompt
 *   capture form (the proof the connection setups read, `hasUserPromptCaptureSource`); or saying, or ceasing to say,
 *   that the platform owns it (a Player One AI plan's key, an infrastructure key: `isPlatformManagedVaultItem`), which
 *   keeps it out of backups and the fresh check and away from every account link;
 * - `tag`: adding a capture tag (`USER_PROMPT_CAPTURE_TAGS`) to an item that is not a capture;
 * - `exposure`: changing whether a model may have read it (the default an import gets included);
 * - `source` too: making an item a gateway-made router key, or changing the one endpoint such a key is bound to.
 *
 * Dropping a provider, which only narrows, stays open. Linking an item on Accounts writes all three, as the operator,
 * after the destination check (`provider-credentials.ts`).
 */
export function operatorOnlyMetadataChange(
  before: VaultItemMetadata,
  after: VaultItemMetadata,
): "provider" | "source" | "tag" | "exposure" | undefined {
  const named = before.provenance?.provider?.trim() || undefined;
  const next = after.provenance?.provider?.trim() || undefined;
  if (next && next !== named) {
    return "provider";
  }
  const sourceBefore = before.provenance?.sourceType;
  const sourceAfter = after.provenance?.sourceType;
  if (
    sourceAfter !== sourceBefore &&
    (PROVIDER_OWN_SOURCE_TYPES.has(sourceAfter ?? "") ||
      sourceAfter?.trim() === USER_PROMPT_CAPTURE_SOURCE_TYPE ||
      sourceAfter?.trim() === CUSTOM_OAUTH_BOUND_SOURCE_TYPE ||
      sourceAfter?.trim() === ROUTER_MINTED_SOURCE_TYPE ||
      BACKUP_CODE_SOURCE_TYPES.has(sourceAfter?.trim() ?? "") ||
      BACKUP_CODE_SOURCE_TYPES.has(sourceBefore?.trim() ?? "") ||
      PLATFORM_SOURCE_TYPES.has(sourceAfter?.trim() ?? "") ||
      PLATFORM_SOURCE_TYPES.has(sourceBefore?.trim() ?? ""))
  ) {
    return "source";
  }
  if ((after.provenance?.boundEndpoint ?? "") !== (before.provenance?.boundEndpoint ?? "")) {
    return "source";
  }
  if (isPlatformManagedVaultItem(before) !== isPlatformManagedVaultItem(after)) {
    return "source";
  }
  const beforeSignInCustody = isPlatformSignInCustodyVaultItem(before);
  const afterSignInCustody = isPlatformSignInCustodyVaultItem(after);
  if (beforeSignInCustody !== afterSignInCustody) {
    return "source";
  }
  if (beforeSignInCustody) {
    if (
      (after.provenance?.sourceType ?? "").trim() !== (before.provenance?.sourceType ?? "").trim() ||
      (after.provenance?.sourceId ?? "").trim() !== (before.provenance?.sourceId ?? "").trim() ||
      (after.provenance?.sourceName ?? "").trim() !== (before.provenance?.sourceName ?? "").trim() ||
      (after.provenance?.accountHint ?? "").trim() !== (before.provenance?.accountHint ?? "").trim() ||
      JSON.stringify(after.provenance?.consumers ?? []) !== JSON.stringify(before.provenance?.consumers ?? [])
    ) {
      return "source";
    }
  }
  if (!hasUserPromptCaptureSource(after)) {
    const had = new Set(captureTagsIn(before.tags));
    if (captureTagsIn(after.tags).some((tag) => !had.has(tag))) {
      return "tag";
    }
  }
  if (vaultItemExposureOf(after) !== vaultItemExposureOf(before)) {
    return "exposure";
  }
  return undefined;
}
