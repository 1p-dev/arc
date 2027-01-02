/**
 * Editing a harness's list (`list.ts`): add an account, take one out, set the order. The Admin Harnesses page and the
 * `harness_pools` tool edit it through `harnesses.pool.*`; an approved `harness-pool` card adds through here too.
 *
 * Every edit stores the list's own entries as they read at that moment, so the order kept is the order seen; an
 * account that joined by itself is stored only when the edit names it (adds it, or places it in an order), never when
 * it is only carried along. Taking out an account keeps it out, so a plan account of the harness's own family does not
 * join again by itself; adding it again puts it back. An account that can bill goes in only with the operator's yes,
 * recorded beside it (`yes`): their add on the page, or their Allow on the card an agent raises. Anyone may take an
 * account out or set the order, except that an agent's edit which moves an account that can bill ahead of one that
 * cannot, of the same provider, is the operator's to allow (`asksToPutAhead`) while the harness runs on this list and
 * not on an Account Pool. An account that cannot bill and that the harness uses only with the operator's yes kept in
 * this list is theirs alone to take out, whatever pool pays for a chat.
 */

import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { accountUseSubject, isRouterConnectionAccount } from "../../agents/auth-profiles/account-use-refusal.js";
import { billingPhraseOfStoredProfile } from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { DEFAULT_ACCOUNT_POOL_ID } from "../../agents/routing/pools-store.js";
import { authProfileDisplayName } from "../../canon/account-name.js";
import { type BillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import { harnessDisplayName } from "../../canon/harnesses/index.js";
import type { HarnessAccountsOrderEntry } from "../../canon/permission-requests-harness-order.js";
import {
  type HarnessPoolAccountForm,
  UNRESOLVED_ACCOUNT_PROJECT,
} from "../../canon/permission-requests-harness-pool.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { waitsSincePlanCorrection } from "./corrected-plan.js";
import { credentialIdentity } from "./credential-identity.js";
import { accountConsentedForHarnessPool } from "./effective-pool.js";
import {
  pluginFamilyReader,
  readHarnessPoolRecord,
  readHarnessPoolRecordStrict,
  writeHarnessPoolRecord,
  type HarnessPoolRecordReadResult,
} from "./list-store.js";
import {
  harnessOnMachineSignIn,
  harnessPoolList,
  storedEntries,
  type HarnessFamilyReader,
  type HarnessListedAccount,
  type HarnessPoolRecord,
  type HarnessPoolYes,
} from "./list.js";
import {
  type BelongsElsewhere,
  formatOtherProjectRefusalReason,
  HARNESS_POOL_OTHER_PROJECT_CODE,
  type HarnessPoolOtherProjectResolver,
  type OtherProjectAccountInfo,
  readAccountsOfOtherPools,
  resolveHarnessPoolAccountOtherProject,
} from "./other-pools.js";
import { harnessSettingsFaultOf, harnessSettingsFaultWords } from "./settings-fault.js";

export const HARNESS_POOL_BILLS_FIRST_CODE = "bills_first";
export const HARNESS_POOL_KEEPS_YES_CODE = "keeps_yes";

export type HarnessPoolEdit =
  | { action: "add"; profileId: string; position?: number }
  | { action: "remove"; profileId: string }
  | { action: "order"; order: readonly string[] };

export type HarnessPoolEditRefusal = {
  ok: false;
  /**
   * `unknown_account`: no such account.
   * `needs_yes`: it can bill, and no yes came with the add.
   * `harness_pool_account_in_other_project`: the account belongs to another project (or its project could not be
   * resolved) and no explicit confirmation came with the add.
   * `changed`: it bills another way, holds another key, or belongs to another project than when asked.
   * `invalid`: an order naming an account not in the list.
   * `bills_first`: it moves an account that can bill ahead of one that cannot, and only the operator does that.
   * `keeps_yes`: it takes out an account that can't bill and that the harness uses only with the operator's yes in this
   * list. Only the operator does that, and no card asks.
   */
  code:
    | "unknown_account"
    | "needs_yes"
    | typeof HARNESS_POOL_OTHER_PROJECT_CODE
    | "changed"
    | "invalid"
    | typeof HARNESS_POOL_BILLS_FIRST_CODE
    | typeof HARNESS_POOL_KEEPS_YES_CODE;
  message: string;
  phrase?: BillingPhrase;
  otherProject?: string;
  harnessProject?: string;
  unresolvedProject?: true;
  provider?: string;
  label?: string;
  fingerprint?: string;
  /** With `bills_first`: the accounts put first, the list as it would read, and the ids as they read now. */
  ahead?: string[];
  accounts?: HarnessAccountsOrderEntry[];
  before?: string[];
};

export type HarnessPoolEditOutcome =
  | {
      ok: true;
      changed: boolean;
      list: HarnessListedAccount[];
      confirmedOtherProject?: string;
      /**
       * The added account is not in the harness's own pool (Default Pool's side when it is bound to none): it is stored
       * with the operator's yes, and when it is used depends on what pays for a chat.
       */
      inOtherProject?: true;
    }
  | HarnessPoolEditRefusal;

/**
 * The operator's yes that comes with an add: from the page, or the card, with how the account billed and which
 * credential it held when they were shown it, and whether adding another project's account was explicitly confirmed;
 * one that bills another way now, holds another key, or moved to another project is refused.
 */
export type HarnessPoolYesSource = {
  via: HarnessPoolYes["via"];
  phrase?: BillingPhrase;
  fingerprint?: string;
  confirmOtherProject?: boolean;
  otherProject?: string;
  /** The pools the account belonged to instead when asked, by id (`OtherProjectAccountInfo.accountPoolIds`). */
  otherPoolIds?: readonly string[];
  /** The pool the harness was bound to when asked, by id (Default Pool's when none). */
  harnessPoolId?: string;
};

export type HarnessPoolEditDeps = {
  store: () => AuthProfileStore;
  cfg?: PlayerOneConfig;
  now: () => number;
  read: (harness: string) => HarnessPoolRecord | undefined;
  /** Strict read used by default to refuse editing when the stored record is unavailable or malformed. */
  readStrict?: (harness: string) => HarnessPoolRecordReadResult;
  write: (harness: string, record: HarnessPoolRecord) => void;
  familyHarnessesOf: HarnessFamilyReader;
  /** The accounts of another pool than Default and the one `poolId` names (`other-pools.ts`); absent, none. */
  belongsElsewhere?: (poolId: string | undefined) => BelongsElsewhere;
  /** Resolves whether an account being added belongs to another project (or fails closed when unresolved). */
  resolveOtherProject?: HarnessPoolOtherProjectResolver;
};

export function defaultHarnessPoolEditDeps(cfg?: PlayerOneConfig): HarnessPoolEditDeps {
  return {
    store: () => ensureAuthProfileStore(resolvePlayerOneCodingAgentDir()),
    ...(cfg ? { cfg } : {}),
    now: Date.now,
    read: readHarnessPoolRecord,
    readStrict: readHarnessPoolRecordStrict,
    write: writeHarnessPoolRecord,
    familyHarnessesOf: pluginFamilyReader(cfg),
    belongsElsewhere: readAccountsOfOtherPools,
    resolveOtherProject: resolveHarnessPoolAccountOtherProject,
  };
}

/** What an account is, by the same reading that gives or withholds its Use in Arc switch (`accountUseOfSwitch`). */
function accountFormOf(store: AuthProfileStore, profileId: string): HarnessPoolAccountForm {
  if (store.profiles[profileId]?.type === "machine") {
    return "computer-sign-in";
  }
  return isRouterConnectionAccount(store, profileId) ? "router-connection" : "account";
}

/** An account as a refusal or a card names it: its provider, its name on the Accounts page, how it bills and, when it can bill, which credential it holds (a fingerprint, never the key). */
export function describeHarnessPoolAccount(
  store: AuthProfileStore,
  profileId: string,
): {
  provider: string;
  label?: string;
  phrase: BillingPhrase;
  canBill: boolean;
  fingerprint?: string;
  accountForm: HarnessPoolAccountForm;
} {
  const cred = store.profiles[profileId];
  const phrase = billingPhraseOfStoredProfile(store, profileId);
  const canBill = phraseCanBill(phrase);
  const fingerprint = canBill ? credentialIdentity(store, profileId) : undefined;
  const label = authProfileDisplayName(cred);
  return {
    provider: normalizeProviderId(cred?.provider ?? ""),
    ...(label ? { label } : {}),
    phrase,
    canBill,
    ...(fingerprint ? { fingerprint } : {}),
    accountForm: accountFormOf(store, profileId),
  };
}

function samePoolIds(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].toSorted();
  const right = [...new Set(b)].toSorted();
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function refuse(code: HarnessPoolEditRefusal["code"], message: string, phrase?: BillingPhrase): HarnessPoolEditRefusal {
  return { ok: false, code, message, ...(phrase ? { phrase } : {}) };
}

/** The list after the edit, as entries in order with the accounts kept out; or the refusal. */
function apply(
  list: readonly HarnessListedAccount[],
  record: HarnessPoolRecord | undefined,
  edit: HarnessPoolEdit,
  yes: HarnessPoolYes | undefined,
): HarnessPoolRecord | HarnessPoolEditRefusal {
  // The whole list as it is shown, joined accounts too: `editHarnessPool` then stores the fewest of those that keep it.
  const entries = list.map((account) =>
    account.yes ? { profileId: account.profileId, yes: account.yes } : { profileId: account.profileId },
  );
  const out = new Set(record?.out ?? []);
  if (edit.action === "remove") {
    if (!entries.some((entry) => entry.profileId === edit.profileId)) {
      return { accounts: entries, out: [...out] };
    }
    out.add(edit.profileId);
    return { accounts: entries.filter((entry) => entry.profileId !== edit.profileId), out: [...out] };
  }
  if (edit.action === "add") {
    const index = entries.findIndex((entry) => entry.profileId === edit.profileId);
    const listedYes = index >= 0 ? entries[index]?.yes : undefined;
    const entry = { profileId: edit.profileId, ...((yes ?? listedYes) ? { yes: yes ?? listedYes } : {}) };
    const rest = entries.filter((other) => other.profileId !== edit.profileId);
    // Added with no place: the end, or, already in the list, where it is.
    const at =
      edit.position !== undefined
        ? Math.max(0, Math.min(rest.length, Math.trunc(edit.position)))
        : index >= 0
          ? index
          : rest.length;
    out.delete(edit.profileId);
    return { accounts: [...rest.slice(0, at), entry, ...rest.slice(at)], out: [...out] };
  }
  const named = [...new Set(edit.order)];
  const unknown = named.filter((id) => !entries.some((entry) => entry.profileId === id));
  if (unknown.length > 0) {
    return refuse("invalid", `Not in the list: ${unknown.join(", ")}. The order names accounts already in it.`);
  }
  const first = named.map((id) => entries.find((entry) => entry.profileId === id) as (typeof entries)[number]);
  return { accounts: [...first, ...entries.filter((entry) => !named.includes(entry.profileId))], out: [...out] };
}

/**
 * What an edit stores (D-1214): the list's own entries and the accounts the edit names (the one it adds, the ones an
 * order places), without the accounts that joined by itself and that it only carries along, so one of those still
 * leaves by itself once it may no longer join (another pool's). Only when the list read back from that would not keep
 * the order the edit set (a key placed ahead of a plan account that joins by itself) is the whole list stored.
 */
function ownEntries(
  next: HarnessPoolRecord,
  list: readonly HarnessListedAccount[],
  edit: HarnessPoolEdit,
  read: (from: HarnessPoolRecord) => HarnessListedAccount[],
  staysOut: (profileId: string) => boolean,
): HarnessPoolRecord {
  const full = normalized(next, staysOut);
  const joined = new Set(list.filter((account) => account.joined).map((account) => account.profileId));
  const named: readonly string[] = edit.action === "add" ? [edit.profileId] : edit.action === "order" ? edit.order : [];
  const slim: HarnessPoolRecord = {
    ...full,
    accounts: full.accounts.filter((entry) => !joined.has(entry.profileId) || named.includes(entry.profileId)),
  };
  if (slim.accounts.length === full.accounts.length) {
    return full;
  }
  const order = (from: HarnessPoolRecord) => read(from).map((account) => account.profileId);
  const wanted = order(full);
  const got = order(slim);
  return got.length === wanted.length && got.every((id, index) => id === wanted[index]) ? slim : full;
}

/** A list as it is stored, with the accounts that still stay out of it. */
function normalized(record: HarnessPoolRecord, staysOut: (profileId: string) => boolean): HarnessPoolRecord {
  const out = (record.out ?? []).filter(staysOut);
  return { accounts: record.accounts, ...(out.length > 0 ? { out } : {}) };
}

/**
 * The accounts that can bill which `after` puts ahead of one of their provider that cannot, and which came behind it in
 * `before`. Judged within a provider: a request is served by its model's provider's accounts, so the order between two
 * providers' accounts changes nothing that is paid.
 */
export function accountsPutAhead(
  before: readonly Pick<HarnessListedAccount, "profileId" | "provider" | "canBill">[],
  after: readonly Pick<HarnessListedAccount, "profileId" | "provider" | "canBill">[],
): string[] {
  const place = new Map(before.map((account, index) => [account.profileId, index]));
  return after.flatMap((account, index) => {
    const was = place.get(account.profileId);
    return account.canBill &&
      was !== undefined &&
      after
        .slice(index + 1)
        .some(
          (later) =>
            !later.canBill &&
            normalizeProviderIdForAuth(later.provider) === normalizeProviderIdForAuth(account.provider) &&
            (place.get(later.profileId) ?? Infinity) < was,
        )
      ? [account.profileId]
      : [];
  });
}

/**
 * Whether the harness uses this account, which can't bill, only with the operator's yes kept in its own list. That yes
 * counts in every pool that pays for a chat of the harness (`accountConsentedForHarnessPool`), and goes with the entry.
 */
function usedOnlyWithListYes(store: AuthProfileStore, profileId: string, record: HarnessPoolRecord | undefined) {
  const consented = (from: HarnessPoolRecord | undefined) =>
    accountConsentedForHarnessPool({ store, profileId, record: from });
  return !phraseCanBill(billingPhraseOfStoredProfile(store, profileId)) && consented(record) && !consented(undefined);
}

/** The accounts of a list as a card names them. */
export function harnessAccountsOrder(
  store: AuthProfileStore,
  list: readonly HarnessListedAccount[],
): HarnessAccountsOrderEntry[] {
  return list.map(({ profileId, phrase }) => ({
    profileId,
    label: accountUseSubject(store, profileId).slice(0, 120),
    phrase,
  }));
}

export function editHarnessPool(params: {
  harness: string;
  edit: HarnessPoolEdit;
  /**
   * The edit is not the operator's: one that puts an account that can bill ahead is refused, for a card to ask, and one
   * that takes out an account the harness uses only with their yes is refused.
   */
  asksToPutAhead?: boolean;
  /** The operator's yes, when the add is theirs. */
  yes?: HarnessPoolYesSource;
  deps: HarnessPoolEditDeps;
}): HarnessPoolEditOutcome {
  const { harness, edit, deps } = params;
  const store = deps.store();
  let record: HarnessPoolRecord | undefined;
  if (deps.readStrict) {
    const strict = deps.readStrict(harness);
    if (strict.status === "unavailable" || strict.status === "malformed") {
      throw new Error(
        `Cannot edit ${harness}'s harness pool: stored record is ${strict.status}${strict.error ? ` (${strict.error})` : ""}. ${harnessSettingsFaultWords(harness, harnessSettingsFaultOf(strict.status)).fix}`,
      );
    }
    record = strict.status === "present" ? strict.record : undefined;
  } else {
    record = deps.read(harness);
  }
  const belongsElsewhere = deps.belongsElsewhere?.(record?.poolId);
  const read = (from: HarnessPoolRecord | undefined) =>
    harnessPoolList({
      harness,
      record: from,
      store,
      ...(deps.cfg ? { cfg: deps.cfg } : {}),
      familyHarnessesOf: deps.familyHarnessesOf,
      ...(belongsElsewhere ? { belongsElsewhere } : {}),
    });
  const list = read(record);
  let yes: HarnessPoolYes | undefined;
  let confirmedOtherProject: string | undefined;
  let inOtherProject = false;
  if (edit.action === "add") {
    if (!Object.hasOwn(store.profiles, edit.profileId)) {
      return refuse("unknown_account", `There is no account ${edit.profileId}.`);
    }
    const { provider, label, phrase, canBill, fingerprint } = describeHarnessPoolAccount(store, edit.profileId);
    // Check whether the account belongs to another project (failing closed if ownership cannot be resolved).
    let otherProject: OtherProjectAccountInfo | undefined;
    if (deps.resolveOtherProject) {
      try {
        otherProject = deps.resolveOtherProject(record?.poolId, edit.profileId);
      } catch {
        otherProject = {
          accountProject: UNRESOLVED_ACCOUNT_PROJECT,
          harnessProject: record?.poolId?.trim() || "Default Pool",
          unresolved: true,
          accountPoolIds: [],
        };
      }
    }
    // Listed, and on for chat or with a yes that still holds: moving it needs no new one.
    const listedYes = list.find((account) => account.profileId === edit.profileId && !account.needsOk);
    const hasValidOtherProjectYes = Boolean(
      otherProject && listedYes?.yes?.otherProject && listedYes.yes.otherProject === otherProject.accountProject,
    );
    if (
      (params.yes?.phrase && params.yes.phrase !== phrase) ||
      (params.yes && "fingerprint" in params.yes && params.yes.fingerprint !== fingerprint) ||
      // A card asked for another project's account holds only while it is still another project's, of the same
      // name: one that moved into the harness's own pool (or pools stopped fencing) since is asked again too, so a
      // card that said only some chats use it never becomes the yes that lets it bill in the others.
      (params.yes?.otherProject && (!otherProject || params.yes.otherProject !== otherProject.accountProject)) ||
      // Asked for one harness binding and one owning pool: a harness bound elsewhere since, or an account moved to
      // another pool (two projects can share a name), is asked again.
      (params.yes?.harnessPoolId !== undefined &&
        params.yes.harnessPoolId !== (record?.poolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID)) ||
      (params.yes?.otherPoolIds !== undefined &&
        (!otherProject || !samePoolIds(params.yes.otherPoolIds, otherProject.accountPoolIds ?? [])))
    ) {
      return refuse(
        "changed",
        `${edit.profileId} bills another way, holds another key, or belongs to another project than when this was asked. Ask again.`,
        phrase,
      );
    }
    if (otherProject && !params.yes?.confirmOtherProject && !hasValidOtherProjectYes) {
      return {
        ok: false,
        code: HARNESS_POOL_OTHER_PROJECT_CODE,
        message: formatOtherProjectRefusalReason({
          profileId: edit.profileId,
          harnessLabel: harnessDisplayName(harness),
          info: otherProject,
        }),
        phrase,
        otherProject: otherProject.accountProject,
        harnessProject: otherProject.harnessProject,
        ...(otherProject.unresolved ? { unresolvedProject: true as const } : {}),
        ...(provider ? { provider } : {}),
        ...(label ? { label } : {}),
        ...(fingerprint ? { fingerprint } : {}),
      };
    }
    if (canBill && !params.yes && !listedYes) {
      return {
        ok: false,
        code: "needs_yes",
        message: `${edit.profileId} can bill, so it goes in only with the operator's yes: their Allow on the card the harness_pools tool raises.`,
        phrase,
        ...(provider ? { provider } : {}),
        ...(label ? { label } : {}),
        ...(fingerprint ? { fingerprint } : {}),
      };
    }
    inOtherProject = otherProject !== undefined;
    const waits = waitsSincePlanCorrection(store, edit.profileId, undefined);
    if (params.yes && (canBill || waits || (otherProject && params.yes.confirmOtherProject))) {
      const heldKey = fingerprint ?? (waits ? credentialIdentity(store, edit.profileId) : undefined);
      yes = {
        at: deps.now(),
        via: params.yes.via,
        phrase,
        ...(heldKey ? { fingerprint: heldKey } : {}),
        ...(otherProject ? { otherProject: otherProject.accountProject } : {}),
      };
      if (otherProject && params.yes.confirmOtherProject) {
        confirmedOtherProject = otherProject.accountProject;
      }
    }
  }
  const next = apply(list, record, edit, yes);
  if ("ok" in next) {
    return next;
  }
  // An account that is gone is not kept out, since a sign-in made again under its id is a new one. One on a computer is
  // still signed in there with no account in Arc, so it stays out.
  const staysOut = (id: string) => harnessOnMachineSignIn(harness) || Object.hasOwn(store.profiles, id);
  const kept = ownEntries(next, list, edit, read, staysOut);
  const changed =
    JSON.stringify(kept) !==
    JSON.stringify(
      normalized({ accounts: storedEntries(list), ...(record?.out ? { out: record.out } : {}) }, staysOut),
    );
  const removing = edit.action === "remove" ? edit.profileId : undefined;
  if (removing && changed && params.asksToPutAhead === true && usedOnlyWithListYes(store, removing, record)) {
    return refuse(
      HARNESS_POOL_KEEPS_YES_CODE,
      `${harnessDisplayName(harness)} uses this account only with the operator's yes, so an agent can't take it out of this list. To stop it, the operator turns off Use in Arc in the account's window on Accounts & Pools, which stops it everywhere in Arc. Nothing was changed.`,
    );
  }
  // Bound to an Account Pool, the harness takes its accounts and their order from the pool: this list decides neither.
  const asks = changed && !removing && params.asksToPutAhead === true && !record?.poolId;
  const ahead = asks ? accountsPutAhead(list, read(kept)) : [];
  if (ahead.length > 0) {
    return {
      ...refuse(
        HARNESS_POOL_BILLS_FIRST_CODE,
        `This puts ${ahead.join(", ")}, which can bill, ahead of accounts that cannot, so only the operator does it, with their Allow on the card the harness_pools tool raises.`,
      ),
      ahead,
      provider: list.find((account) => account.profileId === ahead[0])?.provider,
      accounts: harnessAccountsOrder(store, read(kept)),
      before: list.map((account) => account.profileId),
    };
  }
  if (changed) {
    // The harness's own settings and Mode 1/Mode 2 bindings ride on its record: an edit of the accounts keeps all of them.
    deps.write(harness, {
      ...kept,
      ...(record?.reporting ? { reporting: record.reporting } : {}),
      ...(record?.connectors ? { connectors: record.connectors } : {}),
      ...(record?.poolId ? { poolId: record.poolId } : {}),
      ...(record?.routingProfile ? { routingProfile: record.routingProfile } : {}),
      ...(record?.defaultMachineId ? { defaultMachineId: record.defaultMachineId } : {}),
      // 0 is a hold the operator set (off), not an absent one: kept as set.
      ...(record?.quotaHoldPercent !== undefined ? { quotaHoldPercent: record.quotaHoldPercent } : {}),
    });
  }
  return {
    ok: true,
    changed,
    list: read(changed ? kept : record),
    ...(confirmedOtherProject ? { confirmedOtherProject } : {}),
    ...(edit.action === "add" && inOtherProject ? { inOtherProject: true as const } : {}),
  };
}
