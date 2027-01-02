import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import {
  GOOGLE_ANTIGRAVITY_PROVIDER,
  isMachineSignInCredentialType,
  isVirtualAccountProfileId,
  nodeIdOfMachineSignInProfile,
} from "../../canon/machine-sign-in.js";

/**
 * Every branch on a stored credential's type was audited for the `machine` type (a sign-in held on a computer, plan
 * A-1126-42), which holds no secret: each one gives it its own case or fails closed, and none reads it as an OAuth
 * sign-in, a token or a key. Several used to fall through to the OAuth branch by default (`secretRefOf` in store.ts,
 * `credentialMode` in commands/models/auth.ts, the `models list` overview), so a new branch, or a new file with one,
 * must be checked the same way before this census is updated.
 *
 * The census counts the branches per file (`.type === "oauth" | "api_key" | "token"`, either sense, and `case` labels
 * of those types), with what each file does with a `machine` entry. Some match a `.type` that is not a credential's
 * (an event's, a plan's); they are listed so a credential branch added beside them is still counted.
 * `machine-sign-in.fail-closed.test.ts` drives the shared helpers with one.
 */

const runtimeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const BRANCH = /\.type (?:===|!==) "(?:oauth|api_key|token)"|case "(?:oauth|api_key|token)":/g;

const CENSUS: Record<string, { branches: number; machine: string }> = {
  // An optional add-on: counted only where its folder is (a public tree has none), so the census runs on both trees.
  ...(isOptionalAddonPresent("anthropic-subscription")
    ? { "extensions/anthropic-subscription/index.ts": { branches: 1, machine: "lists OAuth ids only" } }
    : {}),
  "extensions/cloudflare-ai-gateway/index.ts": { branches: 3, machine: "API keys only" },
  "extensions/github-copilot/index.ts": { branches: 3, machine: "keys and tokens only" },
  "extensions/openai-codex/codex-cli-projection.ts": { branches: 1, machine: "OAuth only (Codex default slot pin)" },
  "extensions/player-one-models/auth-state.ts": { branches: 3, machine: "allow-list of the three types skips it" },
  "src/agents/agent-harness/no-usable-account.ts": {
    branches: 1,
    machine: "returned before it, never offered as a way through; the branch is for a key its provider never uses",
  },
  "src/agents/auth-health.ts": { branches: 5, machine: "filtered out before health is built" },
  "src/agents/auth-profiles/account-identity.ts": { branches: 2, machine: "OAuth only" },
  "src/agents/auth-profiles/adapter-sync.ts": {
    branches: 4,
    machine: "API-key router connections and virtual accounts only; machine sign-ins never matched",
  },
  "src/agents/auth-profiles/agent-use.ts": {
    branches: 4,
    machine:
      'its own case (`type === "machine"`): machine sign-ins keep provider off-by-default; routed `:via:` accounts follow `accountKind` and operator settings',
  },
  "src/agents/auth-profiles/auth-health.ts": { branches: 1, machine: "OAuth only" },
  "src/agents/auth-profiles/auth-refresh.ts": { branches: 1, machine: "refreshes OAuth only" },
  "src/agents/auth-profiles/credential-state.ts": { branches: 4, machine: "never eligible; no environment reference" },
  "src/agents/auth-profiles/extension-ready.ts": {
    branches: 13,
    machine:
      'handles `type === "machine"` explicitly, before the OAuth and token branches, for the extension-installed check, the installed/not installed/unknown state and the missing hint; skipped in direct subscription and sign-in mode checks; the Player One Voice platform-key cases and the reason a provider never uses a saved key match `api_key` only, so a machine sign-in keeps its own missing-extension hint. It answers whether an extension is there, never whether an account may serve',
  },
  "src/agents/auth-profiles/external-cli-sync.ts": { branches: 2, machine: "syncs OAuth only" },
  "src/agents/auth-profiles/machine-sign-in-credential.ts": { branches: 3, machine: "its own case: no secret ref" },
  "src/agents/auth-profiles/migrate-virtual-accounts.ts": {
    branches: 9,
    machine: "API-key router connections and legacy derived profiles only; machine sign-ins skipped",
  },
  "src/agents/auth-profiles/oauth-refresh-attempt.ts": { branches: 1, machine: "OAuth only" },
  "src/agents/auth-profiles/oauth-refresh-rescue.ts": { branches: 1, machine: "OAuth only" },
  "src/agents/auth-profiles/oauth.ts": {
    branches: 12,
    machine:
      "resolveApiKeyForProfile returns null first; apiKeySourceForProfile and isRouterConnectionParentForAdapter accept api_key only so a machine sign-in returns no source",
  },
  "src/agents/auth-profiles/onboard-status.ts": {
    branches: 8,
    machine:
      'its own row before key preview; in resolveRowExtensionMetadata the never-used-key check matches `api_key` only, so a machine sign-in gets no such reason, and the other two checks run strictly after `row.type === "machine"` fail-closed branches',
  },
  "src/agents/auth-profiles/order.ts": {
    branches: 3,
    machine: "ineligible, so in no order; direct api_key check skips it",
  },
  "src/agents/auth-profiles/paid-extra.ts": {
    branches: 1,
    machine: 'explicitly skips `type === "machine"` in isSubscriptionSignIn; oauth branch only reads accountId',
  },
  "src/agents/auth-profiles/profiles.ts": {
    branches: 13,
    machine: "stored as is; nothing to vault; syncDerivedVirtualAccountCredentials skips non-api_key credentials",
  },
  "src/agents/auth-profiles/repair.ts": { branches: 3, machine: "OAuth only" },
  "src/agents/auth-profiles/routability.ts": {
    branches: 4,
    machine: "serves no kind; no stand-in key; no saved answer about a plan, which only a key has",
  },
  "src/agents/auth-profiles/router-moved.ts": {
    branches: 1,
    machine: "API-key router connections only; a machine sign-in is no router connection, so it is skipped",
  },
  "src/agents/auth-profiles/store-sidecar.ts": {
    branches: 2,
    machine:
      "api_key check skips non-api_key entries when detecting stripped stores without a sidecar; the tombstone drop takes OAuth rows only, so a sign-in on a tombstoned slot stays",
  },
  "src/agents/auth-profiles/usage.ts": {
    branches: 1,
    machine: "API keys only: the hour of a router key's pause; a machine sign-in keeps its stored rest",
  },
  "src/agents/auth-profiles/store.ts": { branches: 10, machine: "parsed apart; no inline secret; saved as is" },
  "src/agents/availability/evaluate.ts": {
    branches: 2,
    machine: 'explicitly skips `type === "machine"` in candidate enumeration; only oauth/token reads `expires`',
  },
  "src/agents/claude-cli-provision.ts": {
    branches: 2,
    machine: "OAuth only (default selector + core provider/type ownership guard)",
  },
  "src/agents/cooldown/usage-provider.ts": {
    branches: 4,
    machine: "no key resolved, so no meter read; never marked a key account (B-5b)",
  },
  "src/agents/harnesses/setup-options.ts": { branches: 1, machine: "a catalogue plan, not a credential" },
  "src/agents/model-auth-label.ts": { branches: 2, machine: "its own label" },
  "src/agents/model-auth.ts": { branches: 1, machine: "not an API key; resolves to nothing" },
  "src/agents/model-billing.ts": {
    branches: 3,
    machine:
      "its provider serves no kind; machine is not a sign-in; isStandInKeyCredential accepts api_key only, so it never counts as a stand-in key",
  },
  "src/agents/models-config.providers.ts": { branches: 3, machine: "skipped as a provider's auth" },
  "src/agents/no-answer/accounts.ts": {
    branches: 2,
    machine:
      "display-only no-answer card wording: availability evaluation skips machine sign-ins before verdicts reach here, and both api_key checks only distinguish API keys from sign-in accounts (nothing routes, refuses, or reads secrets)",
  },
  "src/agents/pi-auth-credentials.ts": { branches: 7, machine: "converts to nothing" },
  "src/agents/pi-embedded-runner/run/attempt.ts": { branches: 1, machine: "API key only" },
  "src/agents/pi-model-discovery.ts": { branches: 3, machine: "API keys only" },
  "src/agents/providers/account-test/chat.ts": { branches: 4, machine: "no secrets to redact; OAuth refresh only" },
  "src/agents/providers/outbound-transport.ts": {
    branches: 4,
    machine:
      "parent adapter guard and parent key fallback check api_key only; machine has no via binding and fails closed if referenced as a router parent. A :via: id is kept direct only for oauth/token; a machine credential under one fails closed (machine ids are never :via:)",
  },
  "src/agents/providers/player-one-plans-own-chat.ts": {
    branches: 1,
    machine:
      'gated explicitly on credential.type === "machine" (isOwnChatAccount) and ineligible before the OAuth expiry check',
  },
  "src/agents/providers/router-credential-binding.ts": {
    branches: 2,
    machine: "reads a key or a token to bind it to its router; a machine sign-in holds neither and is never bound",
  },
  "src/agents/providers/provider-access.ts": { branches: 1, machine: "not an API key: refused" },
  "src/agents/tool-result-mask/auth-profiles.runtime.ts": {
    branches: 3,
    machine: "holds no secret; skipped by tool-result mask",
  },
  "src/agents/tools/nodes-steps.text.ts": { branches: 1, machine: "a step target, not a credential" },
  "src/agents/tools/whoami-tool.ts": { branches: 1, machine: "never matches a model's provider" },
  "src/auto-reply/reply/directive-handling.auth.ts": {
    branches: 9,
    machine:
      "its own label, before the OAuth one (compact, verbose and hidden summary; config mode mismatch fails closed)",
  },
  "src/backup/fresh-check.ts": {
    branches: 6,
    machine:
      'explicitly skips `type === "machine"` in providerVaultItemIdsFromProfiles and hasUsableProviderCredentials; credentialSecretRef returns undefined for it',
  },
  "src/backup/pack-instance.ts": { branches: 1, machine: "OAuth only" },
  "src/canon/provider-account-subject.ts": {
    branches: 4,
    machine:
      'display-only plainAccountKindLabel maps subscription/oauth/token/machine to "sign-in", api/api_key to "API key", and included to "included" for notice/refusal wording; accountNamingKind renames api_key only, so a machine sign-in keeps its subscription kind and reads "sign-in"; nothing routes, refuses or chooses on it',
  },
  "src/commands/auth-choice.apply.api-key-providers.ts": { branches: 1, machine: "API key only" },
  "src/commands/daemon-install-helpers.ts": { branches: 2, machine: "key and token refs only" },
  "src/commands/models/auth.ts": { branches: 2, machine: "never stored from a plugin (refused)" },
  "src/commands/models/list.auth-overview.ts": { branches: 5, machine: "its own line, not OAuth" },
  "src/commands/models/list.probe.ts": { branches: 2, machine: "no secret ref" },
  "src/commands/models/list.status-command.ts": { branches: 2, machine: "absent from health" },
  "src/commands/onboard-non-interactive/api-keys.ts": { branches: 1, machine: "API key only" },
  "src/gateway/harness-pool/credential-identity.ts": { branches: 4, machine: "its computer is its identity" },
  "src/gateway/harness-pool/none-serves.ts": {
    branches: 1,
    machine: "ineligible, so never in the standing it reads; only words and a status follow from it",
  },
  "src/gateway/harness-pool/pool.ts": {
    branches: 1,
    machine: "never kept for a pick (only-when-picked.ts), so never among the accounts it reads; words only",
  },
  "src/gateway/paused-account-usage-selection.ts": {
    branches: 4,
    machine: 'explicitly skips `type === "machine"` before stored-token and meter checks',
  },
  "src/gateway/protocol-proxy-account-walk.ts": {
    branches: 5,
    machine:
      "not a key; ineligible anyway. A :via: id without via is skipped unless oauth/token, on the walk and on its ladder (T-1206); machine ids are never :via:",
  },
  "src/gateway/routable-keys-notice.ts": { branches: 1, machine: "API key only" },
  "src/gateway/server-methods/onboard.ts": {
    branches: 3,
    machine: "training facts: a sign-in held on a computer reads its provider's subscription entry",
  },
  "src/gateway/server-methods/provider-health.ts": { branches: 1, machine: "skipped: its row shows its status" },
  "src/gateway/server-methods/providers-minted-binding.ts": {
    branches: 2,
    machine: "Vault-ref read for api_key/token credentials, not a sign-in: a key Arc made for a router is a Vault item",
  },
  "src/gateway/server-methods/providers-router-replace.ts": {
    branches: 2,
    machine: "api_key only; a machine sign-in holds no CLIProxyAPI client key and falls through to its profile label",
  },
  "src/gateway/server-methods/providers.ts": {
    branches: 2,
    machine: "keys and tokens only: a sign-in on a computer holds no Vault item, so binds none (itemEndpointsVia)",
  },
  "src/gateway/server-methods/usage.ts": {
    branches: 2,
    machine:
      "display-only usage.status enrichment reads credentialExpiresAt for oauth/token only; a machine sign-in has no stored expiry so passes undefined and nothing is routed or refused on it",
  },
  "src/infra/provider-usage.auth.ts": {
    branches: 7,
    machine: "keys, tokens and OAuth only; the per-key usage reads list keys and tokens only (B-5b)",
  },
  "src/migrations/2026-11-14-account-places-per-kind.ts": { branches: 1, machine: "not a key; serves no kind" },
  "src/migrations/filesystem-migrations.ts": { branches: 1, machine: "OAuth only" },
  "src/plugins/provider-auth-helpers.ts": { branches: 1, machine: "refused before anything is stored" },
  "src/secrets/apply.ts": { branches: 1, machine: "legacy API key only" },
  "src/secrets/audit.ts": { branches: 1, machine: "legacy API key only" },
  "src/secrets/auth-profiles-scan.ts": { branches: 3, machine: "never visited" },
  "src/secrets/runtime-auth-collectors.ts": { branches: 2, machine: "keys and tokens only" },
  "src/vault/managed-infrastructure-credentials.ts": { branches: 2, machine: "API key only" },
  "src/vault/migration/auth-profiles.ts": { branches: 2, machine: "no secret ref (storedSecretRefOf)" },
  "src/vault/migration/provider-credentials.ts": { branches: 5, machine: "skipped: nothing to move" },
};

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!["node_modules", "test", "test-helpers", "dist"].includes(entry.name)) {
        yield* sourceFiles(full);
      }
      continue;
    }
    if (
      entry.name.endsWith(".ts") &&
      !/\.test\.ts$|\.test-[^/]*\.ts$|\.d\.ts$|test-harness|test-helpers/.test(entry.name)
    ) {
      yield full;
    }
  }
}

function branchCensus(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const dir of ["src", "extensions"]) {
    for (const file of sourceFiles(path.join(runtimeRoot, dir))) {
      const found = fs.readFileSync(file, "utf8").match(BRANCH)?.length ?? 0;
      if (found > 0) {
        counts[path.relative(runtimeRoot, file).split(path.sep).join("/")] = found;
      }
    }
  }
  return counts;
}

describe("every branch on a stored credential's type was audited for a sign-in held on a computer", () => {
  it("matches the audited census: review a new or changed branch for `machine` before updating it", () => {
    const expected = Object.fromEntries(Object.entries(CENSUS).map(([file, entry]) => [file, entry.branches]));
    expect(branchCensus()).toEqual(expected);
  });

  it("gates Mode 2 machine-only behaviour on credential.type === 'machine' and rejects :via: nodeIds", () => {
    expect(isMachineSignInCredentialType({ type: "machine", provider: GOOGLE_ANTIGRAVITY_PROVIDER })).toBe(true);
    expect(isMachineSignInCredentialType({ type: "api_key", provider: GOOGLE_ANTIGRAVITY_PROVIDER })).toBe(false);
    expect(isMachineSignInCredentialType({ type: "oauth", provider: GOOGLE_ANTIGRAVITY_PROVIDER })).toBe(false);
    expect(isMachineSignInCredentialType(undefined)).toBe(false);

    expect(isVirtualAccountProfileId("google-antigravity:via:cliproxy:a8")).toBe(true);
    expect(isVirtualAccountProfileId("anthropic:via:cliproxy:a1")).toBe(true);
    expect(isVirtualAccountProfileId("google-antigravity:node-7f3a")).toBe(false);

    expect(nodeIdOfMachineSignInProfile("google-antigravity:via:cliproxy:a8")).toBeUndefined();
    expect(
      nodeIdOfMachineSignInProfile("google-antigravity:via:cliproxy:a8", GOOGLE_ANTIGRAVITY_PROVIDER),
    ).toBeUndefined();
    expect(nodeIdOfMachineSignInProfile("google-antigravity:VIA:cliproxy:a8")).toBeUndefined();
    expect(nodeIdOfMachineSignInProfile("google-antigravity:node-7f3a")).toBe("node-7f3a");
    expect(nodeIdOfMachineSignInProfile("google-antigravity:node-7f3a", GOOGLE_ANTIGRAVITY_PROVIDER)).toBe("node-7f3a");
  });
});

/**
 * Use in Arc 03 row 13 ("just make sure nobody calls antigravity like that directly", Frank, 6 Dec 2026): a sign-in
 * held on a computer is read to act on it only by `routeOwnSignInSession` (the start of its own harness on that
 * computer, through `ownSignInAccount`). Every other file that names the type does so to show it, count it, write what
 * its computer last read, or keep it out; and no file on a path that sends a call names it at all. A new mention, or
 * one in a new file, is checked against that before this census is updated.
 */
const MACHINE_MENTION = /\.type [!=]== "machine"|case "machine":|isMachineSignInCredential(?:Type)?\(/g;

const MACHINE_CENSUS: Record<string, { mentions: number; does: string }> = {
  "src/acp/control-plane/harness-endpoint.runtime.ts": {
    mentions: 2,
    does: "THE READ: the sign-in routeOwnSignInSession checks before its harness starts on that computer, read again after a restored sign-in's identity recheck",
  },
  "src/agents/account-plan-predicate.ts": { mentions: 1, does: "its kind: a subscription that never bills" },
  "src/agents/auth-health.ts": { mentions: 1, does: "filtered out before health is built" },
  "src/agents/agent-harness/no-usable-account.ts": {
    mentions: 1,
    does: "never offered as an account that a change would let serve (words of a refusal only; no call path)",
  },
  "src/agents/agent-harness/session-target-decision.ts": {
    mentions: 1,
    does: "checks a listed sign-in's stored state when choosing the first usable one in pool order (no call path)",
  },
  "src/agents/auth-profiles/account-use-refusal.ts": {
    mentions: 1,
    does: "carries no Use in Arc switch, so is never refused",
  },
  "src/agents/auth-profiles/account-use.ts": { mentions: 1, does: "carries no Use in Arc switch" },
  "src/agents/auth-profiles/agent-use.ts": { mentions: 2, does: "its own agent-use switch" },
  "src/agents/auth-profiles/credential-state.ts": { mentions: 1, does: "never eligible" },
  "src/agents/auth-profiles/extension-ready.ts": {
    mentions: 3,
    does: "whether its extension is installed (yes or no, and the state that can also be unknown), and the hint when it is not",
  },
  "src/agents/auth-profiles/machine-sign-in-credential.ts": {
    mentions: 9,
    does: "parses and resolves the record; no secret ref; lists stored sign-in homes (node and home only); pairs sign-ins of one account by the email a probe saw, to share its quota and rest; names one of several on a computer in the operator's own refusal (its label or email, for display only)",
  },
  "src/agents/auth-profiles/migrate-saved-choices.ts": { mentions: 1, does: "skipped" },
  "src/agents/auth-profiles/oauth.ts": { mentions: 1, does: "resolves no key" },
  "src/agents/auth-profiles/onboard-status.ts": { mentions: 3, does: "its own Accounts row" },
  "src/agents/auth-profiles/owner-billing-read.ts": { mentions: 1, does: "no owner billing" },
  "src/agents/auth-profiles/paid-extra.ts": { mentions: 1, does: "skipped" },
  "src/agents/auth-profiles/picked-account-hold.ts": {
    mentions: 1,
    does: "skipped: never counts as an account left on that keeps a chat on its picked model",
  },
  "src/agents/auth-profiles/pool-members.ts": {
    mentions: 2,
    does: "excluded from pool candidates and collected for one-time pool cleanup",
  },
  "src/agents/auth-profiles/routability.ts": { mentions: 2, does: "serves no kind" },
  "src/agents/auth-profiles/store-sidecar.ts": {
    mentions: 2,
    does: "copies validated machine sign-ins into the non-secret sidecar and restores missing ones during a store heal",
  },
  "src/agents/auth-profiles/store.ts": { mentions: 2, does: "parsed and saved as is" },
  "src/agents/availability/evaluate.ts": { mentions: 2, does: "skipped from candidates" },
  "src/agents/harness-permissions/settings.ts": { mentions: 1, does: "a harness's computer setting, not a credential" },
  "src/agents/harnesses/machine-sign-in-account.ts": { mentions: 2, does: "writes what its computer's last read said" },
  "src/agents/harnesses/machine-sign-in-usage.ts": { mentions: 1, does: "quota from agy turns that already ran" },
  "src/agents/model-auth-label.ts": { mentions: 1, does: "its own label" },
  "src/agents/models-config.providers.ts": { mentions: 1, does: "skipped as a provider's auth" },
  "src/agents/providers/player-one-plans-own-chat.ts": { mentions: 3, does: "ineligible" },
  "src/agents/routing/pool-accounts-left.ts": {
    mentions: 1,
    does: "left out of the accounts that deleting or changing a pool would leave in no pool",
  },
  "src/agents/routing/pool-operator-write.ts": {
    mentions: 1,
    does: "filtered out when seeding or synthesizing Default Pool",
  },
  "src/agents/routing/router.ts": { mentions: 3, does: "skipped" },
  "src/agents/tools/account-usage-load.ts": { mentions: 1, does: "listed apart; no read" },
  "src/agents/tools/providers-set-order.ts": {
    mentions: 1,
    does: "left out of the accounts whose pool order it shows: a sign-in on a computer is in no pool's order",
  },
  "src/auto-reply/reply/directive-handling.auth.ts": {
    mentions: 3,
    does: "its own label (compact, verbose and coarse hidden summary without status or identifiers)",
  },
  "src/backup/apply-instance.ts": {
    mentions: 1,
    does: "marks each restored sign-in for an identity recheck (metadata only); reads no field of it",
  },
  "src/backup/fresh-check.ts": {
    mentions: 2,
    does: "skipped in providerVaultItemIdsFromProfiles and hasUsableProviderCredentials (type check only; never reads machine sign-in fields)",
  },
  "src/canon/machine-sign-in.ts": { mentions: 4, does: "the predicate and its docs" },
  "src/canon/provider-account-subject.ts": {
    mentions: 1,
    does: 'display-only plainAccountKindLabel maps machine to "sign-in" for notice/refusal wording; nothing routes, refuses or chooses on it',
  },
  "src/commands/models/list.auth-overview.ts": { mentions: 1, does: "its own line" },
  "src/gateway/harness-pool/credential-identity.ts": { mentions: 1, does: "its computer is its identity" },
  "src/gateway/harness-pool/edits.ts": { mentions: 1, does: "named as one on the card that asks to add it" },
  "src/gateway/harness-pool/effective-pool.ts": { mentions: 1, does: "skipped" },
  "src/gateway/harness-pool/list.ts": { mentions: 1, does: "a machine-signed-in harness lists only these" },
  "src/gateway/harness-pool/machine-sessions.ts": { mentions: 2, does: "the computers on the harness page" },
  "src/gateway/harness-pool/sign-in-home-forget.ts": {
    mentions: 1,
    does: "that a home's sign-in exists before its record is forgotten; nothing on the computer is touched",
  },
  "src/gateway/harness-pool/only-when-picked.ts": {
    mentions: 1,
    does: "never marked as kept for a pick: it serves no kind, and the account order drops it whatever this answers",
  },
  "src/gateway/harness-pool/pool-binding.ts": { mentions: 1, does: "filtered out" },
  "src/gateway/harness-pool/pool.ts": { mentions: 2, does: "skipped" },
  "src/gateway/harness-pool/view-list.ts": { mentions: 3, does: "not addable; its list row's state" },
  "src/gateway/harness-pool/view.ts": {
    mentions: 3,
    does: "served only by these; skipped; names the sign-in a session is on by its account name",
  },
  "src/gateway/paused-account-usage-selection.ts": {
    mentions: 1,
    does: "skipped from periodic paused-account usage recheck selection (no call path)",
  },
  "src/gateway/server-methods/cooldowns.ts": { mentions: 1, does: "left out of a provider-wide clear" },
  "src/gateway/server-methods/onboard.ts": { mentions: 2, does: "training reads its provider's subscription entry" },
  "src/gateway/server-methods/pools.ts": {
    mentions: 1,
    does: "filtered out of pool lists, writes and orphan checks",
  },
  "src/gateway/server-methods/provider-health.ts": { mentions: 4, does: "skipped" },
  "src/gateway/server-methods/providers-places.ts": { mentions: 1, does: "no Used for rows" },
  "src/plugins/provider-auth-helpers.ts": { mentions: 2, does: "refused before anything is stored" },
  "src/plugins/providers.ts": { mentions: 2, does: "comments only" },
  "src/vault/migration/provider-credentials.ts": { mentions: 1, does: "skipped: nothing to move" },
};

/** The paths that send a call about an account (chat, endpoint, fallback, Test, usage, compaction, media, one-shot). */
const CALL_PATHS = [
  /^src\/agents\/providers\/(outbound-transport|provider-access|account-probe)\.ts$/,
  /^src\/agents\/providers\/account-test\//,
  /^src\/agents\/(compaction-account|simple-completion-transport|pi-api-registry|model-fallback)[^/]*\.ts$/,
  /^src\/agents\/pi-embedded-runner\//,
  /^src\/gateway\/protocol-proxy[^/]*\.ts$/,
  /^src\/infra\/provider-usage[^/]*\.ts$/,
  /^src\/(image-generation|media-understanding)\//,
  /^extensions\/cliproxy\//,
];

function machineCensus(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const dir of ["src", "extensions"]) {
    for (const file of sourceFiles(path.join(runtimeRoot, dir))) {
      const found = fs.readFileSync(file, "utf8").match(MACHINE_MENTION)?.length ?? 0;
      if (found > 0) {
        counts[path.relative(runtimeRoot, file).split(path.sep).join("/")] = found;
      }
    }
  }
  return counts;
}

describe("only routeOwnSignInSession reads a sign-in held on a computer (Use in Arc 03 row 13)", () => {
  it("matches the audited census of every file that names one", () => {
    const expected = Object.fromEntries(Object.entries(MACHINE_CENSUS).map(([file, entry]) => [file, entry.mentions]));
    expect(machineCensus()).toEqual(expected);
  });

  it("is named by no file on a path that sends a call", () => {
    expect(Object.keys(machineCensus()).filter((file) => CALL_PATHS.some((re) => re.test(file)))).toEqual([]);
  });

  it("is acted on by its harness's start alone: ownSignInAccount is called only inside routeOwnSignInSession", () => {
    const source = fs.readFileSync(path.join(runtimeRoot, "src/acp/control-plane/harness-endpoint.ts"), "utf8");
    const start = source.indexOf("async function routeOwnSignInSession(");
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf("\nasync function ", start + 1);
    const calls = [...source.matchAll(/deps\.ownSignInAccount\b/g)].map((match) => match.index ?? -1);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((at) => at > start && (end < 0 || at < end))).toBe(true);
  });
});
