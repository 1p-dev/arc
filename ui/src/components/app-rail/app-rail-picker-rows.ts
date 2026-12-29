import type { AppRailOffer } from "./app-rail-offers";

/** One row of `AppRailPicker`. */
export interface AppRailPickerRow {
  offer: AppRailOffer;
  /** How deep it stands under other projects. */
  depth?: number;
  /** In a search, only there to say where a match under it sits: the arrows pass over it. */
  context?: true;
  /** A line above it. */
  apart?: boolean;
}

/** The rows of a plain list: those with the typed text in their name. */
export function offersNamed(offers: readonly AppRailOffer[]): (wanted: string) => AppRailPickerRow[] {
  return (wanted) => offers.filter((offer) => offer.name.toLocaleLowerCase().includes(wanted)).map((offer) => ({ offer }));
}
