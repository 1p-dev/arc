import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isLoopbackAddress } from "./net.js";

const TOKEN_PREFIX = "elrc_";
const DEFAULT_TTL_MS = 5 * 60_000;
const MAX_TTL_MS = 15 * 60_000;
const MAX_ALLOWED_METHODS = 64;
const MAX_METHOD_LENGTH = 160;

export const LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS = Object.freeze({
  V1_CHAT_COMPLETIONS: "http.v1.chat.completions",
} as const);

export type LocalRuntimeGatewayHttpOperation =
  (typeof LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS)[keyof typeof LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS];

const KNOWN_HTTP_OPERATIONS = new Set<string>(Object.values(LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS));

export type LocalRuntimeGatewayCapabilityMetadata = Readonly<{
  capabilityId: string;
  agentId: string;
  projectId?: string;
  sessionKey?: string;
  allowedMethods: readonly string[];
  allowedHttpOperations: readonly LocalRuntimeGatewayHttpOperation[];
  issuedAtMs: number;
  expiresAtMs: number;
  lastUsedAtMs?: number;
  runtimeIdentity?: string;
  runtimeUid?: number;
}>;

export type IssueLocalRuntimeGatewayCapabilityInput = {
  agentId: string;
  projectId?: string;
  sessionKey?: string;
  allowedMethods?: readonly string[];
  allowedHttpOperations?: readonly LocalRuntimeGatewayHttpOperation[];
  ttlMs?: number;
  runtimeIdentity?: string;
  runtimeUid?: number;
};

export type IssuedLocalRuntimeGatewayCapability = {
  token: string;
  capability: LocalRuntimeGatewayCapabilityMetadata;
};

export type LocalRuntimeGatewayCapabilityAuthentication =
  | { kind: "unmatched" }
  | { kind: "denied" }
  | { kind: "authenticated"; capability: LocalRuntimeGatewayCapabilityMetadata };

type StoredCapability = {
  capabilityId: string;
  agentId: string;
  projectId?: string;
  sessionKey?: string;
  allowedMethods: Set<string>;
  allowedHttpOperations: Set<LocalRuntimeGatewayHttpOperation>;
  issuedAtMs: number;
  expiresAtMs: number;
  lastUsedAtMs?: number;
  runtimeIdentity?: string;
  runtimeUid?: number;
};

type ResolvedPresentedCapability =
  | { kind: "unmatched" }
  | { kind: "denied" }
  | { kind: "resolved"; entry: StoredCapability; now: number };

type LocalRuntimeGatewayCapabilityRegistryOptions = {
  now?: () => number;
};

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("base64url");
}

function requireNonEmpty(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`${field} is required`);
  }
  return normalized;
}

function normalizeOptional(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

function normalizeAllowedMethods(methods: readonly string[] | undefined): Set<string> {
  if (methods === undefined) {
    return new Set();
  }
  if (!Array.isArray(methods)) {
    throw new Error("allowedMethods must be an array");
  }
  if (methods.length > MAX_ALLOWED_METHODS) {
    throw new Error(`allowedMethods cannot contain more than ${MAX_ALLOWED_METHODS} methods`);
  }
  const normalized = new Set<string>();
  for (const rawMethod of methods) {
    const method = requireNonEmpty(rawMethod, "allowedMethods entry");
    if (method.length > MAX_METHOD_LENGTH) {
      throw new Error(`gateway method names cannot exceed ${MAX_METHOD_LENGTH} characters`);
    }
    if (method === "connect" || method.startsWith("http.") || method.includes("*")) {
      throw new Error("allowedMethods entries must be exact post-connect gateway methods");
    }
    normalized.add(method);
  }
  return normalized;
}

function normalizeAllowedHttpOperations(
  operations: readonly LocalRuntimeGatewayHttpOperation[] | undefined,
): Set<LocalRuntimeGatewayHttpOperation> {
  if (operations === undefined) {
    return new Set();
  }
  if (!Array.isArray(operations)) {
    throw new Error("allowedHttpOperations must be an array");
  }
  const normalized = new Set<LocalRuntimeGatewayHttpOperation>();
  for (const rawOperation of operations) {
    const operation = requireNonEmpty(rawOperation, "allowedHttpOperations entry");
    if (!KNOWN_HTTP_OPERATIONS.has(operation)) {
      throw new Error(`unknown local runtime HTTP operation: ${operation}`);
    }
    normalized.add(operation as LocalRuntimeGatewayHttpOperation);
  }
  return normalized;
}

function normalizeTtlMs(ttlMs: number | undefined): number {
  if (ttlMs === undefined) {
    return DEFAULT_TTL_MS;
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new Error("ttlMs must be a positive integer");
  }
  return Math.min(ttlMs, MAX_TTL_MS);
}

function normalizeRuntimeUid(runtimeUid: number | undefined): number | undefined {
  if (runtimeUid === undefined) {
    return undefined;
  }
  if (!Number.isSafeInteger(runtimeUid) || runtimeUid < 0) {
    throw new Error("runtimeUid must be a non-negative integer");
  }
  return runtimeUid;
}

function toMetadata(entry: StoredCapability): LocalRuntimeGatewayCapabilityMetadata {
  return Object.freeze({
    capabilityId: entry.capabilityId,
    agentId: entry.agentId,
    projectId: entry.projectId,
    sessionKey: entry.sessionKey,
    allowedMethods: Object.freeze([...entry.allowedMethods]),
    allowedHttpOperations: Object.freeze([...entry.allowedHttpOperations]),
    issuedAtMs: entry.issuedAtMs,
    expiresAtMs: entry.expiresAtMs,
    lastUsedAtMs: entry.lastUsedAtMs,
    runtimeIdentity: entry.runtimeIdentity,
    runtimeUid: entry.runtimeUid,
  });
}

export class LocalRuntimeGatewayCapabilityRegistry {
  readonly #byTokenHash = new Map<string, StoredCapability>();
  readonly #tokenHashByCapabilityId = new Map<string, string>();
  readonly #now: () => number;

  constructor(options: LocalRuntimeGatewayCapabilityRegistryOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
  }

  issue(input: IssueLocalRuntimeGatewayCapabilityInput): IssuedLocalRuntimeGatewayCapability {
    const agentId = requireNonEmpty(input.agentId, "agentId");
    const allowedMethods = normalizeAllowedMethods(input.allowedMethods);
    const allowedHttpOperations = normalizeAllowedHttpOperations(input.allowedHttpOperations);
    if (allowedMethods.size === 0 && allowedHttpOperations.size === 0) {
      throw new Error(
        "a local runtime capability requires at least one gateway method or HTTP operation",
      );
    }
    const ttlMs = normalizeTtlMs(input.ttlMs);
    const runtimeUid = normalizeRuntimeUid(input.runtimeUid);
    const now = this.#now();
    this.prune(now);

    let token: string;
    let tokenHash: string;
    do {
      token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
      tokenHash = hashToken(token);
    } while (this.#byTokenHash.has(tokenHash));

    let capabilityId: string;
    do {
      capabilityId = randomUUID();
    } while (this.#tokenHashByCapabilityId.has(capabilityId));

    const entry: StoredCapability = {
      capabilityId,
      agentId,
      projectId: normalizeOptional(input.projectId),
      sessionKey: normalizeOptional(input.sessionKey),
      allowedMethods,
      allowedHttpOperations,
      issuedAtMs: now,
      expiresAtMs: now + ttlMs,
      runtimeIdentity: normalizeOptional(input.runtimeIdentity),
      runtimeUid,
    };
    this.#byTokenHash.set(tokenHash, entry);
    this.#tokenHashByCapabilityId.set(capabilityId, tokenHash);
    return { token, capability: toMetadata(entry) };
  }

  authenticate(params: {
    token: string | undefined;
    remoteAddress: string | undefined;
    isDirectConnection: boolean;
  }): LocalRuntimeGatewayCapabilityAuthentication {
    const resolved = this.#resolvePresentedCapability(params);
    if (resolved.kind !== "resolved") {
      return resolved;
    }
    if (resolved.entry.allowedMethods.size === 0) {
      return { kind: "denied" };
    }
    resolved.entry.lastUsedAtMs = resolved.now;
    return { kind: "authenticated", capability: toMetadata(resolved.entry) };
  }

  authorizeHttpOperation(params: {
    token: string | undefined;
    remoteAddress: string | undefined;
    isDirectConnection: boolean;
    operation: LocalRuntimeGatewayHttpOperation;
  }): LocalRuntimeGatewayCapabilityAuthentication {
    const resolved = this.#resolvePresentedCapability(params);
    if (resolved.kind !== "resolved") {
      return resolved;
    }
    if (
      !KNOWN_HTTP_OPERATIONS.has(params.operation) ||
      !resolved.entry.allowedHttpOperations.has(params.operation)
    ) {
      return { kind: "denied" };
    }
    resolved.entry.lastUsedAtMs = resolved.now;
    return { kind: "authenticated", capability: toMetadata(resolved.entry) };
  }

  authorizeMethod(capabilityId: string, method: string): boolean {
    const tokenHash = this.#tokenHashByCapabilityId.get(capabilityId);
    if (!tokenHash) {
      return false;
    }
    const entry = this.#byTokenHash.get(tokenHash);
    if (!entry) {
      this.#tokenHashByCapabilityId.delete(capabilityId);
      return false;
    }
    const now = this.#now();
    if (entry.expiresAtMs <= now) {
      this.#delete(capabilityId, tokenHash);
      return false;
    }
    if (!entry.allowedMethods.has(method)) {
      return false;
    }
    entry.lastUsedAtMs = now;
    return true;
  }

  getMetadata(capabilityId: string): LocalRuntimeGatewayCapabilityMetadata | undefined {
    const tokenHash = this.#tokenHashByCapabilityId.get(capabilityId);
    if (!tokenHash) {
      return undefined;
    }
    const entry = this.#byTokenHash.get(tokenHash);
    if (!entry) {
      return undefined;
    }
    if (entry.expiresAtMs <= this.#now()) {
      this.#delete(capabilityId, tokenHash);
      return undefined;
    }
    return toMetadata(entry);
  }

  revoke(capabilityId: string): boolean {
    const tokenHash = this.#tokenHashByCapabilityId.get(capabilityId);
    if (!tokenHash) {
      return false;
    }
    this.#delete(capabilityId, tokenHash);
    return true;
  }

  prune(now = this.#now()): number {
    let removed = 0;
    for (const [tokenHash, entry] of this.#byTokenHash) {
      if (entry.expiresAtMs > now) {
        continue;
      }
      this.#delete(entry.capabilityId, tokenHash);
      removed += 1;
    }
    return removed;
  }

  clearForTest(): void {
    this.#byTokenHash.clear();
    this.#tokenHashByCapabilityId.clear();
  }

  #delete(capabilityId: string, tokenHash: string): void {
    this.#byTokenHash.delete(tokenHash);
    this.#tokenHashByCapabilityId.delete(capabilityId);
  }

  #resolvePresentedCapability(params: {
    token: string | undefined;
    remoteAddress: string | undefined;
    isDirectConnection: boolean;
  }): ResolvedPresentedCapability {
    const token = params.token;
    if (!token?.startsWith(TOKEN_PREFIX)) {
      return { kind: "unmatched" };
    }
    const tokenHash = hashToken(token);
    const entry = this.#byTokenHash.get(tokenHash);
    if (!entry) {
      return { kind: "denied" };
    }
    const now = this.#now();
    if (entry.expiresAtMs <= now) {
      this.#delete(entry.capabilityId, tokenHash);
      return { kind: "denied" };
    }
    if (!params.isDirectConnection || !isLoopbackAddress(params.remoteAddress)) {
      return { kind: "denied" };
    }
    return { kind: "resolved", entry, now };
  }
}

const localRuntimeGatewayCapabilities = new LocalRuntimeGatewayCapabilityRegistry();

export function issueLocalRuntimeGatewayCapability(
  input: IssueLocalRuntimeGatewayCapabilityInput,
): IssuedLocalRuntimeGatewayCapability {
  return localRuntimeGatewayCapabilities.issue(input);
}

export function revokeLocalRuntimeGatewayCapability(capabilityId: string): boolean {
  return localRuntimeGatewayCapabilities.revoke(capabilityId);
}

export function pruneLocalRuntimeGatewayCapabilities(): number {
  return localRuntimeGatewayCapabilities.prune();
}

export function getLocalRuntimeGatewayCapabilityMetadata(
  capabilityId: string,
): LocalRuntimeGatewayCapabilityMetadata | undefined {
  return localRuntimeGatewayCapabilities.getMetadata(capabilityId);
}

export function authenticateLocalRuntimeGatewayCapability(params: {
  token: string | undefined;
  remoteAddress: string | undefined;
  isDirectConnection: boolean;
}): LocalRuntimeGatewayCapabilityAuthentication {
  return localRuntimeGatewayCapabilities.authenticate(params);
}

export function authorizeLocalRuntimeGatewayHttpOperation(params: {
  token: string | undefined;
  remoteAddress: string | undefined;
  isDirectConnection: boolean;
  operation: LocalRuntimeGatewayHttpOperation;
}): LocalRuntimeGatewayCapabilityAuthentication {
  return localRuntimeGatewayCapabilities.authorizeHttpOperation(params);
}

export function authorizeLocalRuntimeGatewayCapabilityMethod(
  capabilityId: string,
  method: string,
): boolean {
  return localRuntimeGatewayCapabilities.authorizeMethod(capabilityId, method);
}

export function clearLocalRuntimeGatewayCapabilitiesForTest(): void {
  localRuntimeGatewayCapabilities.clearForTest();
}

export function isLocalRuntimeGatewayCapabilityToken(token: string | undefined): boolean {
  return token?.startsWith(TOKEN_PREFIX) === true;
}

export function resolveLocalRuntimeGatewayHttpOperation(params: {
  method: string | undefined;
  pathname: string;
}): LocalRuntimeGatewayHttpOperation | undefined {
  if (params.method?.toUpperCase() !== "POST") {
    return undefined;
  }
  if (params.pathname === "/v1/chat/completions") {
    return LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS;
  }
  return undefined;
}
