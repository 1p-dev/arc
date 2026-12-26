/**
 * The kind resolver: the one place every kind but chat decides its order
 * (routable model lists plan, phase 4; section 02 "One rule, one resolver for
 * each kind"). Chat keeps `resolveRoute`.
 *
 * A kind has two lists. The routable one is picked in its order, and the next
 * row serves when one cannot. The not-routable one is never picked by itself
 * and still works when a call or the operator names it. The resolver takes the
 * kind's rows in their default order and what the operator placed, and answers
 * the two lists as the page draws them, the candidates in the order a call
 * tries them, and what was passed over and why.
 *
 * The rows are the caller's, because what a row is differs by kind: a model on
 * a provider for decision models, a search provider for web search. The
 * resolver reads no store, no config and no clock: the operator's placement,
 * the provider order and the verdicts at the provider, account and model level
 * all come in as values, so the same answer serves a page, a tool and a call.
 *
 * Where the three levels meet is the canon's: {@link resolveRowRoutability}
 * answers account before model. Beyond the two lists, a row can serve nothing
 * at all ("off"): its provider is not connected or is switched off, or the
 * model is ignored. Off is reported before not routable, as the broader level.
 *
 * A row the operator TURNED OFF for the kind (its "off" switch; Frank,
 * 2026-11-15) is in neither list: the third answer, `off`, holds it, with the
 * way back on. It is never a candidate, and a call that names it is refused
 * with {@link turnedOffRefusal}: each kind's path for a model named on purpose
 * asks {@link isTurnedOff}. Its other kinds are untouched.
 */

import type { NotRoutableReason } from "../../canon/account-routability.js";
import type { AvailabilityVerdict } from "../../canon/availability-verdict.js";
import {
  type DecidingLevel,
  type ModelSwitch,
  resolveRowRoutability,
  type NotRoutableDropReason,
} from "../../canon/model-routability.js";
import { ROUTING_KIND_LABELS, type RoutingKind } from "../../canon/routing-kinds.js";
import { deriveProviderOrderFromPool } from "./pools-store.js";

/** The kinds that have two lists so far. A kind joins with its phase. */
export const LISTED_KINDS = [
  "judgement",
  "web-search",
  "image-generation",
  "image-description",
  "video-description",
  // Reading PDFs (routing experience, lane 3): a chat model that takes a document or an image, as the `pdf` tool reads
  // one (agents/tools/pdf-kind.ts). The tool chose by a chain of its own before 4.0.29.
  "pdf-reading",
  "transcription",
  // Spoken replies, narration and `audio_say` (phase 6): a row is a speech provider, by its id. Named for the use, not
  // `speech`, which is the voice model each provider speaks with (`models` tool, `agents.defaults.voiceModels.speech`).
  "spoken-replies",
  // The bound kinds (phase 7). Embeddings: the order chooses the model a NEW index is built on, and never moves an
  // index that exists (embeddings/binding.ts). Live voice: the order chooses the provider of a call for an agent
  // with no voice of its own, fixed when the call starts.
  "embedding",
  "live-voice",
  // A call's own lists (voice routing plan, section 02): the streaming transcribers a chained call listens with,
  // and the speech-to-speech models a realtime call runs on, both on the Voice page's Services tab. Rows are
  // `provider/model`; their accounts answer for the Live calls use (canon `accountUseOf`).
  "call-listening",
  "realtime",
] as const;
export type ListedKind = (typeof LISTED_KINDS)[number];

export function isListedKind(value: unknown): value is ListedKind {
  return typeof value === "string" && (LISTED_KINDS as readonly string[]).includes(value);
}

/** The page, and its tab where it has one, where each listed kind's lists are drawn, in the words the pages use. */
export const LISTED_KIND_PAGES: Readonly<Record<ListedKind, string>> = {
  judgement: "Routing & Models → Other Uses → Decisions",
  "web-search": "Routing & Models → Other Uses → Web Search",
  "image-generation": "Routing & Models → Other Uses → Images",
  "image-description": "Routing & Models → Other Uses → Vision & PDFs → Images",
  "video-description": "Routing & Models → Other Uses → Vision & PDFs → Video",
  "pdf-reading": "Routing & Models → Other Uses → Vision & PDFs → PDFs",
  transcription: "Voice → Services → What turns speech into text → Change → Voice notes",
  "spoken-replies": "Voice → Services → What speaks → Change",
  "live-voice": "Voice → Services → Services allowed on calls → Change",
  // Voice has a page of its own, and its lists open under Change on its Services tab.
  "call-listening": "Voice → Services → What turns speech into text → Change → Dictation and calls",
  realtime: "Voice → Services → Fast calls → Change",
  embedding: "Routing & Models → Other Uses → Memory search",
};

export type KindRow = {
  /** The row's key in the lists: `provider/model` for a model kind, the search provider's id for web search. */
  key: string;
  /** The provider the row runs on, for the operator's provider order and the account's verdict. */
  provider: string;
  /** Default tier, lowest first. The operator's provider order sorts within a tier, never across. */
  tier?: number;
  /** Offered for choosing but not in the automatic order by default: a row reached only on purpose. */
  offeredOnly?: boolean;
};

/** What the resolver is told about the world; every function is pure and cheap. */
export type KindFacts = {
  /** The operator's provider order (routing store `providerOrder`), best first. */
  providerOrder: readonly string[];
  /**
   * Optional active pool flat accountOrder: when supplied, provider tie-break order is derived
   * from the first occurrence of each provider in this order ahead of legacy `providerOrder` (D-1203).
   */
  poolAccountOrder?: readonly string[];
  /** Optional unified availability verdict per row (`evaluateAvailability`). */
  availability?: (row: KindRow) => AvailabilityVerdict | undefined;
  /** Why the row's provider cannot serve now, as a value the caller words (the provider access seam's reason), or undefined when it can. */
  providerBlock?: (row: KindRow) => string | undefined;
  /** The model is ignored: off for every kind. */
  ignored?: (row: KindRow) => boolean;
  /**
   * Why the row's account does not serve its model, or undefined when it does: GitHub Copilot serves an account only
   * the models its plan serves (`providers/github-copilot-models.ts`). Such a row serves nothing, as an unavailable
   * provider's does, so the kind falls to its next row.
   */
  modelUnserved?: (row: KindRow) => string | undefined;
  /** The provider refused the row's model within the last day, so its default gives way to the provider's next row. */
  modelRefused?: (row: KindRow) => boolean;
  /** Whether a row may answer for the refused one for no more money. Without it none may. */
  noDearer?: (row: KindRow, refused: KindRow) => boolean;
  /** The account level's verdict for the row's provider, when the kind reads an account's place. */
  accountReason?: (row: KindRow) => NotRoutableReason | undefined;
  /**
   * Whether the accounts that keep the row's provider out can add to a bill. An allowed row is lifted above a kept-out
   * account only when this answers false (canon `resolveRowRoutability`): absent, an allowed row on a kept-out account
   * waits for the operator's OK.
   */
  accountCanBill?: (row: KindRow) => boolean;
  /** The account the operator's OK would allow for the kind, for a row held for it: what the page's Allow asks about. */
  needsOkAccount?: (row: KindRow) => string | undefined;
  /** Told of each allowed row held for the operator's OK: production logs it once per boot (`consent-held.ts`). */
  noteNeedsOk?: (row: KindRow) => void;
};

/**
 * Why a row is not a candidate. A provider that cannot serve, an ignored model and a model turned off for the kind
 * serve nothing; the others still serve when chosen on purpose.
 */
export type KindDrop =
  | { drop: "provider_unavailable"; detail: string }
  | { drop: "model_ignored" }
  | { drop: "model_off" }
  | { drop: NotRoutableDropReason };

export type KindRowState = {
  row: KindRow;
  /** Which level kept the row from being picked, absent when it is a candidate. */
  kept?: KindDrop;
  /** The operator ordered, allowed or blocked the row, or it is sitting where the default put it. */
  placed: boolean;
  /** The level that decided the row, in the canon's order: off, allowed, account, blocked, or nothing above. */
  decidedBy: DecidingLevel;
  /**
   * The row's own switch for the kind, as the operator set it; absent when it has none and follows its account. Not
   * `decidedBy`, which names the level that won: an allowed row whose provider cannot serve is decided "off", a
   * blocked row on a kept-out account "account". A page that undoes a change puts this back.
   */
  switch?: ModelSwitch;
  /**
   * A row turned off: the switch it had when it was turned off, which Turn back on puts back. Absent when it had none
   * (or was turned off before this was kept): turned back on, it follows its account again.
   */
  offFrom?: Exclude<ModelSwitch, "off">;
  /**
   * The operator allowed the row, but its account was never allowed for the kind and can bill, so it is in the lower
   * list until the operator allows the account for the kind: the page shows "Needs your OK" with Allow.
   */
  needsOk?: true;
  /** For a row held for the operator's OK: the account its Allow asks about (an account id). */
  needsOkAccount?: string;
  /**
   * The row is kept out at the account level and its account can bill, whether or not the operator ever allowed the
   * model (a held row is one): only the operator's yes for that account lets an agent name it, never a one-call card
   * (the one-call gate, agents/one-call-model.ts; the coordinator's ruling under Frank's, 2026-11-16).
   */
  accountBills?: true;
  /** For such a row: the account the operator's yes is for (an account id), when the store names one. */
  billingAccount?: string;
};

export type KindOrder = {
  /** The upper list as the page draws it, in the order a call picks in, including rows that cannot serve now. */
  routable: KindRowState[];
  /** The lower list: not picked by itself, and the rows whose account is not routable. */
  notRoutable: KindRowState[];
  /** The rows the operator turned off for the kind, in neither list: they serve nothing here, named or not. */
  off: KindRowState[];
  /** The operator placed at least one row. False is the kind's default order. */
  customised: boolean;
  /** The rows a call tries, first to last: routable, able to serve, not ignored. */
  candidates: KindRow[];
  /** Every row that is not a candidate, with the level that kept it out, in list order, the rows turned off last. */
  passedOver: Array<{ row: KindRow } & KindDrop>;
  /** The first row the operator placed in the routable list, which is what an older one-pick setting was. */
  placedFirst?: KindRow;
};

/**
 * What the operator set for a kind (`readKindLists`): `routable` is the kind's
 * ORDER, the rows the operator ordered; `notRoutable` the models blocked
 * ("never"); `allowed` the models allowed ("always"), which are used
 * automatically even when their account is kept out; `off` the models turned
 * off for the kind ("off"), which serve nothing here. The order and the
 * switches are stored apart, so ordering a row sets no switch.
 */
export type KindStoredLists = {
  routable: readonly string[];
  notRoutable: readonly string[];
  allowed?: readonly string[];
  off?: readonly string[];
  /** Of the keys turned off, the switch each had when it was turned off; a key absent had none. */
  offFrom?: Readonly<Record<string, Exclude<ModelSwitch, "off">>>;
};

/** The operator turned this row off for the kind. Keys compare as the stores keep them, case aside. */
export function isTurnedOff(stored: Pick<KindStoredLists, "off">, key: string): boolean {
  const wanted = key.trim().toLowerCase();
  return (stored.off ?? []).some((off) => off.toLowerCase() === wanted);
}

/**
 * The refusal for a call, an agent or the operator that names a row turned off
 * for its kind: what it is, and the way back on, which is the operator's.
 */
export function turnedOffRefusal(kind: ListedKind, key: string): string {
  const use = ROUTING_KIND_LABELS[kind];
  return (
    `${key} is turned off for ${use.charAt(0).toLowerCase()}${use.slice(1)}, so it serves nothing there, even when named. ` +
    `The operator turns it back on under "Turned off" at the foot of ${LISTED_KIND_PAGES[kind]} (Admin), which puts ` +
    "back the place it had there. Its other uses are not affected."
  );
}

/**
 * Where a row an agent names stands in its kind's order (the one-call gate, agents/one-call-model.ts): `routable`, or
 * `unknown` when it names no row and no provider; `off` when turned off for the kind; `bills` when its account is
 * kept out of the kind and can bill, held for the operator's OK or never allowed; `outside` for any other row used only
 * when picked (its account kept out but cannot bill, the model blocked, a row offered only on purpose). The name is the
 * row's key, case aside, or a bare model id; several rows for one bare id are judged by the first that is not used
 * automatically, so a bare id never slips a row past the gate its full key would meet.
 *
 * A name that is no row of the kind but names a provider (`provider/model`, or a provider's id where the kind's rows
 * are providers) is judged by that provider's account for the kind (`account`), whether the provider has rows or
 * not: dispatch takes any id on a usable provider, and a connection discovered live (a custom image endpoint) has no
 * row at all. Kept out by an account that bills, `bills`; kept out otherwise, `outside`; placed, `routable`.
 */
export type NamedRow = { state: "routable" | "unknown" } | { state: "off" | "bills" | "outside"; row: KindRowState };

/** A provider's account for a kind, as the kind sources read it (kind-sources.ts `kindAccountFacts`). */
export type KindAccountLevel = {
  accountReason: (row: Pick<KindRow, "provider"> & { key?: string }) => NotRoutableReason | undefined;
  accountCanBill: (row: Pick<KindRow, "provider"> & { key?: string }) => boolean;
  needsOkAccount?: (row: Pick<KindRow, "provider"> & { key?: string }) => string | undefined;
};

export function namedRowOf(
  order: Pick<KindOrder, "routable" | "notRoutable" | "off">,
  named: string,
  options: { account?: KindAccountLevel; rowsAreProviders?: boolean } = {},
): NamedRow {
  const wanted = named.trim().toLowerCase();
  if (!wanted) {
    return { state: "unknown" };
  }
  const bare = !wanted.includes("/");
  const matches = (state: KindRowState) => {
    const key = state.row.key.toLowerCase();
    return key === wanted || (bare && key.endsWith(`/${wanted}`));
  };
  const off = order.off.find(matches);
  if (off) {
    return { state: "off", row: off };
  }
  const outside = order.notRoutable.find(matches);
  if (outside) {
    return { state: outside.needsOk || outside.accountBills ? "bills" : "outside", row: outside };
  }
  if (order.routable.some(matches)) {
    return { state: "routable" };
  }
  const provider = options.rowsAreProviders ? named.trim() : bare ? undefined : named.trim().split("/")[0];
  return provider && options.account ? unlistedRowOf(named.trim(), provider, options.account) : { state: "unknown" };
}

/** A name no row of the kind lists, judged by its provider's account for the kind. */
function unlistedRowOf(key: string, provider: string, account: KindAccountLevel): NamedRow {
  const target = { key, provider };
  if (!account.accountReason(target)) {
    return { state: "routable" };
  }
  const bills = account.accountCanBill(target);
  const billingAccount = bills ? account.needsOkAccount?.(target) : undefined;
  return {
    state: bills ? "bills" : "outside",
    row: {
      row: { key, provider },
      placed: false,
      decidedBy: "account",
      kept: { drop: "account_not_routable" },
      ...(bills ? { accountBills: true as const } : {}),
      ...(billingAccount ? { billingAccount } : {}),
    },
  };
}

/**
 * The refusal for an AGENT that names, for one call or a pin, a row whose account can bill and is not allowed for the
 * kind (the coordinator's ruling under Frank's, 2026-11-16: an agent naming a model is not the operator's yes). It says
 * what the row waits for, and the way to the yes: `use_for` on the account, not `ask_pin`, which no card for a model
 * can give. A row the operator allowed (`held`, the default) says so; one never allowed says its account is not
 * allowed for the kind.
 */
export function needsOkRefusal(
  kind: ListedKind,
  key: string,
  account?: string,
  options: { held?: boolean; provider?: string } = {},
): string {
  const use = ROUTING_KIND_LABELS[kind].toLowerCase();
  const target = account
    ? `profileId="${account}"`
    : options.provider
      ? `provider="${options.provider}"`
      : "the account";
  const held = options.held ?? true;
  const why = held
    ? `they chose to use it automatically, but its account bills and was never allowed for ${use}`
    : `its account bills and is not allowed for ${use}`;
  const page = held
    ? `or have them press Allow on its row on ${LISTED_KIND_PAGES[kind]}`
    : `or have them move its row up on ${LISTED_KIND_PAGES[kind]}, which asks them once`;
  return (
    `${key} waits for the operator's OK for ${use}: ${why}, and an agent naming it is not their yes. Nothing was ` +
    `called. Ask them with providers(action=use_for, ${target}, kinds=["${kind}"]), which puts the account's terms on ` +
    `a card (ask_pin does not lift it), ${page}.`
  );
}

const NO_RANK = Number.MAX_SAFE_INTEGER;

/** The rows in their default order: tier, then the operator's provider order, then the order the caller gave. */
export function defaultOrder(rows: readonly KindRow[], providerOrder: readonly string[]): KindRow[] {
  const rank = (row: KindRow) => {
    const at = providerOrder.indexOf(row.provider);
    return at < 0 ? NO_RANK : at;
  };
  return rows
    .map((row, index) => ({ row, index }))
    .toSorted((a, b) => (a.row.tier ?? 0) - (b.row.tier ?? 0) || rank(a.row) - rank(b.row) || a.index - b.index)
    .map((entry) => entry.row);
}

function unique(rows: readonly KindRow[]): KindRow[] {
  const seen = new Set<string>();
  return rows.filter((row) => (seen.has(row.key) ? false : (seen.add(row.key), true)));
}

/**
 * The effective lists. Rows the operator ordered come first, in their order;
 * rows nobody ordered follow in the default order, so a new catalogue row joins
 * at the end of a customised order rather than disappearing. A key that is no
 * longer a row (a retired model) is ignored.
 *
 * Which list a row sits in is the canon rule's alone ({@link
 * resolveRowRoutability}: allowed, then the account, then blocked), with one
 * addition that is this resolver's: a row offered only on purpose
 * (`offeredOnly`) is in the lower list until the operator orders it or allows
 * it. Blocked rows and rows kept out by their account are in the lower list,
 * each saying why. An allowed row whose kept-out account can bill is one of
 * them (`needsOk`): it is never a candidate until the account is allowed for
 * the kind.
 */
export function resolveKindOrder(params: {
  kind: RoutingKind;
  rows: readonly KindRow[];
  stored: KindStoredLists;
  facts: KindFacts;
}): KindOrder {
  const { kind, stored, facts } = params;
  const rows = unique(params.rows);
  const byKey = new Map(rows.map((row) => [row.key, row] as const));
  const known = (keys: readonly string[]) =>
    [...new Set(keys)].flatMap((key) => (byKey.has(key) ? [byKey.get(key) as KindRow] : []));

  // A row turned off for the kind leaves both lists. The store keeps one switch for a model, so it is never also blocked
  // or allowed; a key in both (a hand-written answer) is read as off, the broader level.
  const offRows = known(stored.off ?? []);
  const offKeys = new Set(offRows.map((row) => row.key));
  const blockedRows = known(stored.notRoutable).filter((row) => !offKeys.has(row.key));
  const blockedKeys = new Set(blockedRows.map((row) => row.key));
  const allowedKeys = new Set(
    known(stored.allowed ?? [])
      .filter((row) => !offKeys.has(row.key))
      .map((row) => row.key),
  );
  const ordered = known(stored.routable).filter((row) => !blockedKeys.has(row.key) && !offKeys.has(row.key));
  const orderedKeys = new Set(ordered.map((row) => row.key));
  const rest = rows.filter((row) => !orderedKeys.has(row.key) && !blockedKeys.has(row.key) && !offKeys.has(row.key));
  // A provider's default its account does not serve gives way to the provider's first row the account does serve
  // (GitHub Copilot Free: Claude Sonnet 5.5 leads describing images, GPT-4.1 is what Free serves), so the kind's
  // default never lands on a model the account is refused; with none, the kind falls to its next provider.
  // One the provider refused gives way too, but stays behind its stand-in: nothing says it is refused for good.
  const standIns = new Set<string>();
  const standInOf = new Map<string, KindRow>();
  for (const row of rest) {
    const refused = facts.modelRefused?.(row) === true;
    if (row.offeredOnly || (!refused && !facts.modelUnserved?.(row))) {
      continue;
    }
    const standIn = rest.find(
      (other) =>
        other.provider === row.provider &&
        other.offeredOnly &&
        !allowedKeys.has(other.key) &&
        !standIns.has(other.key) &&
        !facts.modelUnserved?.(other) &&
        !facts.modelRefused?.(other) &&
        (!refused || facts.noDearer?.(other, row) === true),
    );
    if (standIn) {
      standIns.add(standIn.key);
      if (refused) {
        standInOf.set(row.key, standIn);
      }
    }
  }
  const poolProviders = facts.poolAccountOrder?.length ? deriveProviderOrderFromPool(facts.poolAccountOrder) : [];
  const effectiveProviderOrder =
    poolProviders.length > 0
      ? [...poolProviders, ...facts.providerOrder.filter((provider) => !poolProviders.includes(provider))]
      : facts.providerOrder;
  const ahead = new Set([...standInOf.values()].map((row) => row.key));
  const defaults = defaultOrder(
    rest.filter((row) => !row.offeredOnly || allowedKeys.has(row.key) || standIns.has(row.key)),
    effectiveProviderOrder,
  ).flatMap((row) => {
    const standIn = standInOf.get(row.key);
    return standIn ? [standIn, row] : ahead.has(row.key) ? [] : [row];
  });
  const offered = rest.filter((row) => row.offeredOnly && !allowedKeys.has(row.key) && !standIns.has(row.key));

  const upper = [...ordered, ...defaults];
  const lower = [...blockedRows, ...offered];
  const placedKeys = new Set([...orderedKeys, ...blockedKeys, ...allowedKeys, ...offKeys]);

  // Off is reported first (the broadest level), then the canon's levels: allowed, the account, blocked. Which list a
  // row sits in is the account's and the model's verdict alone, so a key kept out of the kind is in the lower list
  // whether or not its provider can serve now.
  // A row offered only on purpose is reported as not routable, as a blocked one is: it is in the lower list.
  const lowerKeys = new Set([...blockedKeys, ...offered.map((row) => row.key)]);
  const switchOf = (key: string): ModelSwitch | undefined =>
    allowedKeys.has(key) ? "always" : blockedKeys.has(key) ? "never" : undefined;
  const stateOf = (row: KindRow): { state: KindRowState; accountOut: boolean } => {
    const avail = facts.availability?.(row);
    const availUnavailable =
      avail &&
      !avail.enabled &&
      (avail.reason === "disabled_provider" ||
        avail.reason === "disabled_account" ||
        avail.reason === "disabled_upstream" ||
        avail.reason === "disabled_capability_for_pool" ||
        avail.reason === "not_in_pool" ||
        avail.reason === "model_not_served_by_account" ||
        avail.reason === "not_connected")
        ? avail.explanation
        : undefined;
    const accountReason = facts.accountReason?.(row);
    const verdict = resolveRowRoutability({
      kind,
      modelKey: row.key,
      accountReason,
      ...(accountReason && facts.accountCanBill ? { accountCanBill: facts.accountCanBill(row) } : {}),
      allowedModels: allowedKeys,
      blockedModels: lowerKeys,
    });
    const accountOut = !verdict.routable && verdict.drop === "account_not_routable";
    const needsOk = !verdict.routable && verdict.level === "account" && verdict.needsOk === true;
    const needsOkAccount = needsOk ? facts.needsOkAccount?.(row) : undefined;
    // Kept out by an account that can bill, allowed or not: the one-call gate refuses an agent naming it.
    const accountBills =
      needsOk ||
      (!verdict.routable &&
        verdict.level === "account" &&
        accountReason !== undefined &&
        facts.accountCanBill?.(row) === true);
    const billingAccount = accountBills ? (needsOkAccount ?? facts.needsOkAccount?.(row)) : undefined;
    if (needsOk) {
      facts.noteNeedsOk?.(row);
    }
    const blocked = facts.providerBlock?.(row) ?? facts.modelUnserved?.(row) ?? availUnavailable;
    const off = blocked ? ({ drop: "provider_unavailable", detail: blocked } as const) : undefined;
    const ignored = facts.ignored?.(row) ? ({ drop: "model_ignored" } as const) : undefined;
    const kept: KindDrop | undefined = off ?? ignored ?? (verdict.routable ? undefined : { drop: verdict.drop });
    const modelSwitch = switchOf(row.key);
    return {
      state: {
        row,
        placed: placedKeys.has(row.key),
        ...(modelSwitch ? { switch: modelSwitch } : {}),
        decidedBy:
          off || ignored
            ? "off"
            : verdict.decidedBy === "blocked" && !blockedKeys.has(row.key)
              ? "nothing"
              : verdict.decidedBy,
        ...(kept ? { kept } : {}),
        ...(needsOk ? { needsOk: true as const } : {}),
        ...(needsOkAccount ? { needsOkAccount } : {}),
        ...(accountBills ? { accountBills: true as const } : {}),
        ...(billingAccount ? { billingAccount } : {}),
      },
      accountOut,
    };
  };

  const upperStates = upper.map(stateOf);
  const lowerStates = lower.map((row) => stateOf(row).state);
  // A row whose account is kept out sits in the lower list saying so (section 02).
  const accountKept = upperStates.filter((entry) => entry.accountOut).map((entry) => entry.state);
  const routable = upperStates.filter((entry) => !entry.accountOut).map((entry) => entry.state);
  const notRoutable = [...lowerStates, ...accountKept];
  const off: KindRowState[] = offRows.map((row) => {
    const offFrom = stored.offFrom?.[row.key];
    return {
      row,
      placed: true,
      switch: "off",
      ...(offFrom ? { offFrom } : {}),
      decidedBy: "off",
      kept: { drop: "model_off" },
    };
  });

  const candidates = routable.filter((state) => !state.kept).map((state) => state.row);
  const passedOver = [...routable, ...notRoutable, ...off].flatMap((state) =>
    state.kept ? [{ row: state.row, ...state.kept }] : [],
  );
  return {
    routable,
    notRoutable,
    off,
    customised: ordered.length > 0 || blockedRows.length > 0 || allowedKeys.size > 0 || offRows.length > 0,
    candidates,
    passedOver,
    ...(ordered[0] ? { placedFirst: ordered[0] } : {}),
  };
}

/** The reason a row was passed over, in a sentence a page, a tool and Simulate print. */
export function describeKindDrop(drop: KindDrop): string {
  switch (drop.drop) {
    case "provider_unavailable":
      return `its provider cannot serve (${drop.detail})`;
    case "model_ignored":
      return "the model is ignored";
    case "model_off":
      return "the operator turned it off for this kind";
    case "account_not_routable":
      return "its account is not routable";
    case "model_not_routable":
      return "the operator blocked it for this kind";
  }
}
