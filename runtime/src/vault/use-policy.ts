import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import {
  VAULT_HTTP_INJECTION_TYPES,
  VAULT_HTTP_RESPONSE_MODES,
  VAULT_HTTP_TRANSPORTS,
  type VaultCommandUsePolicy,
  type VaultHttpInjection,
  type VaultHttpPublicTarget,
  type VaultHttpTokenFreeLinkRule,
  type VaultHttpUsePolicy,
  type VaultSshSignUsePolicy,
  type VaultUseLimits,
  type VaultUsePolicy,
} from "./types.js";

const MAX_POLICY_BYTES = 64 * 1024;
// Mirrors the broker contract's MaxRequestBytes (services/vault/internal/
// contract/types.go) and must move with it: a policy above the broker's
// ceiling is rejected there, and one above this bound is rejected here, so
// the two disagreeing is a refusal at whichever side is lower (#578).
const MAX_REQUEST_BYTES = 256 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_USE_REQUESTS = 1_000_000;
const MAX_USE_REQUESTS_PER_MINUTE = 100_000;
const MAX_CONCURRENT_USE_REQUESTS = 64;
const MAX_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_ABSOLUTE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const MAX_PUBLIC_TARGETS = 8;
const MAX_PUBLIC_TARGET_PATH_PREFIXES = 32;
const PUBLIC_TARGET_METHODS = ["GET", "HEAD"] as const;
const MAX_TOKEN_FREE_LINK_RULES = 16;
const MAX_TOKEN_FREE_LINK_KEYS = 32;
const MAX_TOKEN_FREE_LINK_KEY_LENGTH = 128;
const MAX_TOKEN_FREE_LINK_PATH_LENGTH = 256;

export const DEFAULT_VAULT_USE_LIMITS: VaultUseLimits = {
  maxConcurrentRequests: 1,
};
export const DEFAULT_VAULT_USE_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_VAULT_USE_ABSOLUTE_TIMEOUT_MS = 15 * 60 * 1000;

function uniqueStrings(values: readonly string[], label: string, maxLength: number): string[] {
  if (!Array.isArray(values)) {
    throw new Error(`Vault use policy ${label} must be an array`);
  }
  const normalized = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  // oxlint-disable-next-line no-control-regex -- a NUL or newline in a policy value is what this rejects.
  if (normalized.some((value) => value.length > maxLength || /[\r\n\0]/u.test(value))) {
    throw new Error(`Vault use policy ${label} is invalid`);
  }
  return normalized;
}

function boundedInteger(value: number, label: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`Vault use policy ${label} is invalid`);
  }
  return value;
}

function optionalBoundedInteger(value: number | undefined, label: string, maximum: number): number | undefined {
  return value === undefined ? undefined : boundedInteger(value, label, maximum);
}

function normalizeHost(value: string): string {
  const host = value.trim().replace(/\.$/u, "").toLowerCase();
  if (!host || host.includes("*") || /[\s/\\@]/u.test(host)) {
    throw new Error("Vault use policy host must be one exact hostname or IP address");
  }
  if (isIP(host)) {
    return host;
  }
  const ascii = domainToASCII(host);
  if (!ascii || ascii.length > 253 || ascii.split(".").some((label) => !label || label.length > 63)) {
    throw new Error("Vault use policy host is invalid");
  }
  return ascii;
}

const INJECTION_TYPE_LIST = VAULT_HTTP_INJECTION_TYPES.join(", ");

/** One required member of an injection, named in the refusal when it is absent. */
function injectionMember(injection: Record<string, unknown>, member: string, type: string): string {
  const raw = injection[member];
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`Vault use policy injection.${member} is required for a ${type} injection and must be a string`);
  }
  return raw.trim();
}

/** One optional member of an injection; present and non-string is a refusal, absent is not. */
function optionalInjectionMember(injection: Record<string, unknown>, member: string, type: string): string | undefined {
  const raw = injection[member];
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new Error(`Vault use policy injection.${member} for a ${type} injection must be a string`);
  }
  return raw.trim() || undefined;
}

/**
 * Validate the injection rather than trust the caller's cast (#731).
 *
 * This used to be a bare `switch` over the union with no default, so at runtime
 * an injection whose `type` was missing or unrecognised matched no case and the
 * function returned `undefined`. Nothing noticed: the policy was stored with
 * `injection: undefined`, and the *second* normalisation pass -- `requestUse`
 * normalises, then `addUseBinding` normalises again -- read `.type` off that
 * undefined and threw. `oc_vault`'s catch turns any throw on the `request`
 * action into `invalid_request`, so a compiling agent saw
 * `TypeError: Cannot read properties of undefined (reading 'type')` and had no
 * way to learn which field was wrong. The broker has always refused an unknown
 * injection type outright (`services/vault/internal/contract/types.go`), so the
 * silent drop was also gateway-side drift away from the contract.
 *
 * Every refusal now names the exact field and what it accepts.
 */
function normalizeInjection(value: unknown): VaultHttpInjection {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      `Vault use policy injection must be an object naming injection.type as one of: ${INJECTION_TYPE_LIST}`,
    );
  }
  const injection = value as Record<string, unknown>;
  switch (injection.type) {
    case "bearer": {
      const header = optionalInjectionMember(injection, "header", "bearer");
      if (header && !HTTP_TOKEN.test(header)) {
        throw new Error("Vault use policy injection.header is invalid: it must be one HTTP header token");
      }
      return { type: "bearer", header };
    }
    case "header": {
      const name = injectionMember(injection, "name", "header");
      if (!HTTP_TOKEN.test(name)) {
        throw new Error("Vault use policy injection.name is invalid: it must be one HTTP header token");
      }
      return { type: "header", name };
    }
    case "basic":
      return { type: "basic", username: optionalInjectionMember(injection, "username", "basic") };
    case "query": {
      const name = injectionMember(injection, "name", "query");
      if (!HTTP_TOKEN.test(name)) {
        throw new Error("Vault use policy injection.name is invalid: it must be one query-parameter token");
      }
      return { type: "query", name };
    }
    case "path": {
      const marker = injectionMember(injection, "marker", "path");
      // oxlint-disable-next-line no-control-regex -- a NUL or newline in a policy value is what this rejects.
      if (marker.length > 200 || /[\r\n\0/]/u.test(marker)) {
        throw new Error("Vault use policy injection.marker is invalid: at most 200 characters and no slash or newline");
      }
      return { type: "path", marker };
    }
    case "json-pointer": {
      const pointer = injectionMember(injection, "pointer", "json-pointer");
      // oxlint-disable-next-line no-control-regex -- a NUL or newline in a policy value is what this rejects.
      if (!pointer.startsWith("/") || pointer.length > 1000 || /[\r\n\0]/u.test(pointer)) {
        throw new Error("Vault use policy injection.pointer is invalid: it must be a JSON pointer starting with /");
      }
      return { type: "json-pointer", pointer };
    }
    default:
      throw new Error(`Vault use policy injection.type is invalid: it must be one of ${INJECTION_TYPE_LIST}`);
  }
}

/** The public lane forwards no credential, so it stays read-only regardless of the main policy. */
function normalizePublicTarget(target: VaultHttpPublicTarget): VaultHttpPublicTarget {
  const methods = [...new Set(uniqueStrings(target.methods, "public target methods", 8).map((m) => m.toUpperCase()))];
  if (methods.length === 0 || methods.some((method) => !PUBLIC_TARGET_METHODS.includes(method as "GET" | "HEAD"))) {
    throw new Error("Vault use policy public targets allow only GET and HEAD");
  }
  const pathPrefixes = uniqueStrings(target.pathPrefixes, "public target path prefixes", 2048);
  if (
    pathPrefixes.length === 0 ||
    pathPrefixes.length > MAX_PUBLIC_TARGET_PATH_PREFIXES ||
    pathPrefixes.some((prefix) => !prefix.startsWith("/"))
  ) {
    throw new Error("Vault use policy public target must allow at least one absolute path prefix");
  }
  return {
    host: normalizeHost(target.host),
    port: boundedInteger(target.port, "public target port", 65_535),
    methods,
    pathPrefixes,
  };
}

function normalizeTokenFreeLinkRule(rule: VaultHttpTokenFreeLinkRule): VaultHttpTokenFreeLinkRule {
  if (!rule || typeof rule !== "object") {
    throw new Error("Vault use policy tokenFreeLinks rule is invalid");
  }
  const keys = uniqueStrings(rule.keys, "tokenFreeLinks keys", MAX_TOKEN_FREE_LINK_KEY_LENGTH);
  if (
    keys.length === 0 ||
    keys.length > MAX_TOKEN_FREE_LINK_KEYS ||
    // oxlint-disable-next-line no-control-regex -- control chars in JSON key names are refused.
    keys.some((key) => /[\x00-\x1f\x7f]/u.test(key))
  ) {
    throw new Error("Vault use policy tokenFreeLinks keys are invalid");
  }
  if (rule.onPathsWith !== undefined && typeof rule.onPathsWith !== "string") {
    throw new Error("Vault use policy tokenFreeLinks path filter is invalid");
  }
  const onPathsWith = rule.onPathsWith?.trim();
  if (onPathsWith !== undefined && onPathsWith.length > 0) {
    if (
      !onPathsWith.startsWith("/") ||
      onPathsWith.length > MAX_TOKEN_FREE_LINK_PATH_LENGTH ||
      // oxlint-disable-next-line no-control-regex -- control chars and whitespace in path filters are refused.
      /[\x00-\x1f\x7f\s\\]/u.test(onPathsWith) ||
      onPathsWith.split("/").some((segment) => segment === "." || segment === "..")
    ) {
      throw new Error("Vault use policy tokenFreeLinks path filter is invalid");
    }
    return { keys, onPathsWith };
  }
  return { keys };
}

function normalizeHttpPolicy(policy: VaultHttpUsePolicy): VaultHttpUsePolicy {
  if (!VAULT_HTTP_TRANSPORTS.includes(policy.transport)) {
    throw new Error("Vault use policy HTTP transport is invalid");
  }
  if (policy.scheme !== "http" && policy.scheme !== "https") {
    throw new Error("Vault use policy HTTP scheme is invalid");
  }
  const methods = [...new Set(uniqueStrings(policy.methods, "methods", 32).map((method) => method.toUpperCase()))];
  if (methods.length === 0 || methods.some((method) => !HTTP_TOKEN.test(method))) {
    throw new Error("Vault use policy must allow at least one valid HTTP method");
  }
  const pathPrefixes = uniqueStrings(policy.pathPrefixes, "path prefixes", 2048);
  if (pathPrefixes.length === 0 || pathPrefixes.some((prefix) => !prefix.startsWith("/"))) {
    throw new Error("Vault use policy must allow at least one absolute path prefix");
  }
  const envAliases = uniqueStrings(policy.envAliases, "environment aliases", 128);
  if (envAliases.some((name) => !ENV_NAME.test(name))) {
    throw new Error("Vault use policy environment alias is invalid");
  }
  if (!VAULT_HTTP_RESPONSE_MODES.includes(policy.responseMode)) {
    throw new Error("Vault use policy response mode is invalid");
  }
  const publicTargets = (policy.publicTargets ?? []).map(normalizePublicTarget);
  if (publicTargets.length > MAX_PUBLIC_TARGETS) {
    throw new Error("Vault use policy public targets are invalid");
  }
  const tokenFreeLinks = (policy.tokenFreeLinks ?? []).map(normalizeTokenFreeLinkRule);
  if (tokenFreeLinks.length > MAX_TOKEN_FREE_LINK_RULES) {
    throw new Error("Vault use policy tokenFreeLinks are invalid");
  }
  return {
    protocol: "http",
    transport: policy.transport,
    scheme: policy.scheme,
    host: normalizeHost(policy.host),
    port: boundedInteger(policy.port, "port", 65_535),
    methods,
    pathPrefixes,
    // Omitted entirely when empty: older brokers reject unknown policy fields,
    // so only policies that genuinely need the public lane carry the field.
    ...(publicTargets.length > 0 ? { publicTargets } : {}),
    ...(tokenFreeLinks.length > 0 ? { tokenFreeLinks } : {}),
    injection: normalizeInjection(policy.injection),
    envAliases,
    allowPrivateNetwork: policy.allowPrivateNetwork === true,
    allowSameOriginRedirects: policy.allowSameOriginRedirects === true,
    maxRequestBytes: boundedInteger(policy.maxRequestBytes, "request size", MAX_REQUEST_BYTES),
    maxResponseBytes: boundedInteger(policy.maxResponseBytes, "response size", MAX_RESPONSE_BYTES),
    responseMode: policy.responseMode,
  };
}

function normalizeSshPolicy(policy: VaultSshSignUsePolicy): VaultSshSignUsePolicy {
  const hosts = uniqueStrings(policy.hosts, "SSH hosts", 253).map(normalizeHost);
  const users = uniqueStrings(policy.users, "SSH users", 128);
  const hostKeyFingerprints = uniqueStrings(policy.hostKeyFingerprints, "SSH host-key fingerprints", 512);
  if (hosts.length === 0 || users.length === 0) {
    throw new Error("Vault SSH signing policy requires at least one host and user");
  }
  return { protocol: "ssh-sign", hosts, users, hostKeyFingerprints };
}

function normalizeCommandPolicy(_policy: VaultCommandUsePolicy): VaultCommandUsePolicy {
  return { protocol: "command" };
}

/** Validate and normalize a policy before persisting or comparing it. */
export function normalizeVaultUsePolicy(policy: VaultUsePolicy): VaultUsePolicy {
  const normalized =
    policy.protocol === "command"
      ? normalizeCommandPolicy(policy)
      : policy.protocol === "http"
        ? normalizeHttpPolicy(policy)
        : policy.protocol === "ssh-sign"
          ? normalizeSshPolicy(policy)
          : undefined;
  if (!normalized) {
    throw new Error("Vault use policy protocol is invalid");
  }
  if (Buffer.byteLength(JSON.stringify(normalized), "utf8") > MAX_POLICY_BYTES) {
    throw new Error("Vault use policy exceeds the size limit");
  }
  return normalized;
}

export function normalizeVaultUseLimits(limits: Partial<VaultUseLimits> = {}): VaultUseLimits {
  return {
    maxRequests: optionalBoundedInteger(limits.maxRequests, "maximum request count", MAX_USE_REQUESTS),
    requestsPerMinute: optionalBoundedInteger(
      limits.requestsPerMinute,
      "requests per minute",
      MAX_USE_REQUESTS_PER_MINUTE,
    ),
    maxConcurrentRequests: boundedInteger(
      limits.maxConcurrentRequests ?? DEFAULT_VAULT_USE_LIMITS.maxConcurrentRequests,
      "maximum concurrent requests",
      MAX_CONCURRENT_USE_REQUESTS,
    ),
  };
}

export function normalizeVaultUseTimeouts(input: { idleTimeoutMs?: number; absoluteTimeoutMs?: number }): {
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
} {
  const absoluteTimeoutMs = boundedInteger(
    input.absoluteTimeoutMs ?? DEFAULT_VAULT_USE_ABSOLUTE_TIMEOUT_MS,
    "absolute timeout",
    MAX_ABSOLUTE_TIMEOUT_MS,
  );
  const idleTimeoutMs = boundedInteger(
    input.idleTimeoutMs ?? DEFAULT_VAULT_USE_IDLE_TIMEOUT_MS,
    "idle timeout",
    Math.min(MAX_IDLE_TIMEOUT_MS, absoluteTimeoutMs),
  );
  return { idleTimeoutMs, absoluteTimeoutMs };
}

/**
 * When a use binding's own authority ends, and which clock ends it.
 *
 * The store settles every binding row against this and the delete guard
 * reports it, so the arithmetic has one owner. `absoluteAt` is bounded by any
 * caller-supplied expiry; `idleAt` runs from the last use, or from creation
 * when the broker has never exercised the binding.
 */
export function resolveVaultUseBindingExpiry(binding: {
  createdAt: number;
  lastUsedAt?: number | null;
  expiresAt?: number | null;
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
}): { idleAt: number; absoluteAt: number; at: number; reason: "expired_idle" | "expired_absolute" } {
  const absoluteAt = Math.min(
    binding.createdAt + binding.absoluteTimeoutMs,
    binding.expiresAt ?? Number.POSITIVE_INFINITY,
  );
  const idleAt = (binding.lastUsedAt ?? binding.createdAt) + binding.idleTimeoutMs;
  return idleAt < absoluteAt
    ? { idleAt, absoluteAt, at: idleAt, reason: "expired_idle" }
    : { idleAt, absoluteAt, at: absoluteAt, reason: "expired_absolute" };
}
