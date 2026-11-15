/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Contacts page reads what the runtime files for a remote party: agent or
 * person, the handle, the connection a channel belongs to (never its internal
 * address), who verified a channel and when, the Connections list, and the
 * name a party calls themselves.
 */

const h = vi.hoisted(() => ({
  project: {
    enabled: false,
    ready: true,
    allProjects: true,
    scopeProjectId: undefined as string | undefined,
    requireProjectId: () => null,
  },
  copyText: vi.fn(),
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => h.project }));
vi.mock("@/contexts/HeaderSearchContext", () => ({ useHeaderSearch: () => ({ query: "" }) }));
vi.mock("@/hooks/useProjectLinks", () => ({
  isEntityInProject: () => true,
  useProjectLinksState: () => ({ membership: {}, ready: true }),
}));
vi.mock("@/hooks/useProjectActionGuard", () => ({
  useProjectActionGuard: () => ({ disabled: false, reason: null }),
}));
vi.mock("@/monitors/projects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/monitors/projects")>();
  return { ...actual, reconcileProjectEntities: vi.fn(() => Promise.resolve()) };
});
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("@/components/projects/EntityProjectsTab", () => ({ EntityProjectsTab: () => null }));
vi.mock("@/lib/copy-text", () => ({ copyText: h.copyText }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { TooltipProvider } from "@/components/ui/tooltip";
import { GatewayContext } from "@/gateway/store";
import { channelVerifiedLabel } from "@/lib/remoteContacts";
import Contacts from "@/pages/Contacts";

const VERIFIED_AT = "2026-09-22T09:30:00.000Z";

const LISTS = [
  { id: "list_main", name: "Main", description: null, createdAt: "", updatedAt: "" },
  { id: "list_connections", name: "Connections", description: null, createdAt: "", updatedAt: "" },
];

function row(id: string, displayName: string, extra: Record<string, unknown>) {
  return {
    id,
    listId: "list_connections",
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

function channel(id: string, contactId: string, extra: Record<string, unknown>) {
  return {
    id,
    contactId,
    listId: "list_connections",
    account: null,
    urgencies: [],
    priority: 1,
    verified: false,
    verifiedBy: null,
    verifiedAt: null,
    notifyVia: null,
    ...extra,
  };
}

const RAE = row("contact_rae", "Rae (Nordvik)", {
  isAgent: true,
  handle: "c-7kq2",
  metadata: {
    claimedName: "Rae",
    connection: { channel: "a2a", peerId: "peer_1", peerKeyId: "KEY1", name: "Nordvik" },
  },
  channels: [
    channel("ch_rae", "contact_rae", {
      channel: "a2a",
      address: "KEY1/rae-subject-internal",
      verified: true,
      verifiedBy: "agent:bay",
      verifiedAt: VERIFIED_AT,
    }),
  ],
});

const VISITOR = row("contact_visitor", "Visitor", {
  handle: "c-9zz1",
  metadata: { connection: { channel: "open-link", publicationId: "pub_1", name: "Support" } },
  channels: [channel("ch_visitor", "contact_visitor", { channel: "open-link", address: "pub_1/visitor-internal" })],
});

const PAT = row("contact_pat", "Pat", {
  channels: [channel("ch_pat", "contact_pat", { channel: "email", address: "pat@example.com" })],
});

function gateway() {
  return vi.fn((method: string, params: Record<string, unknown> = {}) => {
    if (method === "contacts.lists.list") return Promise.resolve({ ok: true, payload: { lists: LISTS } });
    if (method === "contacts.list") {
      const all = params.listId === "list_connections" ? [RAE, VISITOR, PAT] : [];
      const filtered =
        typeof params.isAgent === "boolean" ? all.filter((c) => c.isAgent === params.isAgent) : all;
      return Promise.resolve({ ok: true, payload: { contacts: filtered } });
    }
    if (method === "contacts.update" || method === "contacts.channels.update") {
      return Promise.resolve({ ok: true, payload: {} });
    }
    throw new Error(`Unexpected request ${method}`);
  });
}

function Tree({ request }: { request: ReturnType<typeof vi.fn> }) {
  return (
    <MemoryRouter initialEntries={["/manage/contacts?list=list_connections"]}>
      <GatewayContext.Provider value={{ status: "connected", request, on: () => () => {} } as never}>
        <TooltipProvider delayDuration={0}>
          <Contacts />
        </TooltipProvider>
      </GatewayContext.Provider>
    </MemoryRouter>
  );
}

function card(name: string): HTMLElement {
  const el = screen.getByText(name).closest(".cursor-pointer");
  if (!(el instanceof HTMLElement)) throw new Error(`no card for ${name}`);
  return el;
}

async function openEditor(name: string): Promise<HTMLElement> {
  fireEvent.click(await screen.findByText(name));
  return await screen.findByRole("dialog");
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(cleanup);

describe("Contacts page: remote parties", () => {
  it("offers the Connections list in the list picker by its name", async () => {
    render(<Tree request={gateway()} />);
    // The pill can be drawn a render before the linked list is chosen (the lists arrive, then the page picks the one
    // the link names), so wait for the choice rather than reading the first paint.
    await waitFor(() => expect(screen.getByRole("button", { name: "Connections" }).className).toContain("bg-primary"));
    expect(await screen.findByRole("heading", { name: "Connections" })).toBeInTheDocument();
  });

  it("shows agent or person on each row, and keeps the handle for the editor", async () => {
    render(<Tree request={gateway()} />);
    await screen.findByText("Rae (Nordvik)");

    expect(within(card("Rae (Nordvik)")).getByText("Agent")).toBeInTheDocument();
    expect(within(card("Pat")).getByText("Person")).toBeInTheDocument();
    // The handle is an id: the card leaves it out, and the editor shows it.
    expect(card("Rae (Nordvik)").querySelector("[data-contact-handle]")).toBeNull();
    expect(card("Pat").querySelector("[data-contact-handle]")).toBeNull();
  });

  it("filters people from agents through contacts.list", async () => {
    const request = gateway();
    render(<Tree request={request} />);
    await screen.findByText("Pat");
    const filter = screen.getByRole("group", { name: "Show people or agents" });

    fireEvent.click(within(filter).getByRole("button", { name: "Agents" }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "contacts.list",
      expect.objectContaining({ listId: "list_connections", isAgent: true }),
    ));
    await waitFor(() => expect(screen.queryByText("Pat")).not.toBeInTheDocument());
    expect(screen.getByText("Rae (Nordvik)")).toBeInTheDocument();

    fireEvent.click(within(filter).getByRole("button", { name: "People" }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "contacts.list",
      expect.objectContaining({ isAgent: false }),
    ));
    expect(await screen.findByText("Pat")).toBeInTheDocument();
    expect(screen.queryByText("Rae (Nordvik)")).not.toBeInTheDocument();

    fireEvent.click(within(filter).getByRole("button", { name: "All" }));
    await screen.findByText("Rae (Nordvik)");
    const last = request.mock.calls.filter(([method]) => method === "contacts.list").at(-1)?.[1] as Record<string, unknown>;
    expect(last).not.toHaveProperty("isAgent");
  });

  it("names a connection's channel by the connection and its kind, never by its internal address", async () => {
    render(<Tree request={gateway()} />);
    await screen.findByText("Rae (Nordvik)");

    expect(within(card("Rae (Nordvik)")).getByText("Nordvik · Connected instance")).toBeInTheDocument();
    expect(within(card("Visitor")).getByText("Support · Public link")).toBeInTheDocument();
    expect(within(card("Pat")).getByText("pat@example.com")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("rae-subject-internal");
    expect(document.body.textContent).not.toContain("visitor-internal");

    const editor = await openEditor("Rae (Nordvik)");
    expect(editor.querySelector('[data-remote-channel="ch_rae"]')?.textContent).toBe("Connected instance · Nordvik");
    expect(editor.querySelector('input[data-channel-address="1"]')).toBeNull();
    expect(document.body.innerHTML).not.toContain("rae-subject-internal");
  });

  it("says who verified a channel and when, on the row and in the editor", async () => {
    render(<Tree request={gateway()} />);
    await screen.findByText("Rae (Nordvik)");
    const label = channelVerifiedLabel({ verified: true, verifiedBy: "agent:bay", verifiedAt: VERIFIED_AT });
    expect(label).toMatch(/^Verified by agent:bay, .*2026/);

    expect(within(card("Rae (Nordvik)")).getByRole("img", { name: label })).toBeInTheDocument();
    expect(within(card("Pat")).queryByRole("img", { name: /^Verified/ })).toBeNull();

    const editor = await openEditor("Rae (Nordvik)");
    expect(within(editor).getByRole("img", { name: label })).toBeInTheDocument();
    expect(channelVerifiedLabel({ verified: true, verifiedBy: "operator", verifiedAt: null })).toBe("Verified by operator");
    expect(channelVerifiedLabel({ verified: false, verifiedBy: "platform", verifiedAt: VERIFIED_AT })).toBeUndefined();
  });

  it("verifies and unverifies a channel through the update path on Save", async () => {
    const request = gateway();
    render(<Tree request={request} />);

    let editor = await openEditor("Rae (Nordvik)");
    fireEvent.click(within(editor).getByRole("button", { name: "Unverify" }));
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "contacts.channels.update",
      expect.objectContaining({ id: "ch_rae", verified: false }),
    ));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    editor = await openEditor("Pat");
    fireEvent.click(within(editor).getByRole("button", { name: "Verify" }));
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "contacts.channels.update",
      expect.objectContaining({ id: "ch_pat", verified: true }),
    ));
    // Nothing else changed, so nothing else was sent.
    expect(request.mock.calls.filter(([method]) => method === "contacts.update")).toEqual([]);
  });

  it("files a contact as an agent or a person from the editor", async () => {
    const request = gateway();
    render(<Tree request={request} />);
    const editor = await openEditor("Pat");
    const toggle = within(editor).getByRole("switch", { name: /This contact is an agent/ });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "contacts.update",
      expect.objectContaining({ id: "contact_pat", isAgent: true }),
    ));
  });

  it("shows the handle and what a party calls themselves in the editor, only when that differs", async () => {
    render(<Tree request={gateway()} />);
    let editor = await openEditor("Rae (Nordvik)");
    expect(within(editor).getByText("They call themselves: Rae")).toBeInTheDocument();
    expect(within(editor).getByRole("button", { name: /Copy handle/ })).toHaveTextContent("c-7kq2");
    fireEvent.click(within(editor).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    editor = await openEditor("Pat");
    expect(editor.querySelector("[data-contact-claimed-name]")).toBeNull();
  });
});
