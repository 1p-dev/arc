/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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
      <GatewayContext.Provider value={{ status: "connected", request, on: () => () => {} } as never}>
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

beforeAll(() => {
  // The timezone picker's list scrolls its highlighted row into view; jsdom has no layout.
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});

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

/**
 * The card's fields for agents, which replaced every agent's USER.md
 * (operator, 2026-09-23): the timezone agents give times in, chosen with the
 * common picker, and the Markdown notes every agent reads, with their size
 * limit. The runtime checks both strictly; a refusal is shown beside the field
 * and the editor stays open with the drafts.
 */
describe("the operator card's timezone and notes for agents", () => {
  const CARD_WITH_NOTES = {
    ...CARD,
    timezone: "Europe/Malta",
    language: "mt",
    agentNotes: "# About Ada\n- she/her\n",
    agentNotesRevision: "rev-1",
  };

  function cardGateway(update: (params: Record<string, unknown>) => unknown, card: Record<string, unknown> = CARD_WITH_NOTES) {
    return vi.fn((method: string, params?: Record<string, unknown>) => {
      if (method === "contacts.lists.list") {
        return Promise.resolve({
          ok: true,
          payload: { lists: [{ id: "list_main", name: "Main", description: null, createdAt: "", updatedAt: "" }] },
        });
      }
      // A list row never carries the notes: the editor must use the card's own read.
      if (method === "contacts.list") return Promise.resolve({ ok: true, payload: { contacts: [CARD, OTHER] } });
      if (method === "contacts.operator.get") {
        return Promise.resolve({
          ok: true,
          payload: { contact: card, timezoneHint: "Europe/Malta", agentNotesMaxBytes: 32 * 1024 },
        });
      }
      if (method === "contacts.update") return Promise.resolve(update(params ?? {}));
      if (method === "contacts.channels.update") return Promise.resolve({ ok: true, payload: {} });
      throw new Error(`Unexpected request ${method}`);
    });
  }

  async function openCard() {
    const strip = await waitFor(() => {
      const found = document.querySelector('[data-operator-card="contact_card"]');
      if (!found) throw new Error("no pinned card yet");
      return found as HTMLElement;
    });
    fireEvent.click(strip);
    return screen.findByRole("dialog");
  }

  function chooseZone(editor: HTMLElement, search: string) {
    fireEvent.click(within(editor).getByRole("button", { name: /^Timezone/ }));
    const box = screen.getByRole("combobox", { name: "Search timezones" });
    fireEvent.change(box, { target: { value: search } });
    const root = box.closest("[cmdk-root]")!;
    fireEvent.keyDown(root, { key: "Enter" });
  }

  it("shows the card's timezone and notes, with the notes' size limit", async () => {
    render(<Tree request={cardGateway(() => ({ ok: true, payload: {} }))} />);
    const editor = await openCard();
    expect(within(editor).getByRole("button", { name: /^Timezone Malta, Europe/ })).toBeInTheDocument();
    const notes = within(editor).getByLabelText("Notes for agents");
    expect(notes).toHaveValue("# About Ada\n- she/her\n");
    // The limit comes from the runtime, and the field is described by it.
    const size = editor.querySelector("#operator-agent-notes-size")!;
    expect(size).toHaveTextContent("of 32.0 KB");
    expect(notes.getAttribute("aria-describedby")).toContain("operator-agent-notes-size");
    // Not offered on any other contact.
    fireEvent.click(within(editor).getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByText("Bo Example"));
    const other = await screen.findByRole("dialog");
    await waitFor(() => expect(within(other).getByLabelText("Display name")).toHaveValue("Bo Example"));
    expect(within(other).queryByLabelText("Notes for agents")).not.toBeInTheDocument();
  });

  it("saves the notes with the revision they were read at, and the chosen timezone", async () => {
    const request = cardGateway((params) => ({ ok: true, payload: { contact: { ...CARD_WITH_NOTES, ...params } } }));
    render(<Tree request={request} />);
    const editor = await openCard();
    fireEvent.change(within(editor).getByLabelText("Notes for agents"), {
      target: { value: "# About Ada\n- she/her\n- Mornings are for deep work\n" },
    });
    chooseZone(editor, "lisbon");
    expect(within(editor).getByRole("button", { name: /^Timezone Lisbon, Europe/ })).toBeInTheDocument();
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(request).toHaveBeenCalledWith("contacts.update", expect.objectContaining({
      id: "contact_card",
      timezone: "Europe/Lisbon",
      agentNotes: "# About Ada\n- she/her\n- Mornings are for deep work\n",
      agentNotesRevision: "rev-1",
    })));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("sends neither field when only the name changed", async () => {
    const request = cardGateway((params) => ({ ok: true, payload: { contact: { ...CARD_WITH_NOTES, ...params } } }));
    render(<Tree request={request} />);
    const editor = await openCard();
    fireEvent.change(within(editor).getByLabelText("Display name"), { target: { value: "Ada Lovelace" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(request).toHaveBeenCalledWith("contacts.update", expect.objectContaining({ displayName: "Ada Lovelace" })));
    const params = request.mock.calls.find(([method]) => method === "contacts.update")![1]!;
    expect(params).not.toHaveProperty("timezone");
    expect(params).not.toHaveProperty("agentNotes");
    expect(params).not.toHaveProperty("language");
  });

  it("shows the language agents set, read-only, and says when none is set yet", async () => {
    render(<Tree request={cardGateway(() => ({ ok: true, payload: {} }))} />);
    const editor = await openCard();
    const line = editor.querySelector('[data-operator-language="true"]') as HTMLElement;
    expect(line).toHaveTextContent("Maltese (mt)");
    expect(line).toHaveTextContent("Your voice notes are transcribed in this language.");
    expect(within(line).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(line).queryByRole("button")).not.toBeInTheDocument();
    cleanup();

    const { language: _language, ...unset } = CARD_WITH_NOTES;
    render(<Tree request={cardGateway(() => ({ ok: true, payload: {} }), unset)} />);
    const bare = await openCard();
    const empty = bare.querySelector('[data-operator-language="true"]') as HTMLElement;
    expect(empty).toHaveTextContent("Not set yet");
    expect(empty).toHaveTextContent("the language of each voice note is detected");
  });

  it("shows a refused timezone beside the field, keeps the editor open, and offers the suggestions", async () => {
    const request = cardGateway((params) =>
      params.timezone === "Europe/Lisbon"
        ? {
            ok: false,
            payload: {
              error: "invalid_timezone",
              message: "\"Europe/Lisbon\" is not a time zone name this instance accepts.",
              expected: "a canonical IANA time zone name",
              suggestions: ["Europe/London", "Atlantic/Madeira"],
            },
          }
        : { ok: true, payload: { contact: { ...CARD_WITH_NOTES, ...params } } },
    );
    render(<Tree request={request} />);
    const editor = await openCard();
    chooseZone(editor, "lisbon");
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));

    const refusal = await waitFor(() => {
      const found = editor.querySelector("[data-timezone-refusal]");
      if (!found) throw new Error("no refusal yet");
      return found as HTMLElement;
    });
    // The property first: the editor stayed open and the field says it was refused.
    expect(screen.getByRole("dialog")).toBe(editor);
    const trigger = within(editor).getByRole("button", { name: /^Timezone Lisbon/ });
    expect(trigger).toHaveAttribute("aria-invalid", "true");
    expect(trigger.getAttribute("aria-describedby")).toContain("operator-timezone-error");
    expect(refusal).toHaveTextContent("\u201cEurope/Lisbon\u201d is not a timezone your agents can use");

    // A suggestion is one click away, and choosing it clears the refusal.
    fireEvent.click(within(refusal).getByRole("button", { name: "Europe/London" }));
    expect(editor.querySelector("[data-timezone-refusal]")).toBeNull();
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(request).toHaveBeenCalledWith("contacts.update", expect.objectContaining({ timezone: "Europe/London" })));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("says when the notes changed underneath, and loads the latest on request", async () => {
    const request = cardGateway(() => ({
      ok: false,
      payload: { error: "revision_conflict", message: "The notes for agents changed since they were read.", agentNotesRevision: "rev-2" },
    }));
    render(<Tree request={request} />);
    const editor = await openCard();
    fireEvent.change(within(editor).getByLabelText("Notes for agents"), { target: { value: "mine" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));

    const refusal = await waitFor(() => {
      const found = editor.querySelector("[data-notes-refusal]");
      if (!found) throw new Error("no refusal yet");
      return found as HTMLElement;
    });
    expect(within(editor).getByLabelText("Notes for agents")).toHaveValue("mine");
    expect(refusal).toHaveTextContent("changed after you opened them");
    const reads = request.mock.calls.filter(([method]) => method === "contacts.operator.get").length;
    fireEvent.click(within(refusal).getByRole("button", { name: "Load the latest notes" }));
    await waitFor(() => expect(request.mock.calls.filter(([method]) => method === "contacts.operator.get").length).toBe(reads + 1));
    expect(within(editor).getByLabelText("Notes for agents")).toHaveValue("# About Ada\n- she/her\n");
  });

  it("will not save notes over the limit, and says why", async () => {
    const request = cardGateway(() => ({ ok: true, payload: {} }));
    render(<Tree request={request} />);
    const editor = await openCard();
    fireEvent.change(within(editor).getByLabelText("Notes for agents"), { target: { value: "x".repeat(32 * 1024 + 1) } });
    expect(within(editor).getByRole("button", { name: "Save" })).toBeDisabled();
    expect(editor).toHaveTextContent("Too long to save");
    expect(within(editor).getByLabelText("Notes for agents")).toHaveAttribute("aria-invalid", "true");
  });

  it("offers one-click Verify promotion for a legacy verified:1/verifiedBy:null row on the primary operator card", async () => {
    const cardWithLegacyRow = {
      ...CARD_WITH_NOTES,
      channels: [
        {
          id: "ch_legacy_email",
          contactId: "contact_card",
          listId: "list_main",
          channel: "email",
          account: "acct_mail",
          address: "legacy-secondary@example.com",
          urgencies: [],
          priority: 2,
          verified: true,
          verifiedBy: null,
          verifiedAt: null,
          notifyVia: null,
        },
        {
          id: "ch_op_email",
          contactId: "contact_card",
          listId: "list_main",
          channel: "email",
          account: "acct_mail",
          address: "primary@example.com",
          urgencies: [],
          priority: 1,
          verified: true,
          verifiedBy: "operator",
          verifiedAt: "2026-11-30T10:00:00.000Z",
          notifyVia: null,
        },
      ],
    };

    const request = cardGateway(() => ({ ok: true, payload: {} }), cardWithLegacyRow);
    render(<Tree request={request} />);
    const editor = await openCard();

    const legacyEl = editor.querySelector('[data-channel-id="ch_legacy_email"]') as HTMLElement;
    const verifiedEl = editor.querySelector('[data-channel-id="ch_op_email"]') as HTMLElement;
    expect(legacyEl).toBeTruthy();
    expect(verifiedEl).toBeTruthy();

    // Legacy verified:1 / verifiedBy:null row offers Verify (not Unverify); operator-verified row offers Unverify.
    expect(within(legacyEl).getByRole("button", { name: "Verify" })).toBeInTheDocument();
    expect(within(verifiedEl).getByRole("button", { name: "Unverify" })).toBeInTheDocument();

    // One click on Verify + Save sends contacts.channels.update with verified: true for the legacy row.
    fireEvent.click(within(legacyEl).getByRole("button", { name: "Verify" }));
    expect(within(legacyEl).getByRole("button", { name: "Unverify" })).toBeInTheDocument();
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "contacts.channels.update",
        expect.objectContaining({ id: "ch_legacy_email", verified: true }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    cleanup();

    // Editing another field on the legacy row without clicking Verify never sends verified: true.
    const requestNoVerify = cardGateway(() => ({ ok: true, payload: {} }), cardWithLegacyRow);
    render(<Tree request={requestNoVerify} />);
    const editor2 = await openCard();
    const legacyEl2 = editor2.querySelector('[data-channel-id="ch_legacy_email"]') as HTMLElement;
    const addrInput = legacyEl2.querySelector('input[data-channel-address="1"]') as HTMLInputElement;
    fireEvent.change(addrInput, { target: { value: "legacy-edited@example.com" } });
    fireEvent.click(within(editor2).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(requestNoVerify).toHaveBeenCalledWith(
        "contacts.channels.update",
        expect.objectContaining({ id: "ch_legacy_email", address: "legacy-edited@example.com" }),
      ),
    );
    const updateParams = requestNoVerify.mock.calls.find(([method]) => method === "contacts.channels.update")![1]!;
    expect(updateParams).not.toHaveProperty("verified");
  });
});
