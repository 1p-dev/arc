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
 * Runtime test files (paths from `runtime/`) left out whole while an add-on they need is absent, with the add-ons
 * each needs. A file goes here only when it cannot load without the add-on (a static import of its folder), or when
 * more than half its tests need it. Otherwise the tests that need it skip themselves with
 * `it.skipIf(!isOptionalAddonPresent("<id>"))`, take the plugin from `loadOptionalAddonPlugin`, and the rest run on
 * every tree. The guard test sees imports and paths, not a need that comes through the loader or a manifest (the
 * contract tests read it from `src/plugins/contracts/registry.ts`); a run without the folders is the backstop.
 */
export const ADDON_DEPENDENT_TESTS: Readonly<Record<string, readonly OptionalAddonId[]>> = {
  "extensions/cliproxy/integration.test.ts": ["player-one-provider"],
  "src/agents/agent-harness/auto-before-start.test.ts": ["anthropic-subscription"],
  "src/agents/agent-harness/entry-account-start.test.ts": ["anthropic-subscription"],
  "src/agents/agent-harness/multi-sign-in-and-diagnostics.test.ts": ["anthropic-subscription"],
  "src/agents/agent-harness/ordinary-agent-harness.test.ts": ["anthropic-subscription"],
  "src/agents/agent-harness/own-route-start.test.ts": ["anthropic-subscription"],
  "src/agents/agent-harness/pool-sign-ins.test.ts": ["anthropic-subscription"],
  "src/agents/agent-harness/run-on-doors.test.ts": ["anthropic-subscription"],
  "src/agents/agent-harness/run-on-model-verdict.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles.resolve-auth-profile-order.orders-by-lastused-no-explicit-order-exists.test.ts": [
    "anthropic-subscription",
  ],
  "src/agents/auth-profiles/oauth.fallback-to-main-agent.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/order.player-one-plan.test.ts": ["player-one-provider", "player-one-trial"],
  "src/agents/auth-profiles/place-moving-session.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/place-session-account.pool-placement.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/placement-reading.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/placer.soonest-refill.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/plan-own-stop.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/provider-refresh.test.ts": ["anthropic-subscription"],
  "src/agents/auth-profiles/session-override.test.ts": ["anthropic-subscription"],
  "src/agents/availability/router-accounts-real-manifest.test.ts": ["anthropic-subscription"],
  "src/agents/claude-cli-provision.resolver.test.ts": ["anthropic-subscription"],
  "src/agents/cooldown/router-model-429-isolation.test.ts": ["player-one-provider", "player-one-trial"],
  "src/agents/model-auth.per-key-lists.test.ts": ["player-one-provider"],
  "src/agents/model-auth.player-one-plan.test.ts": ["player-one-provider", "player-one-trial"],
  "src/agents/model-catalog.per-key-live.test.ts": ["player-one-provider"],
  "src/agents/model-fallback.player-one-plan-used-up.test.ts": ["player-one-provider"],
  "src/agents/pi-embedded-runner.auth-profile-live-update.test.ts": ["anthropic-subscription"],
  "src/agents/pi-embedded-runner.router-key-pause.test.ts": ["player-one-provider"],
  "src/agents/pi-embedded-runner.trial-cooldown-probe.test.ts": ["player-one-trial"],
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
  "src/agents/pi-model-discovery.per-key.test.ts": ["player-one-provider"],
  "src/agents/pi-model-discovery.player-one-plan.test.ts": ["player-one-provider", "player-one-trial"],
  "src/agents/pi-model-discovery.row-owns-wire.test.ts": ["player-one-provider"],
  "src/agents/providers/discovery-cache.per-key.test.ts": ["player-one-provider", "player-one-trial"],
  "src/agents/providers/discovery-cache.plan-key.test.ts": ["player-one-provider"],
  "src/agents/providers/player-one-plan-models.test.ts": ["player-one-provider", "player-one-trial"],
  "src/agents/providers/served-model-capture.test.ts": ["player-one-provider"],
  "src/agents/routing/router.removed-account.test.ts": ["anthropic-subscription"],
  "src/agents/routing/router.removed-trial.test.ts": [
    "anthropic-subscription",
    "player-one-provider",
    "player-one-trial",
  ],
  "src/agents/routing/router.stored-accounts.test.ts": ["anthropic-subscription"],
  "src/auto-reply/account-label-pool.test.ts": ["anthropic-subscription"],
  "src/auto-reply/reply.block-streaming.test.ts": ["anthropic-subscription"],
  "src/auto-reply/reply/directive-handling.model-status-visibility.test.ts": ["anthropic-subscription"],
  "src/auto-reply/reply/missing-extension-pin.reply.test.ts": ["anthropic-subscription"],
  "src/auto-reply/reply/refused-recommendation.turn.test.ts": ["anthropic-subscription"],
  "src/auto-reply/reply/removed-account-pin.reply.test.ts": ["anthropic-subscription"],
  "src/commands/agent.missing-extension.test.ts": ["anthropic-subscription"],
  "src/commands/agent.pool-fence-fixture.test.ts": ["anthropic-subscription"],
  "src/commands/agent.pool-fence.test.ts": ["anthropic-subscription"],
  "src/commands/agent.removed-pin.test.ts": ["anthropic-subscription"],
  "src/commands/agent.unserving-pick.test.ts": ["anthropic-subscription"],
  "src/cron/isolated-agent.missing-extension.test.ts": ["anthropic-subscription"],
  "src/cron/isolated-agent.removed-pin.test.ts": ["anthropic-subscription"],
  "src/gateway/account-model-list.test.ts": ["anthropic-subscription"],
  "src/gateway/harness-pool/pool-binding.test.ts": ["anthropic-subscription"],
  "src/gateway/harness-pool/pool.project-pool.test.ts": ["anthropic-subscription"],
  "src/gateway/harness-pool/pool.strict.test.ts": ["anthropic-subscription"],
  "src/gateway/harness-pool/seed.test.ts": ["anthropic-subscription"],
  "src/gateway/harness-pool/session-profile.test.ts": ["anthropic-subscription"],
  "src/gateway/harness-pool/session-target-pool-order.test.ts": ["anthropic-subscription"],
  "src/gateway/harness-pool/two-projects-isolation.test.ts": ["anthropic-subscription"],
  "src/gateway/harness-pool/unread-agent-row.test.ts": ["anthropic-subscription"],
  "src/gateway/paused-account-usage-recheck.test.ts": [
    "anthropic-subscription",
    "player-one-provider",
    "player-one-trial",
  ],
  "src/gateway/protocol-proxy-account-walk.pool.test.ts": ["anthropic-subscription"],
  "src/gateway/protocol-proxy-anthropic-strict.retention.test.ts": ["anthropic-subscription"],
  "src/gateway/protocol-proxy-anthropic-strict.sign-in-walk.test.ts": ["anthropic-subscription"],
  "src/gateway/server-methods/chat-queue.first-message-start.test.ts": ["anthropic-subscription"],
  "src/gateway/server-methods/harness-start-warning.test.ts": ["anthropic-subscription"],
  "src/gateway/server-methods/models-verdict-and-refusals.test.ts": ["anthropic-subscription"],
  "src/gateway/server-methods/first-message-picks.test.ts": ["anthropic-subscription"],
  "src/gateway/server-methods/player-one-plans.running-gateway.test.ts": ["player-one-provider", "player-one-trial"],
  "src/gateway/server-methods/routing.eligible-harnesses.test.ts": ["anthropic-subscription"],
  "src/infra/provider-usage.auth.multi-account.test.ts": ["anthropic-subscription"],
  "src/infra/provider-usage.auth.multi-agent.test.ts": ["anthropic-subscription"],
  "src/infra/provider-usage.read-skip.sweep.test.ts": ["anthropic-subscription"],
  "src/infra/provider-usage.usage-kind.test.ts": ["player-one-provider"],
  "src/plugins/contracts/player-one-provider-usage.contract.test.ts": ["player-one-provider"],
  "src/plugins/managed-accounts.test.ts": ["player-one-trial"],
  "src/plugins/provider-extension-splits.test.ts": ["anthropic-subscription"],
  "src/web-search/player-one-trial-search.test.ts": ["player-one-provider", "player-one-trial"],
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
