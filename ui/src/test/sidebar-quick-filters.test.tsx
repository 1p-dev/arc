/** @vitest-environment jsdom */

/** The chips under the chat list's search box: which one is dark, what a press sets, and what the row leaves out. */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarQuickFilters, type SidebarQuickFiltersProps } from "@/components/sidebar/recent-chats/SidebarQuickFilters";
import { UnreadDot } from "@/components/sidebar/recent-chats/row-parts";
import { CHATS_FILTER_ORDER, quickFilterOf, type SidebarFilter, type StatusFilter } from "@/lib/sidebarFilter";

afterEach(cleanup);

const MINE: SidebarFilter = { chats: "participated", status: "any" };
function draw(over: Partial<Omit<SidebarQuickFiltersProps, "onFilter" | "onDropAgent"> & { searching: boolean }> = {}) {
  const props = { filter: MINE, unread: 3, agentName: null, ...over, onFilter: vi.fn(), onDropAgent: vi.fn() };
  render(<SidebarQuickFilters {...props} />);
  return props;
}
const chip = (name: string | RegExp) => screen.getByRole("button", { name });
const dark = () => screen.getAllByRole("button").filter((button) => button.getAttribute("aria-pressed") === "true").map((button) => button.textContent);

describe("the quick filters", () => {
  it.each([
    [{ chats: "participated", status: "any" }, ["My chats"]],
    [{ chats: "participated", status: "unread" }, ["Unread 3"]],
    [{ chats: "all", status: "any" }, ["All"]],
    // All greys the status and remembers it.
    [{ chats: "all", status: "unread" }, ["All"]],
    [{ chats: "participated", status: "read" }, []],
    [{ chats: "helpers", status: "any" }, []],
    [{ chats: "helpers", status: "unread" }, []],
  ] as [SidebarFilter, string[]][])("under %o have %j dark", (filter, chosen) => {
    draw({ filter });
    expect(dark()).toEqual(chosen);
    for (const button of screen.getAllByRole("button")) expect(button).toHaveClass(chosen.includes(button.textContent!) ? "bg-primary" : "bg-sidebar-accent");
  });

  it("are never two for one filter", () => {
    const all = CHATS_FILTER_ORDER.flatMap((chats) => (["any", "unread", "read"] as StatusFilter[]).map((status) => ({ chats, status })));
    expect(all.filter((filter) => quickFilterOf(filter) === "mine")).toEqual([MINE]);
    expect(all.filter((filter) => quickFilterOf(filter) === "unread")).toEqual([{ chats: "participated", status: "unread" }]);
    expect(all.filter((filter) => quickFilterOf(filter) === "all").every((filter) => filter.chats === "all")).toBe(true);
  });

  it("set both the chats and the status", () => {
    const { onFilter } = draw({ filter: { chats: "helpers", status: "read" } });
    fireEvent.click(chip("My chats"));
    fireEvent.click(chip(/^Unread/));
    fireEvent.click(chip("All"));
    expect(onFilter.mock.calls.map(([filter]) => filter)).toEqual([MINE, { chats: "participated", status: "unread" }, { chats: "all", status: "any" }]);
  });

  it.each([[null], [0]])("say no number for %s", (unread) => {
    draw({ unread });
    expect(chip("Unread")).toHaveTextContent(/^Unread$/);
  });
});

describe("a picked agent's chip", () => {
  it("leads the row beside the filters, all three of them, and its × takes only the agent off", () => {
    const { onDropAgent, onFilter } = draw({ agentName: "Juno - Bookkeeping" });
    expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent))
      .toEqual(["Show all agents, not only Juno - Bookkeeping", "My chats", "Unread 3", "All"]);
    fireEvent.click(chip(/^Show all agents/));
    expect(onDropAgent).toHaveBeenCalledOnce();
    expect(onFilter).not.toHaveBeenCalled();
    expect(dark()).toEqual(["My chats"]);
  });

  it("is all that gives way when the row is narrow", () => {
    draw({ agentName: "Juno - Bookkeeping" });
    expect(document.querySelector("[data-sidebar-agent-chip]")).toHaveClass("min-w-0", "max-w-max", "flex-[1_1_64px]");
    expect(screen.getByText("Juno - Bookkeeping")).toHaveClass("min-w-0", "truncate");
    for (const button of document.querySelectorAll("[data-sidebar-quick-filter]")) expect(button).toHaveClass("shrink-0");
  });
});

it("the dot for unread chats out of sight is drawn without a number and said in words", () => {
  const { container } = render(<UnreadDot label="Unread chats in hidden folders" />);
  expect(container).toHaveTextContent(/^Unread chats in hidden folders$/);
  expect(screen.getByText("Unread chats in hidden folders")).toHaveClass("sr-only");
  expect(container.querySelector("[aria-hidden]")).toHaveClass("bg-primary");
});

it("nothing in the row can be pressed while chats are being selected, greyed by colour and not by opacity", () => {
  const { onFilter, onDropAgent } = draw({ agentName: "Juno", disabled: true });
  for (const button of screen.getAllByRole("button")) {
    expect(button).toBeDisabled();
    expect(button.className).not.toMatch(/opacity/);
    fireEvent.click(button);
  }
  expect(onFilter).not.toHaveBeenCalled();
  expect(onDropAgent).not.toHaveBeenCalled();
});
