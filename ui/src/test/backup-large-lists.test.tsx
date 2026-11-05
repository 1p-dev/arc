/** @vitest-environment jsdom */

/**
 * Large lists: 5,000 chats and 2,000 skills page from the server in bounded
 * time, the first page renders without the rest (and only the rows in view
 * are in the DOM), and "select all" sends "all" with the exclusions, never
 * thousands of ids. The same holds for the merge review's items.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportItem, ImportPreviewSummary, Page } from "@/gateway/backupApi";
import { fakeGateway } from "./backup-fixtures";

const state = vi.hoisted(() => ({
  gateway: null as unknown as ReturnType<typeof import("./backup-fixtures").fakeGateway>,
  sentinel: null as IntersectionObserverCallback | null,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ projects: [{ id: "p1", name: "Project One" }], selectedProjectId: "p1", pinnedProjectIds: new Set() }),
}));
vi.mock("@/hooks/useRecentProjects", () => ({ useRecentProjects: () => new Map() }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));

import { CandidateList } from "@/pages/backups/CandidateList";
import ChatsPanel from "@/pages/backups/ChatsPanel";
import ImportsPanel from "@/pages/backups/ImportsPanel";
import { NOTHING_SELECTED, toSelectionMode, type PickerSelection } from "@/pages/backups/selection";

const CHATS = Array.from({ length: 5000 }, (_, i) => ({ id: `chat-${String(i).padStart(4, "0")}`, name: `Chat ${String(i).padStart(4, "0")}` }));
const SKILLS = Array.from({ length: 2000 }, (_, i) => ({ id: `skill-${String(i).padStart(4, "0")}`, name: `Skill ${String(i).padStart(4, "0")}` }));

/** The server's paging, as the runtime does it: a cursor, a capped limit, a total. */
function page<T>(all: T[], params: Record<string, unknown>): Page<T> {
  const limit = Math.min(Number(params.limit ?? 50), 200);
  const start = params.cursor ? Number(params.cursor) : 0;
  const items = all.slice(start, start + limit);
  const next = start + items.length;
  return { items, nextCursor: next < all.length ? String(next) : null, total: all.length };
}

const originalHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
const originalWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");

beforeAll(() => {
  // The list's scroll box is 320 px tall, as max-h-80 makes it in a browser.
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 320 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 600 });
});

afterAll(() => {
  if (originalHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", originalHeight);
  if (originalWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", originalWidth);
});

beforeEach(() => {
  state.sentinel = null;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      private readonly callback: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
      }
      observe() {
        state.sentinel = this.callback;
      }
      unobserve() {}
      // A disconnected observer never fires again, as in a browser.
      disconnect() {
        if (state.sentinel === this.callback) state.sentinel = null;
      }
    },
  );
  state.gateway = fakeGateway({
    "backup.export.candidates": (params) => page(params.type === "skill" ? SKILLS : CHATS, params),
    "backup.export.list": () => ({ items: [], nextCursor: null, total: 0 }),
    "backup.export.start": () => ({ exportId: "e1", mode: "wholeSet" }),
  });
});

function candidateCalls() {
  return state.gateway.request.mock.calls.filter(([method]) => method === "backup.export.candidates");
}

async function reachTheBottom() {
  await act(async () => {
    state.sentinel?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    await Promise.resolve();
  });
}

function Picker({ type, label, onSelection }: { type: "chat" | "skill"; label: string; onSelection?: (s: PickerSelection) => void }) {
  const [selection, setSelection] = useState<PickerSelection>(NOTHING_SELECTED);
  return (
    <CandidateList
      type={type}
      scope={type === "skill" ? { kind: "global" } : { kind: "project", projectId: "p1" }}
      selection={selection}
      onChange={(next) => {
        setSelection(next);
        onSelection?.(next);
      }}
      label={label}
    />
  );
}

describe("5,000 chats", () => {
  it("renders the first page without the rest, with only the rows in view in the DOM", async () => {
    const started = performance.now();
    render(<Picker type="chat" label="Chats" />);
    const list = await screen.findByRole("list", { name: "Chats" });
    const elapsed = performance.now() - started;
    expect(candidateCalls()).toHaveLength(1);
    expect(candidateCalls()[0][1]).toMatchObject({ type: "chat", limit: 100 });
    expect(candidateCalls()[0][1]).not.toHaveProperty("cursor", expect.any(String));
    const rows = within(list).getAllByRole("listitem");
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.length).toBeLessThan(40);
    expect(rows[0]).toHaveAttribute("aria-setsize", "5000");
    expect(screen.getByText("Select all (5,000)")).toBeInTheDocument();
    expect(elapsed).toBeLessThan(2000);
  });

  it("asks for the next page only when the end comes into view, and keeps the DOM bounded", async () => {
    render(<Picker type="chat" label="Chats" />);
    const list = await screen.findByRole("list", { name: "Chats" });
    await reachTheBottom();
    await waitFor(() => expect(candidateCalls()).toHaveLength(2));
    expect(candidateCalls()[1][1]).toMatchObject({ cursor: "100", limit: 100 });
    await waitFor(() => expect(list.style.height).toBe(`${200 * 36}px`));
    expect(within(list).getAllByRole("listitem").length).toBeLessThan(40);
  });

  it("selects all 5,000 without loading them, and sends \"all\" with the exclusions", async () => {
    let latest: PickerSelection = NOTHING_SELECTED;
    render(<Picker type="chat" label="Chats" onSelection={(s) => { latest = s; }} />);
    await screen.findByRole("list", { name: "Chats" });
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all (5,000)" }));
    expect(screen.getByText("All 5,000 selected")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "Chat 0001" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Chat 0003" }));
    expect(screen.getByText("4,998 of 5,000 selected")).toBeInTheDocument();
    expect(toSelectionMode(latest)).toEqual({ mode: "all", except: ["chat-0001", "chat-0003"] });
    expect(candidateCalls()).toHaveLength(1);
  });

  it("starts the export with \"all\" and the exclusions, never 4,998 ids", async () => {
    render(
      <MemoryRouter>
        <ChatsPanel />
      </MemoryRouter>,
    );
    await screen.findByRole("list", { name: "Chats" });
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all (5,000)" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Chat 0002" }));
    fireEvent.click(screen.getByRole("button", { name: "Create export" }));
    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith("backup.export.start", {
        scope: { kind: "project", projectId: "p1" },
        selection: { chats: "all" },
        exclude: { chats: ["chat-0002"] },
        // The agents the chats need come whole: their skills always, their
        // working files unless the box is unticked (operator, 2026-10-10).
        flags: {
          includeDependencies: true,
          includeWorkspaceFiles: true,
          includeAgentSkills: true,
          includeSecrets: false,
          skipOnError: true,
        },
      }),
    );
  });

  it("leaves the agents' working files behind when the box is unticked", async () => {
    render(
      <MemoryRouter>
        <ChatsPanel />
      </MemoryRouter>,
    );
    await screen.findByRole("list", { name: "Chats" });
    fireEvent.click(screen.getByRole("checkbox", { name: "Chat 0001" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /^Agents' working files/ }));
    fireEvent.click(screen.getByRole("button", { name: "Create export" }));
    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith(
        "backup.export.start",
        expect.objectContaining({
          selection: { chats: ["chat-0001"] },
          flags: expect.objectContaining({ includeWorkspaceFiles: false, includeAgentSkills: true }),
        }),
      ),
    );
  });
});

describe("2,000 skills", () => {
  it("pages through all of them in bounded time, each row once", async () => {
    render(<Picker type="skill" label="Shared skills" />);
    const list = await screen.findByRole("list", { name: "Shared skills" });
    const started = performance.now();
    for (let pageNumber = 2; pageNumber <= 20; pageNumber += 1) {
      await reachTheBottom();
      await waitFor(() => expect(candidateCalls()).toHaveLength(pageNumber));
    }
    const elapsed = performance.now() - started;
    await waitFor(() => expect(list.style.height).toBe(`${2000 * 36}px`));
    const cursors = candidateCalls().map(([, params]) => (params as { cursor?: string }).cursor ?? null);
    expect(cursors).toEqual([null, ...Array.from({ length: 19 }, (_, i) => String((i + 1) * 100))]);
    // No further page is asked for once the server says there is none.
    await reachTheBottom();
    expect(candidateCalls()).toHaveLength(20);
    expect(within(list).getAllByRole("listitem").length).toBeLessThan(40);
    expect(elapsed).toBeLessThan(10_000);
  });
});

describe("the merge review's items", () => {
  const ITEMS: ImportItem[] = Array.from({ length: 3000 }, (_, i) => ({
    type: "chat",
    id: `c${i}`,
    name: `Imported chat ${i}`,
    action: i % 10 === 0 ? "collision" : "new",
    missing: [],
    addedBy: "selection",
    dependencyReason: null,
  }));
  const preview: ImportPreviewSummary = {
    summary: {
      sourceRuntimeVersion: "0.3.280",
      sourceInstanceLabel: null,
      counts: { chat: 3000, instance: 1 },
      restoredBytes: 1,
      hasInstanceEntity: true,
      includesSecrets: false,
      encrypted: false,
    },
    fullRestore: true,
    fresh: null,
    blockers: [],
    counts: { new: 2700, collision: 300, missingDep: 0 },
    projectMappings: [],
    requiresTargetProject: false,
    projects: [],
    brings: [],
    leftBehind: [],
    leftBehindCount: 0,
  };

  it("pages the items and plans with a selection mode and one collision default", async () => {
    state.gateway = fakeGateway({
      "backup.import.items": (params) => page(ITEMS, params),
      "backup.import.plan": () => ({
        planDigest: "d1",
        counts: { create: 2699, overwrite: 0, keep: 300, skip: 0, memberships: 0, foldSourceConnections: 0 },
        warnings: [],
        createdProjects: [],
      }),
    });
    render(
      <MemoryRouter>
        <ImportsPanel importId="imp1" preview={preview} askReauth={async () => ({ password: "pw" })} onApplied={() => undefined} />
      </MemoryRouter>,
    );
    const list = await screen.findByRole("list", { name: "Items in the backup" });
    expect(state.gateway.request).toHaveBeenCalledWith("backup.import.items", { importId: "imp1", cursor: undefined, limit: 100, filter: {} });
    expect(within(list).getAllByRole("listitem").length).toBeLessThan(40);
    expect(screen.getByText("All 3,000 selected")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: /Imported chat 1$/ }));
    fireEvent.click(screen.getByRole("button", { name: "Review exact plan" }));
    await waitFor(() => expect(state.gateway.request).toHaveBeenCalledWith("backup.import.plan", expect.anything()));
    const [, params] = state.gateway.request.mock.calls.find(([method]) => method === "backup.import.plan") as [string, { resolution: Record<string, unknown> }];
    expect(params.resolution).toMatchObject({
      defaultCollision: "skip",
      missingDeps: "skip",
      // The instance's own settings never come in through a merge.
      selection: { mode: "all", except: ["chat:c1", "instance:instance"] },
    });
    expect(JSON.stringify(params.resolution).length).toBeLessThan(1000);
  });
});
