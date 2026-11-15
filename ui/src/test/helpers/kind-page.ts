// What the kind pages' tests read and press on the routing list: its two
// lists by their headings, a row by its key, and the three ways a row moves
// (the grip's keyboard move, which is the drag's own write, and the row's
// options that cross the line). Shared by the admin-* kind page tests.

import { fireEvent, screen, within } from "@testing-library/react";

/** The upper list, "Used automatically", inside `scope` (a page with several lists names its section). */
export function upperList(scope: HTMLElement = document.body): HTMLElement {
  return within(scope).getByRole("list", { name: "Used automatically" });
}

/** The lower list, "Only when you pick it". */
export function lowerList(scope: HTMLElement = document.body): HTMLElement {
  return within(scope).getByRole("list", { name: "Only when you pick it" });
}

/** The row keys a list draws, in order. */
export function keysIn(list: HTMLElement | null): Array<string | null> {
  return list ? [...list.querySelectorAll("[data-routing-row]")].map((node) => node.getAttribute("data-routing-row")) : [];
}

export function rowOf(key: string): HTMLElement {
  const row = document.querySelector(`[data-routing-row="${key}"]`);
  if (!row) throw new Error(`no row ${key}`);
  return row as HTMLElement;
}

export function hasRow(key: string): boolean {
  return document.querySelector(`[data-routing-row="${key}"]`) !== null;
}

/** Move a row one place earlier with its grip and the keyboard: the same write a drag makes. */
export function moveEarlier(key: string, name: string): void {
  fireEvent.keyDown(within(rowOf(key)).getByRole("button", { name: `Reorder ${name}, or press for options` }), { key: "ArrowUp", altKey: true });
}

/** Open a row's options (the Accounts rows' sliders button) and return its panel of tiles. */
export function openOptions(row: HTMLElement, name: string): HTMLElement {
  fireEvent.click(within(row).getByRole("button", { name: `Options: ${name}` }));
  return screen.getByRole("group", { name: `Options: ${name}` });
}

/** Open a row's options and press one: "Use automatically", "Stop using automatically", "Turn off for <use>". */
export function chooseOption(row: HTMLElement, name: string, option: string): void {
  fireEvent.click(within(openOptions(row, name)).getByRole("button", { name: option }));
}

/** Cross the line downwards: the options' "Stop using automatically". */
export function moveDown(key: string, name: string): void {
  chooseOption(rowOf(key), name, "Stop using automatically");
}

/** Cross the line upwards: the options' "Use automatically". */
export function moveUp(key: string, name: string): void {
  chooseOption(rowOf(key), name, "Use automatically");
}

/** The options' "Turn off for <use>": the kind's own words for its use, as the page passes them ("decisions"). */
export function turnOff(key: string, name: string, use: string): void {
  chooseOption(rowOf(key), name, `Turn off for ${use}`);
}

/** The collapsed "Turned off (N)" at the foot of a kind's page, or null when nothing is turned off. */
export function turnedOffTrigger(): HTMLElement | null {
  return screen.queryByRole("button", { name: /^Turned off \(\d+\)$/ });
}

/** Open "Turned off" and return its list. */
export function openTurnedOff(use: string): HTMLElement {
  const trigger = turnedOffTrigger();
  if (!trigger) throw new Error("no Turned off section");
  fireEvent.click(trigger);
  return screen.getByRole("list", { name: `Turned off for ${use}` });
}

/** "Right now" at the top of a page. */
export function rightNow(scope: HTMLElement = document.body): HTMLElement {
  return within(scope).getByRole("group", { name: "Right now" });
}

