import { createHash, randomBytes, randomUUID } from "node:crypto";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  VAULT_ITEM_KINDS,
  type VaultAuthorizationContext,
  type VaultItemKind,
  type VaultItemMetadata,
} from "./types.js";
import { USER_PROMPT_CREDENTIAL_NAME_RE } from "./user-prompt-credentials.js";

export const VAULT_CAPTURE_MAX_BYTES = 1024 * 1024;
export const VAULT_CAPTURE_TTL_MS = 2 * 60 * 1000;
const MAX_PENDING_CAPTURES = 256;
const VAULT_AGENT_IMPORT_CAPABILITY_PREFIX = "agent-import:";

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

export interface VaultAgentImportMetadata {
  name: string;
  title?: string;
  description?: string;
  kind?: VaultItemKind;
  tags?: string[];
  aliases?: string[];
}

export interface VaultAgentImportIntent {
  context: VaultAuthorizationContext;
  runtimeIdentity: string;
  metadata: VaultAgentImportMetadata;
}

export interface OpenedVaultAgentImport {
  capability: string;
  captureId: string;
  expiresAt: number;
  maxBytes: number;
}

export interface ConsumedVaultAgentImport {
  captureId: string;
  intent: VaultAgentImportIntent;
  createdAt: number;
  expiresAt: number;
}

type VaultCaptureStoreOptions = {
  now?: () => number;
  ttlMs?: number;
  maxPending?: number;
};

type VaultAgentImportStoreOptions = VaultCaptureStoreOptions;

function required(value: string, label: string, maxLength = 500): string {
  const normalized = value.trim();
  // oxlint-disable-next-line no-control-regex -- a NUL or newline in a captured field is what this rejects.
  if (!normalized || normalized.length > maxLength || /[\r\n\0]/u.test(normalized)) {
    throw new Error(`Vault capture ${label} is invalid`);
  }
  return normalized;
}

function optional(value: string | undefined, label: string, maxLength = 500): string | undefined {
  return value === undefined ? undefined : required(value, label, maxLength);
}

function optionalList(values: string[] | undefined, label: string, maxItems = 64): string[] | undefined {
  if (values === undefined) {
    return undefined;
  }
  if (values.length > maxItems) {
    throw new Error(`Vault capture ${label} is invalid`);
  }
  return [...new Set(values.map((value) => required(value, label, 200)))];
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

function normalizeAgentImportIntent(intent: VaultAgentImportIntent): VaultAgentImportIntent {
  const context = structuredClone(intent.context);
  const runtimeIdentity = required(intent.runtimeIdentity, "runtime identity", 128);
  const name = required(intent.metadata.name, "name", 128);
  if (
    context.principalType !== "agent" ||
    !context.agentId ||
    context.principalId !== context.agentId ||
    !context.projectId ||
    context.runtimeIdentity !== runtimeIdentity ||
    context.operator === true ||
    context.sandboxed === true ||
    context.passthrough === true ||
    !/^uid:[1-9]\d*$/u.test(runtimeIdentity)
  ) {
    throw new Error("Vault capture agent context is invalid");
  }
  if (intent.metadata.kind !== undefined && !VAULT_ITEM_KINDS.includes(intent.metadata.kind)) {
    throw new Error("Vault capture item kind is invalid");
  }
  if (!USER_PROMPT_CREDENTIAL_NAME_RE.test(name)) {
    throw new Error("Vault capture item name is invalid");
  }
  return {
    context,
    runtimeIdentity,
    metadata: {
      name,
      title: optional(intent.metadata.title, "title", 500),
      description: optional(intent.metadata.description, "description", 2_000),
      kind: intent.metadata.kind,
      tags: optionalList(intent.metadata.tags, "tags"),
      aliases: optionalList(intent.metadata.aliases, "aliases"),
    },
  };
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
    if (!record) {
      throw new Error("Vault capture is invalid or already used");
    }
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
      if (record.expiresAt > now) {
        continue;
      }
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

/** One-use, write-only rendezvous for output captured from an isolated agent command. */
export class VaultAgentImportStore {
  readonly #records = new Map<string, ConsumedVaultAgentImport>();
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #maxPending: number;

  constructor(options: VaultAgentImportStoreOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? VAULT_CAPTURE_TTL_MS;
    this.#maxPending = options.maxPending ?? MAX_PENDING_CAPTURES;
  }

  begin(intent: VaultAgentImportIntent): OpenedVaultAgentImport {
    this.pruneExpired();
    if (this.#records.size >= this.#maxPending) {
      throw new Error("Too many pending vault imports");
    }
    const now = this.#now();
    const capability = `${VAULT_AGENT_IMPORT_CAPABILITY_PREFIX}${randomBytes(32).toString("base64url")}`; // secret-scan-ok
    const record: ConsumedVaultAgentImport = {
      captureId: randomUUID(),
      intent: normalizeAgentImportIntent(intent),
      createdAt: now,
      expiresAt: now + this.#ttlMs,
    };
    this.#records.set(hashNonce(capability), record);
    return {
      capability,
      captureId: record.captureId,
      expiresAt: record.expiresAt,
      maxBytes: VAULT_CAPTURE_MAX_BYTES,
    };
  }

  consume(capability: string, runtimeIdentity: string): ConsumedVaultAgentImport {
    const capabilityHash = hashNonce(required(capability, "import capability", 256));
    const record = this.#records.get(capabilityHash);
    if (!record) {
      throw new Error("Vault import is invalid or already used");
    }
    this.#records.delete(capabilityHash);
    if (record.expiresAt <= this.#now()) {
      throw new Error("Vault import has expired");
    }
    if (record.intent.runtimeIdentity !== required(runtimeIdentity, "runtime identity", 128)) {
      throw new Error("Vault import runtime identity does not match");
    }
    return structuredClone(record);
  }

  pruneExpired(): number {
    const now = this.#now();
    let removed = 0;
    for (const [capabilityHash, record] of this.#records) {
      if (record.expiresAt > now) {
        continue;
      }
      this.#records.delete(capabilityHash);
      removed += 1;
    }
    return removed;
  }

  get size(): number {
    this.pruneExpired();
    return this.#records.size;
  }
}

/**
 * One instance per PROCESS, not per module graph. The plugin loader compiles
 * `player-one/plugin-sdk/*` into a registry of its own, so these modules are evaluated
 * twice: `http-handler.ts` issues the capture nonce and the agent-import
 * capability in one graph and the HTTP endpoint that consumes them runs in the
 * other. Two module-scoped `new` calls would put the pending record in a map
 * nothing ever looks in, and every capture would come back "invalid or already
 * used" -- a plausible product failure rather than a crash.
 */
const stores = resolveGlobalSingleton<{
  captures: VaultCaptureStore;
  imports: VaultAgentImportStore;
}>(Symbol.for("player-one.vault.capture-stores"), () => ({
  captures: new VaultCaptureStore(),
  imports: new VaultAgentImportStore(),
}));

export const vaultCaptureStore = stores.captures;
export const vaultAgentImportStore = stores.imports;
