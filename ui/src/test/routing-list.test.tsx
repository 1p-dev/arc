/** @vitest-environment jsdom */

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { RoutingList } from "@/components/routing-list/RoutingList";
import type { RoutingMove, RoutingRow } from "@/components/routing-list/types";

// JSDOM has no PointerEvent and no layout. Each row is 40px tall in reading order (the upper place's rows, then the
// lower place's), so y = 40 * slot + 5 is on a row. A zone is the box of its rows; an empty one sits at 40 * the
// number of rows before it.
class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  constructor(type: string, props: PointerEventInit = {}) {
    super(type, props);
    this.pointerId = props.pointerId ?? 1;
    this.pointerType = props.pointerType ?? "touch";
  }
}

function rect(top: number, bottom: number): DOMRect {
  return { top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON() {} } as DOMRect;
}

beforeEach(() => {
  window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => true);
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const slot = this.getAttribute("data-reorder-item");
    if (slot !== null) return rect(Number(slot) * 40, Number(slot) * 40 + 40);
    const zone = this.getAttribute("data-reorder-zone");
    if (zone === null) return rect(0, 0);
    const slots = [...this.querySelectorAll("[data-reorder-item]")].map((el) => Number(el.getAttribute("data-reorder-item")));
    if (slots.length > 0) return rect(Math.min(...slots) * 40, Math.max(...slots) * 40 + 40);
    // An empty zone: the lower one sits under every row the upper one has.
    const before = zone === "notRoutable" ? document.querySelectorAll('[data-place="routable"]').length : 0;
    return rect(before * 40, before * 40 + 112);
  };
});

const row = (id: string, place: RoutingRow["place"], extra: Partial<RoutingRow> = {}): RoutingRow => ({ id, name: id, place, ...extra });
const ids = (rows: readonly RoutingRow[], place: RoutingRow["place"]) => rows.filter((r) => r.place === place).map((r) => r.id);

/** The page: it holds the rows and writes what the list hands back, and records every set it was handed. */
function Page({
  start,
  moves,
  sets,
  ...rest
}: {
  start: RoutingRow[];
  moves?: RoutingMove[];
  sets?: RoutingRow[][];
} & Partial<React.ComponentProps<typeof RoutingList>>) {
  const [rows, setRows] = useState(start);
  return (
    <RoutingList
      rows={rows}
      onChange={(next, move) => {
        sets?.push(next);
        moves?.push(move);
        setRows(next);
      }}
      {...rest}
    />
  );
}

const listOf = (name: string) => screen.getByRole("list", { name });
const names = (list: HTMLElement) => within(list).getAllByRole("listitem").map((el) => el.getAttribute("data-routing-row"));

function drag(label: string, fromSlot: number, toY: number, release = true) {
  const handle = screen.getByLabelText(label);
  fireEvent.pointerDown(handle, { pointerId: 1, clientY: fromSlot * 40 + 5, pointerType: "touch" });
  fireEvent.pointerMove(handle, { pointerId: 1, clientY: toY, pointerType: "touch" });
  if (release) fireEvent.pointerUp(handle, { pointerId: 1, clientY: toY, pointerType: "touch" });
}

/** A click or a tap: the press and the release at the same place, with no travel. */
function tap(label: string, slot: number) {
  const handle = screen.getByLabelText(label);
  fireEvent.pointerDown(handle, { pointerId: 1, clientY: slot * 40 + 5, pointerType: "touch" });
  fireEvent.pointerUp(handle, { pointerId: 1, clientY: slot * 40 + 5, pointerType: "touch" });
}

const three = () => [row("a", "routable"), row("b", "routable"), row("c", "routable"), row("x", "notRoutable")];

describe("one set of rows: an item is never in both lists", () => {
  it("a row given twice is drawn once", () => {
    render(<Page start={[row("a", "routable"), row("b", "routable"), row("a", "routable")]} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("a row given to both places is drawn once, in the one that cannot bill by itself", () => {
    render(<Page start={[row("a", "routable"), row("b", "routable"), row("b", "notRoutable")]} />);
    expect(names(listOf("Used automatically"))).toEqual(["a"]);
    expect(names(listOf("Only when you pick it"))).toEqual(["b"]);
  });

  it("every move, by every route, hands back a set where no row is in two places", () => {
    const sets: RoutingRow[][] = [];
    render(<Page start={three()} sets={sets} />);
    fireEvent.click(screen.getByRole("button", { name: "Only when I pick it: a" }));
    fireEvent.click(screen.getByRole("button", { name: "Use automatically: x" }));
    drag("Reorder c, or press for options", 1, 40 * 5);
    fireEvent.keyDown(screen.getByLabelText("Reorder b, or press for options"), { key: "ArrowDown", altKey: true });
    expect(sets.length).toBeGreaterThanOrEqual(4);
    for (const set of sets) {
      expect(new Set(set.map((r) => r.id)).size).toBe(set.length);
      expect(set).toHaveLength(4);
    }
  });

  it("the button across the line moves the row: out of one list, into the other", () => {
    const moves: RoutingMove[] = [];
    render(<Page start={three()} moves={moves} />);
    fireEvent.click(screen.getByRole("button", { name: "Only when I pick it: b" }));
    expect(names(listOf("Used automatically"))).toEqual(["a", "c"]);
    expect(names(listOf("Only when you pick it"))).toEqual(["b", "x"]);
    expect(moves[0]).toMatchObject({ kind: "across", id: "b", via: "button", to: { place: "notRoutable", index: 0 } });
    fireEvent.click(screen.getByRole("button", { name: "Use automatically: b" }));
    expect(names(listOf("Used automatically"))).toEqual(["a", "c", "b"]);
    expect(names(listOf("Only when you pick it"))).toEqual(["x"]);
  });

  it("a page's row options take the button's place, and move the row across the line as it did (the kind pages)", () => {
    const moves: RoutingMove[] = [];
    render(
      <Page
        start={three()}
        moves={moves}
        renderOptions={(r, _context, { across }) => (
          <button type="button" onClick={across}>
            {`Options: ${r.name}`}
          </button>
        )}
      />,
    );
    // No button across the line on any row: the options hold the move.
    expect(screen.queryByRole("button", { name: /^Only when I pick it: / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Use automatically: / })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Options: b" }));
    expect(names(listOf("Only when you pick it"))).toEqual(["b", "x"]);
    expect(moves[0]).toMatchObject({ kind: "across", id: "b", via: "menu", to: { place: "notRoutable", index: 0 } });
    fireEvent.click(screen.getByRole("button", { name: "Options: x" }));
    expect(names(listOf("Used automatically"))).toEqual(["a", "c", "x"]);
  });
});

describe("the place to drop", () => {
  it("a drop anywhere on the lower list lands there, however far down", () => {
    const moves: RoutingMove[] = [];
    render(<Page start={[...three(), row("y", "notRoutable")]} moves={moves} />);
    drag("Reorder a, or press for options", 0, 40 * 5 + 30);
    expect(names(listOf("Only when you pick it"))).toEqual(["x", "y", "a"]);
    expect(moves[0]).toMatchObject({ kind: "across", via: "drag" });
  });

  it("a drop on the middle of the lower list lands between its rows", () => {
    render(<Page start={[...three(), row("y", "notRoutable")]} />);
    drag("Reorder a, or press for options", 0, 40 * 4 + 10);
    expect(names(listOf("Only when you pick it"))).toEqual(["x", "a", "y"]);
  });

  it("an empty lower list is a place to drop, with a clear empty state", () => {
    render(<Page start={[row("a", "routable"), row("b", "routable")]} />);
    expect(screen.getByText("Nothing here. Drag a row down to stop using it automatically.")).toBeInTheDocument();
    drag("Reorder a, or press for options", 0, 40 * 2 + 50);
    expect(names(listOf("Only when you pick it"))).toEqual(["a"]);
    expect(names(listOf("Used automatically"))).toEqual(["b"]);
  });

  it("the lower list says where it will land while a row is over it, and a line shows the spot", () => {
    render(<Page start={[row("a", "routable"), row("b", "routable")]} />);
    drag("Reorder a, or press for options", 0, 40 * 2 + 50, false);
    expect(screen.getByText("Drop here to stop using it automatically")).toBeInTheDocument();
    const dragged = screen.getByLabelText("Reorder a, or press for options");
    fireEvent.pointerUp(dragged, { pointerId: 1, clientY: 40 * 2 + 50 });
    expect(screen.queryByText("Drop here to stop using it automatically")).not.toBeInTheDocument();
  });

  it("a drag inside the upper list reorders it", () => {
    const moves: RoutingMove[] = [];
    render(<Page start={three()} moves={moves} />);
    drag("Reorder a, or press for options", 0, 40 * 3 - 1);
    expect(names(listOf("Used automatically"))).toEqual(["b", "c", "a"]);
    expect(moves[0]).toMatchObject({ kind: "reorder", id: "a", to: { place: "routable", index: 2 } });
  });

  it("a tap on the grip moves nothing", () => {
    const moves: RoutingMove[] = [];
    render(<Page start={three()} moves={moves} />);
    drag("Reorder a, or press for options", 0, 5);
    expect(moves).toEqual([]);
  });
});

describe("the keyboard", () => {
  it("Alt with Down moves a row later, and from the last of the upper list across the line, and says so", () => {
    const moves: RoutingMove[] = [];
    render(<Page start={three()} moves={moves} />);
    fireEvent.keyDown(screen.getByLabelText("Reorder b, or press for options"), { key: "ArrowDown", altKey: true });
    expect(names(listOf("Used automatically"))).toEqual(["a", "c", "b"]);
    fireEvent.keyDown(screen.getByLabelText("Reorder b, or press for options"), { key: "ArrowDown", altKey: true });
    expect(names(listOf("Only when you pick it"))).toEqual(["b", "x"]);
    expect(screen.getByRole("status")).toHaveTextContent("b: only when you pick it, position 1 of 2");
    expect(moves.map((m) => m.via)).toEqual(["keyboard", "keyboard"]);
  });

  it("Alt with Up from the top of the lower list goes back across, to the end of the upper one", () => {
    render(<Page start={three()} />);
    fireEvent.keyDown(screen.getByLabelText("Reorder x, or press for options"), { key: "ArrowUp", altKey: true });
    expect(names(listOf("Used automatically"))).toEqual(["a", "b", "c", "x"]);
    expect(screen.getByRole("status")).toHaveTextContent("x: used automatically, position 4 of 4");
  });

  it("the arrow keys alone do nothing: they scroll the page", () => {
    const moves: RoutingMove[] = [];
    render(<Page start={three()} moves={moves} />);
    fireEvent.keyDown(screen.getByLabelText("Reorder b, or press for options"), { key: "ArrowDown" });
    expect(moves).toEqual([]);
  });

  it("a click on the grip that is not a drag opens the menu: earlier, later, or across the line, in words", async () => {
    const moves: RoutingMove[] = [];
    render(<Page start={three()} moves={moves} />);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    tap("Reorder b, or press for options", 1);
    const later = await screen.findByRole("menuitem", { name: "Move later in the order" });
    expect(screen.getByRole("menu", { name: "Reorder b, or press for options" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Move earlier in the order" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Only when I pick it" })).toBeInTheDocument();
    expect(moves).toEqual([]);
    fireEvent.click(later);
    expect(names(listOf("Used automatically"))).toEqual(["a", "c", "b"]);
    expect(moves[0]).toMatchObject({ via: "menu" });
  });

  it("the menu's move across the line works without a drag", async () => {
    const moves: RoutingMove[] = [];
    render(<Page start={three()} moves={moves} />);
    tap("Reorder b, or press for options", 1);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Only when I pick it" }));
    expect(names(listOf("Only when you pick it"))).toEqual(["b", "x"]);
    expect(moves[0]).toMatchObject({ kind: "across", id: "b", via: "menu" });
  });

  it("a drag from the grip reorders and does not open the menu", () => {
    const moves: RoutingMove[] = [];
    render(<Page start={three()} moves={moves} />);
    drag("Reorder a, or press for options", 0, 40 * 3 - 1);
    expect(names(listOf("Used automatically"))).toEqual(["b", "c", "a"]);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("a drag that stays under the movement threshold is a click: it opens the menu and moves nothing", async () => {
    const moves: RoutingMove[] = [];
    render(<Page start={three()} moves={moves} />);
    drag("Reorder a, or press for options", 0, 5 + 3);
    await screen.findByRole("menu");
    expect(moves).toEqual([]);
  });

  it("Enter or Space on the focused grip opens the menu, and Alt with an arrow still moves, not opens", async () => {
    const moves: RoutingMove[] = [];
    render(<Page start={three()} moves={moves} />);
    const grip = screen.getByLabelText("Reorder b, or press for options");
    expect(grip).toHaveAttribute("aria-haspopup", "menu");
    expect(grip).toHaveAttribute("aria-expanded", "false");
    fireEvent.keyDown(grip, { key: "ArrowDown", altKey: true });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(names(listOf("Used automatically"))).toEqual(["a", "c", "b"]);
    fireEvent.keyDown(screen.getByLabelText("Reorder b, or press for options"), { key: "Enter" });
    await screen.findByRole("menu");
    expect(screen.getByLabelText("Reorder b, or press for options")).toHaveAttribute("aria-expanded", "true");
  });

  it("a disabled list opens no menu on a tap or a key", () => {
    render(<Page start={three()} disabled />);
    tap("Reorder b, or press for options", 1);
    fireEvent.keyDown(screen.getByLabelText("Reorder b, or press for options"), { key: "Enter" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("the first row cannot move earlier and the last cannot move later, in the menu", async () => {
    render(<Page start={three()} />);
    tap("Reorder a, or press for options", 0);
    expect(await screen.findByRole("menuitem", { name: "Move earlier in the order" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("menuitem", { name: "Move later in the order" })).not.toHaveAttribute("aria-disabled");
  });
});

describe("no row menu button", () => {
  it("no row has a button named for more options: the grip is the one control", () => {
    render(<Page start={three()} />);
    expect(screen.queryByRole("button", { name: /^More for/ })).not.toBeInTheDocument();
    for (const item of screen.getAllByRole("listitem")) {
      // The grip, the button across the line: nothing else on a bare row.
      expect(within(item).getAllByRole("button")).toHaveLength(2);
    }
  });
});

describe("no arrows", () => {
  it("no button, link or menu item is named for an arrow", async () => {
    render(<Page start={three()} />);
    tap("Reorder b, or press for options", 1);
    await screen.findByRole("menuitem", { name: /earlier/ });
    const everything = [...screen.queryAllByRole("button"), ...screen.queryAllByRole("menuitem")];
    for (const el of everything) {
      const name = el.getAttribute("aria-label") ?? el.textContent ?? "";
      expect(name, "a control named for an arrow or for up and down").not.toMatch(/arrow|move up|move down/i);
    }
  });
});

describe("empty states, rows and the words", () => {
  it("says what an empty upper list means, and the section 05 words head both lists", () => {
    render(<Page start={[row("x", "notRoutable")]} />);
    expect(screen.getByRole("heading", { name: /Used automatically/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Only when you pick it/ })).toBeInTheDocument();
    expect(screen.getByText("Tried in this order. The first that can serve answers.")).toBeInTheDocument();
    expect(screen.getByText(/Nothing is used automatically here/)).toBeInTheDocument();
  });

  it("an empty list inside a card has two lines and no box, and still says when a row is over it", () => {
    render(<Page start={[row("a", "routable")]} flush />);
    const empty = () => document.querySelector('[data-empty-list="notRoutable"]');
    expect(empty()).toHaveClass("border-y");
    expect(empty()).not.toHaveClass("border-dashed");
    expect(empty()).not.toHaveClass("rounded-2xl");
    drag("Reorder a, or press for options", 0, 60, false);
    expect(empty()).toHaveClass("border-primary/60");
  });

  it("between lines on a window (`flat`), it has no card but keeps its counts and its room to drop", () => {
    render(<Page start={[row("a", "routable")]} flat />);
    expect(listOf("Used automatically")).toHaveClass("border-y");
    expect(listOf("Used automatically")).not.toHaveClass("shadow-surface");
    expect(document.querySelectorAll("[data-list-count]")).toHaveLength(2);
    const empty = document.querySelector('[data-empty-list="notRoutable"]');
    expect(empty).toHaveClass("border-y", "min-h-28");
    expect(empty).not.toHaveClass("border-dashed");
  });

  it("with no line there is one list, no lower list and no button across", () => {
    render(<Page start={[row("a", "routable"), row("b", "notRoutable")]} line={false} label="Default order" />);
    expect(screen.queryByText("Only when you pick it")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Only when I pick it|Use automatically/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });

  describe("a lone account (plainWhenAlone)", () => {
    const chrome = () => ({
      heading: screen.queryByRole("heading"),
      count: document.querySelector("[data-list-count]"),
      hint: screen.queryByText("Tried in this order when more than one can serve."),
      grip: document.querySelector("[data-routing-grip]"),
      rank: within(screen.getAllByRole("listitem")[0]).queryByText("1"),
    });
    const props = { line: false, label: "Accounts", automaticHeading: "Accounts", automaticHint: "Tried in this order when more than one can serve.", plainWhenAlone: true };

    it("one account with no other list has no heading, count, subtitle, handle or number", () => {
      render(<Page start={[row("a", "routable")]} {...props} />);
      expect(chrome()).toEqual({ heading: null, count: null, hint: null, grip: null, rank: null });
      expect(screen.getAllByRole("listitem")).toHaveLength(1);
      expect(screen.getByRole("list", { name: "Accounts" })).toBeInTheDocument();
    });

    it("two accounts bring the heading, count, subtitle, handles and numbers back", () => {
      render(<Page start={[row("a", "routable"), row("b", "routable")]} {...props} />);
      const c = chrome();
      expect(c.heading).toHaveTextContent("Accounts");
      expect(c.count).toHaveTextContent("2");
      expect(c.hint).toBeInTheDocument();
      expect(document.querySelectorAll("[data-routing-grip]")).toHaveLength(2);
      expect(c.rank).toBeInTheDocument();
    });

    it("one account plus a parked one keeps the chrome, since another list has an item", () => {
      render(<Page start={[row("a", "routable"), row("b", "notRoutable")]} {...props} line />);
      expect(screen.getByRole("heading", { name: /Accounts/ })).toBeInTheDocument();
      expect(screen.getByText("Tried in this order when more than one can serve.")).toBeInTheDocument();
      expect(document.querySelectorAll("[data-routing-grip]")).toHaveLength(2);
    });

    it("is opt-in: a lone row in a list that does not ask keeps its heading and handle", () => {
      render(<Page start={[row("a", "routable")]} line={false} label="Default order" automaticHeading="Order" />);
      expect(screen.getByRole("heading", { name: /Order/ })).toBeInTheDocument();
      expect(document.querySelectorAll("[data-routing-grip]")).toHaveLength(1);
    });
  });

  it("cuts a long account short, except where the page lets it wrap", () => {
    render(
      <Page
        start={[
          row("a", "routable", { account: "A long account name", accountKind: "subscription" }),
          row("b", "routable", { account: "Another long account name", accountKind: "subscription", accountWraps: true }),
        ]}
      />,
    );
    expect(screen.getByText("A long account name")).toHaveClass("truncate");
    const wrapping = screen.getByText("Another long account name");
    expect(wrapping.closest(".truncate")).toBeNull();
    expect(within(wrapping).getByText("Subscription")).toBeInTheDocument();
  });

  it("a row says how it bills, a greyed row says why and keeps its grip, and a page's control sits in the row", () => {
    render(
      <Page
        start={[
          row("a", "routable", { billing: "in_your_plan", account: "Claude", accountKind: "subscription" }),
          row("b", "routable", { billing: "pay_per_use", fix: { reason: "Signed out", action: <a href="/admin/accounts">Sign in</a> } }),
        ]}
        renderControls={(r) => <span data-testid={`control-${r.id}`}>control</span>}
        renderFooter={(r) => <span data-testid={`footer-${r.id}`}>footer</span>}
      />,
    );
    const a = screen.getAllByRole("listitem")[0];
    expect(within(a).getByText("In your plan")).toHaveAttribute("data-billing", "in_your_plan");
    expect(within(a).getByText("Subscription")).toBeInTheDocument();
    const b = screen.getAllByRole("listitem")[1];
    expect(within(b).getByText("Pay per use")).toHaveAttribute("data-billing", "pay_per_use");
    expect(within(b).getByText("Signed out")).toBeInTheDocument();
    expect(within(b).getByRole("link", { name: "Sign in" })).toBeInTheDocument();
    expect(within(b).getByLabelText("Reorder b, or press for options")).toBeInTheDocument();
    expect(screen.getByTestId("control-a")).toBeInTheDocument();
    expect(screen.getByTestId("footer-b")).toBeInTheDocument();
  });

  it("a locked row has no grip and no way across", () => {
    render(<Page start={[row("a", "routable", { locked: true }), row("b", "routable")]} />);
    expect(screen.queryByLabelText("Reorder a, or press for options")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Only when I pick it: a" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Reorder b, or press for options")).toBeInTheDocument();
  });

  it("holds the space while loading and draws no rows", () => {
    const { container } = render(<Page start={three()} loading />);
    expect(container.querySelector("[aria-busy=true]")).not.toBeNull();
    expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
  });

  it("a disabled list moves nothing by keyboard", () => {
    const moves: RoutingMove[] = [];
    render(<Page start={three()} moves={moves} disabled />);
    act(() => {
      fireEvent.keyDown(screen.getByLabelText("Reorder a, or press for options"), { key: "ArrowDown", altKey: true });
    });
    expect(moves).toEqual([]);
    expect(ids(three(), "routable")).toHaveLength(3);
  });
});

// Found dead on mai (2026-11-15): Move earlier and Move later did nothing on a row below the line, because the runtime
// keeps no order there (nothing below the line is picked by itself). A row there only crosses the line.
describe("below the line there is no order", () => {
  const twoBelow = () => [row("a", "routable"), row("b", "routable"), row("x", "notRoutable"), row("y", "notRoutable")];

  it("a row below the line's menu only crosses the line: no earlier or later", async () => {
    render(<Page start={twoBelow()} />);
    tap("Reorder y, or press for options", 3);
    expect(await screen.findByRole("menuitem", { name: "Use automatically" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Move earlier in the order" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Move later in the order" })).not.toBeInTheDocument();
  });

  it("a row above the line keeps earlier and later", async () => {
    render(<Page start={twoBelow()} />);
    tap("Reorder a, or press for options", 0);
    expect(await screen.findByRole("menuitem", { name: "Move later in the order" })).toBeInTheDocument();
  });

  it("Alt with Up crosses the line from any row below it, and Alt with Down does nothing there", () => {
    const moves: RoutingMove[] = [];
    render(<Page start={twoBelow()} moves={moves} />);
    fireEvent.keyDown(screen.getByLabelText("Reorder x, or press for options"), { key: "ArrowDown", altKey: true });
    expect(moves).toEqual([]);
    fireEvent.keyDown(screen.getByLabelText("Reorder y, or press for options"), { key: "ArrowUp", altKey: true });
    expect(names(listOf("Used automatically"))).toEqual(["a", "b", "y"]);
    expect(moves).toEqual([expect.objectContaining({ kind: "across", id: "y", via: "keyboard" })]);
  });

  it("a drag inside the lower list moves nothing", () => {
    const moves: RoutingMove[] = [];
    render(<Page start={twoBelow()} moves={moves} />);
    drag("Reorder y, or press for options", 3, 40 * 2 + 5);
    expect(moves).toEqual([]);
    expect(names(listOf("Only when you pick it"))).toEqual(["x", "y"]);
  });
});

describe("separateGroupCards with cardKey", () => {
  it("starts a new standalone card whenever cardKey changes while keeping groups intact and individual moves working", () => {
    const start: RoutingRow[] = [
      { id: "g1", place: "routable", name: "g1", group: "start" },
      { id: "g2", place: "routable", name: "g2", group: "end" },
      { id: "s0", place: "routable", name: "s0" },
      { id: "r1", place: "routable", name: "r1", cardKey: "router:a" },
      { id: "r2", place: "routable", name: "r2", cardKey: "router:a" },
      { id: "r3", place: "routable", name: "r3", cardKey: "router:b" },
      { id: "s1", place: "routable", name: "s1" },
      { id: "s2", place: "routable", name: "s2" },
    ];
    const moves: RoutingMove[] = [];
    const { container } = render(
      <RoutingList rows={start} line={false} separateGroupCards onChange={(_next, move) => moves.push(move)} />,
    );
    const cards = [...container.querySelectorAll<HTMLElement>("[data-group-card]")].map((card) => ({
      kind: card.getAttribute("data-group-card"),
      rows: [...card.querySelectorAll<HTMLElement>("[data-routing-row]")].map((el) => el.getAttribute("data-routing-row")),
    }));
    expect(cards).toEqual([
      { kind: "group", rows: ["g1", "g2"] },
      { kind: "standalone", rows: ["s0"] },
      { kind: "standalone", rows: ["r1", "r2"] },
      { kind: "standalone", rows: ["r3"] },
      { kind: "standalone", rows: ["s1", "s2"] },
    ]);
    // Moving a cardKey row steps one slot at a time (never snaps like a linked group).
    fireEvent.keyDown(screen.getByLabelText("Reorder r2, or press for options"), { key: "ArrowUp", altKey: true });
    expect(moves).toEqual([expect.objectContaining({ kind: "reorder", id: "r2", from: { place: "routable", index: 4 }, to: { place: "routable", index: 3 } })]);
  });
});
