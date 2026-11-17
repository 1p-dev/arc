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
    provider: { type: "string", const: "player-one" },
    id: { type: "string", minLength: 1, maxLength: 200 },
  },
} as const;

export function vaultRef(id: string): VaultRef {
  return { source: "vault", provider: "player-one", id };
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
    candidate.provider !== "player-one" ||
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
  // A harness's file is a use of the item, and the one thing a harness is granted.
  if (value === "file") {
    return { effect: "allow", actions: ["discover", "use"] };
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

/**
 * Name the policy members the caller left out (#731).
 *
 * A bare `undefined` from this parser collapses every malformed policy into the
 * one word "policy" in `missing_request_fields`, which is what the reporter of
 * #731 met first: the refusal could not say that `pathPrefixes` or `injection`
 * was the member at fault, so the corrected request was a guess. An unknown
 * protocol still returns `undefined` -- the caller's own message lists the
 * protocols -- but a recognised protocol missing its own members throws, and
 * `oc_vault` surfaces the text.
 */
function requireUsePolicyMembers(protocol: string, members: Record<string, boolean>): void {
  const missing = Object.entries(members)
    .filter(([, present]) => !present)
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(`Vault use policy for protocol ${protocol} is missing: ${missing.join(", ")}`);
  }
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
    requireUsePolicyMembers("http", {
      host: Boolean(host),
      methods: Boolean(methods?.length),
      pathPrefixes: Boolean(pathPrefixes?.length),
      injection: Boolean(injection) && typeof injection === "object" && !Array.isArray(injection),
    });
    const scheme = policy.scheme === "http" ? "http" : "https";
    return {
      protocol: "http",
      transport: policy.transport === "proxy" ? "proxy" : "structured",
      scheme,
      host: host as string,
      port: positiveInteger(policy.port, scheme === "https" ? 443 : 80),
      methods: methods as string[],
      pathPrefixes: pathPrefixes as string[],
      // Only the outer shape is checked here. What an injection may contain is
      // owned by `normalizeVaultUsePolicy`, which names the offending member
      // rather than dropping it (#731).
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
    requireUsePolicyMembers("ssh-sign", {
      hosts: Boolean(hosts?.length),
      users: Boolean(users?.length),
    });
    return {
      protocol: "ssh-sign",
      hosts: hosts as string[],
      users: users as string[],
      hostKeyFingerprints: stringArray(policy.hostKeyFingerprints) ?? [],
    };
  }
  return undefined;
}
