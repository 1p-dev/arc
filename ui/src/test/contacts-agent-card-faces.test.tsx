/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * An agent's picture and emoji live on its own contact card, local or imported
 * (operator ruling, 2026-10-27: "i want pictures and emoji on the cards
 * OBVIOUSLY"). On the Contacts page an agent card's editor has an Emoji field,
 * saved through `contacts.update` (empty clears it, and the runtime's refusal
 * is shown in its own words), the emoji sits beside the card's name on its row
 * and in the editor, and the picture is set the way any contact's is.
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
// The crop itself is the dialog's own test: here it hands back a data URL.
vi.mock("@/components/AvatarCropDialog", () => ({
  AvatarCropDialog: ({ file, onConfirm }: { file: File | null; onConfirm: (dataUrl: string) => void }) =>
    file ? <button type="button" onClick={() => onConfirm(`data:image/webp;base64,CROPPED-${file.name}`)}>Use crop</button> : null,
}));

import { TooltipProvider } from "@/components/ui/tooltip";
import { GatewayContext } from "@/gateway/store";
import Contacts from "@/pages/Contacts";

const BASE = {
  listId: "list_main",
  workspaceId: "default",
  description: null,
  isPrimary: false,
  metadata: null,
  tags: [] as string[],
};

function link(contactId: string, agentId: string) {
  return {
    id: `cch_${agentId}`,
    contactId,
    listId: "list_main",
    channel: "agent",
    account: null,
    address: agentId,
    urgencies: [] as string[],
    priority: 0,
    verified: true,
    verifiedBy: "platform",
    notifyVia: null,
  };
}

const LOCAL_CARD = {
  ...BASE,
  id: "contact_easy",
  displayName: "Easy",
  kind: "team",
  isAgent: true,
  agentId: "easy",
  emoji: "🦊",
  channels: [link("contact_easy", "easy")],
};

const IMPORTED_CARD = {
  ...BASE,
  id: "contact_jake",
  displayName: "Jake",
  kind: "external",
  isAgent: true,
  agentId: "jake-imported",
  channels: [link("contact_jake", "jake-imported")],
};

// Not an agent's card, whatever it carries: it has no emoji to show or edit.
const PERSON = {
  ...BASE,
  id: "contact_bo",
  displayName: "Bo Example",
  kind: "customer",
  isAgent: false,
  emoji: "🎈",
  channels: [] as unknown[],
};

const ALL = [LOCAL_CARD, IMPORTED_CARD, PERSON];

const UPLOADED = "/__avatars__/shared/contact-feedfacefeedfacefeedfacefeedfacefeedface?v=2";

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

type Reply = { ok: boolean; payload?: unknown };

function gateway(update?: (params: Record<string, unknown>) => Reply) {
  return vi.fn((method: string, params?: Record<string, unknown>) => {
    const row = ALL.find((c) => c.id === params?.id);
    if (method === "contacts.lists.list") {
      return Promise.resolve({
        ok: true,
        payload: { lists: [{ id: "list_main", name: "Main", description: null, createdAt: "", updatedAt: "" }] },
      });
    }
    if (method === "contacts.list") return Promise.resolve({ ok: true, payload: { contacts: ALL } });
    if (method === "contacts.operator.get") return Promise.resolve({ ok: true, payload: {} });
    if (method === "contacts.update" && row) {
      return Promise.resolve(update ? update(params ?? {}) : { ok: true, payload: { contact: { ...row, ...params } } });
    }
    if (method === "contacts.avatar.set" && row) {
      return Promise.resolve({ ok: true, payload: { contact: { ...row, avatarRef: UPLOADED, avatarSource: "operator" } } });
    }
    throw new Error(`Unexpected request ${method}`);
  });
}

async function openCard(name: string): Promise<HTMLElement> {
  fireEvent.click(await screen.findByText(name));
  return await screen.findByRole("dialog");
}

function updateCalls(request: ReturnType<typeof vi.fn>): Array<Record<string, unknown>> {
  return request.mock.calls.filter(([method]) => method === "contacts.update").map(([, params]) => params as Record<string, unknown>);
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(cleanup);

describe("an agent card's emoji", () => {
  it("sits beside the card's name on its row and in the editor, and nowhere for another contact", async () => {
    render(<Tree request={gateway()} />);
    await screen.findByText("Easy");
    expect(document.querySelector('[data-contact-emoji="contact_easy"]')).toHaveTextContent("🦊");
    expect(document.querySelector('[data-contact-emoji="contact_jake"]')).toBeNull();
    expect(document.querySelector('[data-contact-emoji="contact_bo"]')).toBeNull();

    const editor = await openCard("Easy");
    expect(editor.querySelector('[data-contact-emoji="contact_easy"]')).toHaveTextContent("🦊");
    expect(within(editor).getByLabelText("Emoji")).toHaveValue("🦊");
  });

  it("is offered on a local and an imported agent's card, and not on a person's", async () => {
    render(<Tree request={gateway()} />);
    let editor = await openCard("Jake");
    expect(within(editor).getByLabelText("Emoji")).toHaveValue("");
    fireEvent.click(within(editor).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    editor = await openCard("Bo Example");
    expect(within(editor).queryByLabelText("Emoji")).not.toBeInTheDocument();
  });

  it("saves a new emoji through contacts.update, and shows it in the title as drafted", async () => {
    const request = gateway();
    render(<Tree request={request} />);
    const editor = await openCard("Easy");
    fireEvent.change(within(editor).getByLabelText("Emoji"), { target: { value: "🐙" } });
    expect(editor.querySelector('[data-contact-emoji="contact_easy"]')).toHaveTextContent("🐙");
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateCalls(request)).toHaveLength(1));
    expect(updateCalls(request)[0]).toMatchObject({ id: "contact_easy", emoji: "🐙" });
  });

  it("clears it with an empty field, sent as null", async () => {
    const request = gateway();
    render(<Tree request={request} />);
    const editor = await openCard("Easy");
    fireEvent.change(within(editor).getByLabelText("Emoji"), { target: { value: "" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateCalls(request)).toHaveLength(1));
    expect(updateCalls(request)[0]).toMatchObject({ id: "contact_easy", emoji: null });
  });

  it("saves one on an imported agent's card too", async () => {
    const request = gateway();
    render(<Tree request={request} />);
    const editor = await openCard("Jake");
    fireEvent.change(within(editor).getByLabelText("Emoji"), { target: { value: "🛰️" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateCalls(request)).toHaveLength(1));
    expect(updateCalls(request)[0]).toMatchObject({ id: "contact_jake", emoji: "🛰️" });
  });

  it("is not sent when only another detail changed", async () => {
    const request = gateway();
    render(<Tree request={request} />);
    const editor = await openCard("Easy");
    fireEvent.change(within(editor).getByLabelText("Tags"), { target: { value: "ops" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateCalls(request)).toHaveLength(1));
    expect(updateCalls(request)[0]).not.toHaveProperty("emoji");
  });

  it("shows the runtime's refusal in its own words, and keeps the editor open with the draft", async () => {
    const refusal = "An emoji is one symbol, with no spaces or hidden characters.";
    const request = gateway(() => ({ ok: false, payload: { error: "invalid_emoji", message: refusal } }));
    render(<Tree request={request} />);
    const editor = await openCard("Easy");
    fireEvent.change(within(editor).getByLabelText("Emoji"), { target: { value: "a b" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));
    expect(await within(editor).findByText(new RegExp(refusal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBeInTheDocument();
    expect(within(editor).getByLabelText("Emoji")).toHaveValue("a b");
    expect(screen.getByRole("dialog")).toBe(editor);
  });
});

describe("an agent card's picture", () => {
  for (const [name, id] of [["Easy", "contact_easy"], ["Jake", "contact_jake"]] as const) {
    it(`is uploaded on ${name}'s card through the contact picture RPC, under the card's id`, async () => {
      const request = gateway();
      render(<Tree request={request} />);
      const editor = await openCard(name);
      const input = within(editor).getByTestId("contact-avatar-input");
      fireEvent.change(input, { target: { files: [new File(["x"], "face.png", { type: "image/png" })] } });
      fireEvent.click(await screen.findByRole("button", { name: "Use crop" }));

      await waitFor(() => expect(request).toHaveBeenCalledWith("contacts.avatar.set", {
        id,
        image: "data:image/webp;base64,CROPPED-face.png",
      }));
      await waitFor(() => expect(editor.querySelector(`[data-contact-face="${id}"]`)?.getAttribute("src")).toBe(UPLOADED));
    });
  }
});
