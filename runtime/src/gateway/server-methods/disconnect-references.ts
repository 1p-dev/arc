/**
 * Before something others depend on is removed, what depends on it is checked first (refuse, name what depends
 * on it, and say how to fix it; never move it automatically).
 *
 * - `disconnectGate`: `providers.delete`, and `onboard.auth.remove` when it takes a provider's last account, run the
 *   retarget planner's disconnect check (`agents/providers/retarget/retarget.ts` `checkDisconnect`), counting a
 *   router's synced accounts with it. While harness agents, cron jobs, routing chains or settings still name it, the
 *   call answers `references_left` with `refuses: true` and the list, and no acknowledgement lets it through: the
 *   owner changes each one first (or retargets them). When only chats name it, the answer asks once; the same call with
 *   `acknowledgeReferences` set to the fingerprint goes ahead; what each chat then does on its next turn is said in the
 *   answer.
 * - `accountDependentsGate`: `onboard.auth.remove` for every account, in the same way: pinned chats ask once, and
 *   anything else (a rule, an agent's model, a harness list, a cron job, an account order or a pool left empty)
 *   refuses. Spawned chats are counted per spawning agent; ended ones are not counted.
 *
 * A check that cannot run refuses.
 */

import { distinctAccountName } from "../../agents/auth-profiles/account-page-name.js";
import { virtualAccountConnectionOf } from "../../agents/auth-profiles/adapter-sync.js";
import { isManagedInfrastructureCredential } from "../../agents/auth-profiles/credential-state.js";
import { loadAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileCredential } from "../../agents/auth-profiles/types.js";
import {
  ACCOUNT_DEPENDENT_GROUPS,
  type AccountDependentGroup,
  type AccountDependentReference,
  type AccountDependentsCheck,
  type AccountDependentsExtras,
  accountDependentsCountsLine,
  authOrderLeftEmpty,
  checkAccountDependents,
  checkDisconnect,
  type DisconnectCheck,
  disconnectCountsLine,
  type RetargetStores,
} from "../../agents/providers/retarget/retarget.js";
import { liveRetargetStores } from "../../agents/providers/retarget/stores.js";
import { listAccountPools, listAgentPools } from "../../agents/routing/pools-store.js";
import { providerPageName } from "../../canon/provider-page-name.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listProjects } from "../../projects/store.js";
import { countLiveApiKeysByPool } from "../api-keys-store.js";
import {
  accountlessAnswerText,
  accountlessChatProviders,
  type AccountlessChatProvider,
} from "./accountless-chat-providers.js";

const log = createSubsystemLogger("gateway/providers");

/** The most places one answer lists by name; the counts always cover all of them. */
export const DISCONNECT_REFERENCES_LISTED = 40;

export const REFERENCES_LEFT = "references_left";

export type ReferencesLeftPayload = {
  error: typeof REFERENCES_LEFT;
  message: string;
  /**
   * True when something other than chats still names it: the disconnect is refused and no acknowledgement lets it
   * through (refuse, name it, say how to fix it). False when only chats do: the owner's one confirm goes ahead,
   * and the answer says what each chat does on its next turn.
   */
  refuses: boolean;
  check: Omit<DisconnectCheck, "references"> & {
    references: DisconnectCheck["references"];
    /** Places named beyond the list's cap. */
    more: number;
  };
};

/** Groups that only inform: a chat pinned to what goes is listed in the confirm, never a reason to refuse. */
const INFORMING_GROUPS: ReadonlySet<DisconnectCheck["references"][number]["group"]> = new Set(["chats"]);

function refusesDisconnect(check: Pick<DisconnectCheck, "counts">): boolean {
  return Object.entries(check.counts).some(
    ([group, n]) => n > 0 && !INFORMING_GROUPS.has(group as DisconnectCheck["references"][number]["group"]),
  );
}

export type DisconnectGate = { go: true; check?: DisconnectCheck } | { go: false; payload: ReferencesLeftPayload };

export type DisconnectGateDeps = {
  stores?: () => RetargetStores;
  check?: typeof checkDisconnect;
  /** The accounts synced through this connection, stored under other providers (`viaAccountsOf` by default). */
  viaAccounts?: (from: string) => string[];
  /** The removal leaves no account on the install (`leavesNoAccount`): what would refuse is only listed. */
  noAccountLeft?: boolean;
  /** What may still answer without an account (`accountlessChatProviders` by default). */
  accountless?: (leaving: Iterable<string>) => AccountlessChatProvider[];
};

/**
 * The synced accounts behind a router connection: every virtual account whose connection is one of `from`'s own
 * accounts. They are stored under their upstream's provider (`anthropic:via:cliproxy:a2`, where `cliproxy` names the
 * adapter type, not the connection), so only the credential's own connection link says whose they are.
 */
export function viaAccountsOf(from: string, store: ProfilesView = loadAuthProfileStore() as ProfilesView): string[] {
  const provider = from.trim().toLowerCase();
  if (!provider) {
    return [];
  }
  const own = new Set(
    Object.entries(store.profiles)
      .filter(([id, entry]) => entry && providerOfProfile(id, entry) === provider)
      .map(([id]) => id),
  );
  if (own.size === 0) {
    return [];
  }
  const out: string[] = [];
  for (const [id, entry] of Object.entries(store.profiles)) {
    const connection = entry ? virtualAccountConnectionOf(entry as AuthProfileCredential) : undefined;
    if (connection && own.has(connection) && !own.has(id)) {
      out.push(id);
    }
  }
  return out.toSorted();
}

/** Whether the counts come to one thing: it "names" the connection, several "name" it. */
function isOneThing(counts: Readonly<Record<string, number>>): boolean {
  return Object.values(counts).reduce((sum, n) => sum + n, 0) === 1;
}

/**
 * The confirm when no account could take their place: none is left on the install after this removal. A provider that
 * runs without an account is named, with what it bills.
 */
function noAccountLeftMessage(
  counted: { line: string; one: boolean },
  name: string,
  accountless: readonly AccountlessChatProvider[],
): string {
  const stillAnswers = accountlessAnswerText(accountless);
  const them = counted.one ? "it" : "them";
  const left = stillAnswers
    ? `and no account is left after this. On the Default Pool, ${stillAnswers}. No account can serve ${them} until you connect one.`
    : `and no account is left after this, so no account can serve ${them} until you connect one.`;
  return `${counted.line} still ${counted.one ? "names" : "name"} ${name}, ${left} Then check each one listed: until you change it, it may stop, or go on with another model. Confirm to remove ${name}.`;
}

/** The answer's sentence: what still names it, and how to fix it. */
export function referencesLeftMessage(check: Pick<DisconnectCheck, "from" | "counts" | "unread">): string {
  const name = providerPageName(check.from);
  const stillNames = `${disconnectCountsLine(check)} still ${isOneThing(check.counts) ? "names" : "name"} ${name}`;
  const unread = check.unread.length > 0 ? ` (not all read: ${check.unread.join("; ")})` : "";
  if (check.unread.length > 0 && !refusesDisconnect(check)) {
    return `What still names ${name} could not all be read (${check.unread.join("; ")}), so it was not disconnected. Try again; if it keeps failing, the gateway log says why.`;
  }
  if (refusesDisconnect(check)) {
    return `${stillNames}${unread}, so it was not disconnected. Change each one listed to another connection, or clear it (or retarget them all onto one), first; then disconnect it.`;
  }
  return `${stillNames}${unread}. On its next turn, a chat pinned to one of its accounts stops and asks you to pick another. A chat with only one of its models picked gets no answer until it is changed, or moves to the default model. If a chat moves, a different account may pay. Confirm to disconnect it.`;
}

function checkFailedPayload(from: string): ReferencesLeftPayload {
  return {
    error: REFERENCES_LEFT,
    message: `What still uses ${providerPageName(from)} could not be checked, so it was not disconnected. Try again; if it keeps failing, the gateway log says why.`,
    refuses: true,
    check: {
      from,
      references: [],
      more: 0,
      counts: { harnessAgents: 0, cronJobs: 0, chats: 0, routing: 0, settings: 0 },
      total: 0,
      unread: ["the check could not run"],
      fingerprint: "",
    },
  };
}

export async function disconnectGate(
  from: string,
  acknowledged: unknown,
  deps: DisconnectGateDeps = {},
): Promise<DisconnectGate> {
  let check: DisconnectCheck;
  try {
    let via: string[] = [];
    try {
      via = (deps.viaAccounts ?? viaAccountsOf)(from);
    } catch {
      via = [];
    }
    check = await (deps.check ?? checkDisconnect)((deps.stores ?? liveRetargetStores)(), from, via);
  } catch (err) {
    // Fail closed: a check that cannot run cannot say nothing depends on it.
    log.warn(`evt=disconnect_check_failed provider=${from} error=${err instanceof Error ? err.message : String(err)}`);
    return { go: false, payload: checkFailedPayload(from) };
  }
  // A store the check could not read may hide something that depends on it: refuse, naming what was not read.
  if (check.total === 0 && check.unread.length === 0) {
    return { go: true, check };
  }
  const refuses = (refusesDisconnect(check) && deps.noAccountLeft !== true) || check.unread.length > 0;
  if (!refuses && typeof acknowledged === "string" && acknowledged.trim() === check.fingerprint) {
    log.info(
      `evt=disconnect_with_references provider=${from} total=${check.total} ${Object.entries(check.counts)
        .map(([group, n]) => `${group}=${n}`)
        .join(" ")}`,
    );
    return { go: true, check };
  }
  const { references, ...rest } = check;
  return {
    go: false,
    payload: {
      error: REFERENCES_LEFT,
      message:
        deps.noAccountLeft === true && !refuses
          ? noAccountLeftMessage(
              { line: disconnectCountsLine(check), one: isOneThing(check.counts) },
              providerPageName(check.from),
              (deps.accountless ?? accountlessChatProviders)([from]),
            )
          : referencesLeftMessage(check),
      refuses,
      check: {
        ...rest,
        references: references.slice(0, DISCONNECT_REFERENCES_LISTED),
        more: Math.max(0, references.length - DISCONNECT_REFERENCES_LISTED),
      },
    },
  };
}

type ProfilesView = { profiles: Record<string, { provider?: unknown } | undefined> };

/**
 * The accounts that count as "an account left on the install": every stored profile except a platform-owned
 * infrastructure key (the managed Groq key a hosted install stores from its environment), which serves no chat. A
 * Player One AI plan account counts: it is real AI.
 */
export function installAccounts(store: ProfilesView = loadAuthProfileStore() as ProfilesView): string[] {
  return Object.entries(store.profiles)
    .filter(([, entry]) => entry && !isManagedInfrastructureCredential(entry as AuthProfileCredential))
    .map(([id]) => id);
}

/**
 * True when removing `going` leaves the install with no stored account at all. Then nothing could take a dependant's
 * place, so what would refuse is listed in the confirm instead: removing the only account is always possible.
 */
export function leavesNoAccount(going: Iterable<string>, store?: ProfilesView): boolean {
  const set = new Set([...going].map((id) => id.trim()));
  try {
    return installAccounts(store).every((id) => set.has(id));
  } catch {
    // A store that cannot be read never turns a refusal into a confirm.
    return false;
  }
}

function providerOfProfile(profileId: string, entry: { provider?: unknown } | undefined): string {
  const explicit = typeof entry?.provider === "string" ? entry.provider.trim() : "";
  return (explicit || profileId.slice(0, Math.max(0, profileId.indexOf(":")))).toLowerCase();
}

/** The providers of `profileIds`: as stored, else by the id's own prefix. */
function providersOfAccounts(profileIds: Iterable<string>): string[] {
  let profiles: ProfilesView["profiles"] = {};
  try {
    profiles = (loadAuthProfileStore() as ProfilesView).profiles;
  } catch {
    // The ids' prefixes answer.
  }
  return [...new Set([...profileIds].map((id) => providerOfProfile(id, profiles[id])))].filter(Boolean);
}

/**
 * The provider whose last account `profileId` is, or undefined when it is not stored or the provider has another
 * account (removing one of several leaves the connection serving, so it needs no check).
 */
export function lastAccountProvider(
  profileId: string,
  store: ProfilesView = loadAuthProfileStore() as ProfilesView,
): string | undefined {
  const entry = store.profiles[profileId];
  if (!entry) {
    return undefined;
  }
  const provider = providerOfProfile(profileId, entry);
  if (!provider) {
    return undefined;
  }
  // Synced virtual accounts (and legacy router-derived accounts) belonging to `profileId` go with it in the same
  // removal, so they keep no part of the provider connected.
  const others = Object.entries(store.profiles).some(
    ([id, other]) =>
      id !== profileId &&
      other &&
      providerOfProfile(id, other) === provider &&
      virtualAccountConnectionOf(other as AuthProfileCredential) !== profileId,
  );
  return others ? undefined : provider;
}

export const ACCOUNT_DEPENDENTS_LEFT = "account_dependents_left";

/** Groups that only inform: chats pinned to the account, and a pool nothing uses, are listed in the confirm, never a reason to refuse. */
const INFORMING_ACCOUNT_GROUPS: ReadonlySet<AccountDependentGroup> = new Set(["chats", "spawnedChats", "emptiedPools"]);

export type AccountDependentsPayload = {
  error: typeof ACCOUNT_DEPENDENTS_LEFT;
  message: string;
  /**
   * True when something other than chats depends on the accounts (a routing rule, an agent's model, a harness list,
   * a cron job, an account order or a pool left empty): the removal is refused and no confirm lets it through. False
   * when only chats do: one confirm with `acknowledgeDependents` set to the fingerprint goes ahead.
   */
  refuses: boolean;
  check: Omit<AccountDependentsCheck, "references"> & {
    /** Every place but spawned chats, up to the cap; chats carry their session key. */
    references: AccountDependentReference[];
    /** Places beyond the cap. */
    more: number;
    /** Spawned chats pinned to the accounts, one line per spawning agent. */
    spawnedBy: Array<{ agentId: string; chats: number }>;
  };
};

export type AccountDependentsGate =
  | { go: true; check?: AccountDependentsCheck }
  | { go: false; payload: AccountDependentsPayload };

export type AccountDependentsGateDeps = {
  stores?: () => RetargetStores;
  check?: typeof checkAccountDependents;
  emptiedPools?: AccountDependentsExtras["emptiedPools"];
  keepsOtherAccounts?: AccountDependentsExtras["keepsOtherAccounts"];
  /** Whether the removal leaves no account on the install (`leavesNoAccount` by default). */
  noAccountLeft?: (accounts: readonly string[]) => boolean;
  /** What may still answer without an account (`accountlessChatProviders` by default). */
  accountless?: (leaving: Iterable<string>) => AccountlessChatProvider[];
};

/** Whether `provider` has a stored account outside `going` (read once per check). */
function keepsOtherAccountsIn(going: ReadonlySet<string>): (provider: string) => boolean {
  let store: ProfilesView | undefined;
  return (provider) => {
    try {
      store ??= loadAuthProfileStore() as ProfilesView;
    } catch {
      return true;
    }
    const wanted = provider.trim().toLowerCase();
    return Object.entries(store.profiles).some(
      ([id, entry]) => entry && !going.has(id) && providerOfProfile(id, entry) === wanted,
    );
  };
}

function refusesAccountRemoval(check: Pick<AccountDependentsCheck, "counts">): boolean {
  return Object.entries(check.counts).some(
    ([group, n]) => n > 0 && !INFORMING_ACCOUNT_GROUPS.has(group as AccountDependentGroup),
  );
}

/** The accounts as the Accounts page calls them. One that is not stored, or a store that cannot be read, keeps its id. */
function accountNames(accounts: readonly string[]): string {
  try {
    const store = loadAuthProfileStore();
    return accounts.map((id) => (store.profiles[id] ? distinctAccountName(store, id) : id)).join(", ");
  } catch {
    return accounts.join(", ");
  }
}

/**
 * What happens to the chats once this removal leaves no account: there is no other one to pick or move to. Only a chat
 * that needs an account is spoken for: a local server in any pool, or a coding harness on a sign-in of its own, may
 * still answer without one.
 */
function noAccountLeftForChats(
  counts: AccountDependentsCheck["counts"],
  accountless: readonly AccountlessChatProvider[],
): string {
  const stillAnswers = accountlessAnswerText(accountless);
  const left = stillAnswers
    ? `No account is left after this. On the Default Pool, ${stillAnswers}. Any chat that needs an account gets no answer until you connect one.`
    : "No account is left after this, so a chat that needs one gets no answer until you connect one.";
  const pinned = counts.chats + counts.spawnedChats > 0;
  return pinned ? `${left} A chat pinned to this account may then ask you to pick the new one.` : left;
}

/**
 * The answer's sentence: what depends on the accounts, called `names`, and how to fix it. `accountless` is what may
 * still answer when the removal leaves no account on the install; absent while another account remains.
 */
export function accountDependentsMessage(
  check: Pick<AccountDependentsCheck, "counts" | "unread">,
  names: string,
  accountless?: readonly AccountlessChatProvider[],
): string {
  const unread = check.unread.length > 0 ? ` (not all read: ${check.unread.join("; ")})` : "";
  if (check.unread.length > 0 && !refusesAccountRemoval(check)) {
    return `What still uses ${names} could not all be read (${check.unread.join("; ")}), so it was not removed. Try again; if it keeps failing, the gateway log says why.`;
  }
  if (refusesAccountRemoval(check)) {
    return `${names} is still used by ${accountDependentsCountsLine(check)}${unread}, so it was not removed. Removing it would leave them on an account that no longer exists. Change each one listed to another account, or clear it, first; then remove it.`;
  }
  if (accountless) {
    return `${accountDependentsCountsLine(check)}. ${noAccountLeftForChats(check.counts, accountless)} Confirm to remove ${names}.`;
  }
  const pool =
    check.counts.emptiedPools > 0
      ? " A chat on a pool this leaves empty gets no answer until the pool has an account again or the chat is moved to another pool."
      : "";
  return `${accountDependentsCountsLine(check)}${unread}. On its next turn, a chat pinned to this account stops and asks you to pick another.${pool} Confirm to remove ${names}.`;
}

function accountCheckFailedPayload(accounts: readonly string[]): AccountDependentsPayload {
  return {
    error: ACCOUNT_DEPENDENTS_LEFT,
    message: `What still uses ${accountNames(accounts)} could not be checked, so it was not removed. Try again; if it keeps failing, the gateway log says why.`,
    refuses: true,
    check: {
      accounts: [...accounts],
      references: [],
      more: 0,
      spawnedBy: [],
      counts: Object.fromEntries(
        ACCOUNT_DEPENDENT_GROUPS.map((group) => [group, 0]),
      ) as AccountDependentsCheck["counts"],
      total: 0,
      unread: ["the check could not run"],
      fingerprint: "",
    },
  };
}

/**
 * Before any account is removed: what depends on it is listed, and the removal is refused while anything but
 * chats does. Chats pinned to it only inform: the same call with `acknowledged` set to the answer's fingerprint goes
 * ahead (the answer says what each chat then does on its next turn). A check that cannot run refuses.
 */
export async function accountDependentsGate(
  profileIds: readonly string[],
  acknowledged: unknown,
  deps: AccountDependentsGateDeps = {},
): Promise<AccountDependentsGate> {
  const accounts = [...new Set(profileIds.map((id) => id.trim()).filter(Boolean))];
  if (accounts.length === 0) {
    return { go: true };
  }
  let check: AccountDependentsCheck;
  try {
    check = await (deps.check ?? checkAccountDependents)((deps.stores ?? liveRetargetStores)(), accounts, {
      emptiedPools: deps.emptiedPools ?? ((going) => judgeEmptiedPools(going)),
      keepsOtherAccounts: deps.keepsOtherAccounts ?? keepsOtherAccountsIn(new Set(accounts)),
    });
  } catch (err) {
    log.warn(
      `evt=account_dependents_check_failed accounts=${accounts.length} error=${err instanceof Error ? err.message : String(err)}`,
    );
    return { go: false, payload: accountCheckFailedPayload(accounts) };
  }
  if (check.total === 0 && check.unread.length === 0) {
    return { go: true, check };
  }
  let noAccountLeft = false;
  try {
    noAccountLeft = (deps.noAccountLeft ?? ((ids) => leavesNoAccount(ids)))(accounts);
  } catch {
    noAccountLeft = false;
  }
  const refuses = (refusesAccountRemoval(check) && !noAccountLeft) || check.unread.length > 0;
  if (!refuses && typeof acknowledged === "string" && acknowledged.trim() === check.fingerprint) {
    log.info(
      `evt=account_remove_with_pinned_chats accounts=${check.accounts.length} chats=${check.counts.chats} spawnedChats=${check.counts.spawnedChats}`,
    );
    return { go: true, check };
  }
  const accountless = noAccountLeft
    ? (deps.accountless ?? accountlessChatProviders)(providersOfAccounts(accounts))
    : undefined;
  const names = accountNames(check.accounts);
  const { references, ...rest } = check;
  const listed = references.filter((ref) => ref.group !== "spawnedChats");
  const bySpawner = new Map<string, Set<string>>();
  for (const ref of references) {
    if (ref.group === "spawnedChats" && ref.sessionKey) {
      const agentId = ref.spawnerAgentId ?? "unknown";
      const chats = bySpawner.get(agentId) ?? new Set<string>();
      chats.add(ref.sessionKey);
      bySpawner.set(agentId, chats);
    }
  }
  return {
    go: false,
    payload: {
      error: ACCOUNT_DEPENDENTS_LEFT,
      message:
        accountless && !refuses && refusesAccountRemoval(check)
          ? noAccountLeftMessage(
              { line: accountDependentsCountsLine(check), one: isOneThing(check.counts) },
              names,
              accountless,
            )
          : accountDependentsMessage(check, names, accountless),
      refuses,
      check: {
        ...rest,
        references: listed.slice(0, DISCONNECT_REFERENCES_LISTED),
        more: Math.max(0, listed.length - DISCONNECT_REFERENCES_LISTED),
        spawnedBy: [...bySpawner.entries()]
          .map(([agentId, chats]) => ({ agentId, chats: chats.size }))
          .toSorted((a, b) => b.chats - a.chats || a.agentId.localeCompare(b.agentId)),
      },
    },
  };
}

export const REMOVAL_LEAVES_EMPTY = "removal_leaves_empty";

export type RemovalLeavesEmpty = {
  /** Account pools the removal would leave with no account that may not be left empty (`judgeEmptiedPools`). */
  pools: string[];
  /** `1p.json auth.order[...]` lists it would leave empty while their provider keeps other accounts. */
  authOrder: string[];
  /** A store that could not be read, so the answer may be short. */
  unread: string[];
};

export type RemovalLeavesEmptyDeps = {
  emptiedPools?: (going: ReadonlySet<string>) => { refusing: string[]; informing: string[] };
  readConfig?: () => Promise<Record<string, unknown>>;
  keepsOtherAccounts?: (provider: string) => boolean;
};

/**
 * What a removal of `profileIds` would leave empty: account pools with no account, and account orders that would let
 * every other account of their provider in. Used where a whole connection goes (`providers.delete`, an extension
 * removing its router), with every account the removal takes, synced router accounts included.
 */
export async function removalLeavesEmpty(
  profileIds: readonly string[],
  deps: RemovalLeavesEmptyDeps = {},
): Promise<RemovalLeavesEmpty> {
  const going = new Set(profileIds.map((id) => id.trim()).filter(Boolean));
  const out: RemovalLeavesEmpty = { pools: [], authOrder: [], unread: [] };
  if (going.size === 0) {
    return out;
  }
  try {
    // Pools only the confirm names (unused, or Default with no account left) are already asked about by the pools
    // confirm that every removal from a pool goes through.
    out.pools = (deps.emptiedPools ?? ((ids) => judgeEmptiedPools(ids)))(going).refusing;
  } catch {
    out.unread.push("the account pools cannot be read");
  }
  try {
    const config = await (deps.readConfig ?? (() => liveRetargetStores().readConfig()))();
    out.authOrder = authOrderLeftEmpty(config, going, deps.keepsOtherAccounts ?? keepsOtherAccountsIn(going));
  } catch {
    out.unread.push("1p.json cannot be read");
  }
  return out;
}

/** The refusal for a removal that would leave something empty, or undefined when it leaves nothing empty. */
export function removalLeavesEmptyRefusal(
  name: string,
  found: RemovalLeavesEmpty,
): { code: typeof REMOVAL_LEAVES_EMPTY; message: string; details: RemovalLeavesEmpty } | undefined {
  if (found.pools.length === 0 && found.authOrder.length === 0 && found.unread.length === 0) {
    return undefined;
  }
  const parts = [...found.pools, ...found.authOrder.map((where) => where.replace(/^1p\.json /u, ""))];
  const message =
    parts.length > 0
      ? `Removing ${name} would leave ${parts.join("; ")} with no account, so it was not removed. Add another account there, or move what uses it to another pool, first; then remove it.`
      : `What removing ${name} would leave empty could not be read (${found.unread.join("; ")}), so it was not removed. Try again; if it keeps failing, the gateway log says why.`;
  return { code: REMOVAL_LEAVES_EMPTY, message, details: found };
}

/** Every account removing connection `from` takes: its own, its synced router accounts, and its keyless config row. */
export function providerRemovalProfiles(
  from: string,
  store: ProfilesView = loadAuthProfileStore() as ProfilesView,
): string[] {
  const provider = from.trim().toLowerCase();
  if (!provider) {
    return [];
  }
  const own = Object.entries(store.profiles)
    .filter(([id, entry]) => entry && providerOfProfile(id, entry) === provider)
    .map(([id]) => id);
  return [...new Set([...own, ...viaAccountsOf(from, store), `${from.trim()}:config`])];
}

export type EmptiedPoolsDeps = {
  pools?: () => ReadonlyArray<{ id: string; name: string; isDefault?: boolean; accountOrder: readonly string[] }>;
  /** agent id -> pool id. */
  agentPools?: () => Record<string, string>;
  projects?: () => ReadonlyArray<{
    id: string;
    name: string;
    defaultPoolId?: string | null;
    allowedPools?: string[] | null;
  }>;
  /** pool id -> live API keys bound to it. */
  apiKeysByPool?: () => Map<string, number>;
  /** Every account id the credential store holds now. */
  storedAccounts?: () => string[];
  /** What may still answer without an account (`accountlessChatProviders` by default). */
  accountless?: (leaving: Iterable<string>) => AccountlessChatProvider[];
};

/**
 * Pools a removal of `going` would leave with no account, judged by what the empty pool would break:
 * - a named pool something is bound to (an agent, a project's default or allowed pools, an API key) refuses, naming it;
 * - a named pool nothing is bound to only goes in the confirm;
 * - the Default Pool refuses while any other account remains on the install (everything not bound elsewhere runs on it),
 *   and only goes in the confirm when no account remains at all (removing the only account is always possible),
 *   naming a provider that may still answer there without one.
 * Each answer is a place line, `account pool <name> (<why>)`.
 */
export function judgeEmptiedPools(
  going: ReadonlySet<string>,
  deps: EmptiedPoolsDeps = {},
): { refusing: string[]; informing: string[]; informingPoolIds: string[] } {
  const out = { refusing: [] as string[], informing: [] as string[], informingPoolIds: [] as string[] };
  const emptied = (deps.pools ?? listAccountPools)().filter(
    (pool) => pool.accountOrder.length > 0 && pool.accountOrder.every((id) => going.has(id)),
  );
  if (emptied.length === 0) {
    return out;
  }
  const stored = (deps.storedAccounts ?? (() => installAccounts()))();
  const othersRemain = stored.some((id) => !going.has(id));
  const agentPools = Object.entries((deps.agentPools ?? listAgentPools)());
  const projects = (deps.projects ?? listProjects)();
  const keys = (deps.apiKeysByPool ?? (() => countLiveApiKeysByPool(Date.now())))();
  for (const pool of emptied) {
    if (pool.isDefault) {
      if (othersRemain) {
        out.refusing.push(`account pool ${pool.name} (every chat not bound to another pool runs on it)`);
      } else {
        const stillAnswers = accountlessAnswerText(
          (deps.accountless ?? accountlessChatProviders)(providersOfAccounts(going)),
        );
        const why = stillAnswers
          ? `no account is left; ${stillAnswers}`
          : "no account is left in it until you connect one";
        out.informing.push(`account pool ${pool.name} (${why})`);
        out.informingPoolIds.push(pool.id);
      }
      continue;
    }
    const bound = [
      ...agentPools.filter(([, poolId]) => poolId === pool.id).map(([agentId]) => `agent ${agentId}`),
      ...projects
        .filter((project) => project.defaultPoolId === pool.id || project.allowedPools?.includes(pool.id) === true)
        .map((project) => `project ${project.name}`),
      // The key counts are keyed by the lowercased pool id.
      ...((keys.get(pool.id.trim().toLowerCase()) ?? 0) > 0
        ? [`${keys.get(pool.id.trim().toLowerCase())} API key(s)`]
        : []),
    ];
    if (bound.length > 0) {
      out.refusing.push(`account pool ${pool.name} (used by ${bound.join(", ")})`);
    } else {
      out.informing.push(`account pool ${pool.name} (left empty; no agent, project or key uses it)`);
      out.informingPoolIds.push(pool.id);
    }
  }
  return out;
}
