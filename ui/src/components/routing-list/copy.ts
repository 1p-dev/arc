import type { PurposeListRow, PurposeLists } from "@/gateway/modelPurposesApi";
import { billingCanCost, billingPhraseFromWire } from "@/lib/billingPhrase";
import { ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";

/**
 * The words of the routing lists, in one place so every page says the same
 * thing (section 05, "The words"). "Routable" stays the name in the code and
 * the tools; the pages say "used automatically" and "only when you pick it".
 */
export const ROUTING_COPY = {
  automaticHeading: "Used automatically",
  automaticHint: "Tried in this order. The first that can serve answers.",
  automaticEmpty: "Nothing is used automatically here. Arc will not pick anything by itself.",
  pickedHeading: "Only when you pick it",
  pickedHint: "Never used by itself. Still works when you choose it.",
  pickedEmpty: "Nothing here. Drag a row down to stop using it automatically.",
  dropHere: "Drop here to stop using it automatically",
  dropHereAutomatic: "Drop here to use it automatically",
  useAutomatically: "Use automatically",
  stopAutomatically: "Only when I pick it",
  /** A kind page's row options (`KindRowOptions`): the move across the line as an action. */
  stopUsingAutomatically: "Stop using automatically",
  /** A model turned off for one kind (`KindRowOptions`, `TurnedOffRows`): off this page, and back on where it was. */
  turnedOffHeading: "Turned off",
  turnBackOn: "Turn back on",
} as const;

/** "Making images" as it reads after "for": the first letter lower, the rest as it is ("reading PDFs"). */
export function purposeInSentence(use: string): string {
  return use.charAt(0).toLowerCase() + use.slice(1);
}

/** The options tile that turns a model off for one kind: "Turn off for making images". */
export function turnOffFor(use: string): string {
  return `Turn off for ${purposeInSentence(use)}`;
}

/**
 * What a row's options say before the model Search chats by meaning is built on is turned off for Memory search:
 * searching by meaning pauses. `elsewhere`: another model can serve, so a rebuild on it is a way on too.
 */
export function meaningIndexTurnOffNote(elsewhere: boolean): string {
  const until = elsewhere ? "you turn it back on or rebuild on another model" : "you turn it back on";
  return `Search chats by meaning is built on this model. If you turn it off for memory search, searching by meaning pauses until ${until}. Until then, chat searches use words only.`;
}

export const MEANING_INDEX_STILL_USES = "Search chats by meaning still uses this model.";
export const MEANING_INDEX_STILL_USES_PROVIDER = "Search chats by meaning still uses a model of this provider.";

/** Whether a lower-list Memory search row is the billing model Search chats by meaning still uses. */
export function meaningIndexStillUsesRow(row: PurposeListRow): boolean {
  return (
    row.meaningIndex === true &&
    billingCanCost(billingPhraseFromWire(row.billing)) &&
    row.usable !== false &&
    !row.ignored &&
    row.switch !== "off" &&
    row.decidedBy !== "off" &&
    row.decidedBy !== "account" &&
    !row.needsOk
  );
}

/** The `notRoutable` row that Search chats by meaning still uses and bills, if any. */
export function activeBillingMeaningIndexRow(lists: PurposeLists | undefined): PurposeListRow | undefined {
  return Array.isArray(lists?.notRoutable) ? lists.notRoutable.find(meaningIndexStillUsesRow) : undefined;
}

/** Whether `provider` owns the `notRoutable` billing model that Search chats by meaning still uses. */
export function meaningIndexUsesProvider(lists: PurposeLists | undefined, provider: string | undefined): boolean {
  const row = activeBillingMeaningIndexRow(lists);
  const id = provider?.trim().toLowerCase();
  return Boolean(row && id && (row.provider.toLowerCase() === id || row.settingId?.toLowerCase() === id));
}

/** The announcement a screen reader hears after a move. */
export function moveAnnouncement(name: string, place: "routable" | "notRoutable", position: number, count: number): string {
  return place === "routable"
    ? `${name}: used automatically, position ${position} of ${count}`
    : `${name}: only when you pick it, position ${position} of ${count}`;
}

/**
 * The words on a row held for the operator's OK (the runtime's `needsOk`): what it is waiting for. `ownYes`: the row has
 * `allowAccounts`, so it waits for a yes of its own, though its account may be on for the kind.
 */
export function needsOkReason(kind: RoutingKind, ownYes = false): string {
  if (ownYes) {
    return `Needs your OK: you chose to use it automatically, but this model can add to your bill, so it needs an OK of its own for ${ROUTING_KIND_LABELS[kind].toLowerCase()}.`;
  }
  return `Needs your OK: you chose to use it automatically, but its account is not allowed for ${ROUTING_KIND_LABELS[kind].toLowerCase()} yet, and it bills.`;
}
