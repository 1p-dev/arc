/**
 * Editing a harness's list (`list.ts`): add an account, take one out, set the order. The Admin Harnesses page and the
 * `harness_pools` tool edit it through `harnesses.pool.*`; an approved `harness-pool` card adds through here too.
 *
 * Every edit stores the whole list as it reads at that moment, so the order kept is the order seen. Taking out an
 * account keeps it out, so a plan account of the harness's own family does not join again by itself; adding it again
 * puts it back. An account that can bill goes in only with the operator's yes, recorded beside it (`yes`): their add on
 * the page, or their Allow on the card an agent raises. Anyone may take an account out or set the order.
 */

import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { billingPhraseOfStoredProfile } from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { type BillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { credentialIdentity } from "./credential-identity.js";
import {
  pluginFamilyReader,
  readHarnessPoolRecord,
  readHarnessPoolRecordStrict,
  writeHarnessPoolRecord,
  type HarnessPoolRecordReadResult,
} from "./list-store.js";
import {
  harnessPoolList,
  storedEntries,
  type HarnessFamilyReader,
  type HarnessListedAccount,
  type HarnessPoolRecord,
  type HarnessPoolYes,
} from "./list.js";

export type HarnessPoolEdit =
  | { action: "add"; profileId: string; position?: number }
  | { action: "remove"; profileId: string }
  | { action: "order"; order: readonly string[] };

export type HarnessPoolEditRefusal = {
  ok: false;
  /** `unknown_account`: no such account. `needs_yes`: it can bill, and no yes came with the add. `changed`: it bills another way than the card said. `invalid`: an order naming an account not in the list. */
  code: "unknown_account" | "needs_yes" | "changed" | "invalid";
  message: string;
  phrase?: BillingPhrase;
};

export type HarnessPoolEditOutcome =
  | { ok: true; changed: boolean; list: HarnessListedAccount[] }
  | HarnessPoolEditRefusal;

/**
 * The operator's yes that comes with an add: from the page, or the card, with how the account billed and which
 * credential it held when they were shown it; one that bills another way now, or holds another key, is refused.
 */
export type HarnessPoolYesSource = { via: HarnessPoolYes["via"]; phrase?: BillingPhrase; fingerprint?: string };

export type HarnessPoolEditDeps = {
  store: () => AuthProfileStore;
  cfg?: PlayerOneConfig;
  now: () => number;
  read: (harness: string) => HarnessPoolRecord | undefined;
  /** Strict read used by default to refuse editing when the stored record is unavailable or malformed. */
  readStrict?: (harness: string) => HarnessPoolRecordReadResult;
  write: (harness: string, record: HarnessPoolRecord) => void;
  familyHarnessesOf: HarnessFamilyReader;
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
  };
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
  const entries = storedEntries(list);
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

/** A list as it is stored: accounts that are gone are not kept out, since a sign-in made again under the same id is a new one. */
function normalized(record: HarnessPoolRecord, store: AuthProfileStore): HarnessPoolRecord {
  const out = (record.out ?? []).filter((id) => Object.hasOwn(store.profiles, id));
  return { accounts: record.accounts, ...(out.length > 0 ? { out } : {}) };
}

export function editHarnessPool(params: {
  harness: string;
  edit: HarnessPoolEdit;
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
        `Cannot edit ${harness}'s harness pool: stored record is ${strict.status}${strict.error ? ` (${strict.error})` : ""}.`,
      );
    }
    record = strict.status === "present" ? strict.record : undefined;
  } else {
    record = deps.read(harness);
  }
  const read = (from: HarnessPoolRecord | undefined) =>
    harnessPoolList({
      harness,
      record: from,
      store,
      ...(deps.cfg ? { cfg: deps.cfg } : {}),
      familyHarnessesOf: deps.familyHarnessesOf,
    });
  const list = read(record);
  let yes: HarnessPoolYes | undefined;
  if (edit.action === "add") {
    if (!Object.hasOwn(store.profiles, edit.profileId)) {
      return refuse("unknown_account", `There is no account ${edit.profileId}.`);
    }
    const phrase = billingPhraseOfStoredProfile(store, edit.profileId);
    const fingerprint = phraseCanBill(phrase) ? credentialIdentity(store, edit.profileId) : undefined;
    // Listed with a yes that still holds: moving it needs no new one.
    const listedYes = list.find((account) => account.profileId === edit.profileId && account.yes && !account.needsOk);
    if (
      (params.yes?.phrase && params.yes.phrase !== phrase) ||
      (params.yes && "fingerprint" in params.yes && params.yes.fingerprint !== fingerprint)
    ) {
      return refuse(
        "changed",
        `${edit.profileId} bills another way, or holds another key, than when this was asked. Ask again.`,
        phrase,
      );
    }
    if (phraseCanBill(phrase) && !params.yes && !listedYes) {
      return refuse(
        "needs_yes",
        `${edit.profileId} can bill, so it goes in only with the operator's yes: their add on Admin, Harnesses, or their Allow on the card the harness_pools tool raises.`,
        phrase,
      );
    }
    yes =
      phraseCanBill(phrase) && params.yes
        ? { at: deps.now(), via: params.yes.via, phrase, ...(fingerprint ? { fingerprint } : {}) }
        : undefined;
  }
  const next = apply(list, record, edit, yes);
  if ("ok" in next) {
    return next;
  }
  const kept = normalized(next, store);
  const changed =
    JSON.stringify(kept) !==
    JSON.stringify(normalized({ accounts: storedEntries(list), ...(record?.out ? { out: record.out } : {}) }, store));
  if (changed) {
    // The harness's own settings and Mode 1/Mode 2 bindings ride on its record: an edit of the accounts keeps all of them.
    deps.write(harness, {
      ...kept,
      ...(record?.reporting ? { reporting: record.reporting } : {}),
      ...(record?.connectors ? { connectors: record.connectors } : {}),
      ...(record?.poolId ? { poolId: record.poolId } : {}),
      ...(record?.routingProfile ? { routingProfile: record.routingProfile } : {}),
      ...(record?.defaultMachineId ? { defaultMachineId: record.defaultMachineId } : {}),
    });
  }
  return { ok: true, changed, list: read(changed ? kept : record) };
}
