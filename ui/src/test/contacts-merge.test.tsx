/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * "Merge into…" on the Contacts page: pick the contact this one is the same
 * person as (searched by name or handle), see what moves and that it cannot be
 * undone, confirm, and land in the kept contact's editor, even when it lives in
 * another list than the one shown. The operator's own card offers no merge and
 * is never offered as a target.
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
import Contacts from "@/pages/Contacts";

const BASE = {
  workspaceId: "default",
  kind: "external",
  isAgent: false,
  isPrimary: false,
  description: null,
  metadata: null,
  tags: [] as string[],
  channels: [] as unknown[],
};

const CARD = { ...BASE, id: "contact_card", handle: "c-0p3r", listId: "list_main", displayName: "Ada Example", kind: "operator", isPrimary: true, operatorCard: true };
const KEPT = { ...BASE, id: "contact_kept", handle: "c-k3pt", listId: "list_main", displayName: "Betsy Example", kind: "customer" };
const VISITOR = {
  ...BASE,
  id: "contact_visitor",
  handle: "c-v1s1",
  listId: "list_connections",
  displayName: "Betsy (acme)",
  tags: ["acme"],
  metadata: { notes: "Asked about pricing." },
  channels: [{ id: "cch_1", contactId: "contact_visitor", listId: "list_connections", channel: "a2a", account: null, address: "k/s", urgencies: [], priority: 0, verified: true, verifiedBy: "platform", notifyVia: null }],
};
const MERGED = { ...KEPT, displayName: "Betsy Example", tags: ["acme"], metadata: { mergedBy: "operator" }, channels: VISITOR.channels };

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

function gateway(options: { refuse?: string } = {}) {
  let merged = false;
  return vi.fn((method: string, params?: Record<string, unknown>) => {
    if (method === "contacts.lists.list") {
      return Promise.resolve({
        ok: true,
        payload: {
          lists: [
            { id: "list_main", name: "Main", description: null, createdAt: "", updatedAt: "" },
            { id: "list_connections", name: "Connections", description: null, createdAt: "", updatedAt: "" },
          ],
        },
      });
    }
    if (method === "contacts.list") {
      const query = typeof params?.query === "string" ? params.query.toLowerCase() : "";
      const rows = [CARD, merged ? MERGED : KEPT, ...(merged ? [] : [VISITOR])].filter(
        (row) =>
          row.listId === params?.listId &&
          (!query || row.displayName.toLowerCase().includes(query) || row.handle === query),
      );
      return Promise.resolve({ ok: true, payload: { contacts: rows, total: rows.length } });
    }
    if (method === "contacts.operator.get") return Promise.resolve({ ok: true, payload: { contact: CARD } });
    if (method === "contacts.merge") {
      if (options.refuse) {
        return Promise.resolve({ ok: false, payload: { error: "address_in_use", message: options.refuse } });
      }
      merged = true;
      return Promise.resolve({ ok: true, payload: { contact: MERGED, movedChannels: 1, droppedChannels: 0 } });
    }
    throw new Error(`Unexpected request ${method}`);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom lays nothing out and has no scrollIntoView; the list picker's open menu calls it.
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(cleanup);

async function openVisitorMerge(request: ReturnType<typeof vi.fn>) {
  render(<Tree request={request} />);
  fireEvent.click(await screen.findByText("Betsy (acme)"));
  const editor = await screen.findByRole("dialog");
  fireEvent.click(within(editor).getByRole("button", { name: /Merge into/ }));
  return await screen.findByRole("dialog", { name: /Merge Betsy \(acme\) into/ });
}

describe("merging a contact on the Contacts page", () => {
  it("searches by handle in another list, confirms what moves, calls contacts.merge and opens the kept contact", async () => {
    const request = gateway();
    let picker = await openVisitorMerge(request);

    // Starts in the contact's own list; the kept contact lives in Main.
    fireEvent.click(within(picker).getByRole("combobox", { name: "List" }));
    fireEvent.click(await screen.findByRole("option", { name: "Main" }));
    fireEvent.change(within(picker).getByLabelText("Search"), { target: { value: "c-k3pt" } });
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("contacts.list", expect.objectContaining({ listId: "list_main", query: "c-k3pt" })),
    );
    picker = screen.getByRole("dialog", { name: /Merge Betsy \(acme\) into/ });
    const candidate = await waitFor(() => {
      const found = picker.querySelector('[data-merge-candidate="contact_kept"]');
      if (!found) throw new Error("no candidate yet");
      return found as HTMLElement;
    });
    // The operator's own card is never offered.
    expect(picker.querySelector('[data-merge-candidate="contact_card"]')).toBeNull();
    fireEvent.click(candidate);

    const confirm = await screen.findByRole("dialog", { name: /Merge Betsy \(acme\) into Betsy Example\?/ });
    expect(confirm).toHaveTextContent("1 channel, 1 tag, the notes and description");
    expect(confirm).toHaveTextContent("cannot be undone");
    fireEvent.click(within(confirm).getByRole("button", { name: "Merge" }));

    await waitFor(() => expect(request).toHaveBeenCalledWith("contacts.merge", { from: "contact_visitor", into: "contact_kept" }));
    // The kept contact's editor, although it is not in the list shown.
    await waitFor(() => expect(screen.getByLabelText("Display name")).toHaveValue("Betsy Example"));
    expect(screen.queryByRole("dialog", { name: /Merge Betsy/ })).toBeNull();
  });

  it("shows the runtime's refusal and stays on the confirmation", async () => {
    const request = gateway({ refuse: "Somebody already holds that address." });
    const picker = await openVisitorMerge(request);
    fireEvent.click(within(picker).getByRole("combobox", { name: "List" }));
    fireEvent.click(await screen.findByRole("option", { name: "Main" }));
    const candidate = await waitFor(() => {
      const found = screen.getByRole("dialog", { name: /Merge Betsy \(acme\) into/ }).querySelector('[data-merge-candidate="contact_kept"]');
      if (!found) throw new Error("no candidate yet");
      return found as HTMLElement;
    });
    fireEvent.click(candidate);
    const confirm = await screen.findByRole("dialog", { name: /Betsy Example\?/ });
    fireEvent.click(within(confirm).getByRole("button", { name: "Merge" }));
    expect(await within(confirm).findByRole("alert")).toHaveTextContent("Somebody already holds that address.");
    expect(within(confirm).getByRole("button", { name: "Merge" })).toBeEnabled();
  });

  it("offers no merge on the operator's own card", async () => {
    render(<Tree request={gateway()} />);
    fireEvent.click(await screen.findByText("Ada Example"));
    const editor = await screen.findByRole("dialog");
    expect(within(editor).queryByRole("button", { name: /Merge into/ })).not.toBeInTheDocument();
  });
});
