import { randomBytes } from "node:crypto";

const DEFAULT_MAX_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_USES = 5;

export interface VaultLeaseBinding {
  principalId: string;
  sessionKey: string;
  consumer: string;
  purpose: string;
}

export interface VaultLeaseMintInput extends VaultLeaseBinding {
  itemId: string;
  itemVersion: number;
  ttlMs: number;
  maxUses: number;
}

export interface ConsumedVaultLease {
  itemId: string;
  itemVersion: number;
  remainingUses: number;
}

type LeaseRecord = VaultLeaseMintInput & {
  expiresAt: number;
  remainingUses: number;
};

type VaultLeaseStoreOptions = {
  now?: () => number;
  maxTtlMs?: number;
  maxUses?: number;
};

function requireBindingValue(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`Vault lease ${label} is required`);
  }
  return normalized;
}

export class VaultLeaseStore {
  readonly #leases = new Map<string, LeaseRecord>();
  readonly #now: () => number;
  readonly #maxTtlMs: number;
  readonly #maxUses: number;

  constructor(options: VaultLeaseStoreOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#maxTtlMs = options.maxTtlMs ?? DEFAULT_MAX_TTL_MS;
    this.#maxUses = options.maxUses ?? DEFAULT_MAX_USES;
  }

  mint(input: VaultLeaseMintInput): string {
    if (!Number.isSafeInteger(input.itemVersion) || input.itemVersion < 1) {
      throw new Error("Vault lease item version is invalid");
    }
    if (!Number.isSafeInteger(input.ttlMs) || input.ttlMs < 1 || input.ttlMs > this.#maxTtlMs) {
      throw new Error(`Vault lease TTL must be between 1 and ${this.#maxTtlMs} milliseconds`);
    }
    if (
      !Number.isSafeInteger(input.maxUses) ||
      input.maxUses < 1 ||
      input.maxUses > this.#maxUses
    ) {
      throw new Error(`Vault lease use count must be between 1 and ${this.#maxUses}`);
    }
    const normalized: VaultLeaseMintInput = {
      ...input,
      itemId: requireBindingValue(input.itemId, "item ID"),
      principalId: requireBindingValue(input.principalId, "principal"),
      sessionKey: requireBindingValue(input.sessionKey, "session"),
      consumer: requireBindingValue(input.consumer, "consumer"),
      purpose: requireBindingValue(input.purpose, "purpose"),
    };
    const token = `vault-lease:${randomBytes(32).toString("base64url")}`; // secret-scan-ok
    this.#leases.set(token, {
      ...normalized,
      expiresAt: this.#now() + normalized.ttlMs,
      remainingUses: normalized.maxUses,
    });
    return token;
  }

  consume(token: string, binding: VaultLeaseBinding): ConsumedVaultLease {
    const record = this.#leases.get(token);
    if (!record) {
      throw new Error("Vault lease is invalid or already consumed");
    }
    if (record.expiresAt <= this.#now()) {
      this.#leases.delete(token);
      throw new Error("Vault lease has expired");
    }
    if (
      record.principalId !== binding.principalId ||
      record.sessionKey !== binding.sessionKey ||
      record.consumer !== binding.consumer ||
      record.purpose !== binding.purpose
    ) {
      throw new Error("Vault lease binding does not match the request");
    }
    record.remainingUses -= 1;
    const result = {
      itemId: record.itemId,
      itemVersion: record.itemVersion,
      remainingUses: record.remainingUses,
    };
    if (record.remainingUses === 0) {
      this.#leases.delete(token);
    }
    return result;
  }

  invalidateItem(itemId: string): number {
    let removed = 0;
    for (const [token, record] of this.#leases) {
      if (record.itemId === itemId) {
        this.#leases.delete(token);
        removed += 1;
      }
    }
    return removed;
  }

  pruneExpired(): number {
    const now = this.#now();
    let removed = 0;
    for (const [token, record] of this.#leases) {
      if (record.expiresAt <= now) {
        this.#leases.delete(token);
        removed += 1;
      }
    }
    return removed;
  }
}
