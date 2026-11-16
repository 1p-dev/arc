/**
 * Give every account a place for each kind it serves, and move a kind's two
 * lists into an order and the models' own switches, once (4.0.29, the routing
 * experience, section 05: "At the upgrade"). No instance chooses differently,
 * except for how PDFs are read.
 *
 * WHAT IT STORES. Today's live answers, taken once and then held:
 *
 *  - CHAT: nothing to do. An account's place for chat is the old `accountPlace`,
 *    still written and still read by the previous image.
 *  - MAKING IMAGES: an API key was kept out of the kind on every call while a
 *    sign-in adapter (ChatGPT's) could serve it. Each key's place for the kind
 *    is that answer now, stored, so a key no longer becomes automatic by itself
 *    when the sign-in expires.
 *  - DESCRIBING IMAGES: a key was kept out while a plan account served the
 *    kind and its provider held only keys, and an account placed out for chat
 *    was out of it too. Each account's place for the kind is that answer.
 *  - READING PDFs: they were read by any provider with a credential, kept out
 *    or not, and now take the place describing images has. This is the one
 *    use that chooses differently afterwards (a key kept out of describing
 *    images is kept out of PDFs); the upgrade's note says so.
 *  - EVERY OTHER KIND: every connected account is automatic, as before.
 *
 * Switches and order. Each kind's placed rows become its ORDER; the rows in its
 * not routable list become "never" switches; a chat model the operator kept out
 * becomes chat's "never"; and a row the operator placed up on an account the
 * stored places keep out becomes an "always" switch (an allowed model), so it
 * stays automatic.
 *
 * FROZEN. A migration is a record of what the build before it answered, so the
 * derivation below carries its own copies of that build's helpers
 * (`providerHoldsOnlyApiKeys`, `providerHasPlanAccount`, `keyKeptOutOfKind`):
 * the live ones go with the kind files that used them, and this must not.
 *
 * SAFE TO RUN TWICE, and never over a later change of the operator's: an
 * account that already has places is skipped, a switch is written only where
 * the model has none, and a kind's order only where it has none. The tables the
 * lists came from are left as they are, for the previous image.
 *
 * ONE HALF. The credential store is a file and the routing store its own
 * database, both written through their own asynchronous writers outside the
 * runner's transaction, so `prepare` converts both and `run` has nothing left
 * to do in 1p.db. `verify` answers from the data.
 */

import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { normalizeProviderIdForAuth } from "../agents/provider-id.js";
import type { AccountKind } from "../canon/account-kind.js";
import type { AccountPlace } from "../canon/account-routability.js";
import { isOperatorDisableActive } from "../canon/availability.js";
import type { ModelSwitch } from "../canon/model-routability.js";
import { type RoutingKind } from "../canon/routing-kinds.js";
import type { PlayerOneMigration, PlayerOneMigrationContext } from "./types.js";

export const ACCOUNT_PLACES_PER_KIND_MIGRATION_ID = "2026-11-14-account-places-per-kind";

type OtherKind = Exclude<RoutingKind, "chat">;
export type UpgradedPlaces = Partial<Record<OtherKind, AccountPlace>>;

/** One stored account, as the derivation reads it. */
export type UpgradeAccount = {
  profileId: string;
  provider: string;
  /** The account's kind (canon `account-kind.ts`). */
  accountKind: AccountKind | undefined;
  /** An API key credential, as opposed to a sign-in or a token. */
  isKey: boolean;
  /** The kinds the account serves (`kindsServedByAccount`). */
  servedKinds: readonly RoutingKind[];
  /** The account's place for chat, as stored. */
  chatPlace: AccountPlace | undefined;
};

/** What the build before answered about the world, asked once. */
export type UpgradeFacts = {
  /** A provider's accounts that could serve are all API keys (a plan account switched off does not count). */
  holdsOnlyApiKeys: (provider: string) => boolean;
  /** A sign-in image adapter could be called: ChatGPT's sign-in is connected and the provider is on. */
  imageGenerationPlanServes: boolean;
  /** A plan account of a provider that can describe an image is connected and its provider is on. */
  imageDescriptionPlanServes: boolean;
};

/**
 * The places each account takes: what the build before answered for it. A key
 * is stored for every kind it serves (so the answer is held); another account
 * only where it is kept out.
 */
export function placesAtUpgrade(accounts: readonly UpgradeAccount[], facts: UpgradeFacts): Map<string, UpgradedPlaces> {
  const result = new Map<string, UpgradedPlaces>();
  for (const account of accounts) {
    const places: UpgradedPlaces = {};
    // The build before kept every key out of making images while a sign-in adapter could serve it, whichever provider
    // the key was for: a provider with an image adapter of its own (fal, a custom one) has no image row in the
    // catalogue, so the kinds the key serves would miss it.
    const kinds = account.isKey
      ? new Set<RoutingKind>([...account.servedKinds, "image-generation"])
      : account.servedKinds;
    for (const kind of kinds) {
      if (kind === "chat") {
        continue;
      }
      let place: AccountPlace = "routable";
      if (kind === "image-generation") {
        place = account.isKey && facts.imageGenerationPlanServes ? "not_routable" : "routable";
      } else if (kind === "image-description" || kind === "pdf-reading") {
        const keyKept =
          account.accountKind === "api" && facts.holdsOnlyApiKeys(account.provider) && facts.imageDescriptionPlanServes;
        place = keyKept || account.chatPlace === "not_routable" ? "not_routable" : "routable";
      }
      if (account.isKey || place === "not_routable") {
        places[kind] = place;
      }
    }
    result.set(account.profileId, places);
  }
  return result;
}

type LegacyData = {
  kinds: Record<string, { routable: string[]; notRoutable: string[] }>;
  chatBlocked: string[];
};

/**
 * The order and the switches the kinds' old lists become: placed rows are the
 * order, rows in the not routable list are "never", a chat model kept out is
 * chat's "never", and a placed row of a provider none of whose accounts that
 * serve the kind is routable for it is "always" (it stays automatic).
 */
export function listsAtUpgrade(params: {
  legacy: LegacyData;
  accounts: readonly UpgradeAccount[];
  places: ReadonlyMap<string, UpgradedPlaces>;
}): {
  order: Record<string, string[]>;
  switches: Array<{ kind: RoutingKind; rowKey: string; modelSwitch: ModelSwitch }>;
} {
  const order: Record<string, string[]> = {};
  const switches: Array<{ kind: RoutingKind; rowKey: string; modelSwitch: ModelSwitch }> = [];
  for (const key of params.legacy.chatBlocked) {
    switches.push({ kind: "chat", rowKey: key, modelSwitch: "never" });
  }
  for (const [kind, lists] of Object.entries(params.legacy.kinds)) {
    const routingKind = kind as RoutingKind;
    if (lists.routable.length > 0) {
      order[kind] = lists.routable;
    }
    for (const key of lists.notRoutable) {
      switches.push({ kind: routingKind, rowKey: key, modelSwitch: "never" });
    }
    if (kind !== "image-generation" && kind !== "image-description") {
      continue;
    }
    for (const key of lists.routable) {
      const provider = key.includes("/") ? key.slice(0, key.indexOf("/")) : key;
      // Only the accounts that SERVE the kind have a say, as in the rule (`providerRoutability`): a sign-in that cannot
      // make images (xAI's SuperGrok beside a key the operator placed first) has no place for the kind and is no
      // answer for it.
      const own = params.accounts.filter(
        (account) => sameProvider(account.provider, provider) && account.servedKinds.includes(kind as RoutingKind),
      );
      const noneRoutable =
        own.length > 0 &&
        own.every((account) => params.places.get(account.profileId)?.[kind as OtherKind] === "not_routable");
      if (noneRoutable) {
        switches.push({ kind: routingKind, rowKey: key, modelSwitch: "always" });
      }
    }
  }
  return { order, switches };
}

/** The same provider as the old rule matched it: under its canonical id for accounts (an older spelling is the same). */
function sameProvider(a: string, b: string): boolean {
  return normalizeProviderIdForAuth(a) === normalizeProviderIdForAuth(b);
}

/** What `prepare` leaves for `run` and `verify`: how much it converted, and whether anything is left that it could. */
type Prepared = { accounts: number; order: number; switches: number; left: number };

/** The world the conversion reads, injectable for a test; production reads the live stores and registries. */
export type AccountPlacesDeps = {
  agentDir: () => Promise<string>;
  /** What the build before answered, asked of the live stores and registries once. */
  facts: (store: AuthProfileStore, agentDir: string) => Promise<UpgradeFacts>;
};

async function readFrozenFacts(store: AuthProfileStore, agentDir: string): Promise<UpgradeFacts> {
  const { evaluateStoredCredentialEligibility } = await import("../agents/auth-profiles/credential-state.js");
  const { accountKindForCredential } = await import("../agents/account-plan-predicate.js");
  const { hasStaticProviderAuth } = await import("../agents/model-auth.js");
  const { isProviderSwitchedOff } = await import("../agents/providers/provider-access.js");
  const { loadConfig } = await import("../config/config.js");
  const cfg = loadConfig();
  const now = Date.now();

  const accountsOf = (provider: string) =>
    Object.entries(store.profiles ?? {}).filter(
      ([, credential]) => normalizeProviderIdForAuth(credential.provider) === normalizeProviderIdForAuth(provider),
    );
  // Accounts that could serve: a credential that is not expired or malformed.
  const serving = (provider: string) =>
    accountsOf(provider).filter(([, credential]) => evaluateStoredCredentialEligibility({ credential, now }).eligible);
  const planAccount = (provider: string) =>
    serving(provider).some(([profileId, credential]) => {
      const kind = accountKindForCredential(credential.provider, credential);
      return (
        (kind === "subscription" || kind === "included") &&
        !isOperatorDisableActive(store.operatorDisabled?.[profileId], now)
      );
    });
  const holdsOnlyApiKeys = (provider: string) => {
    const kinds = serving(provider).flatMap(([profileId, credential]) => {
      const kind = accountKindForCredential(credential.provider, credential);
      return kind !== "api" && isOperatorDisableActive(store.operatorDisabled?.[profileId], now) ? [] : [kind];
    });
    return kinds.length > 0 && kinds.every((kind) => kind === "api");
  };

  // Making images: ChatGPT's sign-in adapter is the plan, callable when the provider is on and the sign-in is connected.
  const signIn = "openai-codex";
  const imageGenerationPlanServes =
    !isProviderSwitchedOff(signIn) && hasStaticProviderAuth({ provider: signIn, cfg, agentDir });

  // Describing images runs on chat's dispatch: a plan account of a provider that has an image describer and is on.
  const { buildMediaUnderstandingRegistry, getMediaUnderstandingProvider, normalizeMediaProviderId } =
    await import("../media-understanding/provider-registry.js");
  const { defaultImageModelFor } = await import("../media-understanding/defaults.js");
  const { curatedProviderIds } = await import("../catalog/curated-models.js");
  const registry = buildMediaUnderstandingRegistry();
  const describers = new Set(
    curatedProviderIds()
      .map((id) => normalizeMediaProviderId(id))
      .filter(
        (provider) =>
          typeof getMediaUnderstandingProvider(provider, registry)?.describeImage === "function" &&
          defaultImageModelFor(provider) !== undefined,
      ),
  );
  const imageDescriptionPlanServes = [...describers].some(
    (provider) =>
      !isProviderSwitchedOff(provider) && hasStaticProviderAuth({ provider, cfg, agentDir }) && planAccount(provider),
  );
  return { holdsOnlyApiKeys, imageGenerationPlanServes, imageDescriptionPlanServes };
}

const defaultDeps: AccountPlacesDeps = {
  // Resolved when asked, never at import: the state directory is the instance's, and the agent runtime stays out of
  // the registry's import graph.
  agentDir: async () => (await import("../agents/agent-paths.js")).resolvePlayerOneCodingAgentDir(),
  facts: readFrozenFacts,
};

function readPrepared(context: PlayerOneMigrationContext): Prepared | undefined {
  const prepared = context.prepared as Prepared | undefined;
  return prepared && typeof prepared.left === "number" ? prepared : undefined;
}

export function createAccountPlacesMigration(
  deps: AccountPlacesDeps = defaultDeps,
  id: string = ACCOUNT_PLACES_PER_KIND_MIGRATION_ID,
): PlayerOneMigration {
  return {
    id,
    introducedIn: "4.0.29",
    kind: "boot-once",
    prepare: async ({ log }) => {
      const { ensureAuthProfileStore, updateAuthProfileStoreWithLock } =
        await import("../agents/auth-profiles/store.js");
      const { servedKindsOfStoredProfile } = await import("../agents/auth-profiles/routability.js");
      const { accountKindForCredential } = await import("../agents/account-plan-predicate.js");
      const routing = await import("../agents/routing/store.js");
      const agentDir = await deps.agentDir();

      const accountsOf = (store: AuthProfileStore): UpgradeAccount[] =>
        Object.entries(store.profiles ?? {}).map(([profileId, credential]) => ({
          profileId,
          provider: credential.provider,
          accountKind: accountKindForCredential(credential.provider, credential),
          isKey: credential.type === "api_key",
          servedKinds: servedKindsOfStoredProfile(store, profileId),
          chatPlace: store.accountPlace?.[profileId],
        }));

      // 1. The accounts: each that has no places yet takes the build before's answers, once.
      const before = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      const missing = Object.keys(before.profiles ?? {}).some((profileId) => !before.accountKindPlaces?.[profileId]);
      let accountsConverted = 0;
      if (missing) {
        const facts = await deps.facts(before, agentDir);
        await updateAuthProfileStoreWithLock({
          agentDir,
          updater: (store) => {
            const accounts = accountsOf(store);
            const places = placesAtUpgrade(accounts, facts);
            let changed = false;
            for (const account of accounts) {
              if (store.accountKindPlaces?.[account.profileId]) {
                continue;
              }
              store.accountKindPlaces = {
                ...store.accountKindPlaces,
                [account.profileId]: { places: places.get(account.profileId) ?? {} },
              };
              accountsConverted += 1;
              changed = true;
            }
            return changed;
          },
        });
      }

      // 2. The kinds' lists: placed rows are the order, the rest become switches. Each is written once.
      const legacy = routing.readLegacyKindData();
      const after = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      const accounts = accountsOf(after);
      const places = new Map<string, UpgradedPlaces>(
        accounts.map((account) => [account.profileId, after.accountKindPlaces?.[account.profileId]?.places ?? {}]),
      );
      const lists = listsAtUpgrade({ legacy, accounts, places });
      await routing.writeUpgradedKindData(lists);

      // 3. What is left that this could convert: an account with no places, a row with no order or switch.
      const noEntry = Object.keys(after.profiles ?? {}).filter((profileId) => !after.accountKindPlaces?.[profileId]);
      const unconvertedSwitch = lists.switches.filter((entry) => {
        const stored = routing.readModelSwitches(entry.kind);
        return (
          !stored.allowed.includes(entry.rowKey) &&
          !stored.blocked.includes(entry.rowKey) &&
          !stored.off.includes(entry.rowKey)
        );
      });
      const unconvertedOrder = Object.entries(lists.order).filter(([kind]) => routing.readKindOrder(kind).length === 0);
      const prepared: Prepared = {
        accounts: accountsConverted,
        order: Object.keys(lists.order).length,
        switches: lists.switches.length,
        left: noEntry.length + unconvertedSwitch.length + unconvertedOrder.length,
      };
      if (prepared.accounts > 0 || prepared.order > 0 || prepared.switches > 0) {
        log.info(
          `${id}: placed ${prepared.accounts} account(s) for each kind they serve; carried ${prepared.order} kind order(s) and ${prepared.switches} model switch(es)`,
        );
      }
      return prepared;
    },
    run: (context) => {
      if (!readPrepared(context)) {
        throw new Error("account places per kind: the stores were not converted on this boot");
      }
    },
    verify: (context) => readPrepared(context)?.left === 0,
  };
}

export const migration: PlayerOneMigration = createAccountPlacesMigration();
