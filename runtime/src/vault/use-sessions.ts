import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { VaultAuthorizationContext, VaultUseSession } from "./types.js";

const DEFAULT_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_IDLE_TTL_MS = 30 * 60 * 1000;

export interface VaultUseSessionBinding {
  principalId: string;
  sessionKey: string;
  agentId?: string;
  projectId?: string;
  runtimeIdentity: string;
  consumer: string;
  purpose: string;
}

export interface VaultUseSessionOpenInput extends VaultUseSessionBinding {
  principalType?: VaultAuthorizationContext["principalType"];
  mainAgent?: boolean;
  bindingId: string;
  itemId: string;
  itemVersion: number;
  policyEpoch: number;
  bindingRevision: number;
  absoluteTimeoutMs: number;
  idleTimeoutMs: number;
  /**
   * The binding's own expiry, when it has one. It is a ceiling the session is
   * stamped against here rather than a remaining life the caller measured: the
   * caller reads its clock, this reads its own a moment later, and a session
   * stamped from the caller's reading lands past the binding whenever the
   * millisecond turns in between. The broker refuses exactly that registration
   * (`vault use session outlives its binding`,
   * services/vault/internal/contract/types.go), which is how a first `player-one-vault`
   * run could be denied and the identical one after it succeed.
   */
  bindingExpiresAt?: number;
}

export interface OpenedVaultUseSession {
  capability: string;
  session: VaultUseSession;
}

/** Why a use session did not authorize a request. */
export type VaultUseSessionRefusal = "session_released" | "session_expired" | "session_mismatch";

export class VaultUseSessionError extends Error {
  readonly reason: VaultUseSessionRefusal;

  constructor(reason: VaultUseSessionRefusal, message: string) {
    super(message);
    this.name = "VaultUseSessionError";
    this.reason = reason;
  }
}

type SessionRecord = VaultUseSessionOpenInput & {
  session: VaultUseSession;
};

type VaultUseSessionStoreOptions = {
  now?: () => number;
  maxTtlMs?: number;
  maxIdleTtlMs?: number;
};

function required(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`Vault use session ${label} is required`);
  }
  return normalized;
}

function optional(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

function runtimeIdentity(value: string): string {
  const normalized = required(value, "runtime identity");
  // oxlint-disable-next-line no-control-regex -- a NUL or newline in a session id is what this rejects.
  if (normalized.length > 256 || /[\r\n\0]/u.test(normalized)) {
    throw new Error("Vault use session runtime identity is invalid");
  }
  return normalized;
}

function capabilityHash(capability: string): string {
  return createHash("sha256").update(capability, "utf8").digest("base64url");
}

function bindingMatches(record: SessionRecord, binding: VaultUseSessionBinding): boolean {
  return (
    record.principalId === binding.principalId &&
    record.sessionKey === binding.sessionKey &&
    record.agentId === optional(binding.agentId) &&
    record.projectId === optional(binding.projectId) &&
    record.runtimeIdentity === runtimeIdentity(binding.runtimeIdentity) &&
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
    for (const [value, label] of [
      [input.itemVersion, "item version"],
      [input.policyEpoch, "policy epoch"],
      [input.bindingRevision, "binding revision"],
    ] as const) {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error(`Vault use session ${label} is invalid`);
      }
    }
    if (
      !Number.isSafeInteger(input.absoluteTimeoutMs) ||
      input.absoluteTimeoutMs < 1 ||
      input.absoluteTimeoutMs > this.#maxTtlMs
    ) {
      throw new Error(`Vault use session TTL must be between 1 and ${this.#maxTtlMs} milliseconds`);
    }
    if (
      !Number.isSafeInteger(input.idleTimeoutMs) ||
      input.idleTimeoutMs < 1 ||
      input.idleTimeoutMs > this.#maxIdleTtlMs ||
      input.idleTimeoutMs > input.absoluteTimeoutMs
    ) {
      throw new Error(
        `Vault use session idle TTL must be between 1 and ${Math.min(this.#maxIdleTtlMs, input.absoluteTimeoutMs)} milliseconds`,
      );
    }

    if (input.bindingExpiresAt !== undefined && !Number.isSafeInteger(input.bindingExpiresAt)) {
      throw new Error("Vault use session binding expiry is invalid");
    }

    const now = this.#now();
    const expiresAt = Math.min(now + input.absoluteTimeoutMs, input.bindingExpiresAt ?? Number.POSITIVE_INFINITY);
    if (expiresAt <= now) {
      throw new Error("Vault use session binding has expired");
    }
    const capability = `vault-session:${randomBytes(32).toString("base64url")}`; // secret-scan-ok
    const record: SessionRecord = {
      ...input,
      bindingId: required(input.bindingId, "binding ID"),
      itemId: required(input.itemId, "item ID"),
      principalId: required(input.principalId, "principal"),
      sessionKey: required(input.sessionKey, "session"),
      agentId: optional(input.agentId),
      projectId: optional(input.projectId),
      runtimeIdentity: runtimeIdentity(input.runtimeIdentity),
      consumer: required(input.consumer, "consumer"),
      purpose: required(input.purpose, "purpose"),
      session: {
        id: randomUUID(),
        bindingId: input.bindingId.trim(),
        itemId: input.itemId.trim(),
        itemVersion: input.itemVersion,
        policyEpoch: input.policyEpoch,
        bindingRevision: input.bindingRevision,
        principalId: input.principalId.trim(),
        runtimeIdentity: runtimeIdentity(input.runtimeIdentity),
        agentId: optional(input.agentId),
        projectId: optional(input.projectId),
        consumer: input.consumer.trim(),
        purpose: input.purpose.trim(),
        createdAt: now,
        lastUsedAt: now,
        idleExpiresAt: Math.min(now + input.idleTimeoutMs, expiresAt),
        expiresAt,
      },
    };
    this.#records.set(capabilityHash(capability), record);
    return { capability, session: publicSession(record) };
  }

  authorize(capability: string, binding: VaultUseSessionBinding): VaultUseSession {
    const hash = capabilityHash(capability);
    const record = this.#records.get(hash);
    if (!record) {
      throw new VaultUseSessionError("session_released", "Vault use session is invalid or released");
    }
    const now = this.#now();
    if (record.session.expiresAt <= now || record.session.idleExpiresAt <= now) {
      this.#records.delete(hash);
      throw new VaultUseSessionError("session_expired", "Vault use session has expired");
    }
    const normalized: VaultUseSessionBinding = {
      principalId: required(binding.principalId, "principal"),
      sessionKey: required(binding.sessionKey, "session"),
      agentId: optional(binding.agentId),
      projectId: optional(binding.projectId),
      runtimeIdentity: runtimeIdentity(binding.runtimeIdentity),
      consumer: required(binding.consumer, "consumer"),
      purpose: required(binding.purpose, "purpose"),
    };
    if (!bindingMatches(record, normalized)) {
      throw new VaultUseSessionError("session_mismatch", "Vault use session binding does not match the request");
    }
    record.session.lastUsedAt = now;
    record.session.idleExpiresAt = Math.min(now + record.idleTimeoutMs, record.session.expiresAt);
    return publicSession(record);
  }

  release(sessionId: string, binding: VaultUseSessionBinding): boolean {
    const normalizedId = sessionId.trim();
    for (const [hash, record] of this.#records) {
      if (record.session.id !== normalizedId) {
        continue;
      }
      const normalized: VaultUseSessionBinding = {
        principalId: required(binding.principalId, "principal"),
        sessionKey: required(binding.sessionKey, "session"),
        agentId: optional(binding.agentId),
        projectId: optional(binding.projectId),
        runtimeIdentity: runtimeIdentity(binding.runtimeIdentity),
        consumer: required(binding.consumer, "consumer"),
        purpose: required(binding.purpose, "purpose"),
      };
      if (!bindingMatches(record, normalized)) {
        throw new Error("Vault use session binding does not match the request");
      }
      this.#records.delete(hash);
      return true;
    }
    return false;
  }

  list(): VaultUseSession[] {
    this.pruneExpired();
    return [...this.#records.values()]
      .map(publicSession)
      .toSorted((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id));
  }

  invalidateItem(itemId: string): number {
    return this.#invalidate((record) => record.itemId === itemId);
  }

  invalidateBinding(bindingId: string): number {
    return this.#invalidate((record) => record.bindingId === bindingId);
  }

  invalidateSession(sessionId: string): number {
    const normalizedId = sessionId.trim();
    if (!normalizedId) {
      return 0;
    }
    return this.#invalidate((record) => record.session.id === normalizedId);
  }

  invalidateMatching(predicate: (entry: Readonly<SessionRecord>) => boolean): number {
    return this.#invalidate(predicate);
  }

  pruneExpired(): number {
    const now = this.#now();
    return this.#invalidate((record) => record.session.expiresAt <= now || record.session.idleExpiresAt <= now);
  }

  #invalidate(predicate: (record: SessionRecord) => boolean): number {
    let removed = 0;
    for (const [hash, record] of this.#records) {
      if (!predicate(record)) {
        continue;
      }
      this.#records.delete(hash);
      removed += 1;
    }
    return removed;
  }
}
