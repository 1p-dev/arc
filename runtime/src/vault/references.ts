import { resolveGlobalMap } from "../shared/global-singleton.js";
import type { VaultStoredItem } from "./types.js";

const MAX_REFERENCE_PATHS = 500;
const MAX_REFERENCE_DEPTH = 32;
const SIMPLE_PATH_SEGMENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;

export type VaultItemReferenceKind = "native-ref" | "use-binding" | "integration-link";

export interface VaultItemReference {
  referenceId: string;
  kind: VaultItemReferenceKind;
  source: string;
  location: string;
  consumer?: string;
  purpose?: string;
  projectId?: string;
  /**
   * When this reference stops holding the item on its own, and the exact call
   * that ends it sooner. Set for `use-binding` references, whose two clocks are
   * the only reason a delete can be refused by something the caller cannot see:
   * the 0.3.206 integration-3 probe read an empty session ledger and an
   * `item_in_use` refusal at the same instant (abnormality 2), and the refusal
   * named neither the wait nor the way out.
   */
  idleExpiresAt?: number;
  absoluteExpiresAt?: number;
  /** Human-readable call that clears this reference now, when one exists. */
  clearedBy?: string;
}

export interface VaultItemReferenceSource {
  id: string;
  listReferences(item: VaultStoredItem): Promise<readonly VaultItemReference[]> | readonly VaultItemReference[];
}

export class VaultReferenceCheckError extends Error {
  readonly sourceId: string;

  constructor(sourceId: string, cause?: unknown) {
    super(`Vault reference check failed for ${sourceId}`, { cause });
    this.name = "VaultReferenceCheckError";
    this.sourceId = sourceId;
  }
}

/**
 * The orchestration plugin registers its sources through
 * `player-one/plugin-sdk/vault`, which the plugin loader may compile into its own
 * module registry, while the vault service reads them from core. Keep the one
 * registry on `globalThis` so a source registered from either graph is visible
 * to the deletion and reference checks that run in the other.
 */
const VAULT_REFERENCE_SOURCES_KEY = Symbol.for("player-one.vault.referenceSources");

const referenceSources = resolveGlobalMap<string, VaultItemReferenceSource>(VAULT_REFERENCE_SOURCES_KEY);

export function registerVaultItemReferenceSource(source: VaultItemReferenceSource): () => void {
  const id = source.id.trim();
  // oxlint-disable-next-line no-control-regex -- a NUL or newline in a reference id is what this rejects.
  if (!id || id.length > 100 || /[\r\n\0]/u.test(id)) {
    throw new Error("Vault reference source ID is invalid");
  }
  const registered = { ...source, id };
  referenceSources.set(id, registered);
  return () => {
    if (referenceSources.get(id) === registered) {
      referenceSources.delete(id);
    }
  };
}

export async function listRegisteredVaultItemReferences(item: VaultStoredItem): Promise<VaultItemReference[]> {
  const sources = [...referenceSources.values()];
  const pages = await Promise.all(
    sources.map(async (source) => {
      try {
        return [...(await source.listReferences(item))];
      } catch (error) {
        throw new VaultReferenceCheckError(source.id, error);
      }
    }),
  );
  return pages.flat();
}

export function clearVaultItemReferenceSourcesForTests(): void {
  referenceSources.clear();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNativePlayerOneVaultRef(value: unknown, itemId: string): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return value.source === "vault" && value.provider === "player-one" && value.id === itemId;
}

function appendPath(path: string, key: string, arrayIndex: boolean): string {
  if (arrayIndex) {
    return `${path}[${key}]`;
  }
  if (SIMPLE_PATH_SEGMENT.test(key)) {
    return path ? `${path}.${key}` : key;
  }
  return `${path}[${JSON.stringify(key)}]`;
}

/** Returns metadata-only object paths containing an exact native Player One Vault reference. */
export function findNativePlayerOneVaultReferencePaths(root: unknown, itemId: string): string[] {
  const paths: string[] = [];
  const visited = new WeakSet<object>();

  const visit = (value: unknown, path: string, depth: number): void => {
    if (paths.length >= MAX_REFERENCE_PATHS) {
      throw new Error("Vault reference path limit exceeded");
    }
    if (depth > MAX_REFERENCE_DEPTH) {
      throw new Error("Vault reference depth limit exceeded");
    }
    if (isNativePlayerOneVaultRef(value, itemId)) {
      paths.push(path || "$root");
      return;
    }
    if (!value || typeof value !== "object") {
      return;
    }
    if (visited.has(value)) {
      return;
    }
    visited.add(value);
    if (Array.isArray(value)) {
      value.forEach((entry, index) => visit(entry, appendPath(path, String(index), true), depth + 1));
      return;
    }
    for (const [key, entry] of Object.entries(value)) {
      visit(entry, appendPath(path, key, false), depth + 1);
    }
  };

  visit(root, "", 0);
  return [...new Set(paths)].toSorted((left, right) => left.localeCompare(right));
}
