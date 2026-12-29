import { readFileSync } from "node:fs";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { ShowHelpersButton, hasTeamLevels } from "@/components/chat/ShowHelpersButton";
import { teamMembers } from "@/components/chat/AgentSlider";
import { layoutTeam } from "@/components/chat/TeamTreeModal";
import { SidebarFilterMenu } from "@/components/sidebar/recent-chats/SidebarFilterMenu";
import { PinnedChatsSection } from "@/components/sidebar/recent-chats/PinnedChatsSection";
import type { ChatRowContext } from "@/components/sidebar/recent-chats/ChatRow";
import {
  SIDEBAR_DEFAULT_HELPER_LIMIT,
  SidebarTeamRows,
  rootAnchoredRows,
} from "@/components/sidebar/recent-chats/SidebarTeamRows";
import { inheritTeam, sidebarTeamQueryOptions } from "@/components/sidebar/recent-chats/SidebarRecentChats";
import { chatSession } from "./helpers/sidebar-chat-rows";
import { hasTeam, type SessionTeam, type SessionTeamRow } from "@/hooks/useSessionTeam";
import { DEFAULT_SIDEBAR_FILTER } from "@/lib/sidebarFilter";
import { TooltipProvider } from "@/components/ui/tooltip";
import { GatewayContext } from "@/gateway/store";

function row(over: Partial<SessionTeamRow> = {}): SessionTeamRow {
  return {
    key: "agent:main:chat:lead",
    agentId: "main",
    displayName: "Lead chat",
    depth: 0,
    childKeys: [],
    role: "root",
    rootKey: "agent:main:chat:lead",
    lastActiveAt: "2026-09-15T11:00:00.000Z",
    messageCount: 3,
    ...over,
  };
}

function team(over: Partial<SessionTeam> = {}): SessionTeam {
  return {
    rootKey: "agent:main:chat:lead",
    depthMax: 0,
    leads: [],
    current: row(),
    helpers: { active: [], moreCount: 0 },
    totalHelpers: 0,
    ...over,
  };
}

const HELPER = row({
  key: "agent:main:subagent:a",
  displayName: "Helper A",
  depth: 1,
  role: "child",
  parentKey: "agent:main:chat:lead",
});

describe("the Show helpers icon", () => {
  it("is hidden for a chat with no team", () => {
    // An icon that opens an empty modal is worse than no icon.
    render(<TooltipProvider><ShowHelpersButton team={team()} onOpen={() => {}} /></TooltipProvider>);
    expect(screen.queryByTestId("show-helpers-button")).toBeNull();
  });

  it("is hidden for a plain parent and child: two levels are the strip's job", () => {
    render(<TooltipProvider><ShowHelpersButton
        team={team({ totalHelpers: 1, depthMax: 1, helpers: { active: [HELPER], moreCount: 0 } })}
        onOpen={() => {}}
      /></TooltipProvider>);
    expect(screen.queryByTestId("show-helpers-button")).toBeNull();
  });

  it("is shown once the team has three or more levels, from any chat in it", () => {
    render(<TooltipProvider><ShowHelpersButton team={team({ leads: [row()], current: HELPER, depthMax: 2 })} onOpen={() => {}} /></TooltipProvider>);
    expect(screen.getByTestId("show-helpers-button")).toBeTruthy();
    expect(hasTeamLevels(team({ depthMax: 1 }))).toBe(false);
    expect(hasTeamLevels(team({ depthMax: 2 }))).toBe(true);
    expect(hasTeamLevels(null)).toBe(false);
  });

  it("hasTeam agrees with what the icon does", () => {
    expect(hasTeam(team())).toBe(false);
    expect(hasTeam(null)).toBe(false);
    expect(hasTeam(team({ totalHelpers: 2 }))).toBe(true);
    expect(hasTeam(team({ leads: [row()] }))).toBe(true);
  });

  it("uses the What's happening label when wired with the organisation pop-up", () => {
    const gw = {
      status: "connected",
      request: vi.fn(async () => ({ ok: true, payload: { ok: true, rootKey: HELPER.key, sessions: [], divisions: [], truncated: false } })),
      on: () => () => {},
    };
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={gw as unknown as React.ContextType<typeof GatewayContext>}>
          <TooltipProvider>
            <ShowHelpersButton
              team={team({ leads: [row()], current: HELPER, depthMax: 2 })}
              popup={{ open: false, onOpenChange: () => {}, sessionKey: HELPER.key }}
            />
          </TooltipProvider>
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    expect(screen.getByTestId("show-helpers-button").getAttribute("aria-label")).toBe("What's happening");
  });
});

describe("the sidebar slide-open", () => {
  it("draws no Opened by line for a chat with no leads", () => {
    const { container } = render(
      <MemoryRouter>
        <SidebarTeamRows team={team()} />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId("team-row-opener")).toBeNull();
    expect(container.firstChild).toBeNull();
  });

  it("names the chat that opened it on one Opened by line, not the whole chain (sidebar-opened-by)", () => {
    const rootLead = row({ key: "agent:main:chat:root", displayName: "Root" });
    const midLead = row({ key: "agent:main:subagent:mid", displayName: "Mid", depth: 1, role: "child" });
    render(
      <MemoryRouter>
        <SidebarTeamRows team={team({ leads: [rootLead, midLead], current: row({ key: "agent:main:subagent:x", depth: 2 }) })} />
      </MemoryRouter>,
    );
    const rows = screen.getAllByTestId("team-row-opener");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toBe("Opened by Mid");
  });

  it("renders active helpers below and counts the rest behind More helpers", () => {
    render(
      <MemoryRouter>
        <SidebarTeamRows
          team={team({ helpers: { active: [HELPER], moreCount: 7 }, totalHelpers: 8 })}
        />
      </MemoryRouter>,
    );
    expect(screen.getAllByTestId("team-row-helper")).toHaveLength(1);
    expect(screen.getByTestId("sidebar-team-more-helpers").textContent).toContain("7");
  });

  it("opens a helper through the sidebar's own opener when given one, with the row element", () => {
    const onOpen = vi.fn();
    render(
      <MemoryRouter>
        <SidebarTeamRows
          team={team({ helpers: { active: [HELPER], moreCount: 0 }, totalHelpers: 1 })}
          onOpen={onOpen}
        />
      </MemoryRouter>,
    );
    const rowEl = screen.getByTestId("team-row-helper");
    expect(rowEl.getAttribute("data-sidebar-navigation-row")).not.toBeNull();
    fireEvent.click(rowEl);
    expect(onOpen).toHaveBeenCalledWith(HELPER.key, rowEl);
  });

  it("marks helper rows with the agent's real avatar and no icon", () => {
    const agents = [
      { id: "main", name: "Main", identity: { avatarUrl: "https://cdn.example/real-main.png" } },
    ] as unknown as import("@/monitors/agents").AgentEntry[];
    const { container } = render(
      <MemoryRouter>
        <SidebarTeamRows
          team={team({ helpers: { active: [HELPER], moreCount: 0 }, totalHelpers: 1 })}
          agents={agents}
        />
      </MemoryRouter>,
    );
    expect(container.querySelector(".lucide-bot")).toBeNull();
    expect(container.querySelector(".lucide-chevron-down")).toBeNull();
    expect(container.querySelector("img")?.getAttribute("src")).toContain("real-main.png");
  });

  describe("anchored on the root while a helper is open", () => {
    const ROOT = row();
    const SIBLING = row({ key: "agent:main:subagent:b", displayName: "Helper B", depth: 1, role: "child", parentKey: ROOT.key });
    const GRANDCHILD = row({ key: "agent:main:subagent:a:1", displayName: "Deep", depth: 2, role: "child", parentKey: HELPER.key });
    const rootTeam = team({ depthMax: 1, helpers: { active: [HELPER, SIBLING], moreCount: 3 }, totalHelpers: 5 });

    it("keeps the root's helper list open with the open helper highlighted, and its helpers under it", () => {
      const helperTeam = team({ leads: [ROOT], current: HELPER, helpers: { active: [GRANDCHILD], moreCount: 0 }, totalHelpers: 1 });
      const { rows, moreCount } = rootAnchoredRows(helperTeam, rootTeam, HELPER.key.toUpperCase());
      expect(rows.map((r) => [r.row.key, r.current])).toEqual([
        [HELPER.key, true],
        [GRANDCHILD.key, false],
        [SIBLING.key, false],
      ]);
      expect(moreCount).toBe(3);
    });

    it("expands the path to a deeper helper under the level-one helper it hangs off", () => {
      const deepTeam = team({ leads: [ROOT, HELPER], current: GRANDCHILD, helpers: { active: [], moreCount: 0 } });
      const { rows } = rootAnchoredRows(deepTeam, rootTeam, GRANDCHILD.key);
      expect(rows.map((r) => [r.row.key, r.current])).toEqual([
        [HELPER.key, false],
        [GRANDCHILD.key, true],
        [SIBLING.key, false],
      ]);
    });

    it("shows a quiet path step after the active ones and takes it out of the count", () => {
      const quiet = row({ key: "agent:main:subagent:old", displayName: "Old", depth: 1, role: "child", parentKey: ROOT.key });
      const quietTeam = team({ leads: [ROOT], current: quiet, helpers: { active: [], moreCount: 0 } });
      const { rows, moreCount } = rootAnchoredRows(quietTeam, rootTeam, quiet.key);
      expect(rows.map((r) => r.row.key)).toEqual([HELPER.key, SIBLING.key, quiet.key]);
      expect(rows[2]?.current).toBe(true);
      expect(moreCount).toBe(2);
    });

    it("draws no Opened by line under the root, and the current row with aria-current", () => {
      const helperTeam = team({ leads: [ROOT], current: HELPER, helpers: { active: [], moreCount: 0 } });
      render(
        <MemoryRouter>
          <SidebarTeamRows team={helperTeam} rootTeam={rootTeam} currentKey={HELPER.key} />
        </MemoryRouter>,
      );
      expect(screen.queryByTestId("team-row-opener")).toBeNull();
      const current = screen.getAllByTestId("team-row-helper").filter((el) => el.getAttribute("aria-current") === "page");
      expect(current).toHaveLength(1);
      expect(current[0]?.textContent).toContain("Helper A");
      expect(screen.getByTestId("sidebar-team-more-helpers").textContent).toContain("3");
    });

    // The operator's own family (mai, 2026-09-18): their chat, a job chat
    // under it (HELPER here), and the four helpers that job spawned. Selecting
    // one of the four used to leave it alone on its level: the root's team
    // names the job chat, not its children, so the siblings had nowhere to
    // come from ("when i click a child of a parent item, all the other
    // children disappear - they should remain").
    const HAIKU = [1, 2, 3, 4].map((n) => row({
      key: `agent:main:subagent:a:haiku-${n}`,
      displayName: `Haiku ${n}`,
      depth: 2,
      role: "child",
      parentKey: HELPER.key,
    }));
    const leadTeam = team({
      leads: [ROOT],
      current: HELPER,
      depthMax: 2,
      helpers: { active: HAIKU, moreCount: 0 },
      totalHelpers: 4,
    });
    const haikuTeam = team({ leads: [ROOT, HELPER], current: HAIKU[1], depthMax: 2 });

    it("keeps a deeper helper's whole level open, the selected one highlighted in it", () => {
      const { rows, moreCount } = rootAnchoredRows(haikuTeam, rootTeam, HAIKU[1]!.key.toUpperCase(), leadTeam);
      expect(rows.map((r) => [r.row.key, r.current])).toEqual([
        [HELPER.key, false],
        [HAIKU[0]!.key, false],
        [HAIKU[1]!.key, true],
        [HAIKU[2]!.key, false],
        [HAIKU[3]!.key, false],
        [SIBLING.key, false],
      ]);
      // The root's own tail is untouched by the level below it.
      expect(moreCount).toBe(3);
    });

    it("renders that level as rows under the lead, with the open one marked", () => {
      render(
        <MemoryRouter>
          <SidebarTeamRows
            team={haikuTeam}
            rootTeam={rootTeam}
            leadTeam={leadTeam}
            currentKey={HAIKU[1]!.key}
          />
        </MemoryRouter>,
      );
      const rendered = screen.getAllByTestId("team-row-helper").map((el) => el.textContent);
      for (const name of ["Haiku 1", "Haiku 2", "Haiku 3", "Haiku 4"]) {
        expect(rendered.some((text) => text?.includes(name))).toBe(true);
      }
      const current = screen.getAllByTestId("team-row-helper")
        .filter((el) => el.getAttribute("aria-current") === "page");
      expect(current).toHaveLength(1);
      expect(current[0]?.textContent).toContain("Haiku 2");
    });

    it("keeps the selected helper's own helpers under it, inside its level", () => {
      const deeper = row({
        key: "agent:main:subagent:a:haiku-2:1",
        displayName: "Deeper",
        depth: 3,
        role: "child",
        parentKey: HAIKU[1]!.key,
      });
      const withOwn = team({
        leads: [ROOT, HELPER],
        current: HAIKU[1],
        depthMax: 3,
        helpers: { active: [deeper], moreCount: 0 },
      });
      const { rows } = rootAnchoredRows(withOwn, rootTeam, HAIKU[1]!.key, leadTeam);
      expect(rows.map((r) => r.row.key)).toEqual([
        HELPER.key,
        HAIKU[0]!.key,
        HAIKU[1]!.key,
        deeper.key,
        HAIKU[2]!.key,
        HAIKU[3]!.key,
        SIBLING.key,
      ]);
    });

    it("puts a selection its lead's active window has lost at the end of the level", () => {
      const quiet = row({
        key: "agent:main:subagent:a:haiku-old",
        displayName: "Haiku 0",
        depth: 2,
        role: "child",
        parentKey: HELPER.key,
      });
      const quietTeam = team({ leads: [ROOT, HELPER], current: quiet, depthMax: 2 });
      const { rows } = rootAnchoredRows(quietTeam, rootTeam, quiet.key, leadTeam);
      expect(rows.map((r) => [r.row.key, r.current])).toEqual([
        [HELPER.key, false],
        [HAIKU[0]!.key, false],
        [HAIKU[1]!.key, false],
        [HAIKU[2]!.key, false],
        [HAIKU[3]!.key, false],
        [quiet.key, true],
        [SIBLING.key, false],
      ]);
    });

    it("ignores a team that is not the selection's lead, and shows the path alone", () => {
      // The hook still holds the last lead's answer while a new one is in
      // flight; another family's helpers under this lead would be worse than
      // none.
      const otherTeam = team({ leads: [ROOT], current: SIBLING, helpers: { active: [GRANDCHILD], moreCount: 0 } });
      const { rows } = rootAnchoredRows(haikuTeam, rootTeam, HAIKU[1]!.key, otherTeam);
      expect(rows.map((r) => r.row.key)).toEqual([HELPER.key, HAIKU[1]!.key, SIBLING.key]);
    });

    it("hands a sibling one level down its team before its own answer lands", () => {
      // Clicking a sibling in that level is a move the list only allows now
      // that the level is whole; without the lead's team in hand it would
      // blank the family for a frame and paint it back.
      const across = inheritTeam(haikuTeam, rootTeam, HAIKU[2]!.key, leadTeam);
      expect(across?.leads.map((r) => r.key)).toEqual([ROOT.key, HELPER.key]);
      expect(across?.current?.key).toBe(HAIKU[2]!.key);
    });

    it("shows the path alone while the root's team is still loading", () => {
      const helperTeam = team({ leads: [ROOT], current: HELPER, helpers: { active: [GRANDCHILD], moreCount: 0 } });
      render(
        <MemoryRouter>
          <SidebarTeamRows team={helperTeam} rootTeam={null} currentKey={HELPER.key} />
        </MemoryRouter>,
      );
      expect(screen.getAllByTestId("team-row-helper").map((el) => el.textContent)).toEqual(
        expect.arrayContaining([expect.stringContaining("Helper A"), expect.stringContaining("Deep")]),
      );
      expect(screen.queryByTestId("sidebar-team-more-helpers")).toBeNull();
    });
  });

  it("gives a just-opened chat a team from the teams in hand before its own answer lands", () => {
    const ROOT = row();
    const SIBLING = row({ key: "agent:main:subagent:b", displayName: "Helper B", depth: 1, role: "child", parentKey: ROOT.key });
    const GRANDCHILD = row({ key: "agent:main:subagent:a:1", displayName: "Deep", depth: 2, role: "child", parentKey: HELPER.key });
    const rootTeam = team({ depthMax: 2, helpers: { active: [HELPER, SIBLING], moreCount: 0 }, totalHelpers: 3 });
    const helperTeam = team({ leads: [ROOT], current: HELPER, helpers: { active: [GRANDCHILD], moreCount: 0 } });
    const deepTeam = team({ leads: [ROOT, HELPER], current: GRANDCHILD });

    // Root -> helper (the previous team names it; key case is immaterial).
    const down = inheritTeam(rootTeam, null, HELPER.key.toUpperCase());
    expect(down?.leads.map((r) => r.key)).toEqual([ROOT.key]);
    expect(down?.current?.key).toBe(HELPER.key);
    expect(down?.helpers.active).toEqual([]);
    // Helper -> its own helper: the chain grows by one.
    expect(inheritTeam(helperTeam, null, GRANDCHILD.key)?.leads.map((r) => r.key)).toEqual([ROOT.key, HELPER.key]);
    // Deep -> back up to the helper: the chain shrinks to the root.
    const up = inheritTeam(deepTeam, null, HELPER.key);
    expect(up?.leads.map((r) => r.key)).toEqual([ROOT.key]);
    expect(up?.current?.key).toBe(HELPER.key);
    // Helper -> sibling: only the root's team names it.
    expect(inheritTeam(helperTeam, null, SIBLING.key)).toBeNull();
    expect(inheritTeam(helperTeam, rootTeam, SIBLING.key)?.current?.key).toBe(SIBLING.key);
    // Nothing in hand names it.
    expect(inheritTeam(rootTeam, rootTeam, "agent:main:chat:other")).toBeNull();
    expect(inheritTeam(null, null, HELPER.key)).toBeNull();
  });

  it("omits More helpers when nothing is behind it", () => {
    render(
      <MemoryRouter>
        <SidebarTeamRows
          team={team({ helpers: { active: [HELPER], moreCount: 0 }, totalHelpers: 1 })}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId("sidebar-team-more-helpers")).toBeNull();
  });

  describe("four-helper default limit (T-1214)", () => {
    const ROOT = row();
    const SIX = [1, 2, 3, 4, 5, 6].map((n) =>
      row({
        key: `agent:main:subagent:h-${n}`,
        displayName: `Helper ${n}`,
        depth: 1,
        role: "child",
        parentKey: ROOT.key,
        lastActiveAt: `2026-12-14T1${6 - n}:00:00.000Z`,
      }),
    );

    it("requests at most 4 helpers by default and all helpers once revealed", () => {
      expect(SIDEBAR_DEFAULT_HELPER_LIMIT).toBe(4);
      expect(sidebarTeamQueryOptions(false)).toEqual({ allHelpers: true, helperLimit: 4 });
      expect(sidebarTeamQueryOptions(true)).toEqual({ allHelpers: true });
    });

    it("caps at 4 helpers by default and counts active overflow plus moreCount behind More helpers", () => {
      const onShowAllHelpers = vi.fn();
      render(
        <MemoryRouter>
          <SidebarTeamRows
            team={team({ helpers: { active: SIX, moreCount: 2 }, totalHelpers: 8 })}
            onShowAllHelpers={onShowAllHelpers}
          />
        </MemoryRouter>,
      );
      const rendered = screen.getAllByTestId("team-row-helper").map((el) => el.textContent);
      expect(rendered).toEqual(["Helper 1", "Helper 2", "Helper 3", "Helper 4"]);
      const more = screen.getByTestId("sidebar-team-more-helpers");
      expect(more.textContent).toBe("More helpers (4)");
      fireEvent.click(more);
      expect(onShowAllHelpers).toHaveBeenCalledTimes(1);
    });

    it("shows all helpers in place once revealed", () => {
      render(
        <MemoryRouter>
          <SidebarTeamRows
            team={team({ helpers: { active: SIX, moreCount: 0 }, totalHelpers: 6 })}
            helpersRevealed
          />
        </MemoryRouter>,
      );
      expect(screen.getAllByTestId("team-row-helper").map((el) => el.textContent)).toEqual([
        "Helper 1",
        "Helper 2",
        "Helper 3",
        "Helper 4",
        "Helper 5",
        "Helper 6",
      ]);
      expect(screen.queryByTestId("sidebar-team-more-helpers")).toBeNull();
    });

    it("shows no More helpers row for fewer than 4 or exactly 4 helpers", () => {
      for (const count of [3, 4]) {
        const { unmount } = render(
          <MemoryRouter>
            <SidebarTeamRows
              team={team({ helpers: { active: SIX.slice(0, count), moreCount: 0 }, totalHelpers: count })}
            />
          </MemoryRouter>,
        );
        expect(screen.getAllByTestId("team-row-helper")).toHaveLength(count);
        expect(screen.queryByTestId("sidebar-team-more-helpers")).toBeNull();
        unmount();
      }
    });

    it("keeps a selected helper beyond the top 4 visible and drops More helpers by one", () => {
      const rootTeam = team({ depthMax: 1, helpers: { active: SIX, moreCount: 0 }, totalHelpers: 6 });
      const selected = SIX[4]!;
      const selectedTeam = team({ leads: [ROOT], current: selected, helpers: { active: [], moreCount: 0 } });
      const { rows, moreCount } = rootAnchoredRows(selectedTeam, rootTeam, selected.key);
      expect(rows.map((r) => [r.row.key, r.current])).toEqual([
        [SIX[0]!.key, false],
        [SIX[1]!.key, false],
        [SIX[2]!.key, false],
        [SIX[3]!.key, false],
        [selected.key, true],
      ]);
      expect(moreCount).toBe(1);

      render(
        <MemoryRouter>
          <SidebarTeamRows team={selectedTeam} rootTeam={rootTeam} currentKey={selected.key} />
        </MemoryRouter>,
      );
      const current = screen.getAllByTestId("team-row-helper").filter((el) => el.getAttribute("aria-current") === "page");
      expect(current.map((el) => el.textContent)).toEqual(["Helper 5"]);
      expect(screen.getByTestId("sidebar-team-more-helpers").textContent).toBe("More helpers (1)");
    });

    it("keeps a deeper selected helper and its ancestor outside the top 4 visible, dropping More by one", () => {
      const rootTeam = team({ depthMax: 2, helpers: { active: SIX.slice(0, 4), moreCount: 2 }, totalHelpers: 6 });
      const parentOutsideTop4 = SIX[4]!;
      const child = row({
        key: "agent:main:subagent:h-5:deep",
        displayName: "Deep child",
        depth: 2,
        role: "child",
        parentKey: parentOutsideTop4.key,
      });
      const deepTeam = team({ leads: [ROOT, parentOutsideTop4], current: child, depthMax: 2 });
      const { rows, moreCount } = rootAnchoredRows(deepTeam, rootTeam, child.key);
      expect(rows.map((r) => [r.row.key, r.current])).toEqual([
        [SIX[0]!.key, false],
        [SIX[1]!.key, false],
        [SIX[2]!.key, false],
        [SIX[3]!.key, false],
        [parentOutsideTop4.key, false],
        [child.key, true],
      ]);
      expect(moreCount).toBe(1);
    });

    it("keeps fold behaviour unchanged when a lead with more than 4 helpers is folded", () => {
      render(
        <MemoryRouter>
          <SidebarTeamRows
            team={team({ helpers: { active: SIX, moreCount: 2 }, totalHelpers: 8 })}
            helpersFolded
          />
        </MemoryRouter>,
      );
      expect(screen.queryByTestId("sidebar-team-helpers")).toBeNull();
      expect(screen.queryByTestId("sidebar-team-more-helpers")).toBeNull();
      expect(screen.queryByTestId("sidebar-team-guide")).toBeNull();
    });
  });

  describe("indented helper rows and vertical dotted guide", () => {
    const ROOT = row();
    const D1 = row({ key: "agent:main:subagent:d1", displayName: "Level 1", depth: 1, role: "child", parentKey: ROOT.key });
    const D2 = row({ key: "agent:main:subagent:d2", displayName: "Level 2", depth: 2, role: "child", parentKey: D1.key });
    const D3 = row({ key: "agent:main:subagent:d3", displayName: "Level 3", depth: 3, role: "child", parentKey: D2.key });
    const D4 = row({ key: "agent:main:subagent:d4", displayName: "Level 4", depth: 4, role: "child", parentKey: D3.key });
    const D5 = row({ key: "agent:main:subagent:d5", displayName: "Level 5", depth: 5, role: "child", parentKey: D4.key });

    it("indents depth-1 helpers and More helpers under the lead title with a vertical dotted guide under the lead picture", () => {
      render(
        <MemoryRouter>
          <SidebarTeamRows
            team={team({ helpers: { active: [D1], moreCount: 11 }, totalHelpers: 12 })}
          />
        </MemoryRouter>,
      );
      const container = screen.getByTestId("sidebar-team-helpers");
      expect(container.className).toContain("relative");
      const guide = screen.getByTestId("sidebar-team-guide");
      expect(guide.parentElement).toBe(container);
      expect(guide.style.left).toBe("28px");
      expect(guide.getAttribute("aria-hidden")).toBe("true");
      expect(guide.style.backgroundSize).toBe("2px 5px");
      expect(guide.style.backgroundRepeat).toBe("repeat-y");

      const helperBtn = screen.getByTestId("team-row-helper");
      expect(helperBtn.style.marginLeft).toBe("51px");
      expect(helperBtn.style.width).toBe("calc(100% - 51px)");
      expect(helperBtn.className).toContain("px-2");
      expect(helperBtn.className).not.toContain("w-full");

      const moreBtn = screen.getByTestId("sidebar-team-more-helpers");
      expect(moreBtn.style.marginLeft).toBe("51px");
      expect(moreBtn.className).toContain("px-2");
    });

    it("steps deeper helper levels cleanly (depth 2 +22px, depth 3-4 +12px, capped at depth 4) while keeping one guide", () => {
      const rootTeam = team({ depthMax: 5, helpers: { active: [D1], moreCount: 0 }, totalHelpers: 5 });
      const deepTeam = team({
        leads: [ROOT, D1, D2, D3],
        current: D4,
        depthMax: 5,
        helpers: { active: [D5], moreCount: 0 },
        totalHelpers: 1,
      });
      render(
        <MemoryRouter>
          <SidebarTeamRows team={deepTeam} rootTeam={rootTeam} currentKey={D4.key} />
        </MemoryRouter>,
      );
      expect(screen.getAllByTestId("sidebar-team-guide")).toHaveLength(1);
      const buttons = screen.getAllByTestId("team-row-helper");
      expect(buttons.map((el) => [el.textContent, el.style.marginLeft])).toEqual([
        ["Level 1", "51px"],
        ["Level 2", "73px"],
        ["Level 3", "85px"],
        ["Level 4", "97px"],
        ["Level 5", "97px"],
      ]);
      // Selected depth-4 row stays inside its indented bounds and keeps its active tone.
      expect(buttons[3]?.getAttribute("aria-current")).toBe("page");
      expect(buttons[3]?.style.width).toBe("calc(100% - 97px)");
    });

    it("shifts guide, helpers and More helpers by a folder's indentOffset", () => {
      const rootTeam = team({ depthMax: 2, helpers: { active: [D1], moreCount: 3 }, totalHelpers: 4 });
      const helperTeam = team({ leads: [ROOT], current: D1, depthMax: 2, helpers: { active: [D2], moreCount: 0 }, totalHelpers: 1 });
      render(
        <MemoryRouter>
          <SidebarTeamRows team={helperTeam} rootTeam={rootTeam} currentKey={D1.key} indentOffset={26} />
        </MemoryRouter>,
      );
      expect(screen.getByTestId("sidebar-team-guide").style.left).toBe("54px");
      const buttons = screen.getAllByTestId("team-row-helper");
      expect(buttons.map((el) => el.style.marginLeft)).toEqual(["77px", "99px"]);
      expect(screen.getByTestId("sidebar-team-more-helpers").style.marginLeft).toBe("77px");
    });

    it("keeps Sidekick's one-line panel at its original compact indent with no vertical guide", () => {
      const rootTeam = team({ depthMax: 2, helpers: { active: [D1], moreCount: 3 }, totalHelpers: 4 });
      const helperTeam = team({ leads: [ROOT], current: D1, depthMax: 2, helpers: { active: [D2], moreCount: 0 }, totalHelpers: 1 });
      render(
        <MemoryRouter>
          <SidebarTeamRows team={helperTeam} rootTeam={rootTeam} currentKey={D1.key} oneLine />
        </MemoryRouter>,
      );
      expect(screen.queryByTestId("sidebar-team-guide")).toBeNull();
      const buttons = screen.getAllByTestId("team-row-helper");
      expect(buttons.map((el) => el.style.paddingLeft)).toEqual(["16px", "24px"]);
      expect(buttons.map((el) => el.style.marginLeft)).toEqual(["", ""]);
      expect(buttons[0]?.className).toContain("w-full");
      const moreBtn = screen.getByTestId("sidebar-team-more-helpers");
      expect(moreBtn.className).toContain("pl-4");
      expect(moreBtn.style.marginLeft).toBe("");
    });

    it("keeps the guide inside the helpers group when More helpers is opened or a pinned lead is dragged", () => {
      const leadPin = chatSession(ROOT.key, "Lead chat", { isPinned: true } as never);
      const otherPin = chatSession("agent:main:chat:other", "Other chat", { isPinned: true } as never);
      const openTeam = team({ helpers: { active: [D1, D2], moreCount: 0 }, totalHelpers: 2 });
      const ctx = {
        activeKey: ROOT.key,
        parentKey: null,
        activeKeyLookup: new Set<string>(),
        liveCallKeys: new Set<string>(),
        effectivePinnedKeys: new Set([leadPin.key, otherPin.key]),
        selectedKeys: new Set<string>(),
        busyKeys: new Set<string>(),
        draggedChatKeys: [leadPin.key],
        selectionMode: false,
        selectionActions: [],
        rename: { editingKey: null, value: "", inputRef: { current: null }, setValue: vi.fn(), onKeyDown: vi.fn(), onBlur: vi.fn() },
        menuClosedAtRef: { current: 0 },
        folderActionFor: () => ({ key: "folder-picker", label: "Move to folder…", disabled: true }),
        projectActionFor: () => ({ key: "project-picker", label: "Move to project…", disabled: true }),
        canDragChat: () => true,
        beginChatDrag: vi.fn(),
        setDraggedChatKeys: vi.fn(),
        onMenuAction: vi.fn(),
        openSession: vi.fn(),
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
      } satisfies ChatRowContext;

      render(
        <MemoryRouter>
          <PinnedChatsSection
            rowCtx={ctx}
            pinnedSessions={[leadPin, otherPin]}
            pinKeysInOrder={[leadPin.key, otherPin.key]}
            visiblePins={[leadPin, otherPin]}
            draggedUnpinnedChatKeys={[]}
            pinnedDropTarget={{ key: leadPin.key, position: "after" }}
            setPinnedDropTarget={vi.fn()}
            pinnedModeLabel="All"
            nextPinnedMode="minimized"
            folders={{ pinnedMode: "expanded", pinnedOrder: [], setPinnedMode: vi.fn(), setPinnedOrder: vi.fn() } as never}
            filterAgentName=""
            pinChats={vi.fn(async () => {})}
            pinnedPositionActions={() => []}
            clearSelection={vi.fn()}
            selectionBusyAction={null}
            teamRowsFor={(key) => (key === leadPin.key ? <SidebarTeamRows team={openTeam} helpersRevealed /> : null)}
          />
        </MemoryRouter>,
      );

      const group = screen.getByTestId("sidebar-team-helpers");
      const guide = screen.getByTestId("sidebar-team-guide");
      expect(guide.parentElement).toBe(group);
      expect(group.lastElementChild).toBe(screen.getAllByTestId("team-row-helper").at(-1));
      expect(screen.queryByTestId("sidebar-team-more-helpers")).toBeNull();
    });

    it("wires Sidekick oneLine and folder padLeft into SidebarTeamRows from SidebarRecentChats", () => {
      const source = readFileSync("src/components/sidebar/recent-chats/SidebarRecentChats.tsx", "utf8");
      expect(source).toContain("oneLine={Boolean(sidekick)}");
      expect(source).toContain("indentOffset={padLeft}");
      expect(source).toContain("{teamRowsFor(s.key, padLeft)}");
    });
  });
});

describe("the tree modal layout", () => {
  it("places the current chat between its leads and its helpers", () => {
    const layout = layoutTeam(
      team({
        leads: [row({ key: "agent:main:chat:root" })],
        current: HELPER,
        helpers: { active: [row({ key: "agent:main:subagent:deep", depth: 2, parentKey: HELPER.key })], moreCount: 0 },
      }),
    );
    const at = (key: string) => layout.nodes.find((node) => node.key === key)!;
    expect(at("agent:main:chat:root").y).toBeLessThan(at(HELPER.key).y);
    expect(at(HELPER.key).y).toBeLessThan(at("agent:main:subagent:deep").y);
  });

  it("centres each level, so a wide level does not push a lone parent off-axis", () => {
    const layout = layoutTeam(
      team({
        current: row(),
        helpers: {
          active: [
            row({ key: "a", depth: 1, parentKey: "agent:main:chat:lead" }),
            row({ key: "b", depth: 1, parentKey: "agent:main:chat:lead" }),
            row({ key: "c", depth: 1, parentKey: "agent:main:chat:lead" }),
          ],
          moreCount: 0,
        },
      }),
    );
    const current = layout.nodes.find((node) => node.key === "agent:main:chat:lead")!;
    expect(current.x).toBeCloseTo(layout.width / 2, 5);
  });
});

describe("the sidebar cog menu", () => {
  it("leaves the dot in the search box to what no chip shows, and names the whole filter all the same", () => {
    const { rerender } = render(
      <SidebarFilterMenu filter={{ chats: "participated", status: "unread" }} onChange={() => {}} onMarkAllRead={() => {}} />,
    );
    expect(screen.queryByTestId("sidebar-filter-badge")).toBeNull();
    expect(screen.getByLabelText("Filter chats (My chats · Unread)")).toBeTruthy();
    rerender(<SidebarFilterMenu filter={{ chats: "participated", status: "read" }} onChange={() => {}} onMarkAllRead={() => {}} />);
    expect(screen.getByTestId("sidebar-filter-badge")).toBeTruthy();
    // The panel has no chips, so there the dot tells of every filter.
    rerender(<SidebarFilterMenu placement="heading" filter={{ chats: "participated", status: "unread" }} onChange={() => {}} onMarkAllRead={() => {}} />);
    expect(screen.getByTestId("sidebar-filter-badge")).toBeTruthy();
  });

  it("leads with the agent, whose row closes the menu and opens the list of agents", async () => {
    const onOpenList = vi.fn();
    const menu = (agent?: { label: string; onOpenList: () => void }) => (
      <SidebarFilterMenu filter={DEFAULT_SIDEBAR_FILTER} onChange={() => {}} onMarkAllRead={() => {}} agent={agent} />
    );
    const { rerender } = render(menu({ label: "All agents", onOpenList }));
    fireEvent.click(screen.getByLabelText(/^Filter chats/));
    fireEvent.click(await screen.findByRole("button", { name: "All agents" }));
    expect(onOpenList).toHaveBeenCalledOnce();
    expect(screen.getByLabelText(/^Filter chats/)).toHaveAttribute("aria-expanded", "false");
    // Sidekick's panel picks its agent in its own header.
    rerender(menu());
    fireEvent.click(screen.getByLabelText(/^Filter chats/));
    await screen.findByRole("radio", { name: "Lead" });
    expect(screen.queryByRole("group", { name: "Agent" })).toBeNull();
  });

  it("shows no badge on the default selection, and one when off default", () => {
    const { rerender } = render(
      <SidebarFilterMenu filter={DEFAULT_SIDEBAR_FILTER} onChange={() => {}} onMarkAllRead={() => {}} />,
    );
    expect(screen.queryByTestId("sidebar-filter-badge")).toBeNull();
    rerender(
      <SidebarFilterMenu
        filter={{ chats: "helpers", status: "any" }}
        onChange={() => {}}
        onMarkAllRead={() => {}}
      />,
    );
    expect(screen.getByTestId("sidebar-filter-badge")).toBeTruthy();
  });

  it("states the active selection in words on the trigger", () => {
    render(
      <SidebarFilterMenu
        filter={{ chats: "lead", status: "unread" }}
        onChange={() => {}}
        onMarkAllRead={() => {}}
      />,
    );
    expect(screen.getByLabelText("Filter chats (Lead · Unread)")).toBeTruthy();
  });

  it("is the search box's 28px sliders button, and a heading's small glyph in the panel", () => {
    const { rerender } = render(
      <SidebarFilterMenu filter={DEFAULT_SIDEBAR_FILTER} onChange={() => {}} onMarkAllRead={() => {}} />,
    );
    const button = screen.getByLabelText(/^Filter chats/);
    expect(button).toHaveClass("h-7", "w-7", "rounded-[8px]", "text-muted-foreground");
    expect(button.querySelector("svg")).toHaveClass("lucide-sliders-horizontal", "h-4", "w-4");

    rerender(
      <SidebarFilterMenu placement="heading" filter={DEFAULT_SIDEBAR_FILTER} onChange={() => {}} onMarkAllRead={() => {}} />,
    );
    expect(screen.getByLabelText(/^Filter chats/)).not.toHaveClass("h-7");
  });

  it("offers every chat option, greys Status under All, and resets to default", async () => {
    const onChange = vi.fn();
    render(
      <SidebarFilterMenu
        filter={{ chats: "all", status: "unread" }}
        onChange={onChange}
        onMarkAllRead={() => {}}
      />,
    );
    fireEvent.click(screen.getByLabelText(/^Filter chats/));
    await screen.findByRole("radio", { name: "Lead" });

    for (const label of ["My chats", "Lead", "Helpers", "Scheduled runs", "Flow runs", "API chats", "All"]) {
      expect(screen.getByRole("radio", { name: label })).toBeTruthy();
    }
    // All means no filtering at all, so the Status axis is inert, not hidden.
    expect(screen.getByRole("radio", { name: "Unread" }).hasAttribute("disabled")).toBe(true);

    fireEvent.click(screen.getByText("Reset"));
    expect(onChange).toHaveBeenCalledWith(DEFAULT_SIDEBAR_FILTER);
  });

  it("hides Reset on the default selection", async () => {
    render(
      <SidebarFilterMenu filter={DEFAULT_SIDEBAR_FILTER} onChange={() => {}} onMarkAllRead={() => {}} />,
    );
    fireEvent.click(screen.getByLabelText(/^Filter chats/));
    await screen.findByText("Mark all read");
    expect(screen.queryByText("Reset")).toBeNull();
    expect(screen.getByText("Mark all read")).toBeTruthy();
  });

  it("puts the selection's unread count on Mark all read, and disables it at zero", async () => {
    const onMarkAllRead = vi.fn();
    const { rerender } = render(
      <SidebarFilterMenu
        filter={{ chats: "helpers", status: "any" }}
        onChange={() => {}}
        onMarkAllRead={onMarkAllRead}
        unreadCount={7}
      />,
    );
    fireEvent.click(screen.getByLabelText(/^Filter chats/));
    const button = await screen.findByRole("button", { name: "Mark all read (7)" });
    expect(button.hasAttribute("disabled")).toBe(false);
    fireEvent.click(button);
    expect(onMarkAllRead).toHaveBeenCalledTimes(1);

    // The click closes the menu (it hands over to the confirmation), so open
    // it again to read the zero state.
    rerender(
      <SidebarFilterMenu
        filter={{ chats: "helpers", status: "any" }}
        onChange={() => {}}
        onMarkAllRead={onMarkAllRead}
        unreadCount={0}
      />,
    );
    fireEvent.click(screen.getByLabelText(/^Filter chats/));
    const zero = await screen.findByRole("button", { name: "Mark all read (0)" });
    expect(zero.hasAttribute("disabled")).toBe(true);
    expect(zero.getAttribute("title")).toBe("Nothing unread under Helpers");
    // Greyed by its text colour, never by opacity (ruling 4).
    expect(zero.className).toContain("disabled:text-muted-foreground");
    expect(zero.className).not.toMatch(/opacity/);
  });

  it("wears the demo's menu: a 248px panel, a head, two labelled groups of 32px tick rows, no chips (B51)", async () => {
    render(
      <SidebarFilterMenu
        filter={{ chats: "helpers", status: "unread" }}
        onChange={() => {}}
        onMarkAllRead={() => {}}
        unreadCount={4}
      />,
    );
    fireEvent.click(screen.getByLabelText(/^Filter chats/));
    const chats = await screen.findByRole("radiogroup", { name: "Chats" });
    const status = screen.getByRole("radiogroup", { name: "Status" });

    const panel = chats.closest("[data-sidebar-filter-menu]") as HTMLElement;
    expect(panel).toHaveClass("w-[248px]", "p-1.5", "rounded-[14px]", "shadow-floating");
    const head = screen.getByText("Show in this list");
    expect(head).toHaveClass("text-sm", "font-semibold");
    // The group labels are the mock's sentence-case 11px muted headings.
    for (const label of ["Chats", "Status"]) {
      const el = screen.getByText(label);
      expect(el).toHaveClass("text-[11px]", "text-muted-foreground");
      expect(el.className).not.toMatch(/uppercase|tracking-wider/);
    }

    const helpers = screen.getByRole("radio", { name: "Helpers" });
    expect(helpers).toHaveClass("h-8", "rounded-[9px]", "text-sm", "hover:bg-accent");
    expect(helpers.className).not.toContain("rounded-full");
    expect(helpers).toHaveAttribute("aria-checked", "true");
    // The tick box leads the row: filled primary with its tick when chosen,
    // a Hairline square otherwise.
    const tick = helpers.querySelector("[data-sidebar-filter-tick]") as HTMLElement;
    expect(helpers.firstElementChild).toBe(tick);
    expect(tick).toHaveClass("h-4", "w-4", "rounded-[5px]", "bg-primary", "border-primary", "text-primary-foreground");
    expect(tick.querySelector("svg")).toHaveClass("visible");
    const lead = screen.getByRole("radio", { name: "Lead" });
    expect(lead).toHaveAttribute("aria-checked", "false");
    const leadTick = lead.querySelector("[data-sidebar-filter-tick]") as HTMLElement;
    expect(leadTick).toHaveClass("border-input");
    expect(leadTick).not.toHaveClass("bg-primary");
    expect(leadTick.querySelector("svg")).toHaveClass("invisible");
    expect(status.querySelectorAll('[role="radio"][aria-checked="true"]')).toHaveLength(1);

    // Mark all read: a plain row after a hairline, its count muted at the right.
    const markAll = screen.getByRole("button", { name: "Mark all read (4)" });
    expect(markAll).toHaveClass("h-8", "rounded-[9px]");
    expect(markAll.previousElementSibling).toHaveClass("h-px", "bg-input");
    expect(markAll.lastElementChild).toHaveTextContent("4");
    expect(markAll.lastElementChild).toHaveClass("text-[11px]", "text-muted-foreground");
    expect(markAll.querySelector("[data-sidebar-filter-tick]")).toBeNull();
  });

  it("greys the Status rows under All by colour, not opacity, and ticks none of them", async () => {
    render(
      <SidebarFilterMenu filter={{ chats: "all", status: "unread" }} onChange={() => {}} onMarkAllRead={() => {}} />,
    );
    fireEvent.click(screen.getByLabelText(/^Filter chats/));
    const status = await screen.findByRole("radiogroup", { name: "Status" });
    expect(status).toHaveAttribute("aria-disabled", "true");
    for (const radio of Array.from(status.querySelectorAll('[role="radio"]'))) {
      expect(radio).toHaveAttribute("aria-checked", "false");
      expect(radio.hasAttribute("disabled")).toBe(true);
      expect(radio.className).toContain("disabled:text-muted-foreground");
      expect(radio.className).not.toMatch(/opacity/);
    }
  });

  it("is one tab stop per group, arrows move without picking, and a pick closes the menu", async () => {
    const onChange = vi.fn();
    render(
      <SidebarFilterMenu filter={{ chats: "scheduled", status: "any" }} onChange={onChange} onMarkAllRead={() => {}} />,
    );
    fireEvent.click(screen.getByLabelText(/^Filter chats/));
    const chats = await screen.findByRole("radiogroup", { name: "Chats" });
    const radios = Array.from(chats.querySelectorAll<HTMLElement>('[role="radio"]'));
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, -1, -1, 0, -1, -1, -1]);

    const scheduled = screen.getByRole("radio", { name: "Scheduled runs" });
    scheduled.focus();
    fireEvent.keyDown(scheduled, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Flow runs" }));
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "All" }));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "My chats" }));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "All" }));
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "My chats" }));
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("radio", { name: "Unread" }));
    expect(onChange).toHaveBeenCalledWith({ chats: "scheduled", status: "unread" });
    expect(screen.queryByRole("radiogroup", { name: "Chats" })).toBeNull();
  });

  it("tells its owner when it opens, which is when the count is fetched", async () => {
    const onOpenChange = vi.fn();
    render(
      <SidebarFilterMenu
        filter={DEFAULT_SIDEBAR_FILTER}
        onChange={() => {}}
        onMarkAllRead={() => {}}
        onOpenChange={onOpenChange}
      />,
    );
    fireEvent.click(screen.getByLabelText(/^Filter chats/));
    await screen.findByText("Mark all read");
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });
});

describe("the strip and the modal read one payload", () => {
  // The contract behind "one hook, one RPC": feed the SAME session_team.get
  // answer to the strip's member flattener and to the modal's layout, and they
  // must agree on the member set and its order. Two fetch paths, or two row
  // shapes, is exactly how three surfaces drift about who is in a team.
  const payload: SessionTeam = team({
    leads: [row({ key: "agent:main:chat:root", displayName: "Root" })],
    current: HELPER,
    depthMax: 2,
    helpers: {
      active: [
        row({ key: "agent:main:subagent:x", depth: 2, role: "child", parentKey: HELPER.key }),
        row({ key: "agent:main:subagent:y", depth: 2, role: "child", parentKey: HELPER.key }),
      ],
      moreCount: 0,
    },
    totalHelpers: 2,
  });

  it("renders the same member set in the same order", () => {
    const stripKeys = teamMembers(payload).map((member) => member.key);
    const modalKeys = layoutTeam(payload).nodes.map((node) => node.key);
    expect(stripKeys).toEqual(modalKeys);
    expect(stripKeys).toEqual([
      "agent:main:chat:root",
      HELPER.key,
      "agent:main:subagent:x",
      "agent:main:subagent:y",
    ]);
  });

  it("drops a duplicate rather than showing a chat twice", () => {
    // A chat that is both the current one and its own lead is corrupt data,
    // not a reason to draw it twice.
    const doubled = team({ leads: [HELPER], current: HELPER });
    expect(teamMembers(doubled).map((member) => member.key)).toEqual([HELPER.key]);
  });

  it("is empty for no team, as the strip and the modal both expect", () => {
    expect(teamMembers(null)).toEqual([]);
  });
});
