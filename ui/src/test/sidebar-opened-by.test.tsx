/** @vitest-environment jsdom */

/**
 * An open helper's parent goes UNDER its row, as "Opened by <parent>"
 * (operator ruling, 2026-10-13).
 *
 * The case that raised it, on mai: REMOVE NOTES, a helper chat that the
 * coordinator job "Build GitHub Email Triage Flow" opened, is pinned directly
 * under INTERRUPT TESTING, and its root is not in the list. The team then
 * hangs off REMOVE NOTES's own row, and the parent chain used to be drawn
 * ABOVE that row, indented, with an up-chevron: it landed between the two
 * pins and read as INTERRUPT TESTING's child, which it has nothing to do with.
 * The parent now sits under the row it belongs to, before its helpers; where
 * the root IS listed, the root keeps its tree as before.
 *
 * Mounted through the real pinned block, the real anchor decision
 * (sidebarTeamAnchor) and the real team rows, wired the way the sidebar's
 * teamRowsFor wires them; SidebarRecentChats itself is too heavy to mount.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PinnedChatsSection } from "@/components/sidebar/recent-chats/PinnedChatsSection";
import { sidebarTeamAnchor } from "@/components/sidebar/recent-chats/SidebarRecentChats";
import { SidebarTeamRows } from "@/components/sidebar/recent-chats/SidebarTeamRows";
import type { ChatRowContext } from "@/components/sidebar/recent-chats/ChatRow";
import type { SessionTeam, SessionTeamRow } from "@/hooks/useSessionTeam";
import type { TaggedSessionRow } from "@/monitors/hooks";
import { chatSession, installRowStubs } from "./helpers/sidebar-chat-rows";

beforeEach(() => installRowStubs());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ROOT_KEY = "agent:main:flowdown-realworld-postfix-20260730-174115";
const JOB_KEY = "agent:coordinator:subagent:job-0811a392-c7374b95";
const REMOVE_KEY = "agent:main:subagent:a2a-42a207ea-56fe-4745-9435-0aca870e90b5";

function member(over: Partial<SessionTeamRow> & { key: string }): SessionTeamRow {
  return {
    agentId: over.key.split(":")[1] ?? "main",
    depth: 0,
    childKeys: [],
    role: "child",
    rootKey: ROOT_KEY,
    lastActiveAt: "2026-10-13T09:00:00.000Z",
    messageCount: 4,
    ...over,
  };
}

const ROOT = member({ key: ROOT_KEY, displayName: "Build the existing github-email-triage flow", depth: 0, role: "root" });
const JOB = member({ key: JOB_KEY, displayName: "Build GitHub Email Triage Flow", depth: 1, parentKey: ROOT_KEY });
const REMOVE = member({ key: REMOVE_KEY, displayName: "REMOVE NOTES", depth: 2, parentKey: JOB_KEY });
const HELPERS = ["Frank is running a test harness", "Standing instruction from Frank"].map((title, i) =>
  member({ key: `agent:flowdown-compiler:subagent:a2a-${i}`, displayName: title, depth: 3, parentKey: REMOVE_KEY }),
);

/** REMOVE NOTES's team after the lineage re-stamp: the true root first. */
const REMOVE_TEAM: SessionTeam = {
  rootKey: ROOT_KEY,
  depthMax: 3,
  leads: [ROOT, JOB],
  current: REMOVE,
  helpers: { active: HELPERS, moreCount: 0 },
  totalHelpers: HELPERS.length,
};

/** The same team as mai's catalogue holds it today: one level short, the
 *  job chat taken for the root. The UI must place it the same way. */
const REMOVE_TEAM_STALE: SessionTeam = {
  rootKey: JOB_KEY,
  depthMax: 2,
  leads: [{ ...JOB, rootKey: JOB_KEY }],
  current: { ...REMOVE, depth: 1, rootKey: JOB_KEY },
  helpers: { active: HELPERS.map((row) => ({ ...row, depth: 2, rootKey: JOB_KEY })), moreCount: 0 },
  totalHelpers: HELPERS.length,
};

const INTERRUPT_PIN = chatSession("agent:main:aa:342aa2c2-90ef-49d7-a50f-fbc83c798b95", "INTERRUPT TESTING", { isPinned: true } as never);
const REMOVE_PIN = chatSession(REMOVE_KEY, "REMOVE NOTES", { isPinned: true } as never);

function rowContext(activeKey: string, parentKey: string | null, openSession = vi.fn()): ChatRowContext {
  return {
    activeKey,
    parentKey,
    activeKeyLookup: new Set<string>(),
    liveCallKeys: new Set<string>(),
    effectivePinnedKeys: new Set<string>(),
    selectedKeys: new Set<string>(),
    busyKeys: new Set<string>(),
    draggedChatKeys: [],
    selectionMode: false,
    selectionActions: [],
    rename: { editingKey: null, value: "", inputRef: { current: null }, setValue: vi.fn(), onKeyDown: vi.fn(), onBlur: vi.fn() },
    menuClosedAtRef: { current: 0 },
    folderActionFor: () => ({ key: "folder-picker", label: "Move to folder…", disabled: true }),
    projectActionFor: () => ({ key: "project-picker", label: "Move to project…", disabled: true }),
    canDragChat: () => false,
    beginChatDrag: vi.fn(),
    setDraggedChatKeys: vi.fn(),
    onMenuAction: vi.fn(),
    openSession,
    beginSelectionMode: vi.fn(async () => {}),
    selectChat: vi.fn(),
    cancelSelection: vi.fn(),
    clickSelection: vi.fn(),
    beginSelectionDrag: vi.fn(),
    continueSelectionDrag: vi.fn(),
    beginSelectionLongPress: vi.fn(),
    moveSelectionLongPress: vi.fn(),
    takeLongPressContextMenu: vi.fn(() => false),
    takeLongPressClick: vi.fn(() => false),
    projectOrganisation: true,
  };
}

/** The pinned block with the open chat's team wired as SidebarRecentChats
 *  wires it: the anchor from the listed keys, the team rows under the anchor. */
function renderPins({
  pins,
  openKey,
  team,
  rootTeam = null,
  helpersFolded = false,
}: {
  pins: TaggedSessionRow[];
  openKey: string;
  team: SessionTeam;
  rootTeam?: SessionTeam | null;
  helpersFolded?: boolean;
}) {
  const activeKey = openKey.toLowerCase();
  const anchor = sidebarTeamAnchor(activeKey, team, new Set(pins.map((pin) => pin.key.toLowerCase())));
  const openSession = vi.fn();
  const teamRowsFor = (sessionKey: string) => (sessionKey.toLowerCase() !== anchor.anchorKey ? null : (
    <SidebarTeamRows
      team={team}
      rootTeam={anchor.parentKey ? rootTeam : undefined}
      currentKey={anchor.parentKey ? activeKey : undefined}
      helpersFolded={helpersFolded}
      onOpen={openSession}
    />
  ));
  render(
    <MemoryRouter>
      <PinnedChatsSection
        rowCtx={rowContext(activeKey, anchor.parentKey, openSession)}
        pinnedSessions={pins}
        pinKeysInOrder={pins.map((pin) => pin.key)}
        visiblePins={pins}
        draggedUnpinnedChatKeys={[]}
        pinnedDropTarget={null}
        setPinnedDropTarget={vi.fn()}
        pinnedModeLabel="All"
        nextPinnedMode="minimized"
        folders={{ pinnedMode: "expanded", pinnedOrder: [], setPinnedMode: vi.fn(), setPinnedOrder: vi.fn() } as never}
        filterAgentName=""
        pinChats={vi.fn(async () => {})}
        pinnedPositionActions={() => []}
        clearSelection={vi.fn()}
        selectionBusyAction={null}
        teamRowsFor={teamRowsFor}
        parentKey={anchor.parentKey}
      />
    </MemoryRouter>,
  );
  return { anchor, openSession };
}

/** Every row the sidebar draws, top to bottom: a list row by its title, a
 *  team row by its kind and its text. */
function drawnRows(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-sidebar-navigation-row]")].map((el) => {
    const testId = el.getAttribute("data-testid");
    if (testId) return `${testId.replace("team-row-", "")}: ${el.textContent}`;
    return `row: ${el.querySelector("button[title]")?.getAttribute("title") ?? "?"}`;
  });
}

describe("a pinned helper whose root is not listed", () => {
  it.each([
    ["after the lineage re-stamp", REMOVE_TEAM],
    ["with mai's stale lineage", REMOVE_TEAM_STALE],
  ])("draws Opened by <parent> under its own row, never a row between it and the pin above (%s)", (_case, team) => {
    const { anchor } = renderPins({ pins: [INTERRUPT_PIN, REMOVE_PIN], openKey: REMOVE_KEY, team });

    // The team hangs off the pinned helper's own row: no stand-in, no parent mark.
    expect(anchor).toEqual({ anchorKey: REMOVE_KEY.toLowerCase(), parentKey: null, standIn: null });
    expect(drawnRows()).toEqual([
      "row: INTERRUPT TESTING",
      "row: REMOVE NOTES",
      "opener: Opened by Build GitHub Email Triage Flow",
      "helper: Frank is running a test harness",
      "helper: Standing instruction from Frank",
    ]);
    // Nothing of the old lead chain is left: no lead rows, no up-chevron.
    expect(screen.queryAllByTestId("team-row-lead")).toHaveLength(0);
    expect(document.querySelectorAll("[data-testid^='team-row-'] svg")).toHaveLength(0);
  });

  it("styles the line as a team row: muted label, the parent's name as the link, no glyph, at the helpers' level", () => {
    renderPins({ pins: [INTERRUPT_PIN, REMOVE_PIN], openKey: REMOVE_KEY, team: REMOVE_TEAM });

    const opener = screen.getByTestId("team-row-opener");
    expect(opener.tagName).toBe("BUTTON");
    expect(opener).toHaveAttribute("type", "button");
    expect(opener).toHaveAttribute("title", "Opened by Build GitHub Email Triage Flow");
    expect(opener.className).toContain("text-[12px]");
    expect(opener.className).toContain("text-muted-foreground");
    expect(opener).not.toHaveAttribute("aria-current");
    const label = opener.querySelector("[data-team-row-label]");
    expect(label?.textContent).toBe("Opened by");
    // Dimmed through the colour, never opacity (ClearType, private-repo/1p/plans/ui-shell/ ruling 4).
    expect(label?.className).toContain("color-mix(in_srgb,currentColor_70%,transparent)");
    expect(label?.className).not.toMatch(/opacity-/);
    expect(opener.querySelector("svg")).toBeNull();
    // Indented with the open chat's helpers, under the open chat's title (relative depth 1).
    const helper = screen.getAllByTestId("team-row-helper")[0]!;
    expect(opener.style.marginLeft).toBe(helper.style.marginLeft);
    expect(Number.parseInt(opener.style.marginLeft, 10)).toBe(51);
    expect(opener.style.width).toBe("calc(100% - 51px)");
    expect(screen.getByTestId("sidebar-team-guide").style.left).toBe("28px");
  });

  it("opens the parent through the sidebar's own opener", () => {
    const { openSession } = renderPins({ pins: [INTERRUPT_PIN, REMOVE_PIN], openKey: REMOVE_KEY, team: REMOVE_TEAM });

    const opener = screen.getByTestId("team-row-opener");
    expect(opener).toHaveAttribute("data-sidebar-navigation-row");
    fireEvent.click(opener);
    expect(openSession).toHaveBeenCalledWith(JOB_KEY, opener);
  });

  it("keeps the Opened by line and drops the vertical guide when the helper list is folded away", () => {
    renderPins({ pins: [INTERRUPT_PIN, REMOVE_PIN], openKey: REMOVE_KEY, team: REMOVE_TEAM, helpersFolded: true });

    expect(drawnRows()).toEqual([
      "row: INTERRUPT TESTING",
      "row: REMOVE NOTES",
      "opener: Opened by Build GitHub Email Triage Flow",
    ]);
    expect(screen.queryByTestId("sidebar-team-helpers")).toBeNull();
    expect(screen.queryByTestId("sidebar-team-guide")).toBeNull();
  });

  it("draws nothing at all around a pin that is not the open chat's anchor", () => {
    renderPins({ pins: [REMOVE_PIN, INTERRUPT_PIN], openKey: REMOVE_KEY, team: REMOVE_TEAM });

    // REMOVE NOTES first this time: its team still follows its own row, and
    // INTERRUPT TESTING, below it, has nothing of its own around it.
    expect(drawnRows().at(-1)).toBe("row: INTERRUPT TESTING");
    expect(drawnRows()[0]).toBe("row: REMOVE NOTES");
    expect(drawnRows()[1]).toBe("opener: Opened by Build GitHub Email Triage Flow");
  });
});

describe("a helper whose root is listed", () => {
  const LEAD_KEY = "agent:main:chat:lead";
  const LEAD = member({ key: LEAD_KEY, displayName: "Lead chat", depth: 0, role: "root", rootKey: LEAD_KEY });
  const OPEN = member({ key: "agent:main:subagent:open", displayName: "Open helper", depth: 1, parentKey: LEAD_KEY, rootKey: LEAD_KEY });
  const SIBLING = member({ key: "agent:main:subagent:sibling", displayName: "Sibling helper", depth: 1, parentKey: LEAD_KEY, rootKey: LEAD_KEY });
  const GRANDCHILD = member({ key: "agent:main:subagent:deep", displayName: "Deep helper", depth: 2, parentKey: OPEN.key, rootKey: LEAD_KEY });
  const openTeam: SessionTeam = {
    rootKey: LEAD_KEY,
    depthMax: 2,
    leads: [LEAD],
    current: OPEN,
    helpers: { active: [GRANDCHILD], moreCount: 0 },
    totalHelpers: 1,
  };
  const rootTeam: SessionTeam = {
    rootKey: LEAD_KEY,
    depthMax: 2,
    leads: [],
    current: LEAD,
    helpers: { active: [OPEN, SIBLING], moreCount: 0 },
    totalHelpers: 3,
  };
  const LEAD_PIN = chatSession(LEAD_KEY, "Lead chat", { isPinned: true } as never);
  const OPEN_PIN = chatSession(OPEN.key, "Open helper", { isPinned: true } as never);

  it("keeps the tree under the root's row, with no Opened by line anywhere", () => {
    const { anchor } = renderPins({
      pins: [LEAD_PIN, INTERRUPT_PIN, OPEN_PIN],
      openKey: OPEN.key,
      team: openTeam,
      rootTeam,
    });

    expect(anchor).toEqual({ anchorKey: LEAD_KEY, parentKey: LEAD_KEY, standIn: null });
    expect(drawnRows()).toEqual([
      "row: Lead chat",
      "helper: Open helper",
      "helper: Deep helper",
      "helper: Sibling helper",
      "row: INTERRUPT TESTING",
      "row: Open helper",
    ]);
    expect(screen.queryByTestId("team-row-opener")).toBeNull();
    // The root is marked as the parent, the open helper is current in the tree.
    const leadRow = screen.getByTitle("Lead chat").closest("[data-sidebar-navigation-row]");
    expect(leadRow).toHaveAttribute("data-sidebar-navigation-parent", "true");
    const current = screen.getAllByTestId("team-row-helper").filter((el) => el.getAttribute("aria-current") === "page");
    expect(current.map((el) => el.textContent)).toEqual(["Open helper"]);
  });
});

describe("where the team hangs (sidebarTeamAnchor)", () => {
  const listed = (...keys: string[]) => new Set(keys.map((key) => key.toLowerCase()));

  it("on a stand-in for the root when neither the root nor the helper is listed", () => {
    const anchor = sidebarTeamAnchor(REMOVE_KEY.toLowerCase(), REMOVE_TEAM, listed(INTERRUPT_PIN.key));
    expect(anchor.anchorKey).toBe(ROOT_KEY.toLowerCase());
    expect(anchor.parentKey).toBe(ROOT_KEY.toLowerCase());
    expect(anchor.standIn?.key).toBe(ROOT_KEY);
  });

  it("on the root's row when it is listed, even with the helper pinned", () => {
    const anchor = sidebarTeamAnchor(REMOVE_KEY.toLowerCase(), REMOVE_TEAM, listed(ROOT_KEY, REMOVE_KEY));
    expect(anchor).toEqual({ anchorKey: ROOT_KEY.toLowerCase(), parentKey: ROOT_KEY.toLowerCase(), standIn: null });
  });

  it("on the open chat's own row when it is a root", () => {
    const rootTeamOnly: SessionTeam = { ...REMOVE_TEAM, leads: [], current: ROOT };
    const anchor = sidebarTeamAnchor(ROOT_KEY.toLowerCase(), rootTeamOnly, listed());
    expect(anchor).toEqual({ anchorKey: ROOT_KEY.toLowerCase(), parentKey: null, standIn: null });
  });
});
