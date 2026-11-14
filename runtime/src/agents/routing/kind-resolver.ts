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
 */

import type { NotRoutableReason } from "../../canon/account-routability.js";
import { resolveRowRoutability, type NotRoutableDropReason } from "../../canon/model-routability.js";

/** The kinds that have two lists so far. A kind joins with its phase. */
export const LISTED_KINDS = [
  "judgement",
  "web-search",
  "image-generation",
  "image-description",
  "video-description",
  "transcription",
  // Spoken replies, narration and `audio_say` (phase 6): a row is a speech provider, by its id. Named for the use, not
  // `speech`, which is the voice model each provider speaks with (`models` tool, `agents.defaults.voiceModels.speech`).
  "spoken-replies",
  // The bound kinds (phase 7). Embeddings: the order chooses the model a NEW index is built on, and never moves an
  // index that exists (memory/embedding-binding.ts). Live voice: the order chooses the provider of a call for an agent
  // with no voice of its own, fixed when the call starts.
  "embedding",
  "live-voice",
] as const;
export type ListedKind = (typeof LISTED_KINDS)[number];

export function isListedKind(value: unknown): value is ListedKind {
  return typeof value === "string" && (LISTED_KINDS as readonly string[]).includes(value);
}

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
  /** Why the row's provider cannot serve now, as a value the caller words (the provider access seam's reason), or undefined when it can. */
  providerBlock?: (row: KindRow) => string | undefined;
  /** The model is ignored: off for every kind. */
  ignored?: (row: KindRow) => boolean;
  /** The account level's verdict for the row's provider, when the kind reads an account's place. */
  accountReason?: (row: KindRow) => NotRoutableReason | undefined;
};

/** Why a row is not a candidate. `off` rows serve nothing; the others still serve when chosen on purpose. */
export type KindDrop =
  | { drop: "provider_unavailable"; detail: string }
  | { drop: "model_ignored" }
  | { drop: NotRoutableDropReason };

export type KindRowState = {
  row: KindRow;
  /** Which level kept the row from being picked, absent when it is a candidate. */
  kept?: KindDrop;
  /** Placed by the operator or sitting there by default, for a page that says which. */
  placed: boolean;
};

export type KindOrder = {
  /** The upper list as the page draws it, in the order a call picks in, including rows that cannot serve now. */
  routable: KindRowState[];
  /** The lower list: not picked by itself, and the rows whose account is not routable. */
  notRoutable: KindRowState[];
  /** The operator placed at least one row. False is the kind's default order. */
  customised: boolean;
  /** The rows a call tries, first to last: routable, able to serve, not ignored. */
  candidates: KindRow[];
  /** Every row that is not a candidate, with the level that kept it out, in list order. */
  passedOver: Array<{ row: KindRow } & KindDrop>;
  /** The first row the operator placed in the routable list, which is what an older one-pick setting was. */
  placedFirst?: KindRow;
};

export type KindStoredLists = { routable: readonly string[]; notRoutable: readonly string[] };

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
 * The effective lists. Rows the operator placed come first, in their order;
 * rows nobody placed follow in the default order, so a new catalogue row joins
 * at the end of a customised list rather than disappearing. A placed key that
 * is no longer a row (a retired model) is ignored. Rows offered only on purpose
 * are in the lower list until the operator moves one up.
 */
export function resolveKindOrder(params: {
  rows: readonly KindRow[];
  stored: KindStoredLists;
  facts: KindFacts;
}): KindOrder {
  const { stored, facts } = params;
  const rows = unique(params.rows);
  const byKey = new Map(rows.map((row) => [row.key, row] as const));
  const known = (keys: readonly string[]) =>
    [...new Set(keys)].flatMap((key) => (byKey.has(key) ? [byKey.get(key) as KindRow] : []));

  const placedUp = known(stored.routable);
  const upKeys = new Set(placedUp.map((row) => row.key));
  const placedDown = known(stored.notRoutable).filter((row) => !upKeys.has(row.key));
  const placedKeys = new Set([...upKeys, ...placedDown.map((row) => row.key)]);
  const unplaced = rows.filter((row) => !placedKeys.has(row.key));
  const defaults = defaultOrder(
    unplaced.filter((row) => !row.offeredOnly),
    facts.providerOrder,
  );
  const offered = unplaced.filter((row) => row.offeredOnly);

  const upper = [...placedUp, ...defaults];
  const lower = [...placedDown, ...offered];
  const lowerKeys = new Set(lower.map((row) => row.key));

  // Off is reported first (the broadest level), then the account, then the model: the canon's rule. Which list a row
  // sits in is the account's and the model's verdict alone, so a key kept out of the kind is in the lower list
  // whether or not its provider can serve now.
  const stateOf = (row: KindRow, placed: boolean): { state: KindRowState; accountOut: boolean } => {
    const verdict = resolveRowRoutability({
      modelKey: row.key,
      accountReason: facts.accountReason?.(row),
      notRoutableModels: lowerKeys,
    });
    const accountOut = !verdict.routable && verdict.drop === "account_not_routable";
    const blocked = facts.providerBlock?.(row);
    const kept: KindDrop | undefined = blocked
      ? { drop: "provider_unavailable", detail: blocked }
      : facts.ignored?.(row)
        ? { drop: "model_ignored" }
        : verdict.routable
          ? undefined
          : { drop: verdict.drop };
    return { state: { row, placed, ...(kept ? { kept } : {}) }, accountOut };
  };

  const upperStates = upper.map((row) => stateOf(row, placedKeys.has(row.key)));
  const lowerStates = lower.map((row) => stateOf(row, placedKeys.has(row.key)).state);
  // A row whose account is not routable sits in the lower list saying so (section 02).
  const accountKept = upperStates.filter((entry) => entry.accountOut).map((entry) => entry.state);
  const routable = upperStates.filter((entry) => !entry.accountOut).map((entry) => entry.state);
  const notRoutable = [...lowerStates, ...accountKept];

  const candidates = routable.filter((state) => !state.kept).map((state) => state.row);
  const passedOver = [...routable, ...notRoutable].flatMap((state) =>
    state.kept ? [{ row: state.row, ...state.kept }] : [],
  );
  return {
    routable,
    notRoutable,
    customised: placedUp.length > 0 || placedDown.length > 0,
    candidates,
    passedOver,
    ...(placedUp[0] ? { placedFirst: placedUp[0] } : {}),
  };
}

/** The reason a row was passed over, in a sentence a page, a tool and Simulate print. */
export function describeKindDrop(drop: KindDrop): string {
  switch (drop.drop) {
    case "provider_unavailable":
      return `its provider cannot serve (${drop.detail})`;
    case "model_ignored":
      return "the model is ignored";
    case "account_not_routable":
      return "its account is not routable";
    case "model_not_routable":
      return "it is in the not routable list";
  }
}
