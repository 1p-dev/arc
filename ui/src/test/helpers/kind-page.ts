// What the kind pages' tests read and press on the routing list: its two
// lists by their headings, a row by its key, and the three ways a row moves
// (the grip's keyboard move, which is the drag's own write, and the buttons
// that cross the line). Shared by the admin-* kind page tests.

import { fireEvent, within } from "@testing-library/react";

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

/** Cross the line downwards: "Only when I pick it". */
export function moveDown(key: string, name: string): void {
  fireEvent.click(within(rowOf(key)).getByRole("button", { name: `Only when I pick it: ${name}` }));
}

/** Cross the line upwards: "Use automatically". */
export function moveUp(key: string, name: string): void {
  fireEvent.click(within(rowOf(key)).getByRole("button", { name: `Use automatically: ${name}` }));
}

/** "Right now" at the top of a page. */
export function rightNow(scope: HTMLElement = document.body): HTMLElement {
  return within(scope).getByRole("group", { name: "Right now" });
}

