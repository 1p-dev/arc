/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Contacts page stays live: `contacts.changed { ids }` names the contacts
 * that changed anywhere (an agent renamed one, a connection gave one a face,
 * another tab merged two), and the page reads just those again under its own
 * list, search and filter, folds them in, and reads the page itself again only
 * when somebody new belongs on it. An open editor takes up a fresh read for
 * every draft nobody touched, so a save never writes an old name back.
 */

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, ready: true, allProjects: true, scopeProjectId: undefined, requireProjectId: () => null }),
}));
vi.mock("@/contexts/HeaderSearchContext", () => ({ useHeaderSearch: () => ({ query: "" }) }));
vi.mock("@/hooks/useProjectLinks", () => ({
  isEntityInProject: () => true,
  useProjectLinksState: () => ({ membership: {}, ready: true }),
}));
vi.mock("@/hooks/useProjectActionGuard", () => ({ useProjectActionGuard: () => ({ disabled: false, reason: null }) }));
vi.mock("@/monitors/projects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/monitors/projects")>();
  return { ...actual, reconcileProjectEntities: vi.fn(() => Promise.resolve()) };
});
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("@/components/projects/EntityProjectsTab", () => ({ EntityProjectsTab: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { TooltipProvider } from "@/components/ui/tooltip";
import { GatewayContext } from "@/gateway/store";
import Contacts from "@/pages/Contacts";

type Row = Record<string, unknown> & { id: string; displayName: string; listId: string };

function contact(id: string, displayName: string, extra: Record<string, unknown> = {}): Row {
  return {
    id,
    listId: "list_main",
    workspaceId: "default",
    displayName,
    kind: "external",
    isAgent: false,
    isPrimary: false,
    metadata: null,
    tags: [],
    channels: [],
    ...extra,
  };
}

const CARD = contact("contact_card", "Ada Example", { kind: "operator", isPrimary: true, operatorCard: true });

let rows: Row[] = [];
let card: Row = CARD;
const handlers = new Map<string, Set<(payload: unknown) => void>>();

function emit(event: string, payload: unknown) {
  for (const handler of handlers.get(event) ?? []) handler(payload);
}

const request = vi.fn((method: string, params: Record<string, unknown> = {}) => {
  if (method === "contacts.lists.list") {
    return Promise.resolve({
      ok: true,
      payload: { lists: [{ id: "list_main", name: "Main", description: null, createdAt: "", updatedAt: "" }] },
    });
  }
  if (method === "contacts.operator.get") return Promise.resolve({ ok: true, payload: { contact: card } });
  if (method === "contacts.list") {
    let matched = rows.filter((row) => row.listId === params.listId);
    if (Array.isArray(params.ids)) {
      const ids = new Set(params.ids);
      matched = matched.filter((row) => ids.has(row.id));
    }
    return Promise.resolve({ ok: true, payload: { contacts: matched } });
  }
  if (method === "contacts.update") {
    return Promise.resolve({ ok: true, payload: { contact: { ...rows.find((row) => row.id === params.id), ...params } } });
  }
  throw new Error(`Unexpected request ${method}`);
});

const gateway = {
  status: "connected",
  request,
  on: (event: string, handler: (payload: unknown) => void) => {
    const set = handlers.get(event) ?? new Set();
    set.add(handler);
    handlers.set(event, set);
    return () => set.delete(handler);
  },
};

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/manage/contacts"]}>
      <GatewayContext.Provider value={gateway as never}>
        <TooltipProvider delayDuration={0}>
          <Contacts />
        </TooltipProvider>
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
}

function calls(method: string) {
  return request.mock.calls.filter(([name]) => name === method).map(([, params]) => params);
}

/** The page's own first reads, settled: what came before a test's event. */
async function settled(): Promise<number> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return calls("contacts.list").length;
}

beforeEach(() => {
  request.mockClear();
  handlers.clear();
  card = CARD;
  rows = [contact("contact_betsy", "Betsy"), contact("contact_sam", "Sam"), CARD];
});

afterEach(cleanup);

describe("Contacts page, live", () => {
  it("redraws a contact renamed elsewhere from one re-read of its id, without reading the page again", async () => {
    renderPage();
    await screen.findByText("Betsy");
    const before = await settled();

    rows[0] = { ...rows[0], displayName: "Betsy Example" };
    act(() => emit("contacts.changed", { ids: ["contact_betsy"] }));

    await screen.findByText("Betsy Example");
    await settled();
    expect(calls("contacts.list").slice(before)).toEqual([{ listId: "list_main", ids: ["contact_betsy"], limit: 1 }]);
    expect(screen.getByText("Sam")).toBeInTheDocument();
  });

  it("drops a contact merged away, and reads the page again for somebody new", async () => {
    renderPage();
    await screen.findByText("Sam");
    const before = await settled();

    rows = rows.filter((row) => row.id !== "contact_sam");
    act(() => emit("contacts.changed", { ids: ["contact_sam"] }));
    await waitFor(() => expect(screen.queryByText("Sam")).not.toBeInTheDocument());
    expect(calls("contacts.list").slice(before)).toEqual([{ listId: "list_main", ids: ["contact_sam"], limit: 1 }]);

    rows.push(contact("contact_new", "Newcomer"));
    act(() => emit("contacts.changed", { ids: ["contact_new"] }));
    await screen.findByText("Newcomer");
    // The re-read finds somebody new on this list, so the page is read again.
    expect(calls("contacts.list").slice(before + 1)).toEqual([
      { listId: "list_main", ids: ["contact_new"], limit: 1 },
      { listId: "list_main", limit: 500 },
    ]);
  });

  it("reads the operator's card again when it is named, and only then", async () => {
    renderPage();
    await screen.findByText("Betsy");
    const before = await settled();
    const reads = calls("contacts.operator.get").length;

    act(() => emit("contacts.changed", { ids: ["contact_betsy"] }));
    await waitFor(() => expect(calls("contacts.list")).toHaveLength(before + 1));
    await settled();
    expect(calls("contacts.operator.get")).toHaveLength(reads);

    card = { ...CARD, displayName: "Ada Lovelace" };
    act(() => emit("contacts.changed", { ids: ["contact_card"] }));
    await waitFor(() => expect(calls("contacts.operator.get")).toHaveLength(reads + 1));
  });

  it("takes a fresh read into an open editor for untouched drafts, and a save keeps the operator's own edit", async () => {
    renderPage();
    fireEvent.click(await screen.findByText("Betsy"));
    const editor = await screen.findByRole("dialog");
    fireEvent.change(within(editor).getByLabelText("Description"), { target: { value: "Buyer at Acme" } });

    // An agent renames Betsy while the editor is open.
    rows[0] = { ...rows[0], displayName: "Betsy Example", description: "Old line" };
    act(() => emit("contacts.changed", { ids: ["contact_betsy"] }));
    await waitFor(() => expect(within(editor).getByLabelText("Display name")).toHaveValue("Betsy Example"));
    // The line the operator was typing stays theirs.
    expect(within(editor).getByLabelText("Description")).toHaveValue("Buyer at Acme");

    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls("contacts.update")).toHaveLength(1));
    expect(calls("contacts.update")[0]).toMatchObject({
      id: "contact_betsy",
      displayName: "Betsy Example",
      description: "Buyer at Acme",
    });
  });
});

describe("Contacts page, an open card on a phone", () => {
  it("gives the primary switch the card's whole width, in a box that grows with its label", async () => {
    renderPage();
    fireEvent.click(await screen.findByText("Betsy"));
    const editor = await screen.findByRole("dialog");
    const box = within(editor).getByLabelText("Primary external for this list").parentElement as HTMLElement;
    // jsdom has no layout, so this pins the classes: a fixed height let a label of three lines run over both edges.
    expect(box).toHaveClass("min-h-10", "py-1.5");
    expect(box).not.toHaveClass("h-10");
    expect(box.parentElement?.parentElement).toHaveClass("grid-cols-1", "sm:grid-cols-2");
  });
});

describe("Contacts page, the Trusted switch", () => {
  it("asks for a chat on Save when none is chosen, before anything is saved, and then saves the choice", async () => {
    Element.prototype.scrollIntoView ??= () => {};
    const trust = {
      contactId: "contact_betsy",
      trusted: false,
      available: true,
      chats: [
        { sessionKey: "agent:main:aa:one", agentId: "main", title: "Planning" },
        { sessionKey: "agent:main:aa:two", agentId: "main", title: "Travel" },
      ],
    };
    const answer = request.getMockImplementation()!;
    request.mockImplementation((method, params) =>
      method.startsWith("contacts.trust.") ? Promise.resolve({ ok: true, payload: trust as never }) : answer(method, params),
    );
    try {
      renderPage();
      fireEvent.click(await screen.findByText("Betsy"));
      const editor = await screen.findByRole("dialog");
      fireEvent.change(within(editor).getByLabelText("Description"), { target: { value: "Buyer at Acme" } });
      fireEvent.click(await within(editor).findByRole("switch", { name: "Trusted" }));
      fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
      expect(await within(editor).findByText(/Choose which of your chats their messages reach/)).toBeInTheDocument();
      expect(calls("contacts.update")).toEqual([]);
      expect(calls("contacts.trust.set")).toEqual([]);

      fireEvent.keyDown(within(editor).getByRole("combobox", { name: "Messages reach" }), { key: "Enter" });
      fireEvent.keyDown(await screen.findByRole("option", { name: "Travel (main)" }), { key: "Enter" });
      fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
      await waitFor(() =>
        expect(calls("contacts.trust.set")).toEqual([
          { contactId: "contact_betsy", trusted: true, messageSessionKey: "agent:main:aa:two" },
        ]),
      );
    } finally {
      request.mockImplementation(answer);
    }
  });
});

describe("Contacts page, last seen", () => {
  it("sorts by when each contact was last heard from on request, and says when on the card", async () => {
    rows[1] = { ...rows[1], lastSeenAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString() };
    renderPage();
    await screen.findByText("Sam");
    const before = await settled();
    expect(calls("contacts.list")[0]).not.toHaveProperty("sort");
    expect(document.querySelector('[data-contact-last-seen="contact_sam"]')).toHaveTextContent("Seen 3h ago");
    expect(document.querySelector('[data-contact-last-seen="contact_betsy"]')).toBeNull();

    fireEvent.change(screen.getByRole("combobox", { name: "Sort contacts" }), { target: { value: "lastSeen" } });
    await waitFor(() => expect(calls("contacts.list").length).toBeGreaterThan(before));
    expect(calls("contacts.list").at(-1)).toMatchObject({ listId: "list_main", sort: "lastSeen", limit: 500 });
  });
});
