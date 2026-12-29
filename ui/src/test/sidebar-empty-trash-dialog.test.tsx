/** @vitest-environment jsdom */

import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TrashedChat } from "@/lib/chat-trash";

/** What a yes to the sidebar's "Empty Trash now?" does. How one chat is deleted for good is in chat-trash.test.ts. */

const mocks = vi.hoisted(() => ({
  scopeProjectId: undefined as string | undefined,
  list: vi.fn(),
  deleteForGood: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => ({ scopeProjectId: mocks.scopeProjectId }) }));
vi.mock("sonner", () => ({ toast: { success: mocks.success, error: mocks.error } }));
vi.mock("@/lib/chat-trash", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-trash")>()),
  listAllTrashedChats: mocks.list,
  permanentlyDeleteChat: mocks.deleteForGood,
}));

import { SidebarEmptyTrashDialog } from "@/components/sidebar/SidebarEmptyTrashDialog";

const chat = (id: string, title: string, parent?: string): TrashedChat => ({
  type: "chat",
  key: `agent:main:aa:${id}`,
  sessionKey: `agent:main:aa:${id}`,
  parentKey: parent ? `agent:main:aa:${parent}` : null,
  parentRelation: parent ? "spawnedBy" : null,
  sessionId: `session-${id}`,
  agentId: "main",
  projectId: "p-harbour",
  title,
  deletedAt: "2026-12-01T12:00:00.000Z",
  generationIds: [`session-${id}`],
  lineageStatus: "complete",
});
const TIDES = chat("tides", "Tide tables");
const HELPER = chat("helper", "Tide tables, the helper", "tides");
const QUAY = chat("quay", "Quay plans");

function Harness() {
  const [open, setOpen] = useState(true);
  return <SidebarEmptyTrashDialog open={open} onOpenChange={setOpen} trashCount={3} />;
}
const question = () => screen.queryByRole("alertdialog", { name: "Empty Trash now?" });
const sayYes = () => fireEvent.click(screen.getByRole("button", { name: "Empty Trash now" }));
const deleted = () => mocks.deleteForGood.mock.calls.map(([, target]) => (target as TrashedChat).sessionKey);

beforeEach(() => {
  mocks.scopeProjectId = undefined;
  for (const mock of [mocks.list, mocks.deleteForGood, mocks.success, mocks.error]) mock.mockReset();
  mocks.list.mockResolvedValue({ sessions: [TIDES, HELPER, QUAY], total: 3, projectCounts: [] });
  // A chat goes with its helpers, so each call answers how many went.
  mocks.deleteForGood.mockImplementation(async (_gateway: unknown, target: TrashedChat) => (target === TIDES ? 2 : 1));
});
afterEach(cleanup);

describe("emptying Trash from the sidebar", () => {
  it("deletes nothing before a yes, and nothing on Cancel", () => {
    render(<Harness />);
    expect(question()).toHaveTextContent("permanently delete 3 chats");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(question()).toBeNull();
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.deleteForGood).not.toHaveBeenCalled();
  });

  it("deletes each chat once, a helper with the chat it belongs to, then says how many and closes", async () => {
    render(<Harness />);
    sayYes();
    await waitFor(() => expect(question()).toBeNull());
    expect(deleted()).toEqual([TIDES.sessionKey, QUAY.sessionKey]);
    expect(mocks.success).toHaveBeenCalledExactlyOnceWith("Trash emptied: 3 chats deleted");
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it("empties the project the person is in, and every project's Trash under All", async () => {
    mocks.scopeProjectId = "p-harbour";
    render(<Harness />);
    sayYes();
    await waitFor(() => expect(question()).toBeNull());
    expect(mocks.list.mock.calls[0][1]).toEqual({ projectId: "p-harbour" });
    cleanup();

    mocks.scopeProjectId = undefined;
    render(<Harness />);
    sayYes();
    await waitFor(() => expect(question()).toBeNull());
    expect(mocks.list.mock.calls[1][1]).toEqual({});
  });

  it("can't be cancelled or started twice while it runs", async () => {
    let finish = (_count: number) => {};
    mocks.list.mockResolvedValue({ sessions: [QUAY], total: 1, projectCounts: [] });
    mocks.deleteForGood.mockReturnValue(new Promise<number>((resolve) => { finish = resolve; }));
    render(<Harness />);
    sayYes();
    expect(await screen.findByRole("button", { name: "Emptying Trash…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(question()).not.toBeNull();
    await waitFor(() => expect(mocks.deleteForGood).toHaveBeenCalledTimes(1));
    finish(1);
    await waitFor(() => expect(question()).toBeNull());
    expect(mocks.success).toHaveBeenCalledWith("Trash emptied: 1 chat deleted");
  });

  it("goes on past a chat that can't be deleted, and names it in a notice that stays", async () => {
    mocks.deleteForGood.mockImplementation(async (_gateway: unknown, target: TrashedChat) => {
      if (target === TIDES) throw new Error("Its files are in use.");
      return 1;
    });
    render(<Harness />);
    sayYes();
    await waitFor(() => expect(question()).toBeNull());
    expect(deleted()).toEqual([TIDES.sessionKey, QUAY.sessionKey]);
    expect(mocks.success).not.toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith("1 chat could not be permanently deleted", expect.objectContaining({
      description: "1 chat was permanently deleted. “Tide tables” was left in Trash. Its files are in use.",
      duration: Infinity,
    }));
  });

  it("deletes nothing when Trash can't be read, and says why", async () => {
    mocks.list.mockRejectedValue(new Error("Trash could not be loaded."));
    render(<Harness />);
    sayYes();
    await waitFor(() => expect(question()).toBeNull());
    expect(mocks.deleteForGood).not.toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith("Trash could not be loaded.", expect.objectContaining({ duration: Infinity }));
  });
});
