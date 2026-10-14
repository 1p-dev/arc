/** @vitest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: { request: vi.fn() },
  permanentlyDeleteChat: vi.fn(),
  restoreChatFromTrash: vi.fn(),
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    custom: vi.fn(),
    dismiss: vi.fn(),
  },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
}));

vi.mock("@/lib/chat-trash", () => ({
  permanentlyDeleteChat: (...args: unknown[]) => state.permanentlyDeleteChat(...args),
  restoreChatFromTrash: (...args: unknown[]) => state.restoreChatFromTrash(...args),
  trashSubtreeRoots: (items: Array<{ parentKey: string | null }>) => (
    items.filter((item) => !item.parentKey)
  ),
}));

vi.mock("sonner", () => ({
  Toaster: () => null,
  toast: state.toast,
}));

import { TrashActionProvider, useTrashAction } from "@/contexts/TrashActionContext";
import type { TrashedChat } from "@/lib/chat-trash";

function trashedChat(index: number): TrashedChat {
  const sessionKey = `agent:main:aa:trash-${index}`;
  return {
    type: "chat",
    key: sessionKey,
    parentKey: null,
    parentRelation: null,
    sessionKey,
    sessionId: `session-${index}`,
    agentId: "main",
    projectId: "project-a",
    title: `Chat ${index}`,
    deletedAt: `2026-07-18T12:${String(index).padStart(2, "0")}:00.000Z`,
    generationIds: [`session-${index}`],
    lineageStatus: "complete",
  };
}

const chats = [trashedChat(0), trashedChat(1), trashedChat(2)];

function TrashRoute() {
  const { runTrashAction } = useTrashAction();
  return (
    <button type="button" onClick={() => void runTrashAction("purge", chats)}>
      Start deleting
    </button>
  );
}

function renderRoutes() {
  return render(
    <MemoryRouter initialEntries={["/trash"]}>
      <TrashActionProvider>
        <Link to="/elsewhere">Leave Trash</Link>
        <Routes>
          <Route path="/trash" element={<TrashRoute />} />
          <Route path="/elsewhere" element={<p>Another Player One page</p>} />
        </Routes>
      </TrashActionProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  state.restoreChatFromTrash.mockResolvedValue(1);
});

describe("TrashActionProvider", () => {
  it("minimises, reopens and keeps deleting after the Trash route unmounts", async () => {
    const completions: Array<(value: number) => void> = [];
    state.permanentlyDeleteChat.mockImplementation(() => new Promise<number>((resolve) => {
      completions.push(resolve);
    }));

    renderRoutes();

    fireEvent.click(screen.getByRole("button", { name: "Start deleting" }));
    expect(await screen.findByRole("dialog", { name: "Deleting chats" })).toBeInTheDocument();

    await waitFor(() => {
      const unloadEvent = new Event("beforeunload", { cancelable: true });
      expect(window.dispatchEvent(unloadEvent)).toBe(false);
      expect(unloadEvent.defaultPrevented).toBe(true);
    });

    fireEvent.click(screen.getByRole("button", { name: "Minimise progress" }));
    await waitFor(() => expect(state.toast.custom).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Deleting chats" })).not.toBeInTheDocument());

    const renderMinimisedToast = state.toast.custom.mock.calls.at(-1)?.[0] as (() => ReactNode);
    render(<>{renderMinimisedToast()}</>);
    expect(screen.getByText("Deleting chats")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show progress" }));
    expect(await screen.findByRole("dialog", { name: "Deleting chats" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Minimise progress" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Deleting chats" })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("link", { name: "Leave Trash" }));
    expect(await screen.findByText("Another Player One page")).toBeInTheDocument();

    await act(async () => completions[0]?.(1));
    await waitFor(() => expect(completions).toHaveLength(2));
    await act(async () => completions[1]?.(1));
    await waitFor(() => expect(completions).toHaveLength(3));
    await act(async () => completions[2]?.(1));

    await waitFor(() => expect(state.permanentlyDeleteChat).toHaveBeenCalledTimes(3));
    expect(state.toast.success).toHaveBeenCalledWith("3 chats permanently deleted");
    expect(screen.getByText("Another Player One page")).toBeInTheDocument();

    await waitFor(() => {
      const unloadEvent = new Event("beforeunload", { cancelable: true });
      expect(window.dispatchEvent(unloadEvent)).toBe(true);
      expect(unloadEvent.defaultPrevented).toBe(false);
    });
  });
});
