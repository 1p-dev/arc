/** @vitest-environment jsdom */

// The chat settings modal's Pinned items section (private-repo/1p/plans/session-compaction-strategies/sections/
// 08-the-session-modal.md; the pins plan, private-repo/1p/plans/compaction/sections/12-pins.md), two pages (Frank,
// 2026-11-13: "pinned is split into what's pinned, and adding new pins"): Pinned, the chat's pinned files and texts in
// the order the model reads them, with each one's size and the total, then its skills and tools, each removable; and
// Add, a file (picked from the workspace or typed) or a text, through the gateway's `pins.*` methods. A read-only chat
// sees the list and changes nothing, and has no Add. The words and the answers' parsing have their own file
// (chat-settings-pinned-words.test.ts).

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "agent:main:thread-1";

const fake = vi.hoisted(() => ({ gateway: { status: "connected", request: vi.fn() } }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => fake.gateway }));

import AddPinnedItemPage from "@/components/chat-settings/pinned/AddPinnedItemPage";
import PinnedItemsPage from "@/components/chat-settings/pinned/PinnedItemsPage";
import { CHAT_SETTINGS_AREAS } from "@/components/chat-settings/tabs";

type Row = {
  id: string;
  kind: string;
  value: string;
  triggers?: string[];
  bytes?: number;
  pinnedBy: unknown;
  pinnedAt: string | null;
  unreadable?: string;
};

const HOUR = 3_600_000;
const LIMITS = { pins: 20, bytes: 150 * 1024, warningBytes: 64 * 1024, textBytes: 64 * 1024 };
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

let rows: Row[];
let place: Record<string, unknown>;
let listAnswer: (() => unknown) | null;
let addAnswer: ((params: Record<string, unknown>) => unknown) | null;
let calls: Array<{ method: string; params: Record<string, unknown> }>;

const total = () => rows.filter((row) => row.kind !== "tool").reduce((sum, row) => sum + (row.bytes ?? 0), 0);
const state = () => ({ pins: rows, totalBytes: total() });

beforeEach(() => {
  rows = [
    { id: "file:aaaa0001", kind: "file", value: "arc/DIRECTIVE.md", bytes: 2_150, pinnedBy: { sessionKey: "agent:main:arc", label: "Arc coordinator" }, pinnedAt: ago(50) },
    { id: "text:aaaa0002", kind: "text", value: "Answer in British English.", bytes: 26, pinnedBy: "you", pinnedAt: ago(3) },
    { id: "file:aaaa0003", kind: "file", value: "notes/brief.md", bytes: 4_404, pinnedBy: { sessionKey: KEY }, pinnedAt: ago(1) },
    { id: "skill:writing-style", kind: "skill", value: "writing-style", bytes: 3_180, pinnedBy: { sessionKey: KEY }, pinnedAt: ago(1) },
    { id: "tool:web_fetch", kind: "tool", value: "web_fetch", pinnedBy: "loaded", pinnedAt: null },
  ];
  place = {
    limits: LIMITS,
    filesRoot: { workspaceId: "ws-1", path: "teams/writer" },
  };
  listAnswer = null;
  addAnswer = null;
  calls = [];
  fake.gateway.request.mockReset();
  fake.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
    calls.push({ method, params });
    if (method === "pins.list") return { ok: true, payload: listAnswer ? listAnswer() : { ok: true, ...state(), ...place } };
    if (method === "pins.add") {
      if (addAnswer) return { ok: true, payload: addAnswer(params) };
      const kind = params.kind as string;
      const value = params.value as string;
      const triggers = Array.isArray(params.triggers) ? (params.triggers as string[]) : undefined;
      const row: Row = {
        id: `${kind}:new${rows.length}`,
        kind,
        value,
        ...(triggers && triggers.length > 0 ? { triggers } : {}),
        bytes: kind === "file" ? 6_120 : value.length,
        pinnedBy: "you",
        pinnedAt: new Date().toISOString(),
      };
      rows = [...rows.filter((held) => held.kind === "file" || held.kind === "text"), row, ...rows.filter((held) => held.kind === "skill" || held.kind === "tool")];
      return { ok: true, payload: { ok: true, pin: row, note: "", ...state() } };
    }
    if (method === "pins.update") {
      const target = rows.find((row) => row.id === params.id);
      if (!target) return { ok: true, payload: { ok: false, code: "refused", message: "No pin has that id." } };
      const triggers = Array.isArray(params.triggers) ? (params.triggers as string[]) : [];
      const next = triggers.length > 0 ? { ...target, triggers } : { ...target, triggers: undefined };
      rows = rows.map((row) => (row.id === target.id ? next : row));
      return { ok: true, payload: { ok: true, pin: next, note: "", ...state() } };
    }
    if (method === "pins.remove") {
      const removed = rows.find((row) => row.id === params.id);
      rows = rows.filter((row) => row !== removed);
      return { ok: true, payload: { ok: true, removed, note: "", ...state() } };
    }
    if (method === "workspace.files.search") {
      // The workspace answers with paths from its own root; the chat's folder in it is teams/writer.
      const hits = ["teams/writer/notes/style-guide.md", "teams/writer/notes/brief.md", "elsewhere/style.md"].map((path) => ({ path, match: "name" }));
      return { ok: true, payload: { root: "/w", path: params.path, query: params.query, hits } };
    }
    return { ok: true, payload: {} };
  });
});

afterEach(() => {
  cleanup();
});

/** Pinned items › Pinned: the list. */
async function renderTab(readOnly = false) {
  const view = render(<PinnedItemsPage sessionKey={KEY} readOnly={readOnly} />);
  await screen.findByRole("heading", { name: "Files and texts" });
  return view;
}

/** Pinned items › Add. */
async function renderAdd() {
  const view = render(<AddPinnedItemPage sessionKey={KEY} readOnly={false} />);
  await screen.findByRole("heading", { name: "Add an item" });
  return view;
}

const section = (name: string) => screen.getByRole("heading", { name }).closest("section") as HTMLElement;
const rowValues = (name: string) =>
  Array.from(section(name).querySelectorAll<HTMLElement>("[data-pinned-item]")).map((row) => row.dataset.pinnedItem);

describe("the section's place in the modal", () => {
  it("is This chat's section after Compaction, titled Pinned items, with Pinned and Add, and never the bare word that pins a chat to the sidebar", () => {
    const thisChat = CHAT_SETTINGS_AREAS.find((area) => area.id === "chat");
    expect(thisChat?.sections.map((entry) => entry.id)).toEqual(["compaction", "account-pool", "pinned", "messages", "organisation", "name-and-picture"]);
    const pinned = thisChat?.sections.find((entry) => entry.id === "pinned");
    expect(pinned?.label).toBe("Pinned items");
    expect(pinned?.pages.map((page) => [page.id, page.label])).toEqual([["items", "Pinned"], ["add", "Add"]]);
    // A link from when it was a tab still opens it.
    expect(pinned?.formerIds).toEqual(["pinned-items"]);
    // A read-only chat lists and changes nothing: it has no Add.
    expect(pinned?.pages.map((page) => page.appliesTo({ sessionKey: KEY, readOnly: true }))).toEqual([true, false]);
  });

  it("says nowhere on either page the bare word Pin or Pins", async () => {
    for (const [Page, heading] of [
      [PinnedItemsPage, "Files and texts"],
      [AddPinnedItemPage, "Add an item"],
    ] as const) {
      const view = render(<Page sessionKey={KEY} readOnly={false} />);
      // The page once its list is in: the intro, the total and the page's own heading.
      await screen.findByRole("heading", { name: heading });
      expect(screen.getByText("Pinned items reach the model at the start of the chat and again after every compaction.")).toBeInTheDocument();
      expect(document.querySelector("[data-pinned-total]")).not.toBeNull();
      const words = document.body.textContent ?? "";
      expect(words).not.toMatch(/\bpins?\b/i);
      const names = screen.getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent ?? "");
      for (const name of names) expect(name).not.toMatch(/\bpins?\b/i);
      view.unmount();
    }
  });
});

// Frank, 2026-11-13: "get rid of the ugly 'loading pinned items' that flickers when i change tab - never do that".
describe("while the list is on its way", () => {
  it("shows nothing for the first 300 ms, and only then says it is loading", () => {
    vi.useFakeTimers();
    try {
      fake.gateway.request.mockImplementation(() => new Promise(() => {}));
      render(<PinnedItemsPage sessionKey={KEY} readOnly={false} />);
      act(() => {
        vi.advanceTimersByTime(299);
      });
      expect(screen.queryByText("Loading pinned items…")).not.toBeInTheDocument();
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(screen.getByRole("status")).toHaveTextContent("Loading pinned items…");
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens again on the list it last showed, at once, and reads it afresh behind it", async () => {
    const first = await renderTab();
    first.unmount();
    // Another page and back: the read is slow this time.
    let answer: (value: unknown) => void = () => {};
    fake.gateway.request.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const again = render(<AddPinnedItemPage sessionKey={KEY} readOnly={false} />);
    expect(screen.getByRole("heading", { name: "Add an item" })).toBeInTheDocument();
    expect(document.querySelector("[data-pinned-total]")?.textContent).toBe("Total 9.5 KB of 150 KB");
    again.unmount();
    render(<PinnedItemsPage sessionKey={KEY} readOnly={false} />);
    expect(rowValues("Files and texts")).toEqual(["file:aaaa0001", "text:aaaa0002", "file:aaaa0003"]);
    expect(screen.queryByText("Loading pinned items…")).not.toBeInTheDocument();
    // The fresh read replaces it when it comes.
    rows = rows.filter((row) => row.id !== "text:aaaa0002");
    await act(async () => answer({ ok: true, payload: { ok: true, ...state(), ...place } }));
    expect(rowValues("Files and texts")).toEqual(["file:aaaa0001", "file:aaaa0003"]);
  });
});

describe("the list", () => {
  it("shows the files and texts in the order the model reads them, then the skills and tools, with who added each", async () => {
    await renderTab();
    expect(screen.getByText("Pinned items reach the model at the start of the chat and again after every compaction.")).toBeInTheDocument();
    expect(rowValues("Files and texts")).toEqual(["file:aaaa0001", "text:aaaa0002", "file:aaaa0003"]);
    expect(rowValues("Skills and tools")).toEqual(["skill:writing-style", "tool:web_fetch"]);

    const files = within(section("Files and texts"));
    expect(files.getByText("Added by Arc coordinator · 2d ago")).toBeInTheDocument();
    expect(files.getByText("Added by you · 3h ago")).toBeInTheDocument();
    expect(files.getByText("Added by the agent · 1h ago")).toBeInTheDocument();
    expect(within(section("Skills and tools")).getByText("Loaded by the agent")).toBeInTheDocument();
    expect(calls.filter((call) => call.method === "pins.list")).toEqual([{ method: "pins.list", params: { sessionKey: KEY } }]);
  });

  it("gives each item its size in KB, a tool none, and the total of files, texts and skills against the limit", async () => {
    await renderTab();
    const size = (id: string) => document.querySelector(`[data-pinned-item="${id}"] [data-pinned-size]`)?.textContent ?? null;
    expect(size("file:aaaa0001")).toBe("2.1 KB");
    expect(size("text:aaaa0002")).toBe("26 B");
    expect(size("skill:writing-style")).toBe("3.1 KB");
    expect(size("tool:web_fetch")).toBeNull();
    // 2,150 + 26 + 4,404 + 3,180 bytes.
    expect(document.querySelector("[data-pinned-total]")?.textContent).toBe("Total 9.5 KB of 150 KB");
  });

  it("says when a file could not be read, in place of its size", async () => {
    rows[0] = { ...rows[0], bytes: 0, unreadable: "missing" };
    await renderTab();
    const row = document.querySelector('[data-pinned-item="file:aaaa0001"]') as HTMLElement;
    expect(within(row).getByText(/Cannot be read: it is not in the workspace now/)).toBeInTheDocument();
    expect(row.querySelector("[data-pinned-size]")).toBeNull();
  });

  it("says when nothing is pinned, and leaves out the skills and tools when there are none", async () => {
    rows = [];
    await renderTab();
    expect(screen.getByText(/Nothing is pinned to this chat yet\. Add a file or a text under Add/)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Skills and tools" })).toBeNull();
    expect(document.querySelector("[data-pinned-total]")?.textContent).toBe("Total 0 B of 150 KB");
  });

  it("a read-only chat shows the same list, with no way to remove", async () => {
    await renderTab(true);
    expect(rowValues("Files and texts")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Add an item" })).toBeNull();
  });

  it("shows a file added on the Add page when it is opened again, last of the files and texts", async () => {
    await renderAdd();
    fireEvent.change(screen.getByRole("combobox", { name: "File path" }), { target: { value: "docs/glossary.md" } });
    fireEvent.click(screen.getByRole("button", { name: "Add file" }));
    await waitFor(() => expect(calls.some((call) => call.method === "pins.add")).toBe(true));
    cleanup();

    // Pages share no state: the list reads the chat's items again as it opens.
    await renderTab();
    expect(rowValues("Files and texts").at(-1)).toBe("file:new5");
  });

  it("a chat the runtime holds no record of yet says it must start first", async () => {
    listAnswer = () => ({ ok: false, code: "unknown_session", message: "No session has that key." });
    render(<PinnedItemsPage sessionKey={KEY} readOnly={false} />);
    expect(await screen.findByText("Nothing can be pinned to this chat until it has started. Send it a message first.")).toBeInTheDocument();
    cleanup();
    render(<AddPinnedItemPage sessionKey={KEY} readOnly={false} />);
    expect(await screen.findByText("Nothing can be pinned to this chat until it has started. Send it a message first.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Add an item" })).toBeNull();
  });

  it("a read that fails says so and tries again on request", async () => {
    let failing = true;
    listAnswer = () => (failing ? "not an answer" : { ok: true, ...state(), ...place });
    render(<PinnedItemsPage sessionKey={KEY} readOnly={false} />);
    expect(await screen.findByText("The pinned items could not be loaded")).toBeInTheDocument();
    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Files and texts" })).toBeInTheDocument();
  });
});

describe("adding", () => {
  it("offers the workspace's files by name, relative to the chat's folder, and adds the one taken", async () => {
    await renderAdd();
    const field = screen.getByRole("combobox", { name: "File path" });
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: "notes/sty" } });

    const options = await screen.findAllByRole("option");
    // Paths from the chat's folder; a hit outside it is not offered.
    expect(options.map((option) => option.textContent)).toEqual(["notes/brief.md", "notes/style-guide.md"]);
    const search = calls.find((call) => call.method === "workspace.files.search");
    // Names only (a glob), under the chat's folder and the folder typed.
    expect(search?.params).toEqual({ workspaceId: "ws-1", query: "*sty*", path: "teams/writer/notes", limit: 50 });

    fireEvent.keyDown(field, { key: "ArrowDown" });
    fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(field).toHaveAttribute("aria-activedescendant", options[1]?.id);
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field).toHaveValue("notes/style-guide.md");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(calls.some((call) => call.method === "pins.add")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Add file" }));
    await waitFor(() => expect(calls.find((call) => call.method === "pins.add")?.params).toEqual({
      sessionKey: KEY,
      kind: "file",
      value: "notes/style-guide.md",
    }));
    await waitFor(() => expect(document.querySelector("[data-pinned-status]")?.textContent).toBe(
      "Added. The agent gets it in full at its next turn, and again after every compaction.",
    ));
    expect(field).toHaveValue("");
    expect(document.querySelector("[data-pinned-total]")?.textContent).toBe("Total 15.5 KB of 150 KB");
  });

  it("Enter with no file taken adds the path as typed", async () => {
    await renderAdd();
    const field = screen.getByRole("combobox", { name: "File path" });
    fireEvent.change(field, { target: { value: "docs/glossary.md" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(calls.find((call) => call.method === "pins.add")?.params.value).toBe("docs/glossary.md"));
  });

  it("a refusal is said under the field in the runtime's words, and what was typed stays", async () => {
    addAnswer = () => ({ ok: false, code: "refused", message: '"../secret.md" has an empty, "." or ".." segment.' });
    await renderAdd();
    const field = screen.getByRole("combobox", { name: "File path" });
    fireEvent.change(field, { target: { value: "../secret.md" } });
    fireEvent.click(screen.getByRole("button", { name: "Add file" }));
    expect(await screen.findByRole("alert")).toHaveTextContent('"../secret.md" has an empty, "." or ".." segment.');
    expect(field).toHaveValue("../secret.md");
    expect(document.querySelector("[data-pinned-total]")?.textContent).toBe("Total 9.5 KB of 150 KB");
  });

  it("adds a text, and past 64 KB says so in its own words, not the runtime's words for an agent", async () => {
    await renderAdd();
    expect(document.querySelector("[data-pinned-warning]")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Text" }));
    const box = screen.getByRole("textbox", { name: "Text" });
    fireEvent.change(box, { target: { value: "Keep the kiln log in metric." } });
    addAnswer = (params) => {
      // As if the total now came to 69.8 KB: the tab reads that from the total, whatever warning the runtime words.
      rows = [...rows.slice(0, 3), { id: "text:new", kind: "text", value: params.value as string, bytes: 61_700, pinnedBy: "you", pinnedAt: new Date().toISOString() }, ...rows.slice(3)];
      return { ok: true, note: "", warning: "Reorganize them if you can: pin one short index file.", ...state() };
    };
    fireEvent.click(screen.getByRole("button", { name: "Add text" }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "pins.add")?.params).toEqual({ sessionKey: KEY, kind: "text", value: "Keep the kiln log in metric." }),
    );
    // The note that the items are heavy shows where the add was made, as on the list.
    await waitFor(() => expect(document.querySelector("[data-pinned-warning]")).not.toBeNull());
    const warning = document.querySelector("[data-pinned-warning]");
    expect(warning).toHaveTextContent(
      "These come to 69.8 KB, past 64 KB. All of it is given to the model again after every compaction, so it takes that much room in every context window. Shorten, merge or remove some if you can.",
    );
    expect(warning?.textContent).not.toMatch(/\bpin\b/i);
    expect(document.querySelector("[data-pinned-total]")).toHaveAttribute("data-past-warning", "true");
    expect(box).toHaveValue("");
  });

  it("a text longer than one may be is caught before it is sent", async () => {
    place = { ...place, limits: { ...LIMITS, textBytes: 2048 } };
    await renderAdd();
    fireEvent.click(screen.getByRole("radio", { name: "Text" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Text" }), { target: { value: "é".repeat(1100) } });
    expect(document.querySelector("[data-pinned-hint]")).toHaveTextContent("A text is at most 2 KB. For anything longer, add a file.");
    fireEvent.click(screen.getByRole("button", { name: "Add text" }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(calls.some((call) => call.method === "pins.add")).toBe(false);
  });

  it("says when the item was already there", async () => {
    addAnswer = () => ({ ok: true, alreadyPinned: true, note: "", ...state() });
    await renderAdd();
    fireEvent.change(screen.getByRole("combobox", { name: "File path" }), { target: { value: "notes/brief.md" } });
    fireEvent.click(screen.getByRole("button", { name: "Add file" }));
    await waitFor(() => expect(document.querySelector("[data-pinned-status]")?.textContent).toBe("That file is already in the list."));
  });

  it("a chat in a sandbox says why no file can be added, and opens on Text", async () => {
    place = { limits: place.limits, filesRefused: "Files cannot be pinned to a session that runs in a sandbox." };
    await renderAdd();
    expect(screen.getByRole("radio", { name: "Text" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("radio", { name: "File" }));
    expect(screen.getByText("Files cannot be pinned to a session that runs in a sandbox.")).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("a chat nothing can reach says why and offers no form", async () => {
    place = { limits: place.limits, refused: "Files and texts cannot be pinned to a coding-harness session." };
    await renderAdd();
    const add = section("Add an item");
    expect(within(add).getByText("Files and texts cannot be pinned to a coding-harness session.")).toBeInTheDocument();
    expect(within(add).queryByRole("button")).toBeNull();
  });

  it("a chat holding as many files, texts and skills as it may says so, and its Add does nothing", async () => {
    // Four counted here (the tool never counts), against a limit of four.
    place = { ...place, limits: { ...LIMITS, pins: 4 } };
    await renderAdd();
    expect(document.querySelector("[data-pinned-hint]")).toHaveTextContent(
      "This chat holds the most it can: 4 files, texts and skills together. Remove one to add another.",
    );
    fireEvent.change(screen.getByRole("combobox", { name: "File path" }), { target: { value: "docs/glossary.md" } });
    fireEvent.click(screen.getByRole("button", { name: "Add file" }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(calls.some((call) => call.method === "pins.add")).toBe(false);
  });

  it("Escape closes the list of files and keeps what was typed", async () => {
    await renderAdd();
    const field = screen.getByRole("combobox", { name: "File path" });
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: "notes/sty" } });
    await screen.findByRole("listbox");
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      field.dispatchEvent(escape);
    });
    // Handled before the dialog's own listener, which leaves a handled Escape alone.
    expect(escape.defaultPrevented).toBe(true);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(field).toHaveValue("notes/sty");
  });

  it("with no workspace folder to search, the field takes a typed path and asks nothing", async () => {
    place = { limits: place.limits };
    await renderAdd();
    const field = screen.getByRole("combobox", { name: "File path" });
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: "notes" } });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 300)));
    expect(calls.some((call) => call.method === "workspace.files.search")).toBe(false);
    expect(screen.getByText("The file's path from the chat's workspace.")).toBeInTheDocument();
  });
});

describe("removing", () => {
  it("removes the item, says the agent is not told, and keeps the keyboard on the row now in its place", async () => {
    await renderTab();
    const button = screen.getByRole("button", { name: "Remove “Answer in British English.”" });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(rowValues("Files and texts")).toEqual(["file:aaaa0001", "file:aaaa0003"]));
    expect(calls.find((call) => call.method === "pins.remove")?.params).toEqual({ sessionKey: KEY, id: "text:aaaa0002" });
    expect(document.querySelector("[data-pinned-status]")?.textContent).toBe(
      "Removed “Answer in British English.”. It is not given again; what the agent has already read stays until the next compaction. The agent is not told.",
    );
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName("Remove notes/brief.md"));
  });

  it("removes a tool the agent loaded, from its own list", async () => {
    await renderTab();
    fireEvent.click(screen.getByRole("button", { name: "Remove web_fetch" }));
    await waitFor(() => expect(rowValues("Skills and tools")).toEqual(["skill:writing-style"]));
    expect(document.querySelector("[data-pinned-status]")?.textContent).toMatch(/^Removed web_fetch\. The agent's next turn no longer has it\./);
  });

  it("a remove the runtime refuses says so in the tab's words and reads the list again", async () => {
    await renderTab();
    // The agent removed it a moment ago: the runtime's refusal names its tool, which the tab does not show.
    fake.gateway.request.mockImplementationOnce(async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      rows = rows.filter((row) => row.id !== "file:aaaa0001");
      return { ok: true, payload: { ok: false, code: "refused", message: 'No pin on this session has the id "file:aaaa0001". List them with pins(action=list).' } };
    });
    fireEvent.click(screen.getByRole("button", { name: "Remove arc/DIRECTIVE.md" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("It could not be removed: it may have gone already. The list has been read again.");
    await waitFor(() => expect(rowValues("Files and texts")).toEqual(["text:aaaa0002", "file:aaaa0003"]));
    expect(calls.filter((call) => call.method === "pins.list")).toHaveLength(2);
  });

  it("removing the last file or text puts the keyboard on the line that says the list is empty", async () => {
    rows = rows.filter((row) => row.id === "file:aaaa0001");
    await renderTab();
    const button = screen.getByRole("button", { name: "Remove arc/DIRECTIVE.md" });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(rowValues("Files and texts")).toEqual([]));
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector("[data-pinned-empty]")));
    expect(document.activeElement).toHaveTextContent(/Nothing is pinned to this chat yet/);
  });

  it("a remove that fails says why and leaves the list as it was", async () => {
    fake.gateway.request.mockImplementationOnce(async () => ({ ok: true, payload: { ok: true, ...state(), ...place } }));
    await renderTab();
    fake.gateway.request.mockImplementationOnce(async () => {
      throw new Error("socket closed");
    });
    fireEvent.click(screen.getByRole("button", { name: "Remove arc/DIRECTIVE.md" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The change could not be saved. Check the connection and try again.");
    expect(rowValues("Files and texts")).toHaveLength(3);
  });
});

describe("pre-compaction reminder toggle and badge", () => {
  it("shows the Before compaction badge on triggered items and toggles triggers via pins.update, never on tools", async () => {
    rows[0] = { ...rows[0], triggers: ["pre-compaction"] };
    await renderTab();

    const firstRow = document.querySelector('[data-pinned-item="file:aaaa0001"]') as HTMLElement;
    expect(within(firstRow).getByText("Before compaction")).toBeInTheDocument();
    const firstSwitch = within(firstRow).getByRole("switch", { name: "Remind before compaction for arc/DIRECTIVE.md" });
    expect(firstSwitch).toHaveAttribute("aria-checked", "true");

    const toolRow = document.querySelector('[data-pinned-item="tool:web_fetch"]') as HTMLElement;
    expect(within(toolRow).queryByRole("switch")).toBeNull();
    expect(within(toolRow).queryByText("Before compaction")).toBeNull();

    fireEvent.click(firstSwitch);
    await waitFor(() =>
      expect(calls.find((call) => call.method === "pins.update")?.params).toEqual({
        sessionKey: KEY,
        id: "file:aaaa0001",
        triggers: [],
      }),
    );
    await waitFor(() => expect(within(firstRow).queryByText("Before compaction")).toBeNull());
    expect(document.querySelector("[data-pinned-status]")?.textContent).toBe(
      "Pre-compaction reminder turned off for arc/DIRECTIVE.md.",
    );

    const skillRow = document.querySelector('[data-pinned-item="skill:writing-style"]') as HTMLElement;
    const skillSwitch = within(skillRow).getByRole("switch", { name: "Remind before compaction for writing-style" });
    fireEvent.click(skillSwitch);
    await waitFor(() =>
      expect(calls.filter((call) => call.method === "pins.update").at(-1)?.params).toEqual({
        sessionKey: KEY,
        id: "skill:writing-style",
        triggers: ["pre-compaction"],
      }),
    );
    await waitFor(() => expect(within(skillRow).getByText("Before compaction")).toBeInTheDocument());
  });

  it("read-only chats keep the Before compaction badge without offering switches", async () => {
    rows[0] = { ...rows[0], triggers: ["pre-compaction"] };
    await renderTab(true);
    const firstRow = document.querySelector('[data-pinned-item="file:aaaa0001"]') as HTMLElement;
    expect(within(firstRow).getByText("Before compaction")).toBeInTheDocument();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("Add page sends triggers when Remind before compaction is turned on and resets after adding", async () => {
    await renderAdd();
    const toggle = screen.getByRole("switch", { name: "Remind before compaction" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");

    fireEvent.change(screen.getByRole("combobox", { name: "File path" }), { target: { value: "docs/glossary.md" } });
    fireEvent.click(screen.getByRole("button", { name: "Add file" }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "pins.add")?.params).toEqual({
        sessionKey: KEY,
        kind: "file",
        value: "docs/glossary.md",
        triggers: ["pre-compaction"],
      }),
    );
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
  });
});
