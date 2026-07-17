import { randomBytes, randomUUID } from "node:crypto";
import type { VaultUseSession } from "./types.js";

const DEFAULT_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_IDLE_TTL_MS = 30 * 60 * 1000;

export interface VaultUseSessionBinding {
  principalId: string;
  sessionKey: string;
  agentId?: string;
  projectId?: string;
  consumer: string;
  purpose: string;
}

export interface VaultUseSessionOpenInput extends VaultUseSessionBinding {
  bindingId: string;
  itemId: string;
  itemVersion: number;
  ttlMs: number;
  idleTtlMs: number;
}

export interface OpenedVaultUseSession {
  capability: string;
  session: VaultUseSession;
}

type SessionRecord = VaultUseSessionOpenInput & {
  capability: string;
  session: VaultUseSession;
};

type VaultUseSessionStoreOptions = {
  now?: () => number;
  maxTtlMs?: number;
  maxIdleTtlMs?: number;
};

function required(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`Vault use session ${label} is required`);
  return normalized;
}

function optional(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

function bindingMatches(record: SessionRecord, binding: VaultUseSessionBinding): boolean {
  return (
    record.principalId === binding.principalId &&
    record.sessionKey === binding.sessionKey &&
    record.agentId === optional(binding.agentId) &&
    record.projectId === optional(binding.projectId) &&
    record.consumer === binding.consumer &&
    record.purpose === binding.purpose
  );
}

function publicSession(record: SessionRecord): VaultUseSession {
  return { ...record.session };
}

export class VaultUseSessionStore {
  readonly #records = new Map<string, SessionRecord>();
  readonly #now: () => number;
  readonly #maxTtlMs: number;
  readonly #maxIdleTtlMs: number;

  constructor(options: VaultUseSessionStoreOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#maxTtlMs = options.maxTtlMs ?? DEFAULT_MAX_TTL_MS;
    this.#maxIdleTtlMs = options.maxIdleTtlMs ?? DEFAULT_MAX_IDLE_TTL_MS;
  }

  open(input: VaultUseSessionOpenInput): OpenedVaultUseSession {
    if (!Number.isSafeInteger(input.itemVersion) || input.itemVersion < 1) {
      throw new Error("Vault use session item version is invalid");
    }
    if (!Number.isSafeInteger(input.ttlMs) || input.ttlMs < 1 || input.ttlMs > this.#maxTtlMs) {
      throw new Error(`Vault use session TTL must be between 1 and ${this.#maxTtlMs} milliseconds`);
    }
    if (
      !Number.isSafeInteger(input.idleTtlMs) ||
      input.idleTtlMs < 1 ||
      input.idleTtlMs > this.#maxIdleTtlMs ||
      input.idleTtlMs > input.ttlMs
    ) {
      throw new Error(
        `Vault use session idle TTL must be between 1 and ${Math.min(this.#maxIdleTtlMs, input.ttlMs)} milliseconds`,
      );
    }

    const now = this.#now();
    const expiresAt = now + input.ttlMs;
    const capability = `vault-session:${randomBytes(32).toString("base64url")}`; // secret-scan-ok
    const record: SessionRecord = {
      ...input,
      bindingId: required(input.bindingId, "binding ID"),
      itemId: required(input.itemId, "item ID"),
      principalId: required(input.principalId, "principal"),
      sessionKey: required(input.sessionKey, "session"),
      agentId: optional(input.agentId),
      projectId: optional(input.projectId),
      consumer: required(input.consumer, "consumer"),
      purpose: required(input.purpose, "purpose"),
      capability,
      session: {
        id: randomUUID(),
        bindingId: input.bindingId.trim(),
        itemId: input.itemId.trim(),
        itemVersion: input.itemVersion,
        principalId: input.principalId.trim(),
        agentId: optional(input.agentId),
        projectId: optional(input.projectId),
        consumer: input.consumer.trim(),
        purpose: input.purpose.trim(),
        createdAt: now,
        lastUsedAt: now,
        idleExpiresAt: Math.min(now + input.idleTtlMs, expiresAt),
        expiresAt,
      },
    };
    this.#records.set(capability, record);
    return { capability, session: publicSession(record) };
  }

  authorize(capability: string, binding: VaultUseSessionBinding): VaultUseSession {
    const record = this.#records.get(capability);
    if (!record) throw new Error("Vault use session is invalid or released");
    const now = this.#now();
    if (record.session.expiresAt <= now || record.session.idleExpiresAt <= now) {
      this.#records.delete(capability);
      throw new Error("Vault use session has expired");
    }
    const normalized: VaultUseSessionBinding = {
      principalId: required(binding.principalId, "principal"),
      sessionKey: required(binding.sessionKey, "session"),
      agentId: optional(binding.agentId),
      projectId: optional(binding.projectId),
      consumer: required(binding.consumer, "consumer"),
      purpose: required(binding.purpose, "purpose"),
    };
    if (!bindingMatches(record, normalized)) {
      throw new Error("Vault use session binding does not match the request");
    }
    record.session.lastUsedAt = now;
    record.session.idleExpiresAt = Math.min(now + record.idleTtlMs, record.session.expiresAt);
    return publicSession(record);
  }

  release(sessionId: string, binding: VaultUseSessionBinding): boolean {
    const normalizedId = sessionId.trim();
    for (const [capability, record] of this.#records) {
      if (record.session.id !== normalizedId) continue;
      const normalized: VaultUseSessionBinding = {
        principalId: required(binding.principalId, "principal"),
        sessionKey: required(binding.sessionKey, "session"),
        agentId: optional(binding.agentId),
        projectId: optional(binding.projectId),
        consumer: required(binding.consumer, "consumer"),
        purpose: required(binding.purpose, "purpose"),
      };
      if (!bindingMatches(record, normalized)) {
        throw new Error("Vault use session binding does not match the request");
      }
      this.#records.delete(capability);
      return true;
    }
    return false;
  }

  list(): VaultUseSession[] {
    this.pruneExpired();
    return [...this.#records.values()]
      .map(publicSession)
      .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id));
  }

  invalidateItem(itemId: string): number {
    return this.#invalidate((record) => record.itemId === itemId);
  }

  invalidateBinding(bindingId: string): number {
    return this.#invalidate((record) => record.bindingId === bindingId);
  }

  pruneExpired(): number {
    const now = this.#now();
    return this.#invalidate(
      (record) => record.session.expiresAt <= now || record.session.idleExpiresAt <= now,
    );
  }

  #invalidate(predicate: (record: SessionRecord) => boolean): number {
    let removed = 0;
    for (const [capability, record] of this.#records) {
      if (!predicate(record)) continue;
      this.#records.delete(capability);
      removed += 1;
    }
    return removed;
  }
}
