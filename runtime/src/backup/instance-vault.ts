// The vault half of the `instance` bundle: vault items out of a full backup and
// back into a fresh instance.
//
// With secrets ticked, and only then, every item leaves the vault with its
// metadata, current material and grants as one line of
// `instance/vault/items.jsonl` (`VaultItemExport`), inside a part that is age
// encrypted (part-encryption.ts). On restore the lines go back through the
// vault's own owner call, `VaultStore.importItem`, which keeps each id, so every
// `vault:{id}` reference in the restored config resolves unchanged, and
// re-encrypts the material under the target's own key. The key ring never
// travels, and platform-managed credentials neither leave nor land: the target
// keeps its own. Unticked, the manifest names each item by title and kind,
// without material, so the Finish setting up checklist can list what to
// re-enter.
//
// This is the vault's first way out. Material is read one item at a time,
// zeroed as soon as it is encoded, never logged, and every item read and
// written is in the vault's own audit (`backup_export`, `backup_import`).

import { createHash } from "node:crypto";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isPlatformManagedVaultItem } from "../vault/managed-items.js";
import type { VaultService } from "../vault/service.js";
import type { VaultItemImportResult } from "../vault/store.js";
import {
  VAULT_ITEM_KINDS,
  type VaultAction,
  type VaultAuthorizationContext,
  type VaultPrincipalType,
} from "../vault/types.js";
import {
  INSTANCE_ARCHIVE_PATHS,
  type InstanceBundle,
  type OmittedVaultItem,
  type VaultGrantExport,
  type VaultItemExport,
} from "./full-contracts.js";
import { isOwnInstallFoldVaultItem, ownInstallFoldCredentialId } from "./own-fold-vault-item.js";

const log = createSubsystemLogger("backup");

/** The actor the backup reads and writes the vault as: the operator, never an agent. */
const BACKUP_VAULT_CONTEXT: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "system:backup",
  operator: true,
  consumer: "backup",
  purpose: "full backup and restore of the vault",
};

/** The vault service, loaded on first use so the backup graph does not carry the vault stack until a full backup needs it. */
async function defaultVaultService(): Promise<VaultService> {
  const { getVaultService } = await import("../vault/runtime.js");
  return getVaultService();
}

/** The vault export for the `instance` bundle. */
export interface VaultExport {
  /** Where the lines go in the archive. */
  archivePath: typeof INSTANCE_ARCHIVE_PATHS.vault;
  /** The JSON lines, one `VaultItemExport` each. The caller appends them to the part and then zeroes this buffer. */
  data: Buffer;
  /** Items exported. */
  itemCount: number;
  /** SHA-256 of `data`, for `InstanceBundle.vault`. */
  sha256: string;
}

/**
 * Exports every vault item except platform-managed credentials. Refuses
 * (`vault_export_requires_encryption`) unless secrets were ticked and the
 * parts are encrypted: vault material never goes into a plain archive.
 */
export async function exportVaultItems(options: {
  includeSecrets: boolean;
  encrypted: boolean;
  service?: VaultService;
}): Promise<VaultExport> {
  if (!options.includeSecrets || !options.encrypted) {
    throw new Error("vault_export_requires_encryption");
  }
  const service = options.service ?? (await defaultVaultService());
  const now = Date.now();
  const lines: Buffer[] = [];
  try {
    for await (const { item, material, grants } of service.exportItemsForBackup(BACKUP_VAULT_CONTEXT)) {
      let materialBase64: string;
      try {
        materialBase64 = material.toString("base64");
      } finally {
        material.fill(0);
      }
      const record: VaultItemExport = {
        id: item.id,
        ...(item.projectId ? { projectId: item.projectId } : {}),
        accessMode: item.accessMode,
        metadata: item.metadata,
        materialBase64,
        ...(item.expiresAt !== undefined ? { expiresAt: item.expiresAt } : {}),
        grants: grants
          .filter((grant) => grant.expiresAt === undefined || grant.expiresAt > now)
          .map(
            (grant): VaultGrantExport => ({
              principalType: grant.principalType,
              ...(grant.principalId ? { principalId: grant.principalId } : {}),
              ...(grant.projectId ? { projectId: grant.projectId } : {}),
              effect: grant.effect,
              actions: [...grant.actions],
              ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}),
            }),
          ),
        status: item.status === "disabled" ? "disabled" : "active",
        creator: { ...item.creator },
      };
      lines.push(Buffer.from(`${JSON.stringify(record)}\n`, "utf8"));
    }
    const data = Buffer.concat(lines);
    return {
      archivePath: INSTANCE_ARCHIVE_PATHS.vault,
      data,
      itemCount: lines.length,
      sha256: createHash("sha256").update(data).digest("hex"),
    };
  } finally {
    for (const line of lines) {
      line.fill(0);
    }
  }
}

/**
 * The vault items an unticked backup leaves out, by title and kind, for the
 * manifest's `omitted.vaultItems` and the Finish setting up checklist. No
 * material is read. Platform-managed credentials and this install's own
 * `FOLD_URL`/`FOLD_TOKEN` endpoint credential are not listed: the target
 * reconciles its own from its environment.
 */
export async function listOmittedVaultItems(
  options: { service?: VaultService; ownFoldCredentialId?: string | null } = {},
): Promise<OmittedVaultItem[]> {
  const service = options.service ?? (await defaultVaultService());
  const ownFoldId =
    options.ownFoldCredentialId !== undefined ? options.ownFoldCredentialId : ownInstallFoldCredentialId();
  const items = await service.listItems(BACKUP_VAULT_CONTEXT);
  return items
    .filter(
      (item) => !isPlatformManagedVaultItem(item.metadata) && !isOwnInstallFoldVaultItem(item.metadata, ownFoldId),
    )
    .map((item) => ({ id: item.id, title: item.metadata.title, kind: item.metadata.kind }));
}

/**
 * The `instance` packer's vault step: the whole body of lane 1's
 * `packInstanceVault` call point. Ticked, the items go into the part through
 * `append` at their archive path, and the buffer is zeroed once appended;
 * ticked without encryption is refused (a passphrase is mandatory with
 * secrets). Unticked, the items are listed by title and kind for the
 * checklist; a vault that cannot be read then yields an empty list and a
 * warning rather than failing the rest of the backup.
 */
export async function packVaultForBackup(params: {
  includeSecrets: boolean;
  encrypted: boolean;
  /** Appends one entry to the part being written; resolves once the entry is consumed. */
  append: (archivePath: string, data: Buffer) => Promise<void>;
  service?: VaultService;
}): Promise<{ vault: InstanceBundle["vault"]; omittedVaultItems: OmittedVaultItem[] }> {
  if (!params.includeSecrets) {
    try {
      return { vault: null, omittedVaultItems: await listOmittedVaultItems({ service: params.service }) };
    } catch (error) {
      log.warn(
        `vault items could not be listed for the checklist: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { vault: null, omittedVaultItems: [] };
    }
  }
  const exported = await exportVaultItems({
    includeSecrets: true,
    encrypted: params.encrypted,
    service: params.service,
  });
  try {
    await params.append(exported.archivePath, exported.data);
  } finally {
    exported.data.fill(0);
  }
  return {
    vault: { archivePath: exported.archivePath, itemCount: exported.itemCount, sha256: exported.sha256 },
    omittedVaultItems: [],
  };
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

/** Why an item was not restored. */
export type VaultItemSkipReason = "exists" | "managed" | "invalid";

/** What `importVaultItems` did. */
export interface VaultImportSummary {
  /** Items restored under their source ids. */
  imported: number;
  /** Items left out, the sum of `skippedItems`. */
  skipped: number;
  /** Each item left out and why, for the Finish setting up checklist. Never material. */
  skippedItems: Array<{ id: string; title: string; reason: VaultItemSkipReason }>;
}

/**
 * Restores vault items through the vault's owner call, live, before the
 * restart. An id the target already holds is left alone, a platform-managed
 * credential or an item matching solely this install's own Fold environment
 * credential provenance is never written, and an item the vault refuses is
 * reported and skipped; none of these stops the rest. Each item's material is
 * zeroed once written.
 */
export async function importVaultItems(
  items: VaultItemExport[],
  options: { service?: VaultService; ownFoldCredentialId?: string | null } = {},
): Promise<VaultImportSummary> {
  const service = options.service ?? (await defaultVaultService());
  const ownFoldId =
    options.ownFoldCredentialId !== undefined ? options.ownFoldCredentialId : ownInstallFoldCredentialId();
  const summary: VaultImportSummary = { imported: 0, skipped: 0, skippedItems: [] };
  for (const item of items) {
    if (isOwnInstallFoldVaultItem(item.metadata, ownFoldId)) {
      summary.skipped += 1;
      summary.skippedItems.push({ id: item.id, title: item.metadata.title, reason: "managed" });
      continue;
    }
    const material = Buffer.from(item.materialBase64, "base64");
    let result: VaultItemImportResult | null = null;
    try {
      result = await service.importItemFromBackup(BACKUP_VAULT_CONTEXT, {
        id: item.id,
        projectId: item.projectId,
        accessMode: item.accessMode,
        creator: item.creator,
        status: item.status,
        metadata: item.metadata,
        material,
        expiresAt: item.expiresAt,
        grants: item.grants,
      });
    } catch (error) {
      // The vault's own messages name the rule broken, never the material.
      log.warn(`vault item ${item.id} not restored: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      material.fill(0);
    }
    if (result?.status === "imported") {
      summary.imported += 1;
    } else {
      summary.skipped += 1;
      summary.skippedItems.push({ id: item.id, title: item.metadata.title, reason: result?.status ?? "invalid" });
    }
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Reading `instance/vault/items.jsonl`
// ---------------------------------------------------------------------------

const ACCESS_MODES = new Set(["owner-managed", "operator-managed"]);
const PRINCIPAL_TYPES = new Set<VaultPrincipalType>([
  "operator",
  "main-agent",
  "agent",
  "project",
  "trusted-agents",
  "integration",
  "harness",
]);
const ACTIONS = new Set<VaultAction>(["discover", "use", "read", "manage", "share", "delete"]);
const KINDS = new Set<string>(VAULT_ITEM_KINDS);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isOptionalString = (value: unknown): boolean => value === undefined || typeof value === "string";
const isOptionalNumber = (value: unknown): boolean => value === undefined || Number.isFinite(value);
const isStringArray = (value: unknown): boolean =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

function isGrant(value: unknown): value is VaultGrantExport {
  return (
    isObject(value) &&
    PRINCIPAL_TYPES.has(value.principalType as VaultPrincipalType) &&
    isOptionalString(value.principalId) &&
    isOptionalString(value.projectId) &&
    (value.effect === "allow" || value.effect === "deny") &&
    Array.isArray(value.actions) &&
    value.actions.every((action) => ACTIONS.has(action as VaultAction)) &&
    isOptionalNumber(value.expiresAt)
  );
}

function isVaultItemExport(value: unknown): value is VaultItemExport {
  if (!isObject(value) || !isObject(value.metadata) || !isObject(value.creator)) {
    return false;
  }
  const { metadata, creator } = value;
  return (
    typeof value.id === "string" &&
    isOptionalString(value.projectId) &&
    ACCESS_MODES.has(value.accessMode as string) &&
    KINDS.has(metadata.kind as string) &&
    typeof metadata.title === "string" &&
    isStringArray(metadata.tags) &&
    isStringArray(metadata.aliases) &&
    typeof value.materialBase64 === "string" &&
    /^[A-Za-z0-9+/]*={0,2}$/.test(value.materialBase64) &&
    isOptionalNumber(value.expiresAt) &&
    Array.isArray(value.grants) &&
    value.grants.every(isGrant) &&
    (value.status === "active" || value.status === "disabled") &&
    PRINCIPAL_TYPES.has(creator.principalType as VaultPrincipalType) &&
    isOptionalString(creator.principalId) &&
    isOptionalString(creator.projectId)
  );
}

/** Parses `instance/vault/items.jsonl`; throws `invalid_vault_export` naming the line, never its content. */
export function readVaultItemsJsonl(data: Buffer): VaultItemExport[] {
  const items: VaultItemExport[] = [];
  const lines = data.toString("utf8").split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`invalid_vault_export: line ${index + 1} is not JSON`);
    }
    if (!isVaultItemExport(parsed)) {
      throw new Error(`invalid_vault_export: line ${index + 1} is not a vault item`);
    }
    items.push(parsed);
  }
  return items;
}
