// Split out of `oc-vault-tool.ts` by chunk 18 (parameter parsing and coercion).
// Bodies are the original lines, unchanged.

import type { VaultSearchResult } from "../../vault/service.js";
import type { VaultAction, VaultHttpInjection, VaultRef, VaultUsePolicy } from "../../vault/types.js";

export const VAULT_REF_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["source", "provider", "id"],
  properties: {
    source: { type: "string", const: "vault" },
    provider: { type: "string", const: "easy" },
    id: { type: "string", minLength: 1, maxLength: 200 },
  },
} as const;

export function vaultRef(id: string): VaultRef {
  return { source: "vault", provider: "easy", id };
}

export function publicItem(item: VaultSearchResult) {
  const { id, ...metadata } = item;
  return { ref: vaultRef(id), commandRef: `vault:{${id}}`, ...metadata };
}

export function parseRef(value: unknown): VaultRef | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const candidate = value as Record<string, unknown>;
  if (
    candidate.source !== "vault" ||
    candidate.provider !== "easy" ||
    typeof candidate.id !== "string" ||
    !candidate.id.trim()
  ) {
    return undefined;
  }
  return vaultRef(candidate.id.trim());
}

export function stringArray(value: unknown): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    return undefined;
  }
  return value.map((entry) => entry.trim()).filter(Boolean);
}

export function text(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  return normalized || undefined;
}

export function boolean(value: unknown): boolean {
  return value === true;
}

export function requestedAccess(value: unknown):
  | {
      effect: "allow" | "deny";
      actions: VaultAction[];
    }
  | undefined {
  if (value === "use") {
    return { effect: "allow", actions: ["discover", "use"] };
  }
  if (value === "read") {
    return { effect: "allow", actions: ["discover", "read"] };
  }
  if (value === "owner") {
    return {
      effect: "allow",
      actions: ["discover", "use", "manage", "share", "delete"],
    };
  }
  if (value === "block") {
    return {
      effect: "deny",
      actions: ["discover", "use", "read", "manage", "share", "delete"],
    };
  }
  return undefined;
}

export function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function parseUsePolicy(value: unknown): VaultUsePolicy | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const policy = value as Record<string, unknown>;
  if (policy.protocol === "command") {
    return { protocol: "command" };
  }
  if (policy.protocol === "http") {
    const host = text(policy.host);
    const methods = stringArray(policy.methods);
    const pathPrefixes = stringArray(policy.pathPrefixes);
    const injection = policy.injection;
    if (
      !host ||
      !methods?.length ||
      !pathPrefixes?.length ||
      !injection ||
      typeof injection !== "object" ||
      Array.isArray(injection)
    ) {
      return undefined;
    }
    const scheme = policy.scheme === "http" ? "http" : "https";
    return {
      protocol: "http",
      transport: policy.transport === "proxy" ? "proxy" : "structured",
      scheme,
      host,
      port: positiveInteger(policy.port, scheme === "https" ? 443 : 80),
      methods,
      pathPrefixes,
      injection: injection as VaultHttpInjection,
      envAliases: stringArray(policy.envAliases) ?? [],
      allowPrivateNetwork: boolean(policy.allowPrivateNetwork),
      allowSameOriginRedirects: boolean(policy.allowSameOriginRedirects),
      maxRequestBytes: positiveInteger(policy.maxRequestBytes, 1024 * 1024),
      maxResponseBytes: positiveInteger(policy.maxResponseBytes, 4 * 1024 * 1024),
      responseMode: policy.responseMode === "metadata" || policy.responseMode === "none" ? policy.responseMode : "full",
    };
  }
  if (policy.protocol === "ssh-sign") {
    const hosts = stringArray(policy.hosts);
    const users = stringArray(policy.users);
    if (!hosts?.length || !users?.length) {
      return undefined;
    }
    return {
      protocol: "ssh-sign",
      hosts,
      users,
      hostKeyFingerprints: stringArray(policy.hostKeyFingerprints) ?? [],
    };
  }
  return undefined;
}
