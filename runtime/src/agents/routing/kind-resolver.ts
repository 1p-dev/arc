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
import {
  type DecidingLevel,
  resolveRowRoutability,
  type NotRoutableDropReason,
} from "../../canon/model-routability.js";
import type { RoutingKind } from "../../canon/routing-kinds.js";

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
  /** The operator ordered, allowed or blocked the row, or it is sitting where the default put it. */
  placed: boolean;
  /** The level that decided the row, in the canon's order: off, allowed, account, blocked, or nothing above. */
  decidedBy: DecidingLevel;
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

/**
 * What the operator set for a kind (`readKindLists`): `routable` is the kind's
 * ORDER, the rows the operator ordered; `notRoutable` the models blocked
 * ("never"); `allowed` the models allowed ("always"), which are used
 * automatically even when their account is kept out. The order and the
 * switches are stored apart, so ordering a row sets no switch.
 */
export type KindStoredLists = {
  routable: readonly string[];
  notRoutable: readonly string[];
  allowed?: readonly string[];
};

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
 * each saying why.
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

  const blockedRows = known(stored.notRoutable);
  const blockedKeys = new Set(blockedRows.map((row) => row.key));
  const allowedKeys = new Set(known(stored.allowed ?? []).map((row) => row.key));
  const ordered = known(stored.routable).filter((row) => !blockedKeys.has(row.key));
  const orderedKeys = new Set(ordered.map((row) => row.key));
  const rest = rows.filter((row) => !orderedKeys.has(row.key) && !blockedKeys.has(row.key));
  const defaults = defaultOrder(
    rest.filter((row) => !row.offeredOnly || allowedKeys.has(row.key)),
    facts.providerOrder,
  );
  const offered = rest.filter((row) => row.offeredOnly && !allowedKeys.has(row.key));

  const upper = [...ordered, ...defaults];
  const lower = [...blockedRows, ...offered];
  const placedKeys = new Set([...orderedKeys, ...blockedKeys, ...allowedKeys]);

  // Off is reported first (the broadest level), then the canon's levels: allowed, the account, blocked. Which list a
  // row sits in is the account's and the model's verdict alone, so a key kept out of the kind is in the lower list
  // whether or not its provider can serve now.
  // A row offered only on purpose is reported as not routable, as a blocked one is: it is in the lower list.
  const lowerKeys = new Set([...blockedKeys, ...offered.map((row) => row.key)]);
  const stateOf = (row: KindRow): { state: KindRowState; accountOut: boolean } => {
    const verdict = resolveRowRoutability({
      kind,
      modelKey: row.key,
      accountReason: facts.accountReason?.(row),
      allowedModels: allowedKeys,
      blockedModels: lowerKeys,
    });
    const accountOut = !verdict.routable && verdict.drop === "account_not_routable";
    const blocked = facts.providerBlock?.(row);
    const off = blocked ? ({ drop: "provider_unavailable", detail: blocked } as const) : undefined;
    const ignored = facts.ignored?.(row) ? ({ drop: "model_ignored" } as const) : undefined;
    const kept: KindDrop | undefined = off ?? ignored ?? (verdict.routable ? undefined : { drop: verdict.drop });
    return {
      state: {
        row,
        placed: placedKeys.has(row.key),
        decidedBy:
          off || ignored
            ? "off"
            : verdict.decidedBy === "blocked" && !blockedKeys.has(row.key)
              ? "nothing"
              : verdict.decidedBy,
        ...(kept ? { kept } : {}),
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

  const candidates = routable.filter((state) => !state.kept).map((state) => state.row);
  const passedOver = [...routable, ...notRoutable].flatMap((state) =>
    state.kept ? [{ row: state.row, ...state.kept }] : [],
  );
  return {
    routable,
    notRoutable,
    customised: ordered.length > 0 || blockedRows.length > 0 || allowedKeys.size > 0,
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
    case "account_not_routable":
      return "its account is not routable";
    case "model_not_routable":
      return "the operator blocked it for this kind";
  }
}
