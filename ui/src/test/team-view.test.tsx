/** @vitest-environment jsdom */

/**
 * The team view (private-repo/1p/plans/teams/PLAN.md, "Showing a team"): managers above a dividing line, workers
 * stacked in groups by role, a member's popup, and members that grow in and leave while the view is open. It is fed
 * data and reads no page, so the page, a tab and the chat draw the one component.
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamView } from "@/components/team-view/TeamView";
import type { TeamViewEntry } from "@/components/team-view/types";
import { ENTER_MS, EXIT_MS } from "@/components/team-view/use-growth";
import { NAME_POPUP_DELAY_MS } from "@/components/name-popup-intent";

vi.mock("@/lib/agentAvatar", () => ({ getAgentAvatarUrl: (agent: { id: string }) => `/avatars/${agent.id}.png`, handleAvatarError: () => undefined }));

function entry(agentId: string, fields: Partial<TeamViewEntry> = {}): TeamViewEntry {
  return {
    agentId,
    role: "worker",
    title: "",
    summary: "",
    description: "",
    position: 0,
    agent: { kind: "agent", agent: { id: agentId, name: agentId.toUpperCase(), isDefault: false, sessions: { count: 0 } }, name: agentId.toUpperCase() },
    outside: false,
    ...fields,
  };
}

/** `n` members of one role, in order. */
const many = (role: string, n: number, from = 0) => Array.from({ length: n }, (_, i) => entry(`${role.toLowerCase()}${from + i}`, { role, position: from + i }));
const tile = (agentId: string) => document.querySelector<HTMLElement>(`[data-team-view-member="${agentId}"]`);
const group = (label: string) => document.querySelector<HTMLElement>(`[data-team-view-group="${label}"]`);
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("managers above a dividing line, workers below it", () => {
  it("draws the managers, a line named Workers, and the workers' groups, in that order", () => {
    render(<TeamView entries={[entry("ada", { role: "manager", title: "Lead" }), ...many("worker", 2, 1)]} label="Research team" />);
    const view = screen.getByRole("group", { name: "Research team" });
    const order = [...view.querySelectorAll('[aria-label="Managers"], [role="separator"], [aria-label="Workers"]')].map((el) => el.getAttribute("role") ?? el.getAttribute("aria-label"));
    expect(order).toEqual(["Managers", "separator", "Workers"]);
    expect(within(view).getByRole("separator", { name: "Workers" })).toBeInTheDocument();
    expect(within(within(view).getByRole("list", { name: "Managers" })).getByText("ADA")).toBeInTheDocument();
  });

  it("is the workers alone, with no line, no label and nothing said, when the team has no manager", () => {
    render(<TeamView entries={many("worker", 3)} label="Research team" />);
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Managers" })).not.toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Workers" })).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/no manager|without a manager|add a manager/i);
  });

  it("is the managers alone, with no line, when no member is a worker", () => {
    render(<TeamView entries={[entry("ada", { role: "manager" }), entry("bo", { role: "Manager", position: 1 })]} label="Research team" />);
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Managers" }).querySelectorAll("li")).toHaveLength(2);
  });

  it("shows a member's face, name and title, and its role when it has no title", () => {
    render(<TeamView entries={[entry("ada", { role: "manager", title: "Head of research" }), entry("bo", { role: "manager", position: 1 })]} label="t" />);
    expect(tile("ada")).toHaveTextContent("ADAHead of research");
    expect(tile("bo")).toHaveTextContent("BOManager");
    expect(tile("ada")!.querySelector("img")).toHaveAttribute("src", "/avatars/ada.png");
  });
});

describe("the workers are stacked in groups by role", () => {
  it("shows a group of several as a stack with its role and count, closed, and opens it with a press", () => {
    render(<TeamView entries={many("worker", 5)} label="t" />);
    const stack = screen.getByRole("button", { name: "Worker 5 members" });
    expect(stack).toHaveAttribute("aria-expanded", "false");
    expect(tile("worker0")).toBeNull();
    expect(stack.querySelectorAll("img")).toHaveLength(3);
    fireEvent.click(stack);
    expect(stack).toHaveAttribute("aria-expanded", "true");
    const members = screen.getByRole("list", { name: "Worker members" });
    expect(members.querySelectorAll("[data-team-view-member]")).toHaveLength(5);
    expect(stack).toHaveAttribute("aria-controls", members.id);
    fireEvent.click(stack);
    expect(stack).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list", { name: "Worker members" })).not.toBeInTheDocument();
  });

  it("is a native button, so Enter and Space press it, and the press toggles it", () => {
    render(<TeamView entries={many("worker", 2)} label="t" />);
    const stack = screen.getByRole("button", { name: /^Worker 2 members/ });
    expect(stack.tagName).toBe("BUTTON");
    expect(stack).toHaveAttribute("type", "button");
    fireEvent.click(stack);
    expect(stack).toHaveAttribute("aria-expanded", "true");
  });

  it("shows a group of one as the member itself, which has nothing to open", () => {
    render(<TeamView entries={[...many("worker", 3), entry("sam", { role: "specialist", title: "Sourcing", position: 9 })]} label="t" />);
    expect(screen.getByRole("button", { name: /^Worker 3 members/ })).toBeInTheDocument();
    expect(tile("sam")).toHaveTextContent("SAMSourcing");
    expect(screen.queryByRole("button", { name: /Specialist/ })).not.toBeInTheDocument();
  });

  it("makes one group per role: Worker, Specialist, then the others alphabetically", () => {
    render(
      <TeamView
        entries={[...many("Reviewer", 2, 0), ...many("specialist", 2, 2), ...many("worker", 2, 4), ...many("Analyst", 2, 6)]}
        label="t"
      />,
    );
    const names = [...screen.getByRole("list", { name: "Workers" }).querySelectorAll("[data-team-view-group]")].map((g) => g.getAttribute("data-team-view-group"));
    expect(names).toEqual(["Worker", "Specialist", "Analyst", "Reviewer"]);
  });

  it("holds a team of fifty on one screen with no scrolling: a few stacks, not fifty tiles", () => {
    render(<TeamView entries={[entry("ada", { role: "manager" }), entry("bo", { role: "manager", position: 1 }), ...many("worker", 30, 2), ...many("specialist", 12, 32), ...many("Reviewer", 6, 44)]} label="t" />);
    expect(document.querySelectorAll("[data-team-view-member]")).toHaveLength(2);
    expect(document.querySelectorAll("[data-team-view-group]")).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Worker 30 members" })).toBeInTheDocument();
  });

  it("keeps an open group open as members join or leave", () => {
    const { rerender } = render(<TeamView entries={many("worker", 3)} label="t" />);
    fireEvent.click(screen.getByRole("button", { name: /^Worker 3 members/ }));
    rerender(<TeamView entries={many("worker", 4)} label="t" />);
    expect(screen.getByRole("button", { name: /^Worker 4 members/ })).toHaveAttribute("aria-expanded", "true");
    expect(tile("worker3")).not.toBeNull();
  });
});

describe("a member's popup and press", () => {
  it("opens after 200ms of rest with the whole name, the title and the role, and only one at a time", () => {
    expect(NAME_POPUP_DELAY_MS).toBe(200);
    render(<TeamView entries={[entry("ada", { role: "manager", title: "Head of research" }), entry("bo", { role: "manager", title: "Legal", position: 1 })]} label="t" />);
    fireEvent.pointerMove(tile("ada")!);
    wait(NAME_POPUP_DELAY_MS - 1);
    expect(screen.queryAllByRole("tooltip")).toHaveLength(0);
    wait(1);
    expect(screen.getAllByRole("tooltip")).toHaveLength(1);
    expect(screen.getByRole("tooltip")).toHaveTextContent("ADA");
    expect(screen.getByRole("tooltip")).toHaveTextContent("Head of research · Manager");
    fireEvent.pointerMove(tile("bo")!);
    wait(NAME_POPUP_DELAY_MS);
    expect(screen.getAllByRole("tooltip")).toHaveLength(1);
    expect(screen.getByRole("tooltip")).toHaveTextContent("BO");
  });

  it("shows the popup on a press, and hides it on the next, in a read-only view", () => {
    render(<TeamView entries={[entry("ada", { role: "manager", title: "Lead" })]} label="t" />);
    fireEvent.click(tile("ada")!);
    wait(1);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Lead · Manager");
    fireEvent.click(tile("ada")!);
    expect(screen.queryAllByRole("tooltip")).toHaveLength(0);
  });

  it("runs the caller's action on a press, in an interactive view, with no popup", () => {
    const onOpen = vi.fn();
    render(<TeamView entries={[entry("ada", { role: "manager" })]} label="t" onOpen={onOpen} />);
    fireEvent.click(tile("ada")!);
    wait(1);
    expect(onOpen).toHaveBeenCalledWith("ada");
    expect(screen.queryAllByRole("tooltip")).toHaveLength(0);
  });

  it("presses through a stack to its members' own action", () => {
    const onOpen = vi.fn();
    render(<TeamView entries={many("worker", 3)} label="t" onOpen={onOpen} />);
    fireEvent.click(screen.getByRole("button", { name: /^Worker 3 members/ }));
    fireEvent.click(tile("worker1")!);
    expect(onOpen).toHaveBeenCalledWith("worker1");
  });

  it("marks a member whose agent is outside the project with a warning, and says so to a screen reader", () => {
    render(<TeamView entries={[entry("ada", { role: "manager", outside: true }), entry("bo", { role: "manager", position: 1 })]} label="t" projectName="Alpha Project" />);
    expect(within(tile("ada")!).getByText("Not in Alpha Project")).toBeInTheDocument();
    expect(tile("ada")!.querySelector("[data-team-view-warning]")).not.toBeNull();
    expect(tile("bo")!.querySelector("[data-team-view-warning]")).toBeNull();
  });

  it("keeps a member whose agent is gone in its place, as Missing", () => {
    render(<TeamView entries={[entry("ghost", { role: "manager", agent: { kind: "missing", name: "ghost" } })]} label="t" />);
    expect(tile("ghost")).toHaveTextContent("Missing");
  });
});

describe("a member added while the view is open grows in, and a removed one leaves", () => {
  it("settles a view as first drawn: nothing enters on a first render or a reload", () => {
    render(<TeamView entries={[entry("ada", { role: "manager" })]} label="t" />);
    expect(tile("ada")!.className).not.toMatch(/animate-in/);
  });

  it("grows in a member added later, with the house's short fade and zoom, and then stops", () => {
    const { rerender } = render(<TeamView entries={[entry("ada", { role: "manager" })]} label="t" />);
    rerender(<TeamView entries={[entry("ada", { role: "manager" }), entry("bo", { role: "manager", position: 1 })]} label="t" />);
    expect(tile("bo")!.className).toMatch(/animate-in/);
    expect(tile("bo")!.className).toMatch(/motion-reduce:animate-none/);
    expect(tile("ada")!.className, "the rest does not move").not.toMatch(/animate-in/);
    wait(ENTER_MS + 5);
    expect(tile("bo")!.className, "so reopening a group never plays it again").not.toMatch(/animate-in/);
  });

  it("keeps a removed member for its exit, out of the tab order and the tree, and then drops it", () => {
    const both = [entry("ada", { role: "manager" }), entry("bo", { role: "manager", position: 1 })];
    const { rerender } = render(<TeamView entries={both} label="t" />);
    rerender(<TeamView entries={[both[0]]} label="t" />);
    expect(tile("bo")).not.toBeNull();
    expect(tile("bo")!.className).toMatch(/animate-out/);
    expect(tile("bo"), "inert: out of the tab order and the accessibility tree at once").toHaveAttribute("inert");
    wait(EXIT_MS + 5);
    expect(tile("bo")).toBeNull();
  });

  it("counts the stack without a leaving member, and its newest face shows", () => {
    const { rerender } = render(<TeamView entries={many("worker", 3)} label="t" />);
    rerender(<TeamView entries={many("worker", 4)} label="t" />);
    const stack = screen.getByRole("button", { name: /^Worker 4 members/ });
    expect([...stack.querySelectorAll("img")].map((img) => img.getAttribute("src"))).toEqual(["/avatars/worker1.png", "/avatars/worker2.png", "/avatars/worker3.png"]);
    // Two leave: the count is already the two that stay, and the group of one that follows shows its member alone.
    rerender(<TeamView entries={many("worker", 2)} label="t" />);
    expect(screen.getByRole("button", { name: /^Worker 2 members/ })).toBeInTheDocument();
    rerender(<TeamView entries={many("worker", 1)} label="t" />);
    expect(tile("worker0")).not.toBeNull();
    expect(tile("worker1"), "one that was only a face in the stack goes with it, not as a tile to leave").toBeNull();
    expect(screen.queryByRole("button", { name: /members/ })).not.toBeInTheDocument();
  });

  it("draws no grow-in and no lingering exit under reduced motion", () => {
    const matchMedia = vi.fn().mockReturnValue({ matches: true });
    vi.stubGlobal("matchMedia", matchMedia);
    try {
      const { rerender } = render(<TeamView entries={[entry("ada", { role: "manager" })]} label="t" />);
      rerender(<TeamView entries={[entry("ada", { role: "manager" }), entry("bo", { role: "manager", position: 1 })]} label="t" />);
      expect(tile("bo")!.className).not.toMatch(/animate-in/);
      rerender(<TeamView entries={[entry("ada", { role: "manager" })]} label="t" />);
      expect(tile("bo")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("a press on a touch screen or a mouse, which reads the popup before Radix closes it", () => {
  it("shows the popup on a press and hides it on the next, as a pointer makes them (detail 1)", () => {
    render(<TeamView entries={[entry("ada", { role: "manager", title: "Lead" })]} label="t" />);
    fireEvent.pointerDown(tile("ada")!);
    fireEvent.click(tile("ada")!, { detail: 1 });
    wait(1);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Lead · Manager");
    fireEvent.pointerDown(tile("ada")!);
    fireEvent.click(tile("ada")!, { detail: 1 });
    expect(screen.queryAllByRole("tooltip")).toHaveLength(0);
  });

  it("hides a popup that rest opened when the member is pressed, rather than showing it again", () => {
    render(<TeamView entries={[entry("ada", { role: "manager", title: "Lead" })]} label="t" />);
    fireEvent.pointerMove(tile("ada")!);
    wait(NAME_POPUP_DELAY_MS);
    wait(1);
    expect(screen.getAllByRole("tooltip")).toHaveLength(1);
    fireEvent.pointerDown(tile("ada")!);
    fireEvent.click(tile("ada")!, { detail: 1 });
    expect(screen.queryAllByRole("tooltip")).toHaveLength(0);
  });

  it("does not open by itself for a member that left with its popup open and comes back", () => {
    const ada = entry("ada", { role: "manager", title: "Lead" });
    const bo = entry("bo", { role: "manager", position: 1 });
    const { rerender } = render(<TeamView entries={[ada, bo]} label="t" />);
    fireEvent.click(tile("bo")!);
    wait(1);
    expect(screen.getAllByRole("tooltip")).toHaveLength(1);
    rerender(<TeamView entries={[ada]} label="t" />);
    wait(EXIT_MS + 5);
    expect(screen.queryAllByRole("tooltip")).toHaveLength(0);
    rerender(<TeamView entries={[ada, bo]} label="t" />);
    expect(screen.queryAllByRole("tooltip")).toHaveLength(0);
  });
});

describe("the first member grows in and the last one leaves, because the view stays mounted", () => {
  it("draws nothing for a team with no one, and grows the first member in when it comes", () => {
    const { container, rerender } = render(<TeamView entries={[]} label="t" />);
    expect(container).toBeEmptyDOMElement();
    rerender(<TeamView entries={[entry("ada", { role: "manager" })]} label="t" />);
    expect(tile("ada")!.className).toMatch(/animate-in/);
  });

  it("lets the last member leave before the view is empty", () => {
    const { container, rerender } = render(<TeamView entries={[entry("ada", { role: "manager" })]} label="t" />);
    rerender(<TeamView entries={[]} label="t" />);
    expect(tile("ada")!.className).toMatch(/animate-out/);
    wait(EXIT_MS + 5);
    expect(container).toBeEmptyDOMElement();
  });

  it("ends each member's phase at its own time: a later change does not extend an earlier exit", () => {
    const [a, b, c] = ["a", "b", "c"].map((id, i) => entry(id, { role: "manager", position: i }));
    const { rerender } = render(<TeamView entries={[a, b, c]} label="t" />);
    rerender(<TeamView entries={[a, c]} label="t" />);
    wait(EXIT_MS - 50);
    rerender(<TeamView entries={[a]} label="t" />);
    wait(60);
    expect(tile("b"), "b's own 150ms have run, whatever came later").toBeNull();
    expect(tile("c")).not.toBeNull();
    wait(EXIT_MS);
    expect(tile("c")).toBeNull();
  });
});

describe("keyboard focus stays in the view when the member holding it leaves", () => {
  it("moves to the view when the focused member is removed", () => {
    const both = [entry("ada", { role: "manager" }), entry("bo", { role: "manager", position: 1 })];
    const { rerender } = render(<TeamView entries={both} label="Research" />);
    tile("bo")!.focus();
    expect(tile("bo")).toHaveFocus();
    rerender(<TeamView entries={[both[0]]} label="Research" />);
    expect(screen.getByRole("group", { name: "Research" })).toHaveFocus();
  });

  it("moves to the view when the stack holding it stops being one", () => {
    const { rerender } = render(<TeamView entries={many("worker", 2)} label="Research" />);
    screen.getByRole("button", { name: /^Worker 2 members/ }).focus();
    rerender(<TeamView entries={many("worker", 1)} label="Research" />);
    expect(screen.getByRole("group", { name: "Research" })).toHaveFocus();
  });

  it("leaves focus where it is when the member that goes does not hold it", () => {
    const both = [entry("ada", { role: "manager" }), entry("bo", { role: "manager", position: 1 })];
    const { rerender } = render(<TeamView entries={both} label="Research" />);
    tile("ada")!.focus();
    rerender(<TeamView entries={[both[0]]} label="Research" />);
    expect(tile("ada")).toHaveFocus();
  });
});
