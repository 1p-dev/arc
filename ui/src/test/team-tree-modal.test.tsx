/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import type { SessionTeam, SessionTeamRow } from "@/hooks/useSessionTeam";

const navMocks = vi.hoisted(() => ({ openChat: vi.fn() }));
vi.mock("@/hooks/useOpenChat", () => ({ useOpenChat: () => navMocks.openChat }));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Mia" }],
}));
import {
  AVATAR_PX,
  LEVEL_GAP_PX,
  NODE_GAP_PX,
  TREE_DIALOG_BORDER_PX,
  TREE_HEADER_PX, TREE_MARKER_PX,
  TREE_PAD_PX,
  TeamTreeModal,
  layoutRows,
} from "@/components/chat/TeamTreeModal";

const ROOT = "agent:main:chat:root";
const HELPER = "agent:main:subagent:helper";
const OTHER = "agent:main:subagent:other";
const DEEP = "agent:main:subagent:deep";
const DEEPER = "agent:main:subagent:deeper";

function row(key: string, depth: number, parentKey?: string): SessionTeamRow {
  return {
    key,
    agentId: "main",
    displayName: key,
    depth,
    parentKey,
    childKeys: [],
    role: depth === 0 ? "root" : "child",
    rootKey: ROOT,
    lastActiveAt: null,
    messageCount: 1,
  };
}

/** What session_team.get holds for HELPER: its lead, itself, its own helper. */
const slice: SessionTeam = {
  rootKey: ROOT,
  depthMax: 3,
  leads: [row(ROOT, 0)],
  current: row(HELPER, 1, ROOT),
  helpers: { active: [row(DEEP, 2, HELPER)], moreCount: 0 },
  totalHelpers: 1,
};

/** What session_team.tree answers for the same team: every level. */
const treeRows = [row(ROOT, 0), row(HELPER, 1, ROOT), row(OTHER, 1, ROOT), row(DEEP, 2, HELPER), row(DEEPER, 3, DEEP)];

function mount(
  request: (method: string, params?: unknown) => Promise<unknown>,
  open = true,
  onOpenChange: (open: boolean) => void = () => {},
) {
  const gw = { status: "connected", request } as unknown as React.ContextType<typeof GatewayContext>;
  const tree = (isOpen: boolean, team = slice) => (
    <MemoryRouter>
      <GatewayContext.Provider value={gw}>
        <TeamTreeModal team={team} currentKey={HELPER} open={isOpen} onOpenChange={onOpenChange} />
      </GatewayContext.Provider>
    </MemoryRouter>
  );
  const view = render(tree(open));
  return {
    ...view,
    reopen: (isOpen: boolean) => view.rerender(tree(isOpen)),
    /** The strip's team query answered anew (a structural or lifecycle event). */
    teamChanged: () => view.rerender(tree(true, { ...slice })),
  };
}

const nodeKeys = () => screen.getAllByTestId("team-tree-node").map((node) => node.getAttribute("aria-label"));

afterEach(() => {
  cleanup();
  navMocks.openChat.mockReset();
});

describe("the tree layout", () => {
  it("puts each level at its depth and every child under its parent, subtrees side by side", () => {
    // root -> { a -> { a1, a2 }, b, c }: a's span is two nodes wide, so b and
    // c move right rather than landing on a's children.
    const layout = layoutRows([
      row("root", 0),
      row("a", 1, "root"),
      row("b", 1, "root"),
      row("c", 1, "root"),
      row("a1", 2, "a"),
      row("a2", 2, "a"),
    ]);
    const at = (key: string) => layout.nodes.find((node) => node.key === key)!;
    // The top row's faces start at the top edge; a gap sits between rows only.
    expect(at("root").y).toBe(AVATAR_PX / 2);
    expect(at("a").y).toBe(LEVEL_GAP_PX + AVATAR_PX / 2);
    expect(at("a1").y).toBe(LEVEL_GAP_PX * 2 + AVATAR_PX / 2);
    expect([at("a1").x, at("a2").x]).toEqual([NODE_GAP_PX * 0.5, NODE_GAP_PX * 1.5]);
    expect(at("a").x).toBe(NODE_GAP_PX); // centred over a1 and a2
    expect([at("b").x, at("c").x]).toEqual([NODE_GAP_PX * 2.5, NODE_GAP_PX * 3.5]);
    expect(at("root").x).toBe(layout.width / 2); // centred over a, b, c
    expect(layout.width).toBe(NODE_GAP_PX * 4);
    expect(layout.height).toBe(LEVEL_GAP_PX * 2 + AVATAR_PX);
  });

  it("keeps a row whose parent is not on the map, and draws a repeated row once", () => {
    const layout = layoutRows([row("root", 0), row("stray", 2, "missing"), row("root", 0)]);
    expect(layout.nodes.map((node) => node.key)).toEqual(["root", "stray"]);
    expect(layout.nodes[1]!.x).toBe(NODE_GAP_PX * 1.5);
    expect(layout.nodes[1]!.y).toBe(LEVEL_GAP_PX * 2 + AVATAR_PX / 2);
  });
});

describe("the modal", () => {
  it("closes on the open chat's own face without navigating, and navigates on another", async () => {
    // A move onto the chat already shown hid the transcript with the pending
    // flag and had no route change to clear it: blank page until a reload
    // (operator, 2026-09-16, navigating from the map).
    const onOpenChange = vi.fn();
    const request = vi.fn(async () => ({
      ok: true,
      payload: { tree: { rootKey: ROOT, rows: treeRows, truncated: false } },
    }));
    mount(request, true, onOpenChange);
    await waitFor(() => expect(nodeKeys()).toHaveLength(5));
    const nodes = screen.getAllByTestId("team-tree-node");
    const current = nodes.find((node) => node.getAttribute("aria-current") === "true")!;
    current.click();
    expect(navMocks.openChat).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenLastCalledWith(false);

    const other = nodes.find((node) => node.getAttribute("aria-label") === OTHER)!;
    other.click();
    expect(navMocks.openChat).toHaveBeenCalledWith(OTHER);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });


  it("fetches the whole tree once on open, sizes the dialog to it and rings the open chat", async () => {
    const request = vi.fn(async () => ({
      ok: true,
      payload: { tree: { rootKey: ROOT, rows: treeRows, truncated: false } },
    }));
    const view = mount(request);
    await waitFor(() => expect(nodeKeys()).toHaveLength(5));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("session_team.tree", { sessionKey: HELPER });
    expect(nodeKeys()).toEqual([ROOT, HELPER, OTHER, DEEP, DEEPER]);

    const layout = layoutRows(treeRows);
    const dialog = screen.getByTestId("team-tree-dialog");
    expect(dialog.style.width).toBe(`${layout.width + 2 * TREE_PAD_PX + TREE_DIALOG_BORDER_PX}px`);
    // The pill's room above the tree is counted only when the open chat is on
    // the top row (here it is a helper, one row down).
    const markerTop = layout.nodes.find((node) => node.key === HELPER)!.y === AVATAR_PX / 2 ? TREE_MARKER_PX : 0;
    expect(dialog.style.height).toBe(
      `${TREE_HEADER_PX + markerTop + layout.height + 2 * TREE_PAD_PX + TREE_DIALOG_BORDER_PX}px`,
    );

    const current = screen.getAllByTestId("team-tree-node").filter((node) => node.getAttribute("aria-current") === "true");
    expect(current.map((node) => node.getAttribute("aria-label"))).toEqual([HELPER]);
    // The ring sits on the face frame, the strip's own markup, not the image.
    expect(current[0]!.querySelector("span")?.className).toContain("ring-primary");
    expect(screen.getByTestId("team-tree-you-are-here")).toBeTruthy();

    // The same team again is nothing; a changed team (the strip's throttled
    // query answering anew) is one silent refresh with the dialog kept
    // (operator, 2026-09-16: the map reacts to events); the next open is
    // one more.
    view.reopen(true);
    expect(request).toHaveBeenCalledTimes(1);
    view.teamChanged();
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("team-tree-dialog")).toBeTruthy();
    view.reopen(false);
    view.reopen(true);
    await waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  });

  it("falls back to the three-level slice when the tree call is refused", async () => {
    const request = vi.fn(async () => ({ ok: false, error: { code: "forbidden", message: "missing scope" } }));
    mount(request);
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(nodeKeys()).toEqual([ROOT, HELPER, DEEP]);
    const layout = layoutRows([slice.leads[0]!, slice.current!, slice.helpers.active[0]!]);
    expect(screen.getByTestId("team-tree-dialog").style.width).toBe(
      `${layout.width + 2 * TREE_PAD_PX + TREE_DIALOG_BORDER_PX}px`,
    );
  });

  it("shows nothing until the tree answers: the dialog opens once, at its final size", () => {
    // A dialog sized to the slice that grew to the tree a moment later read
    // as the panel changing size, not as a pop (operator, 2026-09-15).
    mount(() => new Promise(() => {}));
    expect(screen.queryByTestId("team-tree-dialog")).toBeNull();
  });
});

describe("the grab lets go", () => {
  it("ends on the first move with no button down, a release this window never saw", async () => {
    // jsdom has no PointerEvent (fireEvent falls back to a plain Event with no
    // button or coordinates) and no pointer capture; the board needs both.
    class TestPointerEvent extends MouseEvent {
      readonly pointerId: number;
      constructor(type: string, props: PointerEventInit = {}) {
        super(type, props);
        this.pointerId = props.pointerId ?? 1;
      }
    }
    window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    proto.setPointerCapture ??= () => {};
    proto.releasePointerCapture ??= () => {};
    proto.hasPointerCapture ??= () => false;
    const request = vi.fn(async () => ({
      ok: true,
      payload: { tree: { rootKey: ROOT, rows: treeRows, truncated: false } },
    }));
    mount(request);
    await waitFor(() => expect(nodeKeys()).toHaveLength(5));
    const viewport = screen.getByTestId("team-tree-viewport");
    // jsdom lays nothing out, so scroll positions read 0 whatever is set; the
    // grab is read off the cursor the board shows while it holds the pointer.
    fireEvent.pointerDown(viewport, { pointerId: 1, button: 0, buttons: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(viewport, { pointerId: 1, buttons: 1, clientX: 60, clientY: 100 });
    expect(viewport.className).toContain("cursor-grabbing");
    // Past the browser edge (or out of the Sidekick panel) the button came up
    // where no pointer-up, cancel or blur reached this window; the first
    // move back in, with no button down, ends the grab (operator,
    // 2026-09-16: the drag stuck to the pointer).
    fireEvent.pointerMove(viewport, { pointerId: 1, buttons: 0, clientX: 30, clientY: 100 });
    expect(viewport.className).not.toContain("cursor-grabbing");
    expect(viewport.className).toContain("cursor-grab");
    // A later move with the button down again is not a grab: one starts on a press.
    fireEvent.pointerMove(viewport, { pointerId: 1, buttons: 1, clientX: 0, clientY: 100 });
    expect(viewport.className).not.toContain("cursor-grabbing");
  });
});

describe("who is who on the map, when every face is the same agent", () => {
  // The main chat leads the top team; HELPER manages in it and leads its own;
  // OTHER works in the top team; DEEP is a helper nothing placed in a team.
  const arcRows: SessionTeamRow[] = [
    { ...row(ROOT, 0), arcTeamsLed: ["team-7c41"] },
    {
      ...row(HELPER, 1, ROOT),
      displayName: "Running the guide team",
      label: "arc1-guide-lead",
      sessionRole: "manager",
      arcTeam: "team-7c41",
      arcTeamsLed: ["team-a1b2"],
    },
    {
      ...row(OTHER, 1, ROOT),
      displayName: "Checking the outreach pack",
      label: "arc1-checker",
      sessionRole: "worker",
      arcTeam: "team-7c41",
    },
    { ...row(DEEP, 2, HELPER), label: "team-chat-main-9535a455" },
  ];
  const mountArc = async () => {
    mount(async () => ({ ok: true, payload: { tree: { rootKey: ROOT, rows: arcRows, truncated: false } } }));
    await waitFor(() => expect(screen.getAllByTestId("team-tree-node")).toHaveLength(4));
    const node = (key: string) =>
      screen.getAllByTestId("team-tree-node").find((candidate) => candidate.getAttribute("aria-label")?.startsWith(key))!;
    return { node };
  };
  /** The hover card is the tooltip a face opens; Radix renders it twice (once for screen readers), with the same markup. */
  const hoverCard = async (face: HTMLElement) => {
    fireEvent.focus(face);
    const card = (await screen.findAllByRole("tooltip"))[0]!;
    return {
      text: card.textContent ?? "",
      pill: card.querySelector("[data-session-role]")?.textContent ?? null,
      label: card.querySelector("[data-session-label]")?.textContent ?? null,
      /** The division rows, each its quiet label and its value, top to bottom. */
      teams: [...card.querySelectorAll("[data-session-teams] dt")].map((term) => [
        term.textContent,
        term.nextElementSibling?.textContent,
      ]),
    };
  };

  it("a manager and a worker show their roles on their faces", async () => {
    await mountArc();
    const [manager] = screen.getAllByRole("button", { name: "Running the guide team, Manager" });
    const [worker] = screen.getAllByRole("button", { name: "Checking the outreach pack, Worker" });
    expect(manager!.querySelector("[data-session-role]")?.textContent).toBe("Manager");
    expect(worker!.querySelector("[data-session-role]")?.textContent).toBe("Worker");
  });

  it("a session with no role shows nothing extra on its face or in its hover card", async () => {
    const { node } = await mountArc();
    const plain = node(DEEP);
    expect(plain.getAttribute("aria-label")).toBe(DEEP);
    expect(plain.querySelector("[data-session-role]")).toBeNull();
    const card = await hoverCard(plain);
    expect(card).toMatchObject({ pill: null, label: null, teams: [] });
    expect(card.text).not.toMatch(/Main|Manager|Worker|team-7c41|team-a1b2/);
    // Outside an arc a label is a spawn handle, and the chat has a title: not shown.
    expect(card.text).not.toContain("team-chat-main-9535a455");
    // The agent's name, then the chat's title straight after it, as before there were roles.
    expect(card.text.startsWith(`Mia${DEEP}`)).toBe(true);
  });

  it("a manager's hover card names its position's label, its division and the division it leads", async () => {
    await mountArc();
    const card = await hoverCard(screen.getAllByRole("button", { name: "Running the guide team, Manager" })[0]!);
    expect(card.pill).toBe("Manager");
    expect(card.label).toBe("arc1-guide-lead");
    expect(card.teams).toEqual([
      ["Division", "team-7c41"],
      ["Leads", "team-a1b2"],
    ]);
  });

  it("a worker's hover card names its label and the division it is in", async () => {
    await mountArc();
    const card = await hoverCard(screen.getAllByRole("button", { name: "Checking the outreach pack, Worker" })[0]!);
    expect(card.label).toBe("arc1-checker");
    expect(card.teams).toEqual([["Division", "team-7c41"]]);
  });

  it("a hover card reads top to bottom: name and role, label, title, the teams, then the rest", async () => {
    // One run-on line said all of it (operator, 2026-11-11: "it's not well
    // formatted"); each fact now has a line of its own, in this order.
    await mountArc();
    const card = await hoverCard(screen.getAllByRole("button", { name: "Running the guide team, Manager" })[0]!);
    expect(card.text).toMatch(/^MiaManagerarc1-guide-leadRunning the guide teamDivisionteam-7c41Leadsteam-a1b2/);
  });

  it("a session with a label and no title says the label once", async () => {
    mount(async () => ({
      ok: true,
      payload: {
        tree: {
          rootKey: ROOT,
          rows: [
            arcRows[0]!,
            { ...row(HELPER, 1, ROOT), displayName: undefined, label: "arc1-hours", sessionRole: "worker", arcTeam: "team-7c41" },
          ],
          truncated: false,
        },
      },
    }));
    const card = await hoverCard((await screen.findAllByRole("button", { name: "arc1-hours, Worker" }))[0]!);
    expect(card.text).toMatch(/^MiaWorkerarc1-hoursDivisionteam-7c41/);
    expect(card.text.split("arc1-hours")).toHaveLength(2);
  });

  it("the main chat, which has no role and only leads, is marked Main and says the team it leads", async () => {
    const { node } = await mountArc();
    const main = node(ROOT);
    expect(main.getAttribute("aria-label")).toBe(`${ROOT}, Main`);
    expect(main.querySelector("[data-session-role]")?.textContent).toBe("Main");
    const card = await hoverCard(main);
    expect(card.pill).toBe("Main");
    expect(card.teams).toEqual([["Leads", "team-7c41"]]);
  });

  it("a chat outside an arc has no pill, though it has no role either and chats under it", async () => {
    // The plain tree of the tests above: a chat, its helpers and theirs, none placed in a team.
    mount(async () => ({ ok: true, payload: { tree: { rootKey: ROOT, rows: treeRows, truncated: false } } }));
    await waitFor(() => expect(nodeKeys()).toEqual([ROOT, HELPER, OTHER, DEEP, DEEPER]));
    expect(document.querySelector("[data-session-role]")).toBeNull();
    const card = await hoverCard(screen.getAllByTestId("team-tree-node")[0]!);
    expect(card).toMatchObject({ pill: null, label: null, teams: [] });
  });

  it("only the session that leads a team, is in none and has no role is Main", async () => {
    // A role-less session inside a team is a member, not the main chat; a
    // session with a role keeps its own word however many teams it leads.
    mount(async () => ({
      ok: true,
      payload: {
        tree: {
          rootKey: ROOT,
          rows: [
            arcRows[0]!,
            { ...row(HELPER, 1, ROOT), arcTeam: "team-7c41", arcTeamsLed: ["team-a1b2"] },
            { ...row(OTHER, 1, ROOT), sessionRole: "worker", arcTeamsLed: ["team-e5f6"] },
            { ...row(DEEP, 2, HELPER), arcTeamsLed: [] },
          ],
          truncated: false,
        },
      },
    }));
    await waitFor(() => expect(screen.getAllByTestId("team-tree-node")).toHaveLength(4));
    expect(nodeKeys()).toEqual([`${ROOT}, Main`, HELPER, `${OTHER}, Worker`, DEEP]);
  });
});
