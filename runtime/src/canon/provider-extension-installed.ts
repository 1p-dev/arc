/**
 * Leaf-safe, manifest-only availability seam for checking whether a provider's
 * extension (or detachable connection-mode attachment) is installed.
 *
 * Mirrors `canon/machine-sign-in.ts` and `infra/provider-usage.shared.ts`: this
 * module imports nothing so `canon/*`, `catalog/*`, and `agents/*` can gate
 * provider visibility without creating circular dependencies or growing the
 * plugin-sdk import graph (`plugin-graph-budget.test.ts`).
 *
 * `plugins/providers.ts` registers the live manifest-backed resolver at module
 * load time. Before a resolver is wired (for example in isolated leaf unit
 * tests with no plugin registry), `isProviderExtensionInstalled` returns `true`
 * so bare unit tests stay unaffected.
 */

export type ProviderExtensionInstalledCredType = "api_key" | "oauth" | "token" | "device_code" | "machine";

export type ProviderExtensionInstalledResolver = (
  providerId: string,
  credType?: ProviderExtensionInstalledCredType,
) => boolean;

/**
 * Runtime-native built-in providers that connect with an API key and have no
 * provider extension of their own (`runtimeNative: true` in
 * `agents/providers/known-providers.ts`, pinned equal by `known-providers.test.ts`).
 */
export const RUNTIME_NATIVE_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "typesafe",
  "voyage",
  "brave",
  "exa",
  "tavily",
  "firecrawl",
  "deepgram",
  "groq",
  "elevenlabs",
]);

/** True when `providerId` is a runtime-native built-in with no provider plugin. */
export function isRuntimeNativeProvider(providerId: string): boolean {
  const normalized = providerId.trim().toLowerCase();
  return normalized.length > 0 && RUNTIME_NATIVE_PROVIDER_IDS.has(normalized);
}

let installedResolver: ProviderExtensionInstalledResolver | undefined;

/** Wire the manifest-backed implementation from `plugins/providers.ts`. */
export function setProviderExtensionInstalledResolver(resolver: ProviderExtensionInstalledResolver | undefined): void {
  installedResolver = resolver;
}

/**
 * True when an active provider extension (bundled, trusted operator extension,
 * or enabled non-bundled plugin) owns `providerId` — or `providerId` is a
 * runtime-native built-in with no plugin (`runtimeNative: true` in
 * `known-providers.ts`).
 *
 * When `credType` is specified (e.g. `"oauth"`, `"token"`, `"device_code"`,
 * `"machine"`, `"api_key"`), also checks that an active manifest for
 * `providerId` (including trusted operator `providerAttachments`) supplies that
 * connection mode. Zero JS plugin code is loaded.
 */
export function isProviderExtensionInstalled(
  providerId: string,
  credType?: ProviderExtensionInstalledCredType,
): boolean {
  const normalized = providerId.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  if (!installedResolver) {
    return true;
  }
  return installedResolver(normalized, credType);
}
