/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KanbanBoardView } from "./KanbanBoardHome";
import type { BoardViewModel } from "./board-model";

afterEach(cleanup);

function makeVm(overrides: Partial<BoardViewModel> = {}): BoardViewModel {
  return {
    hero: { runningAgents: 2, waitingAgents: 1, doneToday: 12 },
    attention: [],
    agents: [
      { agentId: "ada", name: "Ada", status: "running", sessionCount: 1, sessionKeys: ["agent:ada:web:1"], cardIds: ["c1"], detail: "Ship board" },
    ],
    columns: {
      next: [],
      working: [
        { id: "c1", column: "working", title: "Ship board", footLabel: "2 of 4 steps", steps: { done: 2, total: 4, failed: 0 }, agentId: "ada", agentName: "Ada", href: "/chat/agent/ada/web/1", atMs: Date.UTC(2026, 11, 28, 14, 0), isLiveRunning: true, waitsOnOperator: false },
      ],
      checking: [],
      done: Array.from({ length: 10 }, (_, i) => ({
        id: `d${i}`,
        column: "done" as const,
        title: `Done ${i}`,
        footLabel: "10:54",
        agentName: "Ada",
        atMs: Date.UTC(2026, 11, 28, 10, 54),
        isLiveRunning: false,
        waitsOnOperator: false,
      })),
    },
    counts: { next: 0, working: 1, checking: 0, done: 12 },
    openTruncated: false,
    openTotal: 1,
    openShown: 1,
    sevenDays: [{ key: "2026-12-28", label: "Today", moves: 14, completed: 12, partial: false, isToday: true }],
    ...overrides,
  };
}

describe("KanbanBoardView", () => {
  it("when the first read fails, shows Couldn't load the board with Try again and hides empty columns, zeros, and bars", () => {
    const onRetry = vi.fn();
    render(
      <MemoryRouter>
        <KanbanBoardView
          viewModel={makeVm({ hero: { runningAgents: 0, waitingAgents: 0, doneToday: 0 }, columns: { next: [], working: [], checking: [], done: [] }, counts: { next: 0, working: 0, checking: 0, done: 0 }, sevenDays: [] })}
          hasBoard={false}
          boardError="gateway timeout"
          onRetry={onRetry}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText("Couldn't load the board.")).toBeInTheDocument();
    expect(screen.queryByText(/agents running/)).toBeNull();
    expect(screen.queryByText("Nothing here")).toBeNull();
    expect(screen.queryByLabelText("Kanban columns")).toBeNull();
    expect(screen.queryByText("Last 7 days")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Try again/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("keeps cards on refresh failure, omits old open-tasks truncation line, and uses the exact copy", () => {
    const lastUpdatedAt = Date.UTC(2026, 11, 28, 15, 42);
    render(
      <MemoryRouter>
        <KanbanBoardView
          viewModel={makeVm({ openTruncated: true, openTotal: 245 })}
          hasBoard
          lastUpdatedAt={lastUpdatedAt}
          boardError="gateway timeout"
          onRetry={vi.fn()}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText(/Couldn't refresh the board\. Showing the update from \d{2}:\d{2}\./)).toBeInTheDocument();
    expect(screen.getByText("Ship board")).toBeInTheDocument();
    expect(document.querySelector("[data-board-subtitle]")?.textContent).toContain("2 agents running, 1 waiting, 12 done today");
    expect(screen.getByText("2 working")).toBeInTheDocument();
    expect(screen.getByText("and 4 more")).toBeInTheDocument();
    expect(screen.queryByText(/Showing the newest/)).toBeNull();
    // Point 8: phone pill uses short "Done" label.
    expect(screen.getByRole("button", { name: /Done 12/ })).toBeInTheDocument();
  });

  it("Next shows 8 cards then 'and N more', and expands to sent cards plus 'and N older'", () => {
    const nextCards = Array.from({ length: 12 }, (_, i) => ({
      id: `n${i}`,
      column: "next" as const,
      title: `Next ${i}`,
      summary: "Waiting until 15:00",
      footLabel: "Updated 10 min ago",
      agentName: "Ada",
      atMs: Date.UTC(2026, 11, 28, 13, 50) - i * 60_000,
      isLiveRunning: false,
      waitsOnOperator: false,
    }));
    render(
      <MemoryRouter>
        <KanbanBoardView
          viewModel={makeVm({
            columns: { ...makeVm().columns, next: nextCards },
            counts: { next: 422, working: 1, checking: 0, done: 12 },
            openTruncated: true,
            openTotal: 430,
          })}
          hasBoard
        />
      </MemoryRouter>,
    );

    expect(document.querySelector('[data-board-col-count="next"]')?.textContent).toBe("422");
    expect(screen.getByText("Next 7")).toBeInTheDocument();
    expect(screen.queryByText("Next 8")).toBeNull();
    expect(screen.queryByText(/Showing the newest/)).toBeNull();

    const expandBtn = screen.getByRole("button", { name: "and 414 more" });
    expect(expandBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(expandBtn);

    expect(screen.getByText("Next 11")).toBeInTheDocument();
    expect(screen.getByText("and 410 older")).toBeInTheDocument();
    const collapseBtn = screen.getByRole("button", { name: "Show fewer" });
    expect(collapseBtn).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(collapseBtn);
    expect(screen.queryByText("Next 8")).toBeNull();
  });

  it("hides subtitle counts, column count badges, and agent counts before the first read finishes", () => {
    render(
      <MemoryRouter>
        <KanbanBoardView
          viewModel={makeVm({ hero: { runningAgents: 0, waitingAgents: 0, doneToday: 0 }, agents: [], columns: { next: [], working: [], checking: [], done: [] }, counts: { next: 0, working: 0, checking: 0, done: 0 }, sevenDays: [] })}
          hasBoard={false}
          loading
        />
      </MemoryRouter>,
    );

    expect(document.querySelector("[data-board-subtitle]")?.textContent).toBe("Loading…");
    expect(screen.queryByText(/agents running/)).toBeNull();
    expect(screen.queryByText(/0 working/)).toBeNull();
    expect(document.querySelectorAll("[data-board-col-count]")).toHaveLength(0);
  });

  it("Done expand toggles to Show fewer with unreturned count, Needs attention shows +/Inbox link, and stale agent selection does not dim cards", () => {
    const vm1 = makeVm({
      counts: { next: 0, working: 1, checking: 0, done: 169 },
      attention: [{ id: "a1", tone: "warning", what: "Approve budget", where: "Inbox", href: "/inbox/a1" }],
    });
    const { rerender } = render(
      <MemoryRouter>
        <KanbanBoardView viewModel={vm1} hasBoard inboxHasMore />
      </MemoryRouter>,
    );

    // Inbox hasMore shows 1+ and More in Inbox link
    expect(screen.getByText("1+")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "More in Inbox" })).toHaveAttribute("href", "/inbox");

    // Done expand shows all 10 cards, Show fewer button (aria-expanded=true), and muted remainder
    const expandBtn = screen.getByRole("button", { name: "and 161 more" });
    expect(expandBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(expandBtn);
    expect(screen.getByRole("button", { name: "Show fewer" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("and 159 earlier today")).toBeInTheDocument();

    // Select Ada, then Ada leaves the Active agents panel -> board must NOT remain trapped dimmed
    fireEvent.click(screen.getByRole("button", { name: /Ada/ }));
    rerender(
      <MemoryRouter>
        <KanbanBoardView viewModel={makeVm({ agents: [] })} hasBoard />
      </MemoryRouter>,
    );
    expect(document.querySelector(".kb-card.is-dim")).toBeNull();
  });
});
