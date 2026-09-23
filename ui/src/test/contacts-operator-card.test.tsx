/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The operator's own card on the Contacts page: pinned above the lists in
 * every project scope (it belongs to all projects, and contacts are scoped by
 * their list), it shows its description, reads as "You", edits its name and
 * description, and offers no Delete, no kind and no primary switch, because the
 * runtime refuses all three for it (`flowdown/runtime/operator-card.ts`).
 */

const state = vi.hoisted(() => ({
  project: {
    enabled: false,
    ready: true,
    allProjects: true,
    scopeProjectId: undefined as string | undefined,
    requireProjectId: () => null,
  },
  // Which lists each project holds, for the scoped case.
  membership: {} as Record<string, string[]>,
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.project }));
vi.mock("@/contexts/HeaderSearchContext", () => ({ useHeaderSearch: () => ({ query: "" }) }));
vi.mock("@/hooks/useProjectLinks", () => ({
  isEntityInProject: (membership: Record<string, string[]> | null, entityId: string, projectId: string) =>
    !state.project.enabled || (membership?.[entityId]?.includes(projectId) ?? false),
  useProjectLinksState: () => ({ membership: state.membership, ready: true }),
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
// The crop itself is the dialog's own test (`avatar-crop-dialog.test.tsx`):
// here it hands back a data URL for whatever file it was given.
vi.mock("@/components/AvatarCropDialog", () => ({
  AvatarCropDialog: ({ file, onConfirm }: { file: File | null; onConfirm: (dataUrl: string) => void }) =>
    file ? <button type="button" onClick={() => onConfirm(`data:image/webp;base64,CROPPED-${file.name}`)}>Use crop</button> : null,
}));

import { TooltipProvider } from "@/components/ui/tooltip";
import { GatewayContext } from "@/gateway/store";
import Contacts from "@/pages/Contacts";

const CARD = {
  id: "contact_card",
  handle: "c-0p3r",
  listId: "list_main",
  workspaceId: "default",
  displayName: "Ada Example",
  description: "Head of AI",
  kind: "operator",
  isAgent: false,
  isPrimary: true,
  operatorCard: true,
  metadata: null,
  tags: [],
  channels: [],
};

const OTHER = {
  ...CARD,
  id: "contact_other",
  handle: "c-b0b0",
  displayName: "Bo Example",
  description: null,
  kind: "team",
  isPrimary: false,
  operatorCard: undefined,
};

function Tree({ request }: { request: ReturnType<typeof vi.fn> }) {
  return (
    <MemoryRouter initialEntries={["/manage/contacts"]}>
      <GatewayContext.Provider value={{ status: "connected", request } as never}>
        <TooltipProvider delayDuration={0}>
          <Contacts />
        </TooltipProvider>
      </GatewayContext.Provider>
    </MemoryRouter>
  );
}

function gateway() {
  return vi.fn((method: string, params?: Record<string, unknown>) => {
    if (method === "contacts.lists.list") {
      return Promise.resolve({
        ok: true,
        payload: {
          lists: [
            { id: "list_main", name: "Main", description: null, createdAt: "", updatedAt: "" },
            { id: "list_b", name: "Project B list", description: null, createdAt: "", updatedAt: "" },
          ],
        },
      });
    }
    if (method === "contacts.list") {
      const rows = [CARD, OTHER].filter((row) => row.listId === params?.listId);
      return Promise.resolve({ ok: true, payload: { contacts: rows } });
    }
    if (method === "contacts.operator.get") return Promise.resolve({ ok: true, payload: { contact: CARD } });
    if (method === "contacts.update") {
      return Promise.resolve({ ok: true, payload: { contact: { ...CARD, ...params } } });
    }
    throw new Error(`Unexpected request ${method}`);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.project = { enabled: false, ready: true, allProjects: true, scopeProjectId: undefined, requireProjectId: () => null };
  state.membership = {};
});

function row(id: string): HTMLElement {
  const party = document.querySelector(`[data-contact-party="${id}"]`);
  if (!party) throw new Error(`no row for ${id}`);
  return party.closest("[class*='cursor-pointer']") as HTMLElement;
}

afterEach(cleanup);

describe("the operator's card on the Contacts page", () => {
  it("shows the description and reads as You on its row", async () => {
    render(<Tree request={gateway()} />);
    await waitFor(() => expect(document.querySelector('[data-contact-party="contact_card"]')).not.toBeNull());
    expect(row("contact_card")).toHaveTextContent("Head of AI");
    expect(document.querySelector('[data-contact-party="contact_card"]')).toHaveTextContent("You");
    expect(document.querySelector('[data-contact-party="contact_other"]')).toHaveTextContent("Person");
  });

  it("is pinned above the lists in a project whose lists do not include the main list, and opens from there", async () => {
    state.project = { enabled: true, ready: true, allProjects: false, scopeProjectId: "project-b", requireProjectId: () => "project-b" };
    state.membership = { list_main: ["project-a"], list_b: ["project-b"] };
    const request = gateway();
    render(<Tree request={request} />);
    const strip = await waitFor(() => {
      const found = document.querySelector('[data-operator-card="contact_card"]');
      if (!found) throw new Error("no pinned card yet");
      return found as HTMLElement;
    });
    expect(strip).toHaveTextContent("Ada Example");
    expect(strip).toHaveTextContent("Head of AI");
    // The main list is out of this project's scope, so it is never read here.
    expect(request.mock.calls.some(([method, params]) => method === "contacts.list" && params?.listId === "list_main")).toBe(false);
    fireEvent.click(strip);
    const editor = await screen.findByRole("dialog");
    expect(within(editor).getByLabelText("Display name")).toHaveValue("Ada Example");
    expect(within(editor).queryByRole("button", { name: /Delete contact/ })).not.toBeInTheDocument();
  });

  it("offers no Delete, kind or primary switch for the card, and saves its name and description", async () => {
    const request = gateway();
    render(<Tree request={request} />);
    await waitFor(() => expect(document.querySelector('[data-contact-party="contact_card"]')).not.toBeNull());
    fireEvent.click(row("contact_card"));
    const editor = await screen.findByRole("dialog");
    expect(within(editor).queryByRole("button", { name: /Delete contact/ })).not.toBeInTheDocument();
    expect(within(editor).getByRole("switch", { name: /Primary/ })).toBeDisabled();
    expect(within(editor).getByRole("combobox", { name: "Kind" })).toBeDisabled();

    fireEvent.change(within(editor).getByLabelText("Description"), { target: { value: "Head of design" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(request).toHaveBeenCalledWith("contacts.update", expect.objectContaining({
      id: "contact_card",
      displayName: "Ada Example",
      description: "Head of design",
      kind: "operator",
      isPrimary: true,
    })));
  });

  it("still offers Delete for any other contact", async () => {
    render(<Tree request={gateway()} />);
    fireEvent.click(await screen.findByText("Bo Example"));
    const editor = await screen.findByRole("dialog");
    expect(within(editor).getByRole("button", { name: /Delete contact/ })).toBeInTheDocument();
  });
});
