import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import CardStack from "./CardStack";
import { host } from "./test-host-b";

function cards() {
  return [
    <div key="r1" id="r1">
      First site
    </div>,
    <div key="r2" id="r2">
      Second site
    </div>,
    <div key="r3" id="r3">
      Third site
    </div>,
  ];
}

const action = { event: { name: "pick", context: { from: "search" } } };

describe("CardStack", () => {
  it("opens a dialog from the deck, closes on Escape and returns focus to the deck", async () => {
    render(
      <CardStack {...host("stack")} label="3 car sites" choose action={action}>
        {cards()}
      </CardStack>,
    );
    const deck = screen.getByRole("button", { name: "Open 3 car sites" });
    expect(deck).toHaveAttribute("aria-expanded", "false");
    deck.focus();
    fireEvent.click(deck);
    const dialog = await screen.findByRole("dialog", { name: "3 car sites" });
    expect(deck).toHaveAttribute("aria-expanded", "true");
    expect(document.documentElement.getAttribute("data-uicb-lock")).toBe("true");
    expect(dialog.querySelectorAll('[role="button"][aria-label^="Card "]')).toHaveLength(3);

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    expect(document.activeElement).toBe(deck);
    expect(document.documentElement.getAttribute("data-uicb-lock")).toBeNull();
  });

  it("Escape drops a focused card before it closes; blank space closes", async () => {
    render(
      <CardStack {...host("stack")} label="3 car sites" choose action={action}>
        {cards()}
      </CardStack>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open 3 car sites" }));
    const dialog = await screen.findByRole("dialog");
    const card = screen.getByRole("button", { name: "Card 2 of 3" });
    fireEvent.click(card);
    expect(card).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Choose" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(card).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("button", { name: "Choose" })).toBeNull();
    expect(screen.getByRole("dialog")).toBe(dialog);
    fireEvent.click(dialog.querySelector(".uicb-fan-stage") as HTMLElement);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
  });

  it("Choose emits the action with the chosen id, closes, and puts the chosen card on top of the deck", async () => {
    const h = host("stack");
    const { container } = render(
      <CardStack {...h} label="3 car sites" choose action={action}>
        {cards()}
      </CardStack>,
    );
    const deck = screen.getByRole("button", { name: "Open 3 car sites" });
    fireEvent.click(deck);
    await screen.findByRole("dialog");
    // Let the fan land before choosing, so the return journey runs.
    await new Promise((r) => setTimeout(r, 120));
    fireEvent.click(screen.getByRole("button", { name: "Card 2 of 3" }));
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    expect(h.onAction).toHaveBeenCalledWith({ name: "pick", context: { from: "search", value: "r2" } });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    const top = deck.lastElementChild as HTMLElement;
    expect(top.textContent).toContain("Second site");
    expect(top.textContent).toContain("Chosen");
    expect(container.textContent).toContain("Chosen: card 2 of 3");
  });

  it("offers no Choose when the stack is answered or read-only, but still opens for a look", async () => {
    render(
      <CardStack {...host("stack", { readOnly: true })} label="3 car sites" choose action={action} value="r1">
        {cards()}
      </CardStack>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open 3 car sites" }));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "Card 1 of 3" }));
    expect(screen.queryByRole("button", { name: "Choose" })).toBeNull();
  });

  it("traps Tab inside the overlay", async () => {
    render(
      <CardStack {...host("stack")} label="3 car sites" choose action={action}>
        {cards()}
      </CardStack>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open 3 car sites" }));
    const dialog = await screen.findByRole("dialog");
    const nodes = Array.from(dialog.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex="0"]'));
    nodes[nodes.length - 1].focus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(nodes[0]);
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(nodes[nodes.length - 1]);
  });
});
