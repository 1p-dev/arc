/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import { OutsideRelayTargetsSection } from "@/components/permissions/OutsideRelayTargetsSection";

const MOCK_AGENTS = [
  { id: "front-desk", name: "Front Desk" },
  { id: "deliveries", name: "Deliveries" },
  { id: "customer-care", name: "Customer Care" },
  { id: "bookkeeping", name: "Bookkeeping" },
  { id: "orders", name: "Orders" },
];

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => MOCK_AGENTS,
}));

const DEL_CHAT = "agent:deliveries:subagent:del-1";
const CARE_CHAT = "agent:customer-care:subagent:care-1";
const REPORT_BK = "agent:bookkeeping:subagent:bk-1";
const REPORT_ORD = "agent:orders:subagent:ord-1";
const OTHER_PROJECT_CHAT = "agent:orders:subagent:other-proj-1";
const UNTITLED_CHAT = "agent:orders:subagent:untitled-1";
const DELETED_CHAT = "agent:deliveries:subagent:gone-1";
const UNAVAILABLE_CHAT = "agent:orders:subagent:inaccessible-1";
const OWN_CHAT = "agent:main:main";
const ACP_CHAT = "agent:claude:acp:oneshot-1";

type SessionRow = {
  sessionKey: string;
  agentId: string;
  projectId: string;
  title?: string | null;
  updatedAt: string;
  lastTextAt?: string | null;
};

function isoAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function makeCatalog(): SessionRow[] {
  return [
    {
      sessionKey: DEL_CHAT,
      agentId: "deliveries",
      projectId: "proj-shop",
      title: "Delivery times this week",
      updatedAt: isoAgo(12),
      lastTextAt: isoAgo(12),
    },
    {
      sessionKey: CARE_CHAT,
      agentId: "customer-care",
      projectId: "proj-shop",
      title: "Refund for a damaged parcel",
      updatedAt: isoAgo(120),
      lastTextAt: isoAgo(120),
    },
    {
      sessionKey: REPORT_BK,
      agentId: "bookkeeping",
      projectId: "proj-shop",
      title: "Weekly sales report",
      updatedAt: isoAgo(35),
      lastTextAt: isoAgo(35),
    },
    {
      sessionKey: REPORT_ORD,
      agentId: "orders",
      projectId: "proj-shop",
      title: "Weekly sales report",
      updatedAt: isoAgo(3 * 24 * 60),
      lastTextAt: isoAgo(3 * 24 * 60),
    },
    {
      sessionKey: OTHER_PROJECT_CHAT,
      agentId: "orders",
      projectId: "proj-warehouse",
      title: "Warehouse stock handover",
      updatedAt: isoAgo(45),
      lastTextAt: isoAgo(45),
    },
    {
      sessionKey: UNTITLED_CHAT,
      agentId: "orders",
      projectId: "proj-shop",
      title: null,
      updatedAt: isoAgo(90),
      lastTextAt: isoAgo(90),
    },
  ];
}

function fakeGateway(opts: {
  targets: string[] | null;
  defaults: string[];
  catalog?: SessionRow[];
  deletedKeys?: string[];
  failLookup?: boolean;
  holdLookup?: () => Promise<void>;
  extraPickerRows?: SessionRow[];
}) {
  const state = {
    targets: opts.targets ? [...opts.targets] : null,
    defaults: [...opts.defaults],
  };
  const catalog = opts.catalog ?? makeCatalog();
  const deletedSet = new Set(opts.deletedKeys ?? [DELETED_CHAT]);
  const agentNameById = new Map(MOCK_AGENTS.map((agent) => [agent.id, agent.name]));

  const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "agent.outsideRelayTargets.get") {
      return {
        type: "res",
        id: "1",
        ok: true,
        payload: { agentId: params.agentId, targets: state.targets, defaults: state.defaults },
      };
    }
    if (method === "agent.outsideRelayTargets.set") {
      state.targets = params.targets === null ? null : [...(params.targets as string[])];
      return {
        type: "res",
        id: "2",
        ok: true,
        payload: { agentId: params.agentId, targets: state.targets, defaults: state.defaults, changed: true },
      };
    }
    if (method === "session_index.list") {
      if (Array.isArray(params.sessionKeys)) {
        if (opts.holdLookup) {
          await opts.holdLookup();
        }
        if (opts.failLookup) {
          return {
            type: "res",
            id: "3",
            ok: false,
            error: { code: "UNAVAILABLE", message: "catalogue busy" },
          };
        }
        const wanted = new Set(params.sessionKeys as string[]);
        const sessions = catalog.filter((row) => wanted.has(row.sessionKey));
        const deletedKeys = params.checkDeletedKeys
          ? [...wanted].filter((key) => deletedSet.has(key))
          : undefined;
        return {
          type: "res",
          id: "3",
          ok: true,
          payload: deletedKeys !== undefined ? { sessions, deletedKeys } : { sessions },
        };
      }
      if (params.relayTargetsOnly === true) {
        const query = typeof params.query === "string" ? params.query.trim().toLowerCase() : "";
        const source = [...catalog, ...(opts.extraPickerRows ?? [])];
        const filtered = source.filter((row) => {
          if (!query) return true;
          const title = (row.title ?? "").toLowerCase();
          const agentName = (agentNameById.get(row.agentId) ?? row.agentId).toLowerCase();
          return title.includes(query) || agentName.includes(query) || row.agentId.toLowerCase().includes(query);
        });
        const offset = typeof params.offset === "number" ? params.offset : 0;
        const limit = typeof params.limit === "number" ? params.limit : 50;
        return {
          type: "res",
          id: "4",
          ok: true,
          payload: { sessions: filtered.slice(offset, offset + limit) },
        };
      }
    }
    return { type: "res", id: "5", ok: false, error: { code: "UNKNOWN", message: `unexpected ${method}` } };
  });
  const client = { status: "connected", request, onStatus: () => () => {}, on: () => () => {} };
  return { client: client as unknown as GatewayClient, request, state };
}

beforeEach(() => {
  if (!("IntersectionObserver" in globalThis)) {
    (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

afterEach(() => {
  cleanup();
});

describe("OutsideRelayTargetsSection chat picker", () => {
  it("keeps the full outside-starters description without the key sentence or key input, and picks/removes helper chats", async () => {
    const gw = fakeGateway({ targets: [DEL_CHAT], defaults: [] });
    render(
      <GatewayContext.Provider value={gw.client}>
        <OutsideRelayTargetsSection agentId="front-desk" agentName="Front Desk" />
      </GatewayContext.Provider>,
    );

    expect(await screen.findByText("Delivery times this week")).toBeTruthy();
    expect(screen.getByText(/Deliveries · Active 12m ago/)).toBeTruthy();
    expect(screen.queryByText(DEL_CHAT)).toBeNull();
    expect(screen.queryByLabelText("Helper chat key")).toBeNull();

    const description =
      screen.getByText(/To let it message another chat, add that chat here\./).textContent ?? "";
    for (const starter of [
      "a webhook",
      "an email",
      "a contact",
      "another person's phone call",
      "another Arc instance",
      "a scheduled job that one of them set or whose maker isn't recorded",
    ]) {
      expect(description).toContain(starter);
    }
    expect(description).not.toContain("Ask your agent for the chat's key.");

    // Open the picker: already-added chat is hidden, others appear.
    fireEvent.click(screen.getByRole("button", { name: "Add chat" }));
    const listbox = await screen.findByRole("listbox", { name: "Add helper chat" });
    await waitFor(() => {
      expect(within(listbox).getByText("Refund for a damaged parcel")).toBeTruthy();
    });
    expect(within(listbox).queryByText("Delivery times this week")).toBeNull();

    // Verify picker search did not pass projectId and requested relayTargetsOnly.
    const pickerCall = gw.request.mock.calls.find(
      ([method, params]) => method === "session_index.list" && (params as Record<string, unknown>)?.relayTargetsOnly === true,
    );
    expect(pickerCall?.[1]).toMatchObject({ relayTargetsOnly: true, micro: true, includeTotal: false });
    expect(pickerCall?.[1]).not.toHaveProperty("projectId");

    // Search by title: finds both chats sharing "Weekly sales report" with distinct agents/times.
    const searchBox = screen.getByLabelText("Search: Add helper chat");
    fireEvent.change(searchBox, { target: { value: "report" } });
    await waitFor(() => {
      expect(within(listbox).getAllByText("Weekly sales report")).toHaveLength(2);
    });
    expect(within(listbox).getByText(/Bookkeeping · Active 35m ago/)).toBeTruthy();
    expect(within(listbox).getByText(/Orders · Active 3d ago/)).toBeTruthy();

    // Search by agent name finds that agent's helper chat.
    fireEvent.change(searchBox, { target: { value: "Customer Care" } });
    await waitFor(() => {
      expect(within(listbox).getByText("Refund for a damaged parcel")).toBeTruthy();
    });

    // Empty state matches approved copy.
    fireEvent.change(searchBox, { target: { value: "holiday" } });
    expect(
      await within(listbox).findByText("No helper chats found. Your own chats can't be added."),
    ).toBeTruthy();

    // Search finds a helper chat in another project and adds it.
    fireEvent.change(searchBox, { target: { value: "Warehouse" } });
    const otherProjOption = await within(listbox).findByText("Warehouse stock handover");
    fireEvent.click(otherProjOption);

    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("agent.outsideRelayTargets.set", {
        agentId: "front-desk",
        targets: [DEL_CHAT, OTHER_PROJECT_CHAT].sort(),
      });
    });
    expect(await screen.findByText("Warehouse stock handover")).toBeTruthy();

    // Remove it again.
    fireEvent.click(screen.getByRole("button", { name: "Remove Warehouse stock handover" }));
    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("agent.outsideRelayTargets.set", {
        agentId: "front-desk",
        targets: [DEL_CHAT],
      });
    });
  });

  it("drops any own or non-canonical keys defensively if a stub returns them in picker results", async () => {
    const gw = fakeGateway({
      targets: [],
      defaults: [],
      extraPickerRows: [
        { sessionKey: OWN_CHAT, agentId: "main", projectId: "proj-shop", title: "My own chat", updatedAt: isoAgo(1) },
        { sessionKey: ACP_CHAT, agentId: "claude", projectId: "proj-shop", title: "Coding run", updatedAt: isoAgo(2) },
      ],
    });
    render(
      <GatewayContext.Provider value={gw.client}>
        <OutsideRelayTargetsSection agentId="front-desk" agentName="Front Desk" />
      </GatewayContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/None allowed for Front Desk/)).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Add chat" }));
    const listbox = await screen.findByRole("listbox", { name: "Add helper chat" });
    await waitFor(() => {
      expect(within(listbox).getByText("Delivery times this week")).toBeTruthy();
    });
    expect(within(listbox).queryByText("My own chat")).toBeNull();
    expect(within(listbox).queryByText("Coding run")).toBeNull();
  });

  it("does not say Deleted chat while the saved-chat lookup is loading", async () => {
    let releaseLookup!: () => void;
    const pending = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    const gw = fakeGateway({
      targets: [DEL_CHAT],
      defaults: [],
      holdLookup: () => pending,
    });
    render(
      <GatewayContext.Provider value={gw.client}>
        <OutsideRelayTargetsSection agentId="front-desk" agentName="Front Desk" />
      </GatewayContext.Provider>,
    );

    expect(await screen.findByText("Loading chat…")).toBeTruthy();
    expect(screen.getByText("Deliveries")).toBeTruthy();
    expect(screen.queryByText("Deleted chat")).toBeNull();

    releaseLookup();
    expect(await screen.findByText("Delivery times this week")).toBeTruthy();
  });

  it("shows Chat not available (never Deleted chat) when the metadata lookup fails, keeping the remove button", async () => {
    const gw = fakeGateway({
      targets: [DEL_CHAT],
      defaults: [],
      failLookup: true,
    });
    render(
      <GatewayContext.Provider value={gw.client}>
        <OutsideRelayTargetsSection agentId="front-desk" agentName="Front Desk" />
      </GatewayContext.Provider>,
    );

    expect(await screen.findByText("Chat not available")).toBeTruthy();
    expect(screen.getByText("Deliveries")).toBeTruthy();
    expect(screen.queryByText("Deleted chat")).toBeNull();
    expect(screen.queryByText(DEL_CHAT)).toBeNull();

    const removeBtn = screen.getByRole("button", { name: "Remove Chat not available (Deliveries)" });
    fireEvent.click(removeBtn);
    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("agent.outsideRelayTargets.set", {
        agentId: "front-desk",
        targets: null,
      });
    });
  });

  it("shows real title for a saved chat in another project, Deleted chat only for deleted keys, Chat not available for omitted keys, and Untitled chat for untitled rows", async () => {
    const gw = fakeGateway({
      targets: [OTHER_PROJECT_CHAT, UNTITLED_CHAT, DELETED_CHAT, UNAVAILABLE_CHAT],
      defaults: [],
      deletedKeys: [DELETED_CHAT],
    });
    render(
      <GatewayContext.Provider value={gw.client}>
        <OutsideRelayTargetsSection agentId="front-desk" agentName="Front Desk" />
      </GatewayContext.Provider>,
    );

    // Saved chat in another project resolved with no projectId filter.
    expect(await screen.findByText("Warehouse stock handover")).toBeTruthy();
    const lookupCall = gw.request.mock.calls.find(
      ([method, params]) => method === "session_index.list" && Array.isArray((params as Record<string, unknown>)?.sessionKeys),
    );
    expect(lookupCall?.[1]).not.toHaveProperty("projectId");

    // Untitled chat
    expect(screen.getByText("Untitled chat")).toBeTruthy();

    // Truly deleted chat
    expect(screen.getByText("Deleted chat")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove Deleted chat (Deliveries)" })).toBeTruthy();

    // Omitted/inaccessible chat (not in sessions and not in deletedKeys)
    expect(screen.getByText("Chat not available")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove Chat not available (Orders)" })).toBeTruthy();

    // No raw session keys leak anywhere in the list.
    for (const key of [OTHER_PROJECT_CHAT, UNTITLED_CHAT, DELETED_CHAT, UNAVAILABLE_CHAT]) {
      expect(screen.queryByText(key)).toBeNull();
    }
  });

  it("shows titles (not keys) in the inherited site default list and lets the operator block defaults", async () => {
    const gw = fakeGateway({ targets: null, defaults: [CARE_CHAT] });
    render(
      <GatewayContext.Provider value={gw.client}>
        <OutsideRelayTargetsSection agentId="front-desk" agentName="Front Desk" />
      </GatewayContext.Provider>,
    );

    expect(await screen.findByText("Refund for a damaged parcel")).toBeTruthy();
    expect(screen.getByText(/Customer Care · Active 2h ago/)).toBeTruthy();
    expect(screen.queryByText(CARE_CHAT)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Block site defaults" }));
    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("agent.outsideRelayTargets.set", {
        agentId: "front-desk",
        targets: [],
      });
    });
    expect(await screen.findByText(/None allowed for Front Desk/)).toBeTruthy();
  });
});
