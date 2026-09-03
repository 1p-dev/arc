import { createVaultSecretRefResolver } from "../vault/runtime.js";
import type { VaultSecretRefResolver } from "./resolve.js";
import { resolveConfigSecretTargetByPath } from "./target-registry.js";

function segments(path: string): string[] {
  return path
    .split(".")
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Stable server-side principal used for one configured secret consumer. */
export function vaultConsumerForSecretPath(path: string): string {
  const parts = segments(path);
  const target = resolveConfigSecretTargetByPath(parts);
  if (target?.providerId) {
    return `provider:${target.providerId}`;
  }
  if (
    parts[0] === "plugins" &&
    parts[1] === "entries" &&
    parts[2] &&
    parts[3] === "config" &&
    parts[4] === "webSearch"
  ) {
    return `provider:${parts[2]}`;
  }
  if (parts[0] === "plugins" && parts[1] === "entries" && parts[2] && parts[3] === "config") {
    return `plugin:${parts[2]}`;
  }
  if (parts[0] === "models" && parts[1] === "providers" && parts[2]) {
    return `provider:${parts[2]}`;
  }
  if (parts[0] === "channels" && parts[1]) {
    const accountIndex = parts.indexOf("accounts");
    return accountIndex >= 0 && parts[accountIndex + 1]
      ? `channel:${parts[1]}:${parts[accountIndex + 1]}`
      : `channel:${parts[1]}`;
  }
  if (parts[0] === "talk") {
    return parts[1] === "providers" && parts[2] ? `voice:${parts[2]}` : "voice:default";
  }
  if (parts[0] === "messages" && parts[1] === "tts") {
    return parts[2] ? `provider:${parts[2]}` : "tts:default";
  }
  if (parts[0] === "tools" && parts[1] === "web") {
    if (parts[2] === "fetch" && parts[3] === "firecrawl") {
      return "provider:firecrawl";
    }
    if (parts[2] === "search" && parts[3]) {
      const providerAliases: Record<string, string> = {
        gemini: "google",
        grok: "xai",
        kimi: "moonshot",
      };
      return `provider:${providerAliases[parts[3]] ?? parts[3]}`;
    }
    return "web:default";
  }
  if (parts[0] === "skills" && parts[1] === "entries") {
    return `skill:${parts[2] ?? "default"}`;
  }
  if (parts[0] === "agents" && parts.includes("memorySearch")) {
    return "memory-search";
  }
  if (parts[0] === "gateway") {
    return "gateway";
  }
  if (parts[0] === "cron") {
    return "cron";
  }
  if (parts[0] === "hooks") {
    return "hooks";
  }
  if (parts.includes("sandbox") && parts.includes("ssh")) {
    return "sandbox-ssh";
  }
  return target ? `secret-target:${target.entry.id}` : "runtime-secret";
}

export function createVaultResolverForSecretPath(params: {
  path: string;
  consumer?: string;
  purpose?: string;
}): VaultSecretRefResolver {
  const consumer = params.consumer?.trim() || vaultConsumerForSecretPath(params.path);
  return createVaultSecretRefResolver({
    principalType: "integration",
    principalId: consumer,
    consumer,
    purpose: params.purpose?.trim() || `resolve configured secret ${params.path}`,
  });
}
