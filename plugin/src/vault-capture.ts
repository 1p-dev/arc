import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { VaultItemMetadata } from "openclaw/plugin-sdk/vault";

export const VAULT_CAPTURE_MAX_BYTES = 1024 * 1024;
export const VAULT_CAPTURE_TTL_MS = 2 * 60 * 1000;
const MAX_PENDING_CAPTURES = 256;

export type VaultCaptureIntent =
  | {
      operation: "create";
      projectId?: string;
      metadata: VaultItemMetadata;
      expiresAt?: number;
    }
  | {
      operation: "replace";
      projectId?: string;
      itemId: string;
      metadata: VaultItemMetadata;
      expiresAt?: number;
    }
  | {
      operation: "user-prompt";
      projectId?: string;
      agentId?: string;
      promptId: string;
      fieldId: string;
      fieldLabel: string;
      persist?: {
        name: string;
        title?: string;
        description?: string;
        kind?: string;
        tags?: string[];
        aliases?: string[];
      };
    };

export interface VaultCaptureBinding {
  authFingerprint: string;
  origin: string;
  remoteAddress?: string;
}

export interface OpenedVaultCapture {
  nonce: string;
  captureId: string;
  expiresAt: number;
  maxBytes: number;
}

export interface ConsumedVaultCapture {
  captureId: string;
  intent: VaultCaptureIntent;
  binding: VaultCaptureBinding;
  createdAt: number;
  expiresAt: number;
}

type VaultCaptureStoreOptions = {
  now?: () => number;
  ttlMs?: number;
  maxPending?: number;
};

function required(value: string, label: string, maxLength = 500): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength || /[\r\n\0]/u.test(normalized)) {
    throw new Error(`Vault capture ${label} is invalid`);
  }
  return normalized;
}

function optional(value: string | undefined, label: string, maxLength = 500): string | undefined {
  return value === undefined ? undefined : required(value, label, maxLength);
}

function normalizeBinding(binding: VaultCaptureBinding): VaultCaptureBinding {
  return {
    authFingerprint: required(binding.authFingerprint, "authentication binding", 128),
    origin: required(binding.origin, "origin", 2048),
    remoteAddress: optional(binding.remoteAddress, "remote address", 256),
  };
}

function normalizeIntent(intent: VaultCaptureIntent): VaultCaptureIntent {
  const projectId = optional(intent.projectId, "project ID", 200);
  if (intent.operation === "create") {
    return { ...intent, projectId };
  }
  if (intent.operation === "replace") {
    return {
      ...intent,
      projectId,
      itemId: required(intent.itemId, "item ID", 200),
    };
  }
  return {
    ...intent,
    projectId,
    agentId: optional(intent.agentId, "agent ID", 200),
    promptId: required(intent.promptId, "prompt ID", 500),
    fieldId: required(intent.fieldId, "field ID", 200),
    fieldLabel: required(intent.fieldLabel, "field label", 500),
  };
}

function hashNonce(nonce: string): string {
  return createHash("sha256").update(nonce, "utf8").digest("base64url");
}

function sameBinding(left: VaultCaptureBinding, right: VaultCaptureBinding): boolean {
  return (
    left.authFingerprint === right.authFingerprint &&
    left.origin === right.origin &&
    left.remoteAddress === right.remoteAddress
  );
}

/** One-use, metadata-only rendezvous for browser-to-gateway secret capture. */
export class VaultCaptureStore {
  readonly #records = new Map<string, ConsumedVaultCapture>();
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #maxPending: number;

  constructor(options: VaultCaptureStoreOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? VAULT_CAPTURE_TTL_MS;
    this.#maxPending = options.maxPending ?? MAX_PENDING_CAPTURES;
  }

  begin(intent: VaultCaptureIntent, binding: VaultCaptureBinding): OpenedVaultCapture {
    this.pruneExpired();
    if (this.#records.size >= this.#maxPending) {
      throw new Error("Too many pending vault captures");
    }
    const now = this.#now();
    const nonce = `capture:${randomBytes(32).toString("base64url")}`; // secret-scan-ok
    const record: ConsumedVaultCapture = {
      captureId: randomUUID(),
      intent: normalizeIntent(intent),
      binding: normalizeBinding(binding),
      createdAt: now,
      expiresAt: now + this.#ttlMs,
    };
    this.#records.set(hashNonce(nonce), record);
    return {
      nonce,
      captureId: record.captureId,
      expiresAt: record.expiresAt,
      maxBytes: VAULT_CAPTURE_MAX_BYTES,
    };
  }

  consume(nonce: string, binding: VaultCaptureBinding): ConsumedVaultCapture {
    const nonceHash = hashNonce(required(nonce, "nonce", 256));
    const record = this.#records.get(nonceHash);
    if (!record) throw new Error("Vault capture is invalid or already used");
    this.#records.delete(nonceHash);
    if (record.expiresAt <= this.#now()) {
      throw new Error("Vault capture has expired");
    }
    if (!sameBinding(record.binding, normalizeBinding(binding))) {
      throw new Error("Vault capture binding does not match");
    }
    return {
      ...record,
      intent: structuredClone(record.intent),
      binding: { ...record.binding },
    };
  }

  pruneExpired(): number {
    const now = this.#now();
    let removed = 0;
    for (const [nonceHash, record] of this.#records) {
      if (record.expiresAt > now) continue;
      this.#records.delete(nonceHash);
      removed += 1;
    }
    return removed;
  }

  get size(): number {
    this.pruneExpired();
    return this.#records.size;
  }
}

export const vaultCaptureStore = new VaultCaptureStore();
