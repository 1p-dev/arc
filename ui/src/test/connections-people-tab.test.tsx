/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Connections > People & agents, against a gateway double that answers
 * `contacts.list` from a fixture the way the runtime does: filtered, paged, and
 * with the total of the same predicate.
 *
 * What is pinned is the cost as much as the rows: one `contacts.list` call per
 * page or filter, nothing per row, a rename that updates its own row
 * without reading the page again, and a `contacts.changed` that reads again
 * only the ids it names.
 */

const h = vi.hoisted(() => {
  const request = vi.fn();
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const on = (event: string, handler: (payload: unknown) => void) => {
    const set = handlers.get(event) ?? new Set();
    set.add(handler);
    handlers.set(event, set);
    return () => set.delete(handler);
  };
  const emit = (event: string, payload: unknown) => {
    for (const handler of handlers.get(event) ?? []) handler(payload);
  };
  // One client for the life of the page, as the real context gives.
  return {
    request,
    handlers,
    emit,
    gateway: { request, on },
    search: "",
    toastError: vi.fn(),
    roster: [] as Array<{ id: string; name?: string; identity?: { name?: string } }>,
  };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => h.gateway }));
vi.mock("@/contexts/HeaderSearchContext", () => ({ useHeaderSearch: () => ({ query: h.search }) }));
vi.mock("sonner", () => ({ toast: { error: h.toastError, success: vi.fn() } }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => h.roster }));

import { PEOPLE_PAGE_SIZE, PeopleSection } from "@/components/connections/PeopleSection";
import { PERSON_AVATAR_URL, getAgentAvatarUrl } from "@/lib/agentAvatar";
import type { A2aPeerRow, A2aPublicationRow } from "@/lib/a2a-connections";

type Row = {
  id: string;
  listId: string;
  displayName: string;
  handle?: string;
  isAgent: boolean;
  avatarRef?: string;
  metadata: Record<string, unknown> | null;
  tags: string[];
  channels: Array<{ id: string; channel: string; address: string; verified: boolean }>;
  lastSeenAt?: string;
};

const PEER: A2aPeerRow = { peerId: "peer_1", keyId: "key_nordvik", label: "Nordvik", isSelf: false, createdAtMs: 0 };
const PUBLICATION: A2aPublicationRow = {
  publicationId: "pub_1",
  hostPeerId: "peer_self",
  hostAgentId: "support",
  isLocal: true,
  displayName: "Support",
} as A2aPublicationRow;

function remote(index: number, overrides: Partial<Row> = {}): Row {
  const id = `contact_${String(index).padStart(2, "0")}`;
  return {
    id,
    listId: "list_connections",
    displayName: `Speaker ${String(index).padStart(2, "0")}`,
    isAgent: false,
    metadata: { connection: { channel: "a2a", peerId: "peer_1", peerKeyId: "key_nordvik", name: "old name" } },
    tags: [],
    channels: [{ id: `ch_${id}`, channel: "a2a", address: `key_nordvik/${id}`, verified: false }],
    ...overrides,
  };
}

let rows: Row[] = [];

/** The runtime's `contacts.list`, over the fixture. */
function answer(method: string, params: Record<string, unknown>) {
  if (method === "contacts.list") {
    let matched = rows.filter((row) => row.listId === params.listId);
    if (typeof params.isAgent === "boolean") matched = matched.filter((row) => row.isAgent === params.isAgent);
    if (typeof params.verified === "boolean") {
      matched = matched.filter((row) => row.channels.some((ch) => ch.verified) === params.verified);
    }
    if (typeof params.channel === "string") {
      const prefix = typeof params.channelAddressPrefix === "string" ? params.channelAddressPrefix : "";
      matched = matched.filter((row) =>
        row.channels.some((ch) => ch.channel === params.channel && ch.address.startsWith(prefix)),
      );
    }
    if (typeof params.query === "string") {
      const needle = params.query.toLowerCase();
      matched = matched.filter((row) => row.displayName.toLowerCase().includes(needle));
    }
    if (Array.isArray(params.ids)) {
      const ids = new Set(params.ids);
      matched = matched.filter((row) => ids.has(row.id));
    }
    const offset = Number(params.offset ?? 0);
    const limit = Number(params.limit ?? 100);
    return Promise.resolve({ ok: true, payload: { contacts: matched.slice(offset, offset + limit), total: matched.length } });
  }
  if (method === "contacts.update") {
    const row = rows.find((entry) => entry.id === params.id)!;
    row.displayName = String(params.displayName);
    return Promise.resolve({ ok: true, payload: { contact: { ...row } } });
  }
  throw new Error(`unexpected ${method}`);
}

function listCalls() {
  return h.request.mock.calls.filter(([method]) => method === "contacts.list").map(([, params]) => params);
}

function renderTab() {
  return render(
    <MemoryRouter>
      <PeopleSection
        peerById={new Map([[PEER.peerId, PEER]])}
        publicationById={new Map([[PUBLICATION.publicationId, PUBLICATION]])}
        peerHostById={new Map()}
      />
    </MemoryRouter>,
  );
}

async function findRow(id: string): Promise<HTMLElement> {
  await waitFor(() => expect(document.querySelector(`[data-people-contact="${id}"]`)).not.toBeNull());
  return contactRow(id);
}

function contactRow(id: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(`[data-people-contact="${id}"]`);
  if (!row) throw new Error(`no row for ${id}`);
  return row;
}

beforeEach(() => {
  h.handlers.clear();
  h.request.mockReset();
  h.request.mockImplementation(answer);
  h.search = "";
  h.roster = [];
  rows = [];
});

afterEach(cleanup);

describe("People & agents", () => {
  it("names a public link's agent as the roster does, in the row and in the filter", async () => {
    // Our agent, so the roster's name, over the name on its share card.
    h.roster = [{ id: "support", name: "Support desk" }];
    rows = [
      remote(3, {
        metadata: { connection: { channel: "open-link", publicationId: "pub_1", name: "old" } },
        channels: [{ id: "b", channel: "open-link", address: "pub_1/v", verified: false }],
      }),
    ];
    renderTab();
    expect(await within(await findRow("contact_03")).findByText("Person · Support desk")).toBeInTheDocument();
    const select = screen.getByRole("combobox", { name: "Connection" });
    expect(within(select).getByRole("option", { name: "Support desk" })).toBeInTheDocument();
    expect(within(select).queryByRole("option", { name: "support" })).toBeNull();
  });

  it("lists the Connections contacts with face, name, kind, connection, handle and a tick only when verified", async () => {
    rows = [
      remote(1, { isAgent: true, handle: "c-7kq2", channels: [{ id: "a", channel: "a2a", address: "key_nordvik/s1", verified: true }] }),
      remote(2),
      remote(3, {
        metadata: { connection: { channel: "open-link", publicationId: "pub_1", name: "old" } },
        channels: [{ id: "b", channel: "open-link", address: "pub_1/v", verified: false }],
      }),
    ];
    renderTab();

    await screen.findByText("Speaker 01");
    expect(listCalls()).toEqual([{ listId: "list_connections", limit: PEOPLE_PAGE_SIZE, offset: 0, sort: "lastSeen" }]);

    const agent = contactRow("contact_01");
    // The connection by what this installation calls it now, not the name it was filed under.
    expect(within(agent).getByText("Agent · Nordvik")).toBeInTheDocument();
    expect(within(agent).getByRole("img", { name: "Verified" })).toBeInTheDocument();
    expect(within(agent).getByText("c-7kq2")).toBeInTheDocument();
    // An agent with no picture: the face generated from the contact id, never fetched.
    expect(agent.querySelector("img")?.getAttribute("src")).toBe(
      getAgentAvatarUrl({ id: "contact:contact_01", name: "Speaker 01" }),
    );
    expect(within(agent).getByRole("link", { name: /Open contact/ })).toHaveAttribute(
      "href",
      "/manage/contacts?list=list_connections&contact=contact_01",
    );

    const person = contactRow("contact_02");
    expect(within(person).getByText("Person · Nordvik")).toBeInTheDocument();
    // A person nobody has a picture of is the anonymous person, not a made-up face.
    expect(person.querySelector("img")?.getAttribute("src")).toBe(PERSON_AVATAR_URL);
    expect(within(person).queryByRole("img", { name: "Verified" })).toBeNull();
    // No handle, nothing in its place.
    expect(person.querySelector("[data-contact-handle]")).toBeNull();

    expect(within(contactRow("contact_03")).getByText("Person · Support")).toBeInTheDocument();
    // One read for the page, none per row.
    expect(h.request).toHaveBeenCalledTimes(1);
  });

  it("draws each contact's own picture, and never one that is not a path of ours", async () => {
    rows = [
      remote(1, { isAgent: true, avatarRef: "/__avatars__/shared/peer-agent?v=1" }),
      remote(2, { avatarRef: "/__avatars__/shared/peer-person?v=1" }),
      remote(3, { isAgent: true, avatarRef: "https://peer.example/face.png" }),
      remote(4, { avatarRef: "//peer.example/face.png" }),
    ];
    renderTab();
    await screen.findByText("Speaker 01");

    const face = (id: string) => contactRow(id).querySelector("img")?.getAttribute("src");
    expect(face("contact_01")).toBe("/__avatars__/shared/peer-agent?v=1");
    expect(face("contact_02")).toBe("/__avatars__/shared/peer-person?v=1");
    // Refused, so the fallback: a generated face for the agent, the anonymous person for the person.
    expect(face("contact_03")).toBe(getAgentAvatarUrl({ id: "contact:contact_03", name: "Speaker 03" }));
    expect(face("contact_04")).toBe(PERSON_AVATAR_URL);
  });

  it("filters by agent or person, connection and verified, one call each", async () => {
    rows = [
      remote(1, { isAgent: true, channels: [{ id: "a", channel: "a2a", address: "key_nordvik/s1", verified: true }] }),
      remote(2),
      remote(3, { channels: [{ id: "b", channel: "open-link", address: "pub_1/v", verified: false }] }),
    ];
    renderTab();
    await screen.findByText("Speaker 01");

    // Agents or people, and verified or not, are the house segmented controls: a few words, one press.
    fireEvent.click(within(screen.getByRole("group", { name: "Agents or people" })).getByRole("radio", { name: "Agents" }));
    await waitFor(() => expect(screen.queryByText("Speaker 02")).toBeNull());
    expect(listCalls()).toHaveLength(2);
    expect(listCalls()[1]).toMatchObject({ isAgent: true });

    fireEvent.click(within(screen.getByRole("group", { name: "Agents or people" })).getByRole("radio", { name: "All" }));
    await screen.findByText("Speaker 02");
    fireEvent.change(screen.getByRole("combobox", { name: "Connection" }), { target: { value: "publication:pub_1" } });
    await waitFor(() => expect(screen.queryByText("Speaker 01")).toBeNull());
    expect(screen.getByText("Speaker 03")).toBeInTheDocument();
    expect(listCalls()).toHaveLength(4);
    expect(listCalls()[3]).toMatchObject({ channel: "open-link", channelAddressPrefix: "pub_1/" });

    // One connected installation, by the KEY its speakers' addresses carry.
    fireEvent.change(screen.getByRole("combobox", { name: "Connection" }), { target: { value: "peer:peer_1" } });
    await screen.findByText("Speaker 01");
    expect(listCalls()[4]).toMatchObject({ channel: "a2a", channelAddressPrefix: "key_nordvik/" });

    fireEvent.click(within(screen.getByRole("group", { name: "Verified" })).getByRole("radio", { name: "Verified" }));
    await waitFor(() => expect(screen.queryByText("Speaker 02")).toBeNull());
    expect(listCalls()[5]).toMatchObject({ verified: true, channel: "a2a" });

    fireEvent.change(screen.getByRole("combobox", { name: "Sort" }), { target: { value: "updated" } });
    await waitFor(() => expect(listCalls()).toHaveLength(7));
    expect(listCalls()[6]).toMatchObject({ sort: "updated" });
    expect(h.request).toHaveBeenCalledTimes(7);
  });

  it("pages with one call per page, and a new filter starts at the first page", async () => {
    rows = Array.from({ length: PEOPLE_PAGE_SIZE + 5 }, (_, index) => remote(index + 1));
    renderTab();
    await screen.findByText("Speaker 01");
    expect(screen.getByText(`1–${PEOPLE_PAGE_SIZE} of ${PEOPLE_PAGE_SIZE + 5}`)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Next/ }));
    await screen.findByText(`Speaker ${PEOPLE_PAGE_SIZE + 1}`);
    expect(screen.getByText(`${PEOPLE_PAGE_SIZE + 1}–${PEOPLE_PAGE_SIZE + 5} of ${PEOPLE_PAGE_SIZE + 5}`)).toBeInTheDocument();
    expect(listCalls()).toHaveLength(2);
    expect(listCalls()[1]).toMatchObject({ offset: PEOPLE_PAGE_SIZE, limit: PEOPLE_PAGE_SIZE });
    expect(screen.getByRole("button", { name: /Next/ })).toBeDisabled();

    fireEvent.click(within(screen.getByRole("group", { name: "Agents or people" })).getByRole("radio", { name: "People" }));
    await screen.findByText("Speaker 01");
    expect(listCalls()).toHaveLength(3);
    expect(listCalls()[2]).toMatchObject({ offset: 0, isAgent: false });
  });

  it("renames a contact in place, and the row shows the new name without reading the page again", async () => {
    rows = [remote(1)];
    renderTab();
    await screen.findByText("Speaker 01");

    fireEvent.click(screen.getByRole("button", { name: "Rename Speaker 01" }));
    const input = screen.getByLabelText("New name for Speaker 01");
    fireEvent.change(input, { target: { value: "Betsy (of Max)" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await within(contactRow("contact_01")).findByText("Betsy (of Max)");
    expect(h.request).toHaveBeenCalledWith("contacts.update", { id: "contact_01", displayName: "Betsy (of Max)" });
    expect(listCalls()).toHaveLength(1);
  });

  it("opens on the people heard from most recently, says when each was, and sorts by name or last change on request", async () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    rows = [
      remote(1, { lastSeenAt: minutesAgo(5) }),
      remote(2),
    ];
    renderTab();
    await screen.findByText("Speaker 01");

    expect(listCalls()[0]).toMatchObject({ sort: "lastSeen" });
    expect(screen.getByRole("combobox", { name: "Sort" })).toHaveValue("lastSeen");
    expect(within(contactRow("contact_01")).getByText("· Seen 5m ago")).toBeInTheDocument();
    // Never heard from: no line, never "Seen" with nothing after it.
    expect(contactRow("contact_02").querySelector("[data-people-last-seen]")).toBeNull();

    fireEvent.change(screen.getByRole("combobox", { name: "Sort" }), { target: { value: "name" } });
    await waitFor(() => expect(listCalls()).toHaveLength(2));
    expect(listCalls()[1]).toMatchObject({ sort: "name", offset: 0 });
  });

  it("says in one line that nobody has come in yet", async () => {
    renderTab();
    expect(await screen.findByText("Nobody has reached your agents from outside yet")).toBeInTheDocument();
  });

  it("searches names from the header search box", async () => {
    h.search = "betsy";
    rows = [remote(1), remote(2, { displayName: "Betsy (of Max)" })];
    renderTab();
    await screen.findByText("Betsy (of Max)");
    expect(screen.queryByText("Speaker 01")).toBeNull();
    expect(listCalls()).toEqual([expect.objectContaining({ query: "betsy", offset: 0 })]);
  });

  describe("live: contacts.changed", () => {
    it("reads again just the ids it names, under the tab's filters, and redraws them without reading the page", async () => {
      rows = [remote(1), remote(2), remote(3)];
      renderTab();
      await screen.findByText("Speaker 02");
      expect(listCalls()).toHaveLength(1);

      // Renamed on the Contacts page, in another tab.
      rows[1] = { ...rows[1], displayName: "Betsy (of Max)" };
      act(() => h.emit("contacts.changed", { ids: ["contact_02", "contact_elsewhere"] }));

      await within(contactRow("contact_02")).findByText("Betsy (of Max)");
      expect(listCalls()).toHaveLength(2);
      expect(listCalls()[1]).toEqual({
        listId: "list_connections",
        sort: "lastSeen",
        ids: ["contact_02", "contact_elsewhere"],
        limit: 2,
        offset: 0,
      });
      expect(screen.getByText("Speaker 01")).toBeInTheDocument();
    });

    it("drops a contact merged away or deleted, and one that no longer matches the filters", async () => {
      rows = [remote(1), remote(2, { isAgent: true }), remote(3)];
      renderTab();
      await screen.findByText("Speaker 03");

      rows = rows.filter((row) => row.id !== "contact_03");
      act(() => h.emit("contacts.changed", { ids: ["contact_03"] }));
      await waitFor(() => expect(screen.queryByText("Speaker 03")).toBeNull());
      expect(listCalls()).toHaveLength(2);

      fireEvent.click(within(screen.getByRole("group", { name: "Agents or people" })).getByRole("radio", { name: "People" }));
      await waitFor(() => expect(screen.queryByText("Speaker 02")).toBeNull());
      rows[0] = { ...rows[0], isAgent: true };
      act(() => h.emit("contacts.changed", { ids: ["contact_01"] }));
      await waitFor(() => expect(screen.queryByText("Speaker 01")).toBeNull());
      expect(listCalls().at(-1)).toMatchObject({ isAgent: false, ids: ["contact_01"] });
    });

    it("reads the page again only when somebody new belongs on it", async () => {
      rows = [remote(1)];
      renderTab();
      await screen.findByText("Speaker 01");

      // Filed at ingress: not shown, and matches the tab.
      rows.push(remote(2));
      act(() => h.emit("contacts.changed", { ids: ["contact_02"] }));
      await screen.findByText("Speaker 02");
      expect(listCalls()).toHaveLength(3);
      expect(listCalls()[2]).toEqual({ listId: "list_connections", limit: PEOPLE_PAGE_SIZE, offset: 0, sort: "lastSeen" });

      // Somebody in another list: one re-read that finds nobody, and no page read.
      act(() => h.emit("contacts.changed", { ids: ["contact_main_list"] }));
      await waitFor(() => expect(listCalls()).toHaveLength(4));
      await Promise.resolve();
      expect(listCalls()).toHaveLength(4);
    });

    it("stops listening when the tab closes", async () => {
      rows = [remote(1)];
      const { unmount } = renderTab();
      await screen.findByText("Speaker 01");
      expect(h.handlers.get("contacts.changed")?.size).toBe(1);
      unmount();
      expect(h.handlers.get("contacts.changed")?.size ?? 0).toBe(0);
    });
  });
});
