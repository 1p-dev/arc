import { ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";

/**
 * The words of the routing lists, in one place so every page says the same
 * thing (section 05, "The words"). "Routable" stays the name in the code and
 * the tools; the pages say "used automatically" and "only when you pick it".
 */
export const ROUTING_COPY = {
  automaticHeading: "Used automatically",
  automaticHint: "Tried in this order. The first that can serve answers.",
  automaticEmpty: "Nothing is used automatically here. Player One will not pick anything by itself.",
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

/** The announcement a screen reader hears after a move. */
export function moveAnnouncement(name: string, place: "routable" | "notRoutable", position: number, count: number): string {
  return place === "routable"
    ? `${name}: used automatically, position ${position} of ${count}`
    : `${name}: only when you pick it, position ${position} of ${count}`;
}

/** The words on a row held for the operator's OK (the runtime's `needsOk`): what it is waiting for. */
export function needsOkReason(kind: RoutingKind): string {
  return `Needs your OK: you chose to use it automatically, but its account is not allowed for ${ROUTING_KIND_LABELS[kind].toLowerCase()} yet, and it bills.`;
}
