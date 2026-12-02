/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { GatewayContext } from "@/gateway/store";
import Contacts from "@/pages/Contacts";

const state = vi.hoisted(() => ({
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: false,
    ready: true,
    allProjects: true,
    scopeProjectId: undefined,
    requireProjectId: () => null,
  }),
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

const DECLARATIONS = [
  {
    id: "in-app",
    label: "In-app bell",
    addressing: { kind: "self-registered", unit: "browser" },
    payload: { content: "full", markdown: true },
    answering: { modes: ["open-item"] },
    canUpdate: true,
    navigation: { openItem: true, openChat: true, openFreshChat: true },
    testable: true,
    availability: { ok: true },
  },
  {
    id: "push",
    label: "Phone",
    addressing: { kind: "self-registered", unit: "device" },
    payload: { content: "pointer-or-preview", markdown: false },
    answering: { modes: ["open-item"] },
    canUpdate: true,
    navigation: { openItem: true, openChat: true, openFreshChat: false },
    testable: true,
    availability: { ok: false, reason: "no_phone_registered" },
  },
  {
    id: "telegram",
    label: "Telegram",
    addressing: { kind: "configured", fields: [{ key: "chat_id", label: "Chat ID" }], multiple: true },
    payload: { content: "full", markdown: true },
    answering: { modes: ["buttons", "native-reply"] },
    canUpdate: true,
    navigation: { openItem: false, openChat: false, openFreshChat: false },
    testable: true,
    availability: { ok: true },
  },
  {
    id: "email",
    label: "Email",
    addressing: { kind: "configured", fields: [{ key: "address", label: "Email" }], multiple: true },
    payload: { content: "full", markdown: false },
    answering: { modes: ["native-reply"] },
    canUpdate: false,
    navigation: { openItem: false, openChat: false, openFreshChat: false },
    testable: true,
    availability: { ok: true },
  },
];

const OPERATOR_CARD = {
  id: "contact_op",
  handle: "c-0p3r",
  listId: "list_main",
  workspaceId: "default",
  displayName: "Operator",
  description: "Owner",
  kind: "operator",
  isAgent: false,
  isPrimary: true,
  operatorCard: true,
  metadata: null,
  tags: [],
  channels: [
    {
      id: "row_tg",
      contactId: "contact_op",
      listId: "list_main",
      channel: "telegram",
      account: "bot1",
      address: "123456789",
      urgencies: [],
      priority: 2,
      verified: true,
      verifiedBy: "operator",
      verifiedAt: "2026-12-01T10:00:00.000Z",
      notifyVia: null,
    },
    {
      id: "row_email",
      contactId: "contact_op",
      listId: "list_main",
      channel: "email",
      account: "mail1",
      address: "backup@example.com",
      urgencies: [],
      priority: 1,
      verified: true,
      verifiedBy: null,
      verifiedAt: null,
      notifyVia: null,
    },
  ],
};

function emit(event: string, payload: unknown) {
  for (const fn of state.listeners.get(event) ?? []) fn(payload);
}

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});

beforeEach(() => {
  state.listeners.clear();
});

afterEach(cleanup);

describe("Contacts operator card active mode, self-registered rows, and per-row Test (N-11)", () => {
  it("shows active mode strip linking to /admin/alerts, self-registered rows with live availability, and per-row Test disabled when dirty", async () => {
    let activeMode: Record<string, unknown> = {
      contactId: "contact_op",
      modeId: "work",
      modeName: "Work",
      setBy: { kind: "agent", id: "mai", label: "Mai" },
      setAt: "2026-12-02T01:00:00.000Z",
      endsAt: "2026-12-02T05:00:00.000Z",
    };

    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "contacts.lists.list") {
        return { ok: true, payload: { lists: [{ id: "list_main", name: "Main", description: null, createdAt: "", updatedAt: "" }] } };
      }
      if (method === "contacts.list") {
        return { ok: true, payload: { contacts: [OPERATOR_CARD] } };
      }
      if (method === "contacts.operator.get") {
        return { ok: true, payload: { contact: OPERATOR_CARD } };
      }
      if (method === "notifications.channels.list") {
        return { ok: true, payload: { channels: DECLARATIONS } };
      }
      if (method === "contacts.modes.list") {
        return { ok: true, payload: { contactId: "contact_op", modes: [], active: activeMode } };
      }
      if (method === "contacts.channels.test") {
        if (params?.rowId === "row_tg") {
          return { ok: true, payload: { ok: true, channel: "telegram", rowId: "row_tg" } };
        }
        if (params?.rowId === "row_email") {
          return { ok: true, payload: { ok: false, channel: "email", rowId: "row_email", error: "smtp_timeout" } };
        }
        if (params?.channel === "push") {
          return { ok: true, payload: { ok: false, channel: "push", availabilityReason: "no_phone_registered" } };
        }
        return {
          ok: true,
          payload: { ok: true, channel: typeof params?.channel === "string" ? params.channel : "in-app" },
        };
      }
      return { ok: true, payload: {} };
    });

    render(
      <MemoryRouter initialEntries={["/manage/contacts"]}>
        <GatewayContext.Provider
          value={{
            status: "connected",
            request,
            on: (event: string, fn: (payload: unknown) => void) => {
              let set = state.listeners.get(event);
              if (!set) {
                set = new Set();
                state.listeners.set(event, set);
              }
              set.add(fn);
              return () => set?.delete(fn);
            },
          } as never}
        >
          <TooltipProvider delayDuration={0}>
            <Contacts />
          </TooltipProvider>
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    // Active mode summary strip on the operator card links to Admin > Alerts
    const modeStrip = await screen.findByTestId("operator-card-active-mode");
    expect(modeStrip).toHaveTextContent("Work");
    expect(modeStrip).toHaveTextContent("Mai");
    const alertsLink = within(modeStrip).getByRole("link", { name: /Alerts|Edit modes/i });
    expect(alertsLink).toHaveAttribute("href", "/admin/alerts");

    // Live update on contacts.modes.changed
    activeMode = {
      contactId: "contact_op",
      modeId: "sleep",
      modeName: "Sleep",
      setBy: { kind: "operator", label: "You" },
      setAt: "2026-12-02T02:00:00.000Z",
    };
    act(() => {
      emit("contacts.modes.changed", { contactId: "contact_op", activeModeId: "sleep", modeName: "Sleep", setAt: "2026-12-02T02:00:00.000Z" });
    });
    await waitFor(() => expect(modeStrip).toHaveTextContent("Sleep"));

    // Open operator card editor
    fireEvent.click(document.querySelector('[data-operator-card="contact_op"]') as HTMLElement);
    const editor = await screen.findByRole("dialog");

    // Self-registered rows shown read-only with live availability badges
    const inAppRow = within(editor).getByTestId("self-registered-row-in-app");
    expect(inAppRow).toHaveTextContent("In-app bell");
    expect(inAppRow).toHaveTextContent(/Browser connected/i);

    const pushRow = within(editor).getByTestId("self-registered-row-push");
    expect(pushRow).toHaveTextContent("Phone");
    expect(pushRow).toHaveTextContent(/No phone registered/i);

    // D10: per-row Urgencies input is gone; reorder copy explains mode order
    expect(within(editor).queryByText("Urgencies")).toBeNull();
    expect(editor).toHaveTextContent("Drag to reorder. Modes try channels in this order.");

    // Operator-verified Telegram row shows green checkmark; legacy verified:true/verifiedBy:null Email row shows Not verified (no green checkmark)
    const tgRow = editor.querySelector('[data-channel-id="row_tg"]') as HTMLElement;
    expect(within(tgRow).getByRole("img", { name: /Verified by operator/i })).toBeInTheDocument();
    const tgTest = within(tgRow).getByRole("button", { name: /^Test$/i });
    expect(tgTest).not.toBeDisabled();
    fireEvent.click(tgTest);
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("contacts.channels.test", { contactId: "contact_op", rowId: "row_tg" }),
    );
    await waitFor(() => expect(tgRow).toHaveTextContent(/Test sent/i));

    // Per-row Test on saved unverified Email row -> fails with exact reason, and shows Not verified without green checkmark
    const emailRow = editor.querySelector('[data-channel-id="row_email"]') as HTMLElement;
    expect(within(emailRow).queryByRole("img", { name: /Verified/i })).toBeNull();
    expect(within(emailRow).getByTestId("channel-unverified-row_email")).toHaveTextContent("Not verified");
    const emailTest = within(emailRow).getByRole("button", { name: /^Test$/i });
    fireEvent.click(emailTest);
    await waitFor(() => expect(emailRow).toHaveTextContent(/smtp_timeout/i));

    // Editing a saved row marks it dirty and disables Test until saved
    const addrInput = tgRow.querySelector('input[data-channel-address="1"]') as HTMLInputElement;
    fireEvent.change(addrInput, { target: { value: "999999999" } });
    expect(within(tgRow).getByRole("button", { name: /^Test$/i })).toBeDisabled();
  });
});
