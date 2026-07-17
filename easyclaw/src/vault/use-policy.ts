import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import {
  VAULT_HTTP_RESPONSE_MODES,
  VAULT_HTTP_TRANSPORTS,
  type VaultHttpInjection,
  type VaultHttpUsePolicy,
  type VaultSshSignUsePolicy,
  type VaultUsePolicy,
} from "./types.js";

const MAX_POLICY_BYTES = 64 * 1024;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function uniqueStrings(values: readonly string[], label: string, maxLength: number): string[] {
  if (!Array.isArray(values)) throw new Error(`Vault use policy ${label} must be an array`);
  const normalized = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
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

function normalizeHost(value: string): string {
  const host = value.trim().replace(/\.$/u, "").toLowerCase();
  if (!host || host.includes("*") || /[\s/\\@]/u.test(host)) {
    throw new Error("Vault use policy host must be one exact hostname or IP address");
  }
  if (isIP(host)) return host;
  const ascii = domainToASCII(host);
  if (
    !ascii ||
    ascii.length > 253 ||
    ascii.split(".").some((label) => !label || label.length > 63)
  ) {
    throw new Error("Vault use policy host is invalid");
  }
  return ascii;
}

function normalizeInjection(value: VaultHttpInjection): VaultHttpInjection {
  switch (value.type) {
    case "bearer": {
      const header = value.header?.trim() || undefined;
      if (header && !HTTP_TOKEN.test(header)) {
        throw new Error("Vault use policy bearer header is invalid");
      }
      return { type: "bearer", header };
    }
    case "header": {
      const name = value.name.trim();
      if (!HTTP_TOKEN.test(name)) throw new Error("Vault use policy header name is invalid");
      return { type: "header", name };
    }
    case "basic":
      return { type: "basic", username: value.username?.trim() || undefined };
    case "query": {
      const name = value.name.trim();
      if (!HTTP_TOKEN.test(name)) throw new Error("Vault use policy query name is invalid");
      return { type: "query", name };
    }
    case "path": {
      const marker = value.marker.trim();
      if (!marker || marker.length > 200 || /[\r\n\0/]/u.test(marker)) {
        throw new Error("Vault use policy path marker is invalid");
      }
      return { type: "path", marker };
    }
    case "json-pointer": {
      const pointer = value.pointer.trim();
      if (!pointer.startsWith("/") || pointer.length > 1000 || /[\r\n\0]/u.test(pointer)) {
        throw new Error("Vault use policy JSON pointer is invalid");
      }
      return { type: "json-pointer", pointer };
    }
  }
}

function normalizeHttpPolicy(policy: VaultHttpUsePolicy): VaultHttpUsePolicy {
  if (!VAULT_HTTP_TRANSPORTS.includes(policy.transport)) {
    throw new Error("Vault use policy HTTP transport is invalid");
  }
  if (policy.scheme !== "http" && policy.scheme !== "https") {
    throw new Error("Vault use policy HTTP scheme is invalid");
  }
  const methods = [
    ...new Set(uniqueStrings(policy.methods, "methods", 32).map((method) => method.toUpperCase())),
  ];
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
  return {
    protocol: "http",
    transport: policy.transport,
    scheme: policy.scheme,
    host: normalizeHost(policy.host),
    port: boundedInteger(policy.port, "port", 65_535),
    methods,
    pathPrefixes,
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
  const hostKeyFingerprints = uniqueStrings(
    policy.hostKeyFingerprints,
    "SSH host-key fingerprints",
    512,
  );
  if (hosts.length === 0 || users.length === 0) {
    throw new Error("Vault SSH signing policy requires at least one host and user");
  }
  return { protocol: "ssh-sign", hosts, users, hostKeyFingerprints };
}

/** Validate and normalize a policy before persisting or comparing it. */
export function normalizeVaultUsePolicy(policy: VaultUsePolicy): VaultUsePolicy {
  const normalized =
    policy.protocol === "http"
      ? normalizeHttpPolicy(policy)
      : policy.protocol === "ssh-sign"
        ? normalizeSshPolicy(policy)
        : undefined;
  if (!normalized) throw new Error("Vault use policy protocol is invalid");
  if (Buffer.byteLength(JSON.stringify(normalized), "utf8") > MAX_POLICY_BYTES) {
    throw new Error("Vault use policy exceeds the size limit");
  }
  return normalized;
}
