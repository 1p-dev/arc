/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Bot, FolderKanban, House } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RowActionsDropdown } from "@/components/RowActionsMenu";
import type { AppRailOffer, AppRailOffers } from "./app-rail-offers";
import { appRailPlusItems } from "./app-rail-plus-items";
import { offersNamed } from "./app-rail-picker-rows";
import { AppRailPicker } from "./AppRailPicker";

const project = (ref: string, name: string): AppRailOffer => ({
  kind: "project",
  ref,
  name,
  look: { kind: "picture", source: { kind: "letters" }, seed: ref, fallbackIcon: FolderKanban },
});
const KILN = project("p-kiln", "Kiln");
const BELL = project("p-bell", "Bell Tower");
const BELLOWS = project("p-bellows", "Bellows");
const NONE: AppRailOffers = { projects: [], pages: [], agents: [], chat: null };

const change = vi.fn();
const newPage = vi.fn();
const pass = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  change.mockClear();
  newPage.mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the plus's menu", () => {
  const labels = (offers: Partial<AppRailOffers>) => appRailPlusItems({ ...NONE, ...offers }, { change, newPage }).map((item) => item.label);

  it("leaves out what has nothing to offer, and always has a new page", () => {
    expect(labels({})).toEqual(["New page"]);
    expect(labels({
      projects: [KILN],
      pages: [{ kind: "builtin", ref: "dashboard", name: "Dashboard", look: { kind: "glyph", icon: House } }],
      agents: [{ kind: "agent", ref: "marlow", name: "Marlow", look: { kind: "picture", source: { kind: "letters" }, seed: "marlow", fallbackIcon: Bot, shape: "round" } }],
      chat: { ...KILN, kind: "chat", ref: "agent:marlow:1" },
    })).toEqual(["Add a project", "Add a page", "Add an agent", "Add this chat", "New page"]);
  });

  it("adds the one that is picked from its list, and closes", async () => {
    render(
      <RowActionsDropdown items={appRailPlusItems({ ...NONE, projects: [BELL, KILN] }, { change, newPage })} trigger={<button type="button">Add</button>} />,
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Add" }), { key: "Enter" });
    await pass(0);
    fireEvent.click(screen.getByRole("menuitem", { name: "Add a project" }));
    await pass(100);
    fireEvent.click(screen.getByRole("option", { name: "Kiln" }));
    await pass(0);
    expect(change.mock.calls).toEqual([[{ op: "add", entry: { kind: "project", ref: "p-kiln" } }]]);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("a list of what can be added", () => {
  const onPick = vi.fn();
  const field = () => screen.getByRole("combobox", { name: "Search projects" });
  const highlighted = () => screen.getAllByRole("option").filter((row) => row.getAttribute("aria-selected") === "true").map((row) => row.textContent);

  beforeEach(() => {
    onPick.mockClear();
    render(<AppRailPicker what="projects" find={offersNamed([KILN, BELL, BELLOWS])} onPick={onPick} />);
  });

  it("is walked with the arrows while the caret stays in the field, and Enter picks", async () => {
    await pass(50);
    expect(document.activeElement).toBe(field());
    fireEvent.change(field(), { target: { value: "bell" } });
    expect(screen.getAllByRole("option").map((row) => row.textContent)).toEqual(["BTBell Tower", "BEBellows"]);
    expect(highlighted()).toEqual(["BTBell Tower"]);
    fireEvent.keyDown(field(), { key: "ArrowDown" });
    expect(highlighted()).toEqual(["BEBellows"]);
    expect(document.getElementById(field().getAttribute("aria-activedescendant")!)).toHaveTextContent("Bellows");
    fireEvent.keyDown(field(), { key: "ArrowDown" });
    expect(highlighted()).toEqual(["BTBell Tower"]);
    fireEvent.keyDown(field(), { key: "ArrowUp" });
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(onPick.mock.calls).toEqual([[BELLOWS]]);
    expect(document.activeElement).toBe(field());
  });

  it("says when nothing is found, and Enter then picks nothing", () => {
    fireEvent.change(field(), { target: { value: "zzz" } });
    expect(screen.getByText("No projects found")).toBeInTheDocument();
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(onPick).not.toHaveBeenCalled();
  });
});
