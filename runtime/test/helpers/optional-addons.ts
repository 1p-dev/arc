/**
 * The optional bundled add-ons (`src/canon/optional-addons.json`) in tests.
 *
 * Private builds carry `extensions/<id>/` for each; the public tree drops the folders. Two things follow for a test:
 *
 * - A shared helper that wants an add-on among others loads it with `loadOptionalAddonPlugin`, which answers
 *   `undefined` while the folder is absent, so the rest of the helper still works.
 * - A test file that cannot run without an add-on is listed in `ADDON_DEPENDENT_TESTS`. The vitest configs exclude
 *   it while any add-on it needs is absent (`addonDependentTestExcludes`), so a full install runs exactly the tests
 *   it ran before. `src/plugins/optional-addons.guard.test.ts` fails when a test imports an add-on and is not listed.
 *
 * The specifier is built at run time, so the compiler resolves nothing here and typechecks with or without folders.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The ids of `src/canon/optional-addons.json`; the guard test pins that the two agree. */
export type OptionalAddonId = "anthropic-subscription" | "player-one-provider" | "player-one-trial";

/** True when `extensions/<id>/` is in this tree. */
export function isOptionalAddonPresent(id: OptionalAddonId, runtimeRoot: string = RUNTIME_ROOT): boolean {
  return fs.existsSync(path.join(runtimeRoot, "extensions", id, "index.ts"));
}

/**
 * The add-on's plugin (its index's default export), or `undefined` while its folder is absent. `T` is the plugin
 * shape the caller registers: the compiler cannot see a module it never resolves.
 */
export async function loadOptionalAddonPlugin<T extends { id: string }>(id: OptionalAddonId): Promise<T | undefined> {
  if (!isOptionalAddonPresent(id)) {
    return undefined;
  }
  const loaded = (await import(pathToFileURL(path.join(RUNTIME_ROOT, "extensions", id, "index.ts")).href)) as {
    default: T;
  };
  return loaded.default;
}

/** Every optional add-on's plugin under a camelCase key (the id without its dashes), `undefined` while its folder is absent. */
export async function loadOptionalAddonPlugins<T extends { id: string }>(): Promise<{
  anthropicSubscription: T | undefined;
  playerOneProvider: T | undefined;
  playerOneTrial: T | undefined;
}> {
  const [anthropicSubscription, playerOneProvider, playerOneTrial] = await Promise.all([
    loadOptionalAddonPlugin<T>("anthropic-subscription"),
    loadOptionalAddonPlugin<T>("player-one-provider"),
    loadOptionalAddonPlugin<T>("player-one-trial"),
  ]);
  return { anthropicSubscription, playerOneProvider, playerOneTrial };
}

/**
 * Runtime test files (paths from `runtime/`) that need an add-on, with the add-ons each needs. Add a file here when
 * it imports an add-on folder, reads its source, or can only pass with its plugin loaded (the contract tests read it
 * from `src/plugins/contracts/registry.ts`, the account tests through the loader; the guard test cannot see either).
 */
export const ADDON_DEPENDENT_TESTS: Readonly<Record<string, readonly OptionalAddonId[]>> = {
  "src/plugins/provider-composition.test.ts": ["anthropic-subscription"],
  "src/plugins/operator-extensions/operator-registration-gating-and-manifest-proof.test.ts": ["anthropic-subscription"],
  "src/agents/availability/router-accounts-real-manifest.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles.resolve-auth-profile-order.does-not-prioritize-lastgood-round-robin-ordering.test.ts": [
    "anthropic-subscription",
  ],
  "src/agents/auth-profiles.resolve-auth-profile-order.normalizes-z-ai-aliases-auth-order.test.ts": [
    "anthropic-subscription",
  ],
  "src/agents/auth-profiles.resolve-auth-profile-order.orders-by-lastused-no-explicit-order-exists.test.ts": [
    "anthropic-subscription",
  ],
  "src/agents/auth-profiles.resolve-auth-profile-order.uses-stored-profiles-no-config-exists.test.ts": [
    "anthropic-subscription",
  ],
  "src/agents/auth-profiles/machine-sign-in.guard.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/oauth.fallback-to-main-agent.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/oauth.openai-codex-refresh-fallback.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/oauth.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/order.player-one-plan.test.ts": ["player-one-provider", "player-one-trial"],
  "src/agents/auth-profiles/place-moving-session.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/place-session-account.pool-placement.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/place-session-account.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/placement-reading.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/provider-refresh.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/routability.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/session-override.cold-move.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/session-override.test.ts": ["anthropic-subscription"],
  "src/agents/cooldown/router-model-429-isolation.test.ts": ["player-one-provider", "player-one-trial"],
  "src/agents/model-fallback.player-one-plan-used-up.test.ts": ["player-one-provider"],
  "src/agents/pi-embedded-runner-extraparams.test.ts": ["anthropic-subscription"],
  "src/agents/pi-embedded-runner/anthropic-message-cache-prefix.test.ts": ["anthropic-subscription"],
  "src/agents/pi-embedded-runner/deferred-universe-claude-signin.real-pi.test.ts": ["anthropic-subscription"],
  "src/agents/pi-embedded-runner/plan-prompt-size.test.ts": [
    "anthropic-subscription",
    "player-one-provider",
    "player-one-trial",
  ],
  "src/agents/pi-embedded-runner/prompt-cache-prefix.test.ts": ["anthropic-subscription"],
  "src/agents/pi-embedded-runner/run/cache-prefix-guard.test.ts": ["anthropic-subscription"],
  "src/agents/pi-embedded-runner/run/trailing-context-append-only.test.ts": ["anthropic-subscription"],
  "src/agents/pi-model-discovery.player-one-plan.test.ts": ["player-one-provider", "player-one-trial"],
  "src/agents/pi-model-discovery.row-owns-wire.test.ts": ["player-one-provider"],
  "src/agents/providers/discovery-cache.per-key.test.ts": ["player-one-provider", "player-one-trial"],
  "src/agents/providers/discovery-cache.plan-key.test.ts": ["player-one-provider"],
  "src/agents/providers/player-one-plan-models.test.ts": ["player-one-provider", "player-one-trial"],
  "src/agents/providers/served-model-capture.test.ts": ["player-one-provider"],
  "src/auto-reply/reply.block-streaming.test.ts": ["anthropic-subscription"],
  "src/commands/auth-choice.test.ts": ["anthropic-subscription"],
  "src/gateway/harness-pool/pool-binding.test.ts": ["anthropic-subscription"],
  "src/gateway/harness-pool/pool.project-pool.test.ts": ["anthropic-subscription"],
  "src/gateway/harness-pool/pool.strict.test.ts": ["anthropic-subscription"],
  "src/gateway/harness-pool/session-profile.test.ts": ["anthropic-subscription"],
  "src/gateway/protocol-proxy-anthropic-strict.retention.test.ts": ["anthropic-subscription"],
  "src/gateway/server-methods/player-one-plans.running-gateway.test.ts": ["player-one-provider", "player-one-trial"],
  "src/gateway/server-methods/providers.plan-keys-connect.test.ts": ["player-one-provider", "player-one-trial"],
  "src/infra/provider-usage.auth.multi-account.test.ts": ["anthropic-subscription"],
  "src/infra/provider-usage.auth.multi-agent.test.ts": ["anthropic-subscription"],
  "src/infra/provider-usage.test.ts": ["anthropic-subscription"],
  "src/infra/provider-usage.usage-kind.test.ts": ["player-one-provider"],
  "src/infra/provider-usage.virtual-account.test.ts": ["anthropic-subscription"],
  "src/media-understanding/media-kind.test.ts": ["anthropic-subscription"],
  "src/plugins/contracts/player-one-provider-usage.contract.test.ts": ["player-one-provider"],
  "src/plugins/contracts/provider-manifest-parity.contract.test.ts": [
    "anthropic-subscription",
    "player-one-provider",
    "player-one-trial",
  ],
  "src/plugins/contracts/runtime.contract.test.ts": ["anthropic-subscription"],
  "src/plugins/provider-extension-splits.test.ts": ["anthropic-subscription"],
};

/**
 * Platform test files (paths from `platform-tests/`) that need an add-on.
 */
export const PLATFORM_ADDON_DEPENDENT_TESTS: Readonly<Record<string, readonly OptionalAddonId[]>> = {
  "unit/onboard-account-backfill.test.ts": ["anthropic-subscription"],
  "unit/onboard-account-profile.test.ts": ["anthropic-subscription"],
  "unit/onboard-oauth-refresh.test.ts": ["anthropic-subscription"],
  "unit/onboard-oauth-signin-errors.test.ts": ["anthropic-subscription"],
  "unit/onboard-second-account-connect.test.ts": ["anthropic-subscription"],
};

/** The files of `tests` to leave out of a run, given which add-ons this tree lacks. */
export function addonDependentTestExcludes(
  tests: Readonly<Record<string, readonly OptionalAddonId[]>>,
  runtimeRoot: string = RUNTIME_ROOT,
): string[] {
  return Object.entries(tests)
    .filter(([, needs]) => needs.some((id) => !isOptionalAddonPresent(id, runtimeRoot)))
    .map(([file]) => file);
}
