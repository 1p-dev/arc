/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * An agent's own card on the Contacts page (operator rulings, 2026-10-27): the
 * one home of an agent's name, local or imported. Renaming it renames the
 * agent; it goes only when the agent is deleted, so the page offers no Delete
 * and no Merge, and its `agent` channel row, the link only the runtime writes,
 * is shown with no controls. Its kind is the relationship: a local agent's card
 * is `team` and an imported agent's `external`, so "Your agents" lists only the
 * `team` cards, and an imported agent's card shows under Agents, protected all
 * the same.
 */

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, ready: true, allProjects: true, scopeProjectId: undefined, requireProjectId: () => null }),
}));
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
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { TooltipProvider } from "@/components/ui/tooltip";
import { GatewayContext } from "@/gateway/store";
import { AGENT_CARD_CHANNEL, MAIN_CONTACT_LIST_ID, agentCardPath } from "@/lib/agentCard";
import Contacts from "@/pages/Contacts";

const BASE = {
  listId: "list_main",
  workspaceId: "default",
  description: null,
  isPrimary: false,
  metadata: null,
  tags: [] as string[],
};

const LINK = {
  id: "cch_link",
  contactId: "contact_easy",
  listId: "list_main",
  channel: "agent",
  account: null,
  address: "easy",
  urgencies: [] as string[],
  priority: 0,
  verified: true,
  verifiedBy: "platform",
  notifyVia: null,
};

const AGENT_CARD = {
  ...BASE,
  id: "contact_easy",
  handle: "c-e45y",
  displayName: "Easy",
  kind: "team",
  isAgent: true,
  agentId: "easy",
  channels: [LINK],
};

// An agent imported over A2A: its card carries the link like a local agent's,
// but its kind is external, because it is somebody else's agent.
const IMPORTED_CARD = {
  ...BASE,
  id: "contact_jake",
  handle: "c-j4k3",
  displayName: "Jake",
  kind: "external",
  isAgent: true,
  agentId: "jake-imported",
  channels: [{ ...LINK, id: "cch_jake_link", contactId: "contact_jake", address: "jake-imported" }],
};

// An agent contact that is not an agent's card: a coding harness, say.
const OTHER_AGENT = {
  ...BASE,
  id: "contact_harness",
  handle: "c-h4rn",
  displayName: "Claude Code",
  kind: "external",
  isAgent: true,
  channels: [] as unknown[],
};

const PERSON = {
  ...BASE,
  id: "contact_bo",
  handle: "c-b0b0",
  displayName: "Bo Example",
  kind: "customer",
  isAgent: false,
  channels: [] as unknown[],
};

const ALL = [AGENT_CARD, IMPORTED_CARD, OTHER_AGENT, PERSON];

function Where() {
  const location = useLocation();
  return <div data-testid="where">{location.pathname}</div>;
}

function Tree({ request }: { request: ReturnType<typeof vi.fn> }) {
  return (
    <MemoryRouter initialEntries={["/manage/contacts"]}>
      <GatewayContext.Provider value={{ status: "connected", request, on: () => () => {} } as never}>
        <TooltipProvider delayDuration={0}>
          <Routes>
            <Route path="/manage/contacts" element={<Contacts />} />
            <Route path="*" element={<Where />} />
          </Routes>
        </TooltipProvider>
      </GatewayContext.Provider>
    </MemoryRouter>
  );
}

function gateway(update: (params: Record<string, unknown>) => unknown = (params) => ({ ok: true, payload: { contact: { ...AGENT_CARD, ...params } } })) {
  return vi.fn((method: string, params?: Record<string, unknown>) => {
    if (method === "contacts.lists.list") {
      return Promise.resolve({
        ok: true,
        payload: { lists: [{ id: "list_main", name: "Main", description: null, createdAt: "", updatedAt: "" }] },
      });
    }
    if (method === "contacts.list") {
      const rows = ALL.filter((row) =>
        (typeof params?.isAgent !== "boolean" || row.isAgent === params.isAgent) &&
        (typeof params?.kind !== "string" || row.kind === params.kind) &&
        (typeof params?.channel !== "string" || row.channels.some((ch) => (ch as { channel: string }).channel === params.channel)),
      );
      return Promise.resolve({ ok: true, payload: { contacts: rows } });
    }
    if (method === "contacts.operator.get") return Promise.resolve({ ok: true, payload: {} });
    if (method === "contacts.update") return Promise.resolve(update(params ?? {}));
    throw new Error(`Unexpected request ${method}`);
  });
}

async function openCard(name: string): Promise<HTMLElement> {
  fireEvent.click(await screen.findByText(name));
  return await screen.findByRole("dialog");
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(cleanup);

describe("the runtime's names for an agent's card, copied", () => {
  it("names the link channel and the main list the way the runtime writes them", () => {
    const names = readFileSync("../runtime/src/flowdown/runtime/agent-card-names.ts", "utf8");
    expect(names).toContain(`export const AGENT_CARD_CHANNEL = "${AGENT_CARD_CHANNEL}";`);
    const contacts = readFileSync("../runtime/src/flowdown/runtime/contacts.ts", "utf8");
    expect(contacts).toContain(`export const MAIN_LIST_ID = "${MAIN_CONTACT_LIST_ID}";`);
    expect(agentCardPath("contact_easy")).toBe("/manage/contacts?list=list_main&contact=contact_easy");
  });
});

describe("the Your agents filter", () => {
  it("sits beside the other filters and asks contacts.list for the local agents' own cards, team by kind", async () => {
    const request = gateway();
    render(<Tree request={request} />);
    await screen.findByText("Bo Example");
    const filter = screen.getByRole("group", { name: "Show people or agents" });
    expect(within(filter).getByRole("button", { name: "Agents" })).toBeInTheDocument();

    fireEvent.click(within(filter).getByRole("button", { name: "Your agents" }));
    await waitFor(() => expect(screen.queryByText("Bo Example")).not.toBeInTheDocument());
    expect(screen.getByText("Easy")).toBeInTheDocument();
    expect(screen.queryByText("Claude Code")).not.toBeInTheDocument();
    const last = request.mock.calls.filter(([method]) => method === "contacts.list").at(-1)?.[1] as Record<string, unknown>;
    expect(last).toMatchObject({ isAgent: true, channel: "agent", kind: "team" });
    expect(within(filter).getByRole("button", { name: "Your agents" })).toHaveAttribute("aria-pressed", "true");
  });

  it("leaves an imported agent's card out of Your agents and shows it under Agents", async () => {
    render(<Tree request={gateway()} />);
    await screen.findByText("Jake");
    const filter = screen.getByRole("group", { name: "Show people or agents" });

    fireEvent.click(within(filter).getByRole("button", { name: "Your agents" }));
    await waitFor(() => expect(screen.queryByText("Jake")).not.toBeInTheDocument());
    expect(screen.getByText("Easy")).toBeInTheDocument();

    fireEvent.click(within(filter).getByRole("button", { name: "Agents" }));
    expect(await screen.findByText("Jake")).toBeInTheDocument();
    expect(screen.getByText("Easy")).toBeInTheDocument();
    expect(screen.queryByText("Bo Example")).not.toBeInTheDocument();
  });

  it("reads a local agent's card as Your agent on its row, and an imported agent or any other agent as Agent", async () => {
    render(<Tree request={gateway()} />);
    await screen.findByText("Easy");
    expect(document.querySelector('[data-contact-party="contact_easy"]')).toHaveTextContent("Your agent");
    expect(document.querySelector('[data-contact-party="contact_jake"]')).toHaveTextContent(/^Agent$/);
    expect(document.querySelector('[data-contact-party="contact_harness"]')).toHaveTextContent(/^Agent$/);
  });
});

describe("an agent's own card in the editor", () => {
  it("offers no Delete and no Merge for an agent card", async () => {
    render(<Tree request={gateway()} />);
    const editor = await openCard("Easy");
    expect(within(editor).queryByRole("button", { name: /Delete contact/ })).not.toBeInTheDocument();
    expect(within(editor).queryByRole("button", { name: /Merge into/ })).not.toBeInTheDocument();
    // It stays an agent: the runtime refuses making it a person.
    expect(within(editor).getByRole("switch", { name: /agent, not a person/ })).toBeDisabled();
  });

  it("protects an imported agent's card the same way: no Delete, no Merge, and its link row read-only", async () => {
    render(<Tree request={gateway()} />);
    const editor = await openCard("Jake");
    expect(within(editor).queryByRole("button", { name: /Delete contact/ })).not.toBeInTheDocument();
    expect(within(editor).queryByRole("button", { name: /Merge into/ })).not.toBeInTheDocument();
    expect(within(editor).getByRole("switch", { name: /agent, not a person/ })).toBeDisabled();
    const link = editor.querySelector('[data-agent-link-row="cch_jake_link"]') as HTMLElement;
    expect(link).toHaveTextContent("jake-imported");
    expect(within(link).queryByRole("button")).toBeNull();
    expect(within(link).queryByRole("textbox")).toBeNull();
    expect(within(editor).queryByRole("button", { name: "Remove channel" })).not.toBeInTheDocument();
  });

  it("says renaming it renames the agent and links to the agent's page", async () => {
    render(<Tree request={gateway()} />);
    const editor = await openCard("Easy");
    const note = editor.querySelector('[data-agent-card-note="easy"]');
    expect(note).toHaveTextContent("renaming it renames the agent");
    fireEvent.click(within(editor).getByRole("link", { name: "Open the agent" }));
    expect(await screen.findByTestId("where")).toHaveTextContent("/agents/easy");
  });

  it("shows the agent link row with no controls, and a save never writes it", async () => {
    const request = gateway();
    render(<Tree request={request} />);
    const editor = await openCard("Easy");
    const link = editor.querySelector('[data-agent-link-row="cch_link"]') as HTMLElement;
    expect(link).toHaveTextContent("easy");
    expect(within(link).queryByRole("button")).toBeNull();
    expect(within(link).queryByRole("textbox")).toBeNull();
    // Not among the rows that can be dragged, verified or removed.
    expect(within(editor).queryByRole("button", { name: "Remove channel" })).not.toBeInTheDocument();
    expect(within(editor).queryByRole("button", { name: /^(Verify|Unverify)$/ })).not.toBeInTheDocument();

    // A rename goes to the card, which is the agent's name; the link is left alone.
    fireEvent.change(within(editor).getByLabelText("Display name"), { target: { value: "Tester" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("contacts.update", expect.objectContaining({ id: "contact_easy", displayName: "Tester", isAgent: true })),
    );
    expect(request.mock.calls.some(([method]) => String(method).startsWith("contacts.channels."))).toBe(false);
  });

  it("shows an agent_card_protected refusal as the runtime words it", async () => {
    const refusal = "This is an agent's own contact card; it stays an agent in the main list. Edit its name, description or picture instead.";
    render(<Tree request={gateway(() => ({ ok: false, payload: { error: "agent_card_protected", message: refusal } }))} />);
    const editor = await openCard("Easy");
    fireEvent.change(within(editor).getByLabelText("Tags"), { target: { value: "ops" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    expect(await within(editor).findByText(new RegExp(refusal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBeInTheDocument();
    // The editor stays open with the draft.
    expect(within(editor).getByLabelText("Tags")).toHaveValue("ops");
  });

  it("still offers Delete and Merge for an agent contact that is not an agent's card", async () => {
    render(<Tree request={gateway()} />);
    const editor = await openCard("Claude Code");
    expect(within(editor).getByRole("button", { name: /Delete contact/ })).toBeInTheDocument();
    expect(within(editor).getByRole("button", { name: /Merge into/ })).toBeInTheDocument();
  });

  it("is never offered as the contact another one merges into", async () => {
    render(<Tree request={gateway()} />);
    const editor = await openCard("Bo Example");
    fireEvent.click(within(editor).getByRole("button", { name: /Merge into/ }));
    const picker = await screen.findByRole("dialog", { name: /Merge Bo Example into/ });
    await waitFor(() => expect(picker.querySelector('[data-merge-candidate="contact_harness"]')).not.toBeNull());
    expect(picker.querySelector('[data-merge-candidate="contact_easy"]')).toBeNull();
    expect(picker.querySelector('[data-merge-candidate="contact_jake"]')).toBeNull();
  });
});
