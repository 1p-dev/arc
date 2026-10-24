import { getVaultService } from "../../vault/runtime.js";
import type { VaultService } from "../../vault/service.js";
import { canonicalHttpsUrl, resolveConnectionCallbackUrl } from "../callback-url.js";
import { optionalText } from "../google-workspace-config.js";
import { ConnectionOAuthIntentStore } from "../store.js";
import type { ByoAccessTokenProjector } from "./projector.js";
import type { ByoOAuthAdapterDependencies, ByoOAuthProviderDescriptor } from "./types.js";

/** Everything one adapter's operations share: its descriptor, its dependencies resolved, its projector. */
export type ByoAdapterContext = {
  descriptor: ByoOAuthProviderDescriptor;
  deps: ByoOAuthAdapterDependencies & { store: ConnectionOAuthIntentStore };
  projector: ByoAccessTokenProjector;
  fetch: typeof globalThis.fetch;
  timeoutMs: number;
  now(): number;
  vault(): Promise<VaultService>;
  callbackUrl(): string;
};

const REQUEST_TIMEOUT_MS = 15_000;

export function createByoAdapterContext(input: {
  descriptor: ByoOAuthProviderDescriptor;
  deps: ByoOAuthAdapterDependencies;
  projector: (context: Omit<ByoAdapterContext, "projector">) => ByoAccessTokenProjector;
}): ByoAdapterContext {
  const { descriptor } = input;
  const deps = { ...input.deps, store: input.deps.store ?? new ConnectionOAuthIntentStore() };
  const base: Omit<ByoAdapterContext, "projector"> = {
    descriptor,
    deps,
    fetch: deps.fetch ?? globalThis.fetch,
    timeoutMs: deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
    now: () => (deps.now ?? Date.now)(),
    vault: async () => deps.service ?? (await getVaultService()),
    callbackUrl: () =>
      canonicalHttpsUrl(
        deps.callbackUrls?.[descriptor.id] ?? resolveConnectionCallbackUrl(descriptor.id, deps.env),
        `${descriptor.label} callback URL`,
      ),
  };
  return { ...base, projector: input.projector(base) };
}

export function stateToken(descriptor: ByoOAuthProviderDescriptor, value: string): string {
  const normalized = value.trim();
  if (!/^[A-Za-z0-9_-]{32,128}$/u.test(normalized)) {
    throw new Error(`${descriptor.label} OAuth state is invalid`);
  }
  return normalized;
}

/** The setup options `start` and `requirements` take: the app's client ID and the provider's own options. */
export function normalizeSetupOptions(
  descriptor: ByoOAuthProviderDescriptor,
  input: Record<string, unknown>,
): { clientId?: string; clientOptions: Record<string, string> } {
  const clientId = optionalText(input.clientId, 256);
  if (input.clientId !== undefined && !clientId) {
    throw new Error(`clientId must be the ${descriptor.label} app's client ID`);
  }
  return { ...(clientId ? { clientId } : {}), clientOptions: descriptor.normalizeClientOptions(input) };
}
