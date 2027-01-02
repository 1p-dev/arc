import { act, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TodoCard } from "@/components/chat/TodoCard";

const mocks = vi.hoisted(() => ({
  gateway: { request: vi.fn() },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:main:test" }),
}));

const SPIN = "motion-safe:animate-[spin_6s_linear_infinite]";

const laptop = {
  status: "ok",
  revision: 3,
  updatedAt: 123,
  items: [
    { id: "a", text: "Run the software update", status: "completed" },
    { id: "b", text: "Install the password manager", status: "in_progress" },
    { id: "c", text: "Restore the files", status: "pending" },
  ],
};

describe("TodoCard", () => {
  beforeEach(() => {
    mocks.gateway.request.mockReset();
    mocks.gateway.request.mockResolvedValue({
      ok: true,
      payload: {
        status: "ok",
        revision: 3,
        updatedAt: 123,
        items: [{ id: "task-1", text: "Ship the feature", status: "in_progress" }],
      },
    });
  });

  it("visualises the current list without exposing user write controls", async () => {
    render(
      <TodoCard
        isRunning={false}
        result={{
          status: "ok",
          revision: 2,
          items: [{ id: "task-1", text: "Ship the feature", status: "pending" }],
        }}
      />,
    );

    expect(screen.getByText("Ship the feature")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();

    await waitFor(() => {
      expect(mocks.gateway.request).toHaveBeenCalledWith("todo.get", {
        sessionKey: "agent:main:test",
      });
      const current = screen.getByRole("listitem", { current: "step" });
      expect(current).toHaveAttribute("data-status", "in_progress");
      expect(within(current).getByText(/^, Active$/)).toHaveClass("sr-only");
    });
  });

  it("sits in the reply with no box: the card tokens' root, no border, no card chrome", () => {
    const { container } = render(<TodoCard isRunning={false} result={laptop} />);
    const root = container.firstElementChild as HTMLElement;

    expect(root).toHaveClass("ui-card", "todo-list");
    expect(root.className).not.toMatch(/\b(border|rounded|shadow|bg-card|p-\d)/);
    expect(container.querySelector('[class*="border"]')).toBeNull();
    expect(screen.getByText("To-do")).toHaveClass("todo-title");
    expect(screen.getByText("1/3 done")).toHaveClass("todo-sub", "text-sm");
    // The old row pills are gone; the state is in the row's data and its screen-reader word.
    expect(container.querySelector('[class*="bg-primary"]')).toBeNull();
    expect(container.querySelector(".line-through")).toBeNull();
  });

  it("marks each row by its state with the marks it always had, one shown at a time", () => {
    const { container } = render(<TodoCard isRunning={false} result={laptop} />);
    const rows = screen.getAllByRole("listitem");

    expect(rows.map((row) => row.getAttribute("data-status"))).toEqual(["completed", "in_progress", "pending"]);
    for (const row of rows) {
      const mark = row.querySelector(".todo-mark") as HTMLElement;
      expect(mark).toHaveAttribute("aria-hidden", "true");
      // All four marks share the cell, so a change of state crossfades rather than swapping elements.
      expect([...mark.children].map((child) => child.className.split(" ")[0])).toEqual([
        "todo-mark-pending",
        "todo-mark-active",
        "todo-mark-done",
        "todo-mark-failed",
      ]);
      for (const svg of mark.querySelectorAll("svg")) expect(svg).toHaveClass("h-4", "w-4");
    }
    expect(container.querySelector(".todo-mark-pending svg")).toHaveClass("lucide-circle");
    expect(container.querySelector(".todo-mark-active svg")).toHaveClass("lucide-circle-dot-dashed");
    expect(container.querySelector(".todo-mark-done svg")?.getAttribute("class")).toMatch(/lucide-(circle-check|check-circle)/);
    expect(container.querySelector(".todo-mark-failed svg")?.getAttribute("class")).toMatch(/lucide-(circle-x|x-circle)/);
    expect(within(rows[0]).getByText(/^, Done$/)).toHaveClass("sr-only");
    expect(within(rows[2]).getByText(/^, Pending$/)).toHaveClass("sr-only");
  });

  it("titles a named list with its name and asks for that list by name", async () => {
    render(<TodoCard isRunning={false} list="Winter market stall" result={{ ...laptop, list: "Winter market stall" }} />);

    expect(screen.getByRole("list", { name: "Winter market stall" })).toBeInTheDocument();
    expect(screen.queryByText("To-do")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.gateway.request).toHaveBeenCalledWith("todo.get", {
        sessionKey: "agent:main:test",
        list: "Winter market stall",
      }),
    );
  });

  it("turns the current item's mark only while the agent is working, so a settled chat runs no loop", () => {
    const { container, rerender } = render(<TodoCard isRunning={false} live result={laptop} />);
    const spinning = () => [...container.querySelectorAll(`.todo-items [class*="animate-"]`)];

    expect(spinning()).toHaveLength(1);
    expect(spinning()[0]).toHaveClass("todo-mark-active", SPIN);
    expect(spinning()[0].closest("li")).toHaveAttribute("data-status", "in_progress");
    // The wrapper turns, not the SVG: Chrome cannot composite a transform on an SVG element.
    expect(container.querySelector("svg[class*='animate-']")).toBeNull();

    rerender(<TodoCard isRunning={false} live={false} result={laptop} />);
    expect(spinning()).toEqual([]);
  });

  it("ticks an item in place when a newer revision arrives: the same rows, their states and the count updated", async () => {
    mocks.gateway.request.mockResolvedValue({ ok: true, payload: laptop });
    const { rerender } = render(<TodoCard isRunning={false} live result={laptop} />);
    await waitFor(() => expect(mocks.gateway.request).toHaveBeenCalled());
    const before = screen.getAllByRole("listitem");

    rerender(
      <TodoCard
        isRunning={false}
        live
        result={{
          ...laptop,
          revision: 4,
          items: [
            { id: "a", text: "Run the software update", status: "completed" },
            { id: "b", text: "Install the password manager", status: "completed" },
            { id: "c", text: "Restore the files", status: "in_progress" },
          ],
        }}
      />,
    );

    const after = screen.getAllByRole("listitem");
    after.forEach((row, index) => expect(row).toBe(before[index]));
    expect(after.map((row) => row.getAttribute("data-status"))).toEqual(["completed", "completed", "in_progress"]);
    expect(screen.getByText("2/3 done")).toBeInTheDocument();
    expect(screen.getByRole("listitem", { current: "step" })).toBe(after[2]);
  });

  it("follows the agent's new order, moving the rows it already drew rather than redrawing them", async () => {
    mocks.gateway.request.mockResolvedValue({ ok: true, payload: laptop });
    const { rerender } = render(<TodoCard isRunning={false} result={laptop} />);
    await waitFor(() => expect(mocks.gateway.request).toHaveBeenCalled());
    const byText = (text: string) => screen.getByText(text).closest("li");
    const [a, b, c] = ["Run the software update", "Install the password manager", "Restore the files"].map(byText);

    rerender(<TodoCard isRunning={false} result={{ ...laptop, revision: 4, items: [laptop.items[2], laptop.items[0], laptop.items[1]] }} />);

    expect(screen.getAllByRole("listitem")).toEqual([c, a, b]);
  });

  it("names the list by its title and each row by its text and state for screen readers", async () => {
    mocks.gateway.request.mockResolvedValue({ ok: true, payload: laptop });
    render(<TodoCard isRunning={false} result={laptop} />);
    await waitFor(() => expect(mocks.gateway.request).toHaveBeenCalled());

    const list = screen.getByRole("list", { name: "To-do" });
    expect(list).toHaveAttribute("role", "list");
    expect(within(list).getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      "Run the software update, Done",
      "Install the password manager, Active",
      "Restore the files, Pending",
    ]);
    expect(screen.getByRole("listitem", { current: "step" })).toHaveTextContent("Install the password manager");
    // The marks say nothing a screen reader would read twice.
    for (const mark of list.querySelectorAll(".todo-mark")) expect(mark).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByText("To-do").closest('[aria-busy]')).toHaveAttribute("aria-busy", "false");
  });

  it("shows a failed item with its reason as a muted note under it", async () => {
    const failed = {
      status: "ok",
      revision: 4,
      updatedAt: 456,
      items: [
        {
          id: "task-2",
          text: "Publish the feature",
          status: "failed",
          reason: "Registry unavailable",
        },
      ],
    };
    mocks.gateway.request.mockResolvedValue({ ok: true, payload: failed });

    render(<TodoCard isRunning={false} result={failed} />);

    expect(await screen.findByText(/^, Failed$/)).toHaveClass("sr-only");
    expect(screen.getByRole("listitem")).toHaveAttribute("data-status", "failed");
    expect(screen.getByText("Registry unavailable")).toHaveClass("todo-note", "text-xs");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("folds an item's detail under its line until the line is pressed, and gives a line with no detail no toggle", async () => {
    const share = {
      status: "ok",
      revision: 5,
      updatedAt: 789,
      items: [
        {
          id: "share",
          text: "Send the revised agreement to Mai",
          status: "pending",
          detail: "Await Frank's approval.\nThen replace shared/abc/agreement.pdf (hash 6de5ccb64f5b).",
        },
        { id: "plain", text: "Tell Frank it went", status: "pending" },
      ],
    };
    mocks.gateway.request.mockResolvedValue({ ok: true, payload: share });
    render(<TodoCard isRunning={false} result={share} />);
    await waitFor(() => expect(mocks.gateway.request).toHaveBeenCalled());

    // One toggle: the line with detail. The plain line stays text.
    const toggle = screen.getByRole("button");
    expect(toggle).toHaveClass("todo-toggle");
    // jsdom's name joins the hidden status word with a space a browser does not add.
    expect(toggle).toHaveAccessibleName(/^Send the revised agreement to Mai ?, Pending$/);
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    const detail = screen.getByText(/Await Frank's approval\./);
    expect(detail).toHaveClass("todo-detail-text", "text-xs");
    const fold = detail.closest(".todo-detail") as HTMLElement;
    expect(fold).toHaveAttribute("data-collapsed", "true");
    expect(toggle).toHaveAttribute("aria-controls", fold.id);

    act(() => toggle.click());
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(fold).not.toHaveAttribute("data-collapsed"));

    act(() => toggle.click());
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("does not present an unresolved list as empty", async () => {
    let resolveRequest: ((value: unknown) => void) | undefined;
    mocks.gateway.request.mockReturnValue(
      new Promise((resolve) => {
        resolveRequest = resolve;
      }),
    );

    const onConfirmedEmpty = vi.fn();
    const { container } = render(
      <TodoCard
        isRunning={false}
        result={{ status: "ok", revision: 0, updatedAt: null, items: [] }}
        onConfirmedEmpty={onConfirmedEmpty}
      />,
    );

    expect(screen.getByText("Loading")).toBeInTheDocument();
    expect(container.firstElementChild).toHaveAttribute("aria-busy", "true");
    expect(container.querySelector(".todo-spinner .animate-spin")).not.toBeNull();
    expect(screen.queryByText("Empty")).not.toBeInTheDocument();
    expect(screen.queryByText("No tasks in this conversation.")).not.toBeInTheDocument();

    await act(async () => {
      resolveRequest?.({
        ok: true,
        payload: { status: "ok", revision: 0, updatedAt: null, items: [] },
      });
    });

    await waitFor(() => {
      expect(onConfirmedEmpty).toHaveBeenCalledOnce();
      expect(container).toBeEmptyDOMElement();
    });
  });

  it("says a list with a place of its own is empty, under its title, where a reply draws nothing", async () => {
    mocks.gateway.request.mockResolvedValue({ ok: true, payload: { status: "ok", revision: 2, updatedAt: 1, items: [] } });
    render(<TodoCard isRunning={false} list="Cleared" result={undefined} standalone />);

    expect(await screen.findByText("Nothing on this list.")).toHaveClass("todo-sub");
    expect(screen.getByText("Cleared")).toHaveClass("todo-title");
    expect(screen.queryByText("0/0 done")).not.toBeInTheDocument();
  });

  it("says of a list with a place of its own that it could not be loaded or is gone, never that it is empty, and reads it again once connected", async () => {
    let connected: (status: string) => void = () => undefined;
    const gateway = mocks.gateway as typeof mocks.gateway & { onStatus?: (listener: (status: string) => void) => () => void };
    gateway.onStatus = (listener) => {
      connected = listener;
      return () => undefined;
    };
    try {
      mocks.gateway.request.mockRejectedValueOnce(new Error("not connected"));
      const view = render(<TodoCard isRunning={false} result={undefined} standalone />);
      expect(await screen.findByText("This list could not be loaded.")).toBeInTheDocument();
      expect(screen.queryByText("Nothing on this list.")).toBeNull();
      act(() => connected("connected"));
      expect(await screen.findByText("Ship the feature")).toBeInTheDocument();
      view.unmount();

      mocks.gateway.request.mockResolvedValueOnce({ ok: false, payload: { error: "todo_list_not_found", message: "This conversation has no such list." } });
      render(<TodoCard isRunning={false} result={undefined} list="Checks" standalone />);
      expect(await screen.findByText("This is no longer here.")).toBeInTheDocument();
    } finally {
      delete gateway.onStatus;
    }
  });

  it("reads a list with a place of its own again as the agent's turn ends, without a spinner, and one in a reply only once", async () => {
    mocks.gateway.request.mockResolvedValue({ ok: true, payload: laptop });
    const tree = (standalone: boolean, live: boolean) => <TodoCard isRunning={false} live={live} result={laptop} standalone={standalone} />;
    const { container, rerender, unmount } = render(tree(true, true));
    await waitFor(() => expect(container.querySelector(".todo-spinner")).toBeNull());
    expect(mocks.gateway.request).toHaveBeenCalledTimes(1);

    // The agent ticked an item in a call whose result never reached this page.
    const ticked = { ...laptop, revision: 4, items: laptop.items.map((item) => ({ ...item, status: "completed" })) };
    mocks.gateway.request.mockResolvedValue({ ok: true, payload: ticked });
    rerender(tree(true, false));
    expect(container.querySelector(".todo-spinner")).toBeNull();
    expect(await screen.findByText("3/3 done")).toBeInTheDocument();
    unmount();

    mocks.gateway.request.mockClear();
    const inReply = render(tree(false, true));
    await act(async () => {});
    inReply.rerender(tree(false, false));
    await act(async () => {});
    expect(mocks.gateway.request).toHaveBeenCalledTimes(1);
  });

  it("does not let a late historical result replace a newer fetched revision", async () => {
    const current = {
      status: "ok",
      revision: 3,
      updatedAt: 123,
      items: [{ id: "task-1", text: "Ship the feature", status: "in_progress" }],
    };
    mocks.gateway.request.mockResolvedValue({ ok: true, payload: current });

    const { rerender } = render(<TodoCard isRunning={false} result={undefined} />);
    expect(await screen.findByText(/^, Active$/)).toBeInTheDocument();

    rerender(
      <TodoCard
        isRunning={false}
        result={{
          status: "ok",
          revision: 2,
          updatedAt: 100,
          items: [{ id: "task-1", text: "Ship the feature", status: "pending" }],
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/^, Active$/)).toBeInTheDocument();
      expect(screen.queryByText(/^, Pending$/)).not.toBeInTheDocument();
    });
  });
});
