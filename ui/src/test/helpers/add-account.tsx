// The Add an account dialog as the tests open it: on its chooser (or another
// step), with its cards found by their ids. Shared by the provider tests.

import { fireEvent, render, screen } from "@testing-library/react";
import { expect } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { AddAccountDialog, type AddAccountDialogProps, type AddAccountOpening } from "@/components/add-account/AddAccountDialog";

export function renderAddAccount(
  opensOn: AddAccountOpening = { step: "choose" },
  props: Partial<Omit<AddAccountDialogProps, "opensOn">> = {},
) {
  return render(
    <MemoryRouter>
      <AddAccountDialog open opensOn={opensOn} onClose={() => {}} {...props} />
    </MemoryRouter>,
  );
}

/** Every card the chooser draws, by id, in its order on screen. */
export function cardIds(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-provider-card]")].map((el) => el.dataset.providerCard ?? "");
}

export function cardOf(id: string): HTMLElement {
  const card = document.querySelector<HTMLElement>(`[data-provider-card="${id}"]`);
  if (!card) throw new Error(`no card ${id}: ${cardIds().join(", ")}`);
  return card;
}

export function hasCard(id: string): boolean {
  return document.querySelector(`[data-provider-card="${id}"]`) !== null;
}

/**
 * A kind's page's add button opens the one dialog on its group: the dialog is
 * open on its chooser, and the group's tab is the chosen one.
 */
export async function expectOpensOnGroup(button: HTMLElement, group: string): Promise<void> {
  fireEvent.click(button);
  const dialog = await screen.findByRole("dialog", { name: "Add an account" });
  expect(dialog.querySelector("[data-add-account-step='choose']")).not.toBeNull();
  const tab = dialog.querySelector(`[data-provider-group="${group}"]`);
  expect(tab, `no ${group} tab`).not.toBeNull();
  expect(tab).toHaveAttribute("aria-selected", "true");
}
