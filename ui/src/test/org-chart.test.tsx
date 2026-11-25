/** @vitest-environment jsdom */

/**
 * The org chart (private-repo/1p/plans/teams/PLAN.md, "Showing a team"): a component of its own, fed a plain tree
 * of nodes, for an arc's divisions later. It keeps what the team chart had: the layout and its tray, the pan, the
 * 200ms name popups, Full page. It fills its box and has no height handle: Frank (17 November) meant "resizable" as
 * dragged to bring things into view, in the panel and on Full page. The pan, the wheel and the dialog over Full
 * page are driven in a browser: `ui/e2e/org-chart-pan.spec.ts`, `ui/e2e/org-chart-full-page.spec.ts`.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NAME_POPUP_DELAY_MS } from "@/components/name-popup-intent";
import { OrgChart } from "@/components/org-chart/OrgChart";
import type { OrgChartNode } from "@/components/org-chart/types";

const state = vi.hoisted(() => ({ mobile: false }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => state.mobile }));

const node = (id: string, children: OrgChartNode[] = [], fields: Partial<OrgChartNode> = {}): OrgChartNode => ({
  id,
  label: id.toUpperCase(),
  sublabel: `role of ${id}`,
  children,
  ...fields,
});

/** An arc, three divisions, the first with a team under it: a tree that is not a team. */
const TREE: OrgChartNode[] = [node("arc", [node("research", [node("scout"), node("reader")]), node("build"), node("ship")])];
const nodeEl = (id: string, root: ParentNode = document) => root.querySelector<HTMLElement>(`[data-org-chart-node="${id}"]`);
const ids = (root: Element) => [...root.querySelectorAll("[data-org-chart-node]")].map((el) => el.getAttribute("data-org-chart-node"));
const popups = () => screen.queryAllByRole("tooltip");
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

beforeEach(() => {
  state.mobile = false;
});

describe("the chart draws any tree of nodes", () => {
  it("puts each node's children under it, in order, with the name and the sublabel", () => {
    render(<OrgChart nodes={TREE} title="Divisions" />);
    const chart = screen.getByRole("list", { name: "Divisions" });
    const under = within(chart).getByRole("list", { name: "Under ARC" });
    expect(ids(under)).toEqual(["research", "scout", "reader", "build", "ship"]);
    expect(within(under).getByRole("list", { name: "Under RESEARCH" })).toBeInTheDocument();
    expect(nodeEl("research")).toHaveTextContent("RESEARCHrole of research");
  });

  it("wears a node's face, or its icon, or its name's first letter", () => {
    render(<OrgChart nodes={[node("a", [], { face: <img alt="" src="/a.png" /> }), node("b"), node("c", [], { label: "Zed" })]} title="Mixed" />);
    expect(nodeEl("a")!.querySelector("img")).toHaveAttribute("src", "/a.png");
    expect(nodeEl("b")).toHaveTextContent("B");
    expect(nodeEl("c")).toHaveTextContent("Z");
  });

  it("gathers many leaves into a tray that wraps, and keeps a branch with nodes of their own as a row", () => {
    const leaves = ["l1", "l2", "l3", "l4"].map((id) => node(id));
    render(<OrgChart nodes={[node("top", leaves)]} title="Tray" />);
    expect(screen.getByRole("list", { name: "Under TOP" }).className).toMatch(/bg-sidebar/);
    render(<OrgChart nodes={[node("top", [node("m", [node("x")]), node("n"), node("o"), node("p")])]} title="Row" />);
    const lists = screen.getAllByRole("list", { name: "Under TOP" });
    expect(lists[1].className).not.toMatch(/bg-sidebar/);
  });

  // Frank, 25 Nov 2026: divisions wore a bare letter, and every Claude Code chat the same face.
  it("draws a division's mark, a group's count, and a badge telling apart nodes that share a face", () => {
    render(
      <OrgChart
        nodes={[
          node("division:arc", [node("w1", [], { badge: "A2" }), node("more:arc", [], { kind: "more", count: 69, label: "69 more chats" })], { kind: "division", label: "Arc" }),
        ]}
        title="Kinds"
      />,
    );
    const division = nodeEl("division:arc")!;
    expect(division.querySelector("[data-org-chart-face]")).toHaveAttribute("data-org-chart-face", "division");
    expect(division.querySelector("svg"), "a mark, not the letter").not.toBeNull();
    expect(division.querySelector("[data-org-chart-face]")!.textContent).toBe("");
    const more = nodeEl("more:arc")!;
    expect(more.querySelector("[data-org-chart-face]")).toHaveTextContent("+69");
    expect(more).toHaveTextContent("69 more chats");
    expect(nodeEl("w1")!.querySelector("[data-org-chart-badge]")).toHaveTextContent("A2");
  });

  it("draws a group that closes again (count 0) with a mark pointing up, not a number", () => {
    render(<OrgChart nodes={[node("division:arc", [node("w1"), node("less:arc", [], { kind: "more", count: 0, label: "Show fewer" })], { kind: "division" })]} title="Less" />);
    const face = nodeEl("less:arc")!.querySelector("[data-org-chart-face]")!;
    expect(face.querySelector("svg")).not.toBeNull();
    expect(face.textContent).toBe("");
  });

  // Frank, 25 Nov 2026, 15:03: "lines between sections ... should be nice thin dotted lines".
  it("joins a node to the row under it with thin dotted lines, and never cuts a name", () => {
    render(<OrgChart nodes={TREE} title="Lines" />);
    const down = document.querySelector('[data-org-chart-line="down"]')!;
    expect(down.className).toMatch(/border-dotted/);
    expect(down.className).toMatch(/border-l/);
    const row = document.querySelector('[data-org-chart-line="row"]')!;
    expect(row.className).toMatch(/before:border-dotted/);
    expect(row.className).toMatch(/after:border-dotted/);
    expect(document.querySelector('[data-org-chart-node] [class*="line-clamp"]')).toBeNull();
  });

  it("sizes a tray by the columns it is given, not a fixed width", () => {
    const leaves = Array.from({ length: 10 }, (_, i) => node(`l${i}`));
    render(<OrgChart nodes={[node("top", leaves)]} title="Tray" />);
    const tray = screen.getByRole("list", { name: "Under TOP" });
    expect(tray.className).not.toMatch(/max-w-/);
    expect(tray).toHaveAttribute("data-org-chart-tray");
    expect(tray.style.width).toMatch(/px$/);
  });

  it("draws nothing for an empty tree", () => {
    const { container } = render(<OrgChart nodes={[]} title="None" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("is indented lines on a phone, each nested list named for whose nodes it holds", () => {
    state.mobile = true;
    render(<OrgChart nodes={TREE} title="Divisions" />);
    const panel = screen.getByRole("region", { name: "Divisions chart" });
    expect(panel.querySelector('[data-org-chart="lines"]')).not.toBeNull();
    expect(panel.querySelector('[data-org-chart="tree"]')).toBeNull();
    expect(ids(within(panel).getByRole("list", { name: "Under RESEARCH" }))).toEqual(["scout", "reader"]);
  });

  it("scrolls the phone's lines inside the box they are given, rather than spilling out of it", () => {
    state.mobile = true;
    render(<OrgChart nodes={TREE} title="Divisions" />);
    const scroller = document.querySelector<HTMLElement>("[data-org-chart-lines-scroll]")!;
    expect(scroller.className).toMatch(/overflow-y-auto/);
    expect(scroller.className).toMatch(/\bh-full\b/);
    expect(scroller.className, "an opaque scroller, so its text keeps ClearType").toMatch(/bg-card/);
    expect(scroller.querySelector('[data-org-chart="lines"]')).not.toBeNull();
  });

  it("holds no node that is not a button, and one other button, Full page, besides the zoom corner's", () => {
    render(<OrgChart nodes={TREE} title="Divisions" />);
    const panel = screen.getByRole("region", { name: "Divisions chart" });
    const buttons = within(panel).getAllByRole("button");
    const others = buttons.filter((button) => !button.hasAttribute("data-org-chart-node") && !button.closest("[data-pan-zoom-controls]"));
    expect(others.map((button) => button.getAttribute("aria-label"))).toEqual(["Full page"]);
    // The zoom corner is the one place the chart has more buttons, and it is the shared one, not one of the chart's own.
    const zoom = buttons.filter((button) => button.closest("[data-pan-zoom-controls]"));
    expect(zoom.map((button) => button.getAttribute("aria-label"))).toEqual(["Zoom in", "Zoom out", "Fit to the view"]);
  });
});

describe("a node's popup and press", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const openOn = (id: string) => {
    fireEvent.pointerMove(nodeEl(id)!);
    wait(NAME_POPUP_DELAY_MS);
    wait(1);
  };

  it("opens after 200ms of rest with the whole name and the detail, and is the only one open", () => {
    render(<OrgChart nodes={[node("a", [], { label: "A long division name", detail: "Owns the research" }), node("b")]} title="t" />);
    fireEvent.pointerMove(nodeEl("a")!);
    wait(NAME_POPUP_DELAY_MS - 1);
    expect(popups()).toHaveLength(0);
    wait(1);
    expect(popups()[0]).toHaveTextContent("A long division name");
    expect(popups()[0]).toHaveTextContent("Owns the research");
    fireEvent.pointerMove(nodeEl("b")!);
    wait(NAME_POPUP_DELAY_MS);
    expect(popups()).toHaveLength(1);
    expect(popups()[0]).toHaveTextContent("B");
  });

  it("closes when a drag starts on the board, when the chart pans, and on a press anywhere", () => {
    render(<OrgChart nodes={TREE} title="t" />);
    const board = document.querySelector<HTMLElement>('[data-org-chart-panel] [data-org-chart="tree"]')!;
    openOn("research");
    fireEvent.pointerDown(board);
    expect(popups()).toHaveLength(0);
    openOn("research");
    fireEvent.scroll(board);
    expect(popups()).toHaveLength(0);
    openOn("research");
    fireEvent.pointerDown(document.body);
    expect(popups()).toHaveLength(0);
  });

  it("shows the popup on a press when the chart is read only, and runs the caller's action when it has one", () => {
    const { unmount } = render(<OrgChart nodes={TREE} title="t" />);
    fireEvent.click(nodeEl("build")!);
    wait(1);
    expect(popups()[0]).toHaveTextContent("BUILD");
    unmount();
    const onOpenNode = vi.fn();
    render(<OrgChart nodes={TREE} title="t" onOpenNode={onOpenNode} />);
    fireEvent.click(nodeEl("build")!);
    wait(1);
    expect(onOpenNode).toHaveBeenCalledWith(expect.objectContaining({ id: "build" }));
    expect(popups()).toHaveLength(0);
  });
});

describe("Full page", () => {
  const button = () => screen.getByRole("button", { name: "Full page" });
  const open = async () => {
    fireEvent.click(button());
    return screen.findByRole("dialog", { name: "Divisions" });
  };

  it("opens from the card's corner, titled with the chart's name, holding the same tree", async () => {
    render(<OrgChart nodes={TREE} title="Divisions" />);
    const panel = screen.getByRole("region", { name: "Divisions chart" });
    expect(panel).toContainElement(button());
    expect(button()).toHaveAttribute("title", "Full page");
    expect(button()).toHaveAttribute("aria-haspopup", "dialog");
    const dialog = await open();
    expect(panel).not.toContainElement(dialog);
    expect(within(dialog).getByRole("button", { name: "Close" })).toBeInTheDocument();
    const tree = within(dialog).getByRole("list", { name: "Divisions" });
    expect(tree.closest('[data-org-chart="tree"]')).not.toBeNull();
    expect(ids(within(tree).getByRole("list", { name: "Under RESEARCH" }))).toEqual(["scout", "reader"]);
  });

  it("closes on Escape and on its close, and each time focus goes back to Full page", async () => {
    render(<OrgChart nodes={TREE} title="Divisions" />);
    let dialog = await open();
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(button()).toHaveFocus());
    dialog = await open();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(button()).toHaveFocus());
  });

  it("runs a node's action from a node pressed in it, as the panel does", async () => {
    const onOpenNode = vi.fn();
    render(<OrgChart nodes={TREE} title="Divisions" onOpenNode={onOpenNode} />);
    const dialog = await open();
    fireEvent.click(nodeEl("reader", dialog)!);
    expect(onOpenNode).toHaveBeenCalledTimes(1);
    expect(onOpenNode.mock.calls[0][0]).toMatchObject({ id: "reader" });
  });

  it("is the tree on a phone too, where the panel draws indented lines", async () => {
    state.mobile = true;
    render(<OrgChart nodes={TREE} title="Divisions" />);
    const dialog = await open();
    expect(dialog.querySelector('[data-org-chart="tree"]')).not.toBeNull();
    expect(dialog.querySelector('[data-org-chart="lines"]')).toBeNull();
  });
});

describe("it fills its box and is dragged, never resized", () => {
  it("fills the height its parent gives it, with no handle to change it", () => {
    render(<OrgChart nodes={TREE} title="Divisions" />);
    const panel = screen.getByRole("region", { name: "Divisions chart" });
    expect(panel.className).toMatch(/\bh-full\b/);
    expect(panel.style.height).toBe("");
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
  });

  it("is a viewport the pointer grabs and the wheel and the keyboard move, in the panel and on the full page", async () => {
    render(<OrgChart nodes={TREE} title="Divisions" />);
    const board = document.querySelector<HTMLElement>('[data-org-chart-panel] [data-org-chart="tree"]')!;
    expect(board.className).toMatch(/cursor-grab/);
    expect(board.className).toMatch(/overflow-auto/);
    fireEvent.click(screen.getByRole("button", { name: "Full page" }));
    const dialog = await screen.findByRole("dialog", { name: "Divisions" });
    const full = dialog.querySelector<HTMLElement>('[data-org-chart="tree"]')!;
    expect(full.className).toMatch(/cursor-grab/);
    expect(full.className).toMatch(/overflow-auto/);
  });
});

describe("it zooms, as the flow canvas does", () => {
  it("draws its zoom and the corner controls, in the panel and on the full page, and leaves them off when asked", async () => {
    const { unmount } = render(<OrgChart nodes={TREE} title="Divisions" />);
    const board = document.querySelector<HTMLElement>('[data-org-chart-panel] [data-org-chart="tree"]')!;
    expect(board.getAttribute("data-pan-zoom")).toBe("1.00");
    expect(within(screen.getByRole("region", { name: "Divisions chart" })).getByRole("group", { name: "Zoom" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Full page" }));
    const dialog = await screen.findByRole("dialog", { name: "Divisions" });
    expect(dialog.querySelector('[data-org-chart="tree"]')!.getAttribute("data-pan-zoom")).toBe("1.00");
    expect(within(dialog).getByRole("group", { name: "Zoom" })).toBeInTheDocument();
    unmount();

    render(<OrgChart nodes={TREE} title="Divisions" zoom={false} />);
    const still = document.querySelector<HTMLElement>('[data-org-chart-panel] [data-org-chart="tree"]')!;
    expect(still.hasAttribute("data-pan-zoom")).toBe(false);
    expect(screen.queryByRole("group", { name: "Zoom" })).not.toBeInTheDocument();
  });

  it("takes the wheel in its box to zoom, so a node under the pointer is not scrolled away", () => {
    render(<OrgChart nodes={TREE} title="Divisions" />);
    const board = document.querySelector<HTMLElement>('[data-org-chart-panel] [data-org-chart="tree"]')!;
    expect(fireEvent.wheel(board, { deltaY: -100, clientX: 10, clientY: 10 })).toBe(false);
    expect(Number(board.getAttribute("data-pan-zoom"))).toBeGreaterThan(1);
  });
});

describe("the screen never moves under input, and a change that is shown is followed", () => {
  const section = () => screen.getByRole("region", { name: "Divisions chart" });
  const before = [node("arc", [node("research"), node("build"), node("ship")])];
  const after = [node("arc", [node("research"), node("build"), node("test"), node("ship")])];
  const gone = [node("arc", [node("research"), node("ship")])];

  const reduced = (on: boolean) => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: (query: string) => ({ matches: on && query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }),
    });
  };
  afterEach(() => {
    vi.useRealTimers();
    reduced(false);
  });

  it("holds a new tree while the pointer is on the chart, and draws it when the pointer leaves", () => {
    reduced(true);
    const { rerender } = render(<OrgChart nodes={before} title="Divisions" />);
    fireEvent.pointerEnter(section());
    rerender(<OrgChart nodes={after} title="Divisions" />);
    expect(nodeEl("test"), "not drawn under the pointer").toBeNull();
    expect(ids(section())).toEqual(["arc", "research", "build", "ship"]);
    fireEvent.pointerLeave(section());
    expect(ids(section())).toEqual(["arc", "research", "build", "test", "ship"]);
  });

  // A-1123-01: a press on an arc's "N more chats" opens the group, and the person is still on the chart.
  it("draws a tree it is asked to show now at once, under the pointer and the focus, and holds the next one again", () => {
    reduced(true);
    const { rerender } = render(<OrgChart nodes={before} title="Divisions" />);
    fireEvent.pointerEnter(section());
    fireEvent.focus(nodeEl("build")!);
    rerender(<OrgChart nodes={after} title="Divisions" applyNonce={1} />);
    expect(nodeEl("test"), "drawn at once").not.toBeNull();
    rerender(<OrgChart nodes={before} title="Divisions" applyNonce={1} />);
    expect(nodeEl("test"), "the same nonce asks nothing: held again").not.toBeNull();
    fireEvent.pointerLeave(section());
    fireEvent.blur(nodeEl("build")!, { relatedTarget: document.body });
    expect(nodeEl("test")).toBeNull();
  });

  it("holds it while a node has focus, until focus goes", () => {
    reduced(true);
    const { rerender } = render(<OrgChart nodes={before} title="Divisions" />);
    fireEvent.focus(nodeEl("build")!);
    rerender(<OrgChart nodes={gone} title="Divisions" />);
    expect(nodeEl("build"), "still there under the focus").not.toBeNull();
    fireEvent.blur(nodeEl("build")!, { relatedTarget: document.body });
    expect(nodeEl("build")).toBeNull();
  });

  it("holds only the latest: a tree that arrived and was replaced while held is never drawn", () => {
    reduced(true);
    const { rerender } = render(<OrgChart nodes={before} title="Divisions" />);
    fireEvent.pointerEnter(section());
    rerender(<OrgChart nodes={after} title="Divisions" />);
    rerender(<OrgChart nodes={gone} title="Divisions" />);
    fireEvent.pointerLeave(section());
    expect(ids(section())).toEqual(["arc", "research", "ship"]);
  });

  it("draws a change at once when nobody is on the chart, and a tree of the same shape without any fuss", () => {
    reduced(true);
    const { rerender } = render(<OrgChart nodes={before} title="Divisions" />);
    rerender(<OrgChart nodes={after} title="Divisions" />);
    expect(nodeEl("test")).not.toBeNull();
    rerender(<OrgChart nodes={after.map((n) => ({ ...n, label: "RENAMED" }))} title="Divisions" />);
    expect(nodeEl("arc")).toHaveTextContent("RENAMED");
  });

  it("keeps a node that went until it has faded, then drops it; one that arrived is there at once", () => {
    vi.useFakeTimers();
    const { rerender } = render(<OrgChart nodes={before} title="Divisions" />);
    rerender(<OrgChart nodes={gone} title="Divisions" />);
    expect(nodeEl("build"), "fading out").not.toBeNull();
    act(() => vi.advanceTimersByTime(100));
    expect(nodeEl("build"), "still fading at 100 ms").not.toBeNull();
    act(() => vi.advanceTimersByTime(100));
    expect(nodeEl("build")).toBeNull();
    rerender(<OrgChart nodes={after} title="Divisions" />);
    expect(nodeEl("test")).not.toBeNull();
  });

  it("under reduced motion a node that went is gone at once, with nothing left to fade", () => {
    reduced(true);
    vi.useFakeTimers();
    const { rerender } = render(<OrgChart nodes={before} title="Divisions" />);
    rerender(<OrgChart nodes={gone} title="Divisions" />);
    expect(nodeEl("build")).toBeNull();
  });
});
