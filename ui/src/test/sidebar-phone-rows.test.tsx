/** @vitest-environment jsdom */

/**
 * The chat list's own one-line rows are as tall on a phone as the rest of the drawer (drawer-rows.ts): 36px, not 44.
 * jsdom lays nothing out, so these hold the classes and the folder list's worked-out height; the look is in the
 * drawer's pictures.
 */

import { readdirSync, readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FolderKanban } from "lucide-react";
import { AppRailPicker } from "@/components/app-rail/AppRailPicker";
import { offersNamed } from "@/components/app-rail/app-rail-picker-rows";
import { ProjectPickerPanel } from "@/components/ProjectPicker";
import { COARSE_ROW, DRAWER_ROW } from "@/components/sidebar/drawer-rows";
import { FolderPickerPanel } from "@/components/sidebar/recent-chats/FolderPicker";
import { SidebarAgentPicker } from "@/components/sidebar/recent-chats/SidebarAgentPicker";
import { SidebarFilterMenu } from "@/components/sidebar/recent-chats/SidebarFilterMenu";
import { DEFAULT_SIDEBAR_FILTER } from "@/lib/sidebarFilter";
import type { AgentEntry } from "@/monitors/agents";

const viewport = vi.hoisted(() => ({ phone: true }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => viewport.phone }));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => ({ pinnedProjectIds: new Set<string>() }) }));
vi.mock("@/lib/agentAvatar", () => ({ getAgentAvatarUrl: () => "/a.png", handleAvatarError: () => undefined }));

beforeEach(() => {
  viewport.phone = true;
});
afterEach(() => {
  cleanup();
});

function folderPicker(count: number) {
  const folders = Array.from({ length: count }, (_, i) => ({ id: `f${i}`, name: `Folder ${i}`, parentId: null }));
  return render(
    <FolderPickerPanel folders={folders} value={null} onChange={vi.fn()} onCreate={() => null} onRequestClose={vi.fn()} />,
  );
}

describe("the chat list's one-line rows on a phone", () => {
  it("draws the agent picker's rows at the drawer's height under a finger, and at 30px otherwise", () => {
    const agents = [{ id: "main", name: "Nova" }, { id: "writer", name: "Writer" }] as AgentEntry[];
    render(<SidebarAgentPicker agents={agents} currentAgentId="writer" onPick={vi.fn()} />);
    const rows = screen.getAllByRole("button");
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toHaveClass("min-h-[30px]", COARSE_ROW);
  });

  it("draws the folder picker's rows at the drawer's height, and at 32px from the tablet width up", () => {
    folderPicker(2);
    for (const name of ["No folder", "Folder 0", "Folder 1", "New folder"]) {
      expect(screen.getByRole("button", { name })).toHaveClass(DRAWER_ROW, "md:min-h-8");
    }
  });

  it("keeps a new folder's buttons inside their row, a finger wide", () => {
    folderPicker(2);
    fireEvent.click(screen.getByRole("button", { name: "New folder" }));
    for (const name of ["Create folder", "Cancel new folder"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toHaveClass("h-9", "w-11");
      expect(button.parentElement).toHaveClass(DRAWER_ROW);
    }
  });

  it.each([
    { phone: true, row: 36 },
    { phone: false, row: 32 },
  ])("sizes a long folder list by its rows' height (phone: $phone)", ({ phone, row }) => {
    viewport.phone = phone;
    const { container } = folderPicker(40);
    const list = container.querySelector<HTMLElement>(".overflow-y-auto > div")!;
    // The 40 folders and "No folder", inside the list's 6px at either end.
    expect(list.style.height).toBe(`${41 * row + 12}px`);
  });

  it("draws the project picker's rows at the drawer's height only where the chat list asks for it", () => {
    const picker = (phoneRows?: "drawer") => (
      <ProjectPickerPanel
        projects={[{ id: "garden", name: "Garden" }]}
        specialOption={{ value: "all", label: "All projects" }}
        onChange={vi.fn()}
        onRequestClose={vi.fn()}
        phoneRows={phoneRows}
      />
    );
    const view = render(picker("drawer"));
    for (const name of ["All projects", "Garden"]) {
      const row = screen.getByRole("button", { name });
      expect(row).toHaveClass(DRAWER_ROW, "md:min-h-8");
      expect(row).not.toHaveClass("min-h-11");
    }
    // A form, a dialog or a page says nothing and keeps the finger's height.
    view.rerender(picker());
    for (const name of ["All projects", "Garden"]) expect(screen.getByRole("button", { name })).toHaveClass("min-h-11", "md:min-h-8");
  });

  it("draws the filter sheet's rows at 36px on a phone and keeps 32px on a computer", () => {
    const view = render(
      <SidebarFilterMenu
        filter={DEFAULT_SIDEBAR_FILTER}
        onChange={vi.fn()}
        onMarkAllRead={vi.fn()}
        unreadCount={2}
        agent={{ label: "All agents", onOpenList: vi.fn() }}
      />,
    );
    fireEvent.click(screen.getByLabelText(/^Filter chats/));
    for (const row of [
      screen.getByRole("button", { name: "All agents" }),
      ...screen.getAllByRole("radio"),
      screen.getByRole("button", { name: /Mark all read/ }),
    ]) {
      expect(row).toHaveClass(DRAWER_ROW);
      expect(row).not.toHaveClass("h-8");
    }

    view.unmount();
    viewport.phone = false;
    render(
      <SidebarFilterMenu
        filter={DEFAULT_SIDEBAR_FILTER}
        onChange={vi.fn()}
        onMarkAllRead={vi.fn()}
        unreadCount={2}
        agent={{ label: "All agents", onOpenList: vi.fn() }}
      />,
    );
    fireEvent.click(screen.getByLabelText(/^Filter chats/));
    for (const row of [
      screen.getByRole("button", { name: "All agents" }),
      ...screen.getAllByRole("radio"),
      screen.getByRole("button", { name: /Mark all read/ }),
    ]) {
      expect(row).toHaveClass("h-8");
      expect(row).not.toHaveClass(DRAWER_ROW);
    }
  });

  it("draws the app rail picker's rows at 36px on a phone and 32px on a computer", () => {
    render(
      <AppRailPicker
        what="projects"
        find={offersNamed([
          { kind: "project", ref: "p-1", name: "Kiln", look: { kind: "picture", source: { kind: "letters" }, seed: "p-1", fallbackIcon: FolderKanban } },
          { kind: "project", ref: "p-2", name: "Orchard", look: { kind: "picture", source: { kind: "letters" }, seed: "p-2", fallbackIcon: FolderKanban } },
        ])}
        onPick={vi.fn()}
      />,
    );
    for (const option of screen.getAllByRole("option")) {
      expect(option).toHaveClass(DRAWER_ROW, "md:min-h-8");
      expect(option).not.toHaveClass("min-h-11");
    }
  });

  it("leaves the finger's row height to drawer-rows.ts in every file of the list and its search", () => {
    const own: string[] = [];
    for (const folder of ["recent-chats", "chat-search"]) {
      const dir = `src/components/sidebar/${folder}`;
      for (const file of readdirSync(dir).filter((name) => /\.tsx?$/.test(name))) {
        if (/\(pointer:coarse\)\]:(min-)?h-/.test(readFileSync(`${dir}/${file}`, "utf8"))) own.push(`${folder}/${file}`);
      }
    }
    expect(own).toEqual([]);
  });
});
