/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Alerts from "@/pages/Alerts";

const mocks = vi.hoisted(() => {
  const request = vi.fn();
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  return {
    request,
    listeners,
    gateway: {
      request,
      on: (event: string, handler: (payload: unknown) => void) => {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(handler);
        return () => {
          set?.delete(handler);
        };
      },
    },
    operatorRequests: {
      requests: [] as unknown[],
      notices: [] as unknown[],
      respond: vi.fn(async () => true),
      cancel: vi.fn(async () => true),
    },
    tab: "modes" as "modes" | "channels" | "history",
    setTab: vi.fn(),
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
}));

vi.mock("@/gateway/jobsApi", () => ({
  useOperatorRequests: () => mocks.operatorRequests,
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: () => {},
}));

vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistExplainButton: () => null,
}));

vi.mock("@/components/PageShell", () => ({
  default: ({
    children,
    pageHeader,
    stickyHeader,
  }: {
    children?: ReactNode;
    pageHeader?: ReactNode;
    stickyHeader?: ReactNode;
  }) => (
    <div>
      {stickyHeader}
      {pageHeader}
      {children}
    </div>
  ),
}));

vi.mock("@/components/PageHeader", () => ({
  default: ({ title }: { title: string }) => <h1>{title}</h1>,
}));

vi.mock("@/components/ui/responsive-tab-header", () => ({
  ResponsiveTabHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ResponsiveTab: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>{children}</button>
  ),
}));

vi.mock("@/lib/tab-routes", () => ({
  useTabRoute: () => ({
    tab: mocks.tab,
    setTab: (next: "modes" | "channels" | "history") => {
      mocks.tab = next;
      mocks.setTab(next);
    },
  }),
}));

const BASE_DECLARATIONS = [
  {
    id: "in-app",
    label: "In-app bell",
    description: "Browser alert bell in Player One",
    addressing: { kind: "self-registered", unit: "browser" },
    payload: { content: "full", markdown: true },
    answering: { modes: ["open-item", "buttons"] },
    canUpdate: true,
    navigation: { openItem: true, openChat: true, openFreshChat: true },
    testable: true,
    availability: { ok: true },
  },
  {
    id: "push",
    label: "Phone",
    description: "Sidekick mobile push notifications",
    addressing: { kind: "self-registered", unit: "device" },
    payload: { content: "pointer-or-preview", markdown: false },
    answering: { modes: ["open-item", "buttons"], maxOptionButtons: 3 },
    canUpdate: true,
    navigation: { openItem: true, openChat: true, openFreshChat: false },
    testable: true,
    availability: { ok: false, reason: "no_phone_registered" },
  },
  {
    id: "telegram",
    label: "Telegram",
    description: "DM via configured Telegram bot",
    addressing: {
      kind: "configured",
      fields: [
        { key: "chat_id", label: "Chat ID", placeholder: "123456789" },
        { key: "account", label: "Bot account", placeholder: "optional", optional: true },
      ],
      multiple: true,
    },
    payload: { content: "full", markdown: true },
    answering: { modes: ["buttons", "native-reply", "text-reply"] },
    canUpdate: true,
    navigation: { openItem: false, openChat: false, openFreshChat: false },
    testable: true,
    availability: { ok: true },
  },
  {
    id: "email",
    label: "Email",
    description: "Send alerts by email",
    addressing: {
      kind: "configured",
      fields: [
        { key: "address", label: "Email address", placeholder: "you@example.com" },
        { key: "account", label: "Mail account", placeholder: "optional", optional: true },
      ],
      multiple: true,
    },
    payload: { content: "full", markdown: false },
    answering: { modes: ["native-reply"] },
    canUpdate: false,
    navigation: { openItem: false, openChat: false, openFreshChat: false },
    testable: true,
    availability: { ok: true },
  },
  {
    id: "whatsapp",
    label: "WhatsApp",
    description: "DM over WhatsApp",
    addressing: {
      kind: "configured",
      fields: [{ key: "jid", label: "JID", placeholder: "15550100001@s.whatsapp.net" }], // pii-ok
      multiple: true,
    },
    payload: { content: "full", markdown: false },
    answering: { modes: ["native-reply", "text-reply"] },
    canUpdate: false,
    navigation: { openItem: false, openChat: false, openFreshChat: false },
    testable: true,
    availability: { ok: true },
  },
  {
    id: "slack",
    label: "Slack",
    description: "DM via Slack workspace",
    addressing: {
      kind: "configured",
      fields: [{ key: "user_id", label: "Slack user ID", placeholder: "U01ABC" }],
      multiple: true,
    },
    payload: { content: "full", markdown: true },
    answering: { modes: ["buttons", "native-reply"] },
    canUpdate: true,
    navigation: { openItem: false, openChat: false, openFreshChat: false },
    testable: true,
    availability: { ok: true },
  },
];

function maiFixture() {
  const operatorCard = {
    id: "contact_op",
    displayName: "Operator",
    kind: "operator",
    isPrimary: true,
    operatorCard: true,
    channels: [
      {
        id: "row_wa",
        contactId: "contact_op",
        channel: "whatsapp",
        account: null,
        address: "15550100001@s.whatsapp.net", // pii-ok
        label: "Mobile",
        targetMetadata: { jid: "15550100001@s.whatsapp.net" }, // pii-ok
        verified: true,
        verifiedBy: "operator",
      },
      {
        id: "row_email_1",
        contactId: "contact_op",
        channel: "email",
        account: "mail-primary",
        address: "primary@example.com",
        label: "Primary",
        targetMetadata: { to: "primary@example.com" },
        verified: true,
        verifiedBy: "operator",
      },
      {
        id: "row_email_2",
        contactId: "contact_op",
        channel: "email",
        account: "mail-primary",
        address: "secondary@example.com",
        label: "Backup",
        verified: true,
        verifiedBy: null,
      },
      {
        id: "row_tg",
        contactId: "contact_op",
        channel: "telegram",
        account: "bot1",
        address: "123456789",
        label: "Personal",
        targetMetadata: { chat_id: "123456789" },
        verified: true,
        verifiedBy: "operator",
      },
    ],
  };

  const modes: Array<{
    id: string;
    contactId: string;
    name: string;
    builtIn: boolean;
    routing: {
      urgent: { channels: string[]; strategy: string; stepWaitMs?: number };
      normal: { channels: string[]; strategy: string; stepWaitMs?: number };
      low: { channels: string[]; strategy: string; stepWaitMs?: number };
    };
    instructions: string;
    createdAt: string;
    updatedAt: string;
  }> = [
    {
      id: "current",
      contactId: "contact_op",
      name: "Current",
      builtIn: true,
      routing: {
        urgent: { channels: ["telegram", "push", "in-app"], strategy: "all-at-once" },
        normal: { channels: ["telegram", "in-app"], strategy: "all-at-once" },
        low: { channels: ["in-app"], strategy: "all-at-once" },
      },
      instructions: "",
      createdAt: "2026-12-01T07:36:00.000Z",
      updatedAt: "2026-12-01T07:36:00.000Z",
    },
    {
      id: "work",
      contactId: "contact_op",
      name: "Work",
      builtIn: true,
      routing: {
        urgent: { channels: ["*"], strategy: "all-at-once" },
        normal: { channels: ["in-app", "push", "telegram"], strategy: "one-after-another", stepWaitMs: 600_000 },
        low: { channels: [], strategy: "all-at-once" },
      },
      instructions: "Keep interruptions brief during deep work.",
      createdAt: "2026-12-01T07:36:00.000Z",
      updatedAt: "2026-12-01T07:36:00.000Z",
    },
    {
      id: "sleep",
      contactId: "contact_op",
      name: "Sleep",
      builtIn: true,
      routing: {
        urgent: { channels: ["push", "telegram"], strategy: "all-at-once" },
        normal: { channels: [], strategy: "all-at-once" },
        low: { channels: [], strategy: "all-at-once" },
      },
      instructions: "Do not disturb unless critical.",
      createdAt: "2026-12-01T07:36:00.000Z",
      updatedAt: "2026-12-01T07:36:00.000Z",
    },
  ];

  const active = {
    contactId: "contact_op",
    modeId: "current",
    modeName: "Current",
    setBy: { kind: "system", id: "migration", label: "Existing routing" },
    setAt: "2026-12-01T07:36:00.000Z",
  };

  return { operatorCard, modes, active };
}

function emitEvent(event: string, payload: unknown) {
  for (const fn of mocks.listeners.get(event) ?? []) {
    fn(payload);
  }
}

beforeEach(() => {
  mocks.request.mockReset();
  mocks.listeners.clear();
  mocks.tab = "modes";
  mocks.setTab.mockReset();
});

afterEach(cleanup);

describe("Admin > Alerts Modes page (N-11)", () => {
  it("renders active mode header, switches mode with duration, ends early, and reacts live to contacts.modes.changed", async () => {
    const state = maiFixture();
    let active: Record<string, unknown> = state.active;

    mocks.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "notifications.channels.list") return { ok: true, payload: { channels: BASE_DECLARATIONS } };
      if (method === "contacts.operator.get") return { ok: true, payload: { contact: state.operatorCard } };
      if (method === "contacts.modes.list") return { ok: true, payload: { contactId: "contact_op", modes: state.modes, active } };
      if (method === "contacts.modes.switch") {
        active = {
          contactId: "contact_op",
          modeId: params?.modeId ?? "sleep",
          modeName: params?.modeId === "sleep" ? "Sleep" : "Work",
          setBy: { kind: "operator", label: "You" },
          setAt: "2026-12-02T01:00:00.000Z",
          ...(params?.endsAt ? { endsAt: params.endsAt } : {}),
        };
        return { ok: true, payload: { active, previous: state.active, warnings: [] } };
      }
      if (method === "contacts.modes.end") {
        active = state.active;
        return { ok: true, payload: { active, ended: true } };
      }
      if (method === "operator.listRequests") return { ok: true, payload: { requests: [] } };
      return { ok: true, payload: {} };
    });

    render(
      <MemoryRouter initialEntries={["/admin/alerts"]}>
        <Alerts />
      </MemoryRouter>,
    );

    const header = await screen.findByTestId("active-mode-banner");
    expect(header).toHaveTextContent("Current");
    expect(header).toHaveTextContent("Existing routing");
    expect(within(header).queryByRole("button", { name: /End early/i })).toBeNull();

    // Switch to Sleep for 1 hour
    fireEvent.change(within(header).getByLabelText(/Switch mode/i), { target: { value: "sleep" } });
    fireEvent.change(within(header).getByLabelText(/Duration/i), { target: { value: "60" } });
    fireEvent.click(within(header).getByRole("button", { name: /^Switch$/i }));

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        "contacts.modes.switch",
        expect.objectContaining({ modeId: "sleep", endsAt: expect.any(String) }),
      ),
    );
    await waitFor(() => expect(within(header).getByRole("button", { name: /End early/i })).toBeInTheDocument());
    expect(header).toHaveTextContent("Sleep");
    expect(header).toHaveTextContent("You");

    // End early restores previous mode
    fireEvent.click(within(header).getByRole("button", { name: /End early/i }));
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("contacts.modes.end", expect.any(Object)));
    await waitFor(() => expect(header).toHaveTextContent("Current"));

    // Live contacts.modes.changed refreshes active mode
    active = {
      contactId: "contact_op",
      modeId: "work",
      modeName: "Work",
      setBy: { kind: "agent", id: "mai", label: "Mai" },
      setAt: "2026-12-02T02:00:00.000Z",
    };
    act(() => {
      emitEvent("contacts.modes.changed", { contactId: "contact_op", activeModeId: "work", modeName: "Work", setAt: "2026-12-02T02:00:00.000Z" });
    });
    await waitFor(() => expect(header).toHaveTextContent("Work"));
    expect(header).toHaveTextContent("Mai");
  });

  it("unlocks In-app bell, shows Email & Phone with unavailable badge, strategy picker, agent instructions caption, and saves updates", async () => {
    const state = maiFixture();
    mocks.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "notifications.channels.list") return { ok: true, payload: { channels: BASE_DECLARATIONS } };
      if (method === "contacts.operator.get") return { ok: true, payload: { contact: state.operatorCard } };
      if (method === "contacts.modes.list") return { ok: true, payload: { contactId: "contact_op", modes: state.modes, active: state.active } };
      if (method === "contacts.modes.update") {
        const idx = state.modes.findIndex((m) => m.id === params?.modeId);
        if (idx >= 0) {
          state.modes[idx] = {
            ...state.modes[idx],
            routing: (params?.routing as typeof state.modes[number]["routing"]) ?? state.modes[idx].routing,
            instructions: (params?.instructions as string) ?? state.modes[idx].instructions,
          };
        }
        return { ok: true, payload: { mode: state.modes[idx], warnings: [] } };
      }
      if (method === "operator.listRequests") return { ok: true, payload: { requests: [] } };
      return { ok: true, payload: {} };
    });

    render(
      <MemoryRouter initialEntries={["/admin/alerts"]}>
        <Alerts />
      </MemoryRouter>,
    );

    const urgentRow = await screen.findByTestId("mode-level-urgent");
    // In-app bell is UNLOCKED and toggleable!
    const inAppChip = within(urgentRow).getByRole("button", { name: /In-app bell/i });
    expect(inAppChip).not.toBeDisabled();
    fireEvent.click(inAppChip);

    // Phone shows unavailable badge (`No phone registered`) without blocking saves
    expect(urgentRow).toHaveTextContent(/No phone registered/i);

    // Email is present from declarations (not missing like old CHANNEL_CATALOGUE!)
    const emailChip = within(urgentRow).getByRole("button", { name: /Email/i });
    fireEvent.click(emailChip);

    // Strategy picker
    const normalRow = screen.getByTestId("mode-level-normal");
    fireEvent.change(within(normalRow).getByLabelText(/Strategy/i), { target: { value: "one-after-another" } });
    expect(normalRow).toHaveTextContent(/min/i);

    // Instructions textarea with required caption
    expect(screen.getByText(/Guides agent behaviour; routing always follows the table above/i)).toBeVisible();
    const instructions = screen.getByLabelText(/Instructions for agents/i);
    fireEvent.change(instructions, { target: { value: "Hold non-urgent updates." } });

    fireEvent.click(screen.getByRole("button", { name: /Save changes/i }));

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        "contacts.modes.update",
        expect.objectContaining({
          modeId: "current",
          instructions: "Hold non-urgent updates.",
          routing: expect.objectContaining({
            urgent: expect.objectContaining({
              channels: expect.arrayContaining(["telegram", "push", "email"]),
            }),
            normal: expect.objectContaining({
              strategy: "one-after-another",
            }),
          }),
        }),
      ),
    );
    // In-app bell was toggled OFF on urgent
    const updateCall = mocks.request.mock.calls.find(([m]) => m === "contacts.modes.update")![1] as {
      routing: { urgent: { channels: string[] } };
    };
    expect(updateCall.routing.urgent.channels).not.toContain("in-app");
  });

  it("D11 proof: registering a synthetic channel makes it appear in Alerts mode editor and Channels Test controls with zero UI code changes", async () => {
    const state = maiFixture();
    const syntheticChannel = {
      id: "carrier-pigeon",
      label: "Carrier Pigeon",
      description: "High-latency avian delivery",
      addressing: {
        kind: "configured",
        fields: [{ key: "coop_id", label: "Coop ID", placeholder: "coop-42" }],
        multiple: true,
      },
      payload: { content: "full", markdown: false },
      answering: { modes: ["text-reply"] },
      canUpdate: false,
      navigation: { openItem: false, openChat: false, openFreshChat: false },
      testable: true,
      availability: { ok: true },
    };
    const cardWithPigeon = {
      ...state.operatorCard,
      channels: [
        ...state.operatorCard.channels,
        {
          id: "row_pigeon",
          contactId: "contact_op",
          channel: "carrier-pigeon",
          account: null,
          address: "coop-42",
          label: "Rooftop",
          verified: true,
          verifiedBy: "operator",
        },
      ],
    };

    mocks.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "notifications.channels.list") {
        return { ok: true, payload: { channels: [...BASE_DECLARATIONS, syntheticChannel] } };
      }
      if (method === "contacts.operator.get") return { ok: true, payload: { contact: cardWithPigeon } };
      if (method === "contacts.modes.list") return { ok: true, payload: { contactId: "contact_op", modes: state.modes, active: state.active } };
      if (method === "contacts.channels.test") {
        return { ok: true, payload: { ok: true, channel: "carrier-pigeon", rowId: params?.rowId } };
      }
      if (method === "operator.listRequests") return { ok: true, payload: { requests: [] } };
      return { ok: true, payload: {} };
    });

    const { rerender } = render(
      <MemoryRouter initialEntries={["/admin/alerts"]}>
        <Alerts />
      </MemoryRouter>,
    );

    // 1. Appears in Modes routing editor
    const urgentRow = await screen.findByTestId("mode-level-urgent");
    expect(within(urgentRow).getByRole("button", { name: /Carrier Pigeon/i })).toBeInTheDocument();

    // 2. Appears in Channels tab with Test button calling contacts.channels.test
    mocks.tab = "channels";
    rerender(
      <MemoryRouter initialEntries={["/admin/alerts/channels"]}>
        <Alerts />
      </MemoryRouter>,
    );

    const pigeonCard = await screen.findByTestId("channel-card-carrier-pigeon");
    expect(pigeonCard).toHaveTextContent("Carrier Pigeon");
    expect(pigeonCard).toHaveTextContent("coop-42");

    const testBtn = within(pigeonCard).getByRole("button", { name: /Test/i });
    fireEvent.click(testBtn);
    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith("contacts.channels.test", {
        contactId: "contact_op",
        rowId: "row_pigeon",
      }),
    );
    await waitFor(() => expect(pigeonCard).toHaveTextContent(/Test sent/i));
  });

  it("shows unverified row banner, urgent_goes_nowhere non-blocking warning (A8), and preserves edits on save error", async () => {
    const state = maiFixture();
    mocks.request.mockImplementation(async (method: string) => {
      if (method === "notifications.channels.list") return { ok: true, payload: { channels: BASE_DECLARATIONS } };
      if (method === "contacts.operator.get") return { ok: true, payload: { contact: state.operatorCard } };
      if (method === "contacts.modes.list") return { ok: true, payload: { contactId: "contact_op", modes: state.modes, active: state.active } };
      if (method === "contacts.modes.update") {
        return { ok: false, payload: { error: "save_boom", message: "Storage busy" } };
      }
      if (method === "operator.listRequests") return { ok: true, payload: { requests: [] } };
      return { ok: true, payload: {} };
    });

    render(
      <MemoryRouter initialEntries={["/admin/alerts"]}>
        <Alerts />
      </MemoryRouter>,
    );

    // Unverified secondary email banner from mai fixture
    expect(await screen.findByText(/Not verified: alerts to you don.t go here until you verify it\./i)).toBeVisible();
    expect(screen.getByText("secondary@example.com")).toBeVisible();

    // Remove telegram and in-app from Urgent so only unavailable push remains -> triggers urgent_goes_nowhere warning
    const urgentRow = screen.getByTestId("mode-level-urgent");
    fireEvent.click(within(urgentRow).getByRole("button", { name: /Telegram/i }));
    fireEvent.click(within(urgentRow).getByRole("button", { name: /In-app bell/i }));

    expect(await screen.findByTestId("urgent-goes-nowhere-warning")).toBeVisible();

    // Type instructions, attempt save -> RPC fails, error shows inline, draft is NOT lost
    const instructions = screen.getByLabelText(/Instructions for agents/i);
    fireEvent.change(instructions, { target: { value: "Keep this unsaved text" } });
    fireEvent.click(screen.getByRole("button", { name: /Save changes/i }));

    expect(await screen.findByText(/Storage busy/i)).toBeVisible();
    expect(instructions).toHaveValue("Keep this unsaved text");
  });

  it("handles empty fresh install and preserves legacy target field keys when adding a channel target", async () => {
    mocks.tab = "channels";
    const emptyCard = {
      id: "contact_op",
      displayName: "Operator",
      kind: "operator",
      isPrimary: true,
      operatorCard: true,
      channels: [],
    };
    const emptyModes = [
      {
        id: "current",
        contactId: "contact_op",
        name: "Current",
        builtIn: true,
        routing: {
          urgent: { channels: ["in-app"], strategy: "all-at-once" },
          normal: { channels: ["in-app"], strategy: "all-at-once" },
          low: { channels: ["in-app"], strategy: "all-at-once" },
        },
        instructions: "",
        createdAt: "2026-12-01T07:36:00.000Z",
        updatedAt: "2026-12-01T07:36:00.000Z",
      },
    ];

    mocks.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "notifications.channels.list") return { ok: true, payload: { channels: BASE_DECLARATIONS } };
      if (method === "contacts.operator.get") return { ok: true, payload: { contact: emptyCard } };
      if (method === "contacts.modes.list") {
        return {
          ok: true,
          payload: {
            contactId: "contact_op",
            modes: emptyModes,
            active: {
              contactId: "contact_op",
              modeId: "current",
              modeName: "Current",
              setBy: { kind: "system", label: "Existing routing" },
              setAt: "2026-12-01T07:36:00.000Z",
            },
          },
        };
      }
      if (method === "contacts.channels.add") {
        return {
          ok: true,
          payload: {
            channel: {
              id: "row_new_email",
              contactId: "contact_op",
              channel: params?.channel,
              address: params?.address,
              account: params?.account ?? null,
              label: params?.label ?? null,
              targetMetadata: params?.targetMetadata ?? null,
              verified: true,
              verifiedBy: "operator",
            },
          },
        };
      }
      if (method === "operator.listRequests") return { ok: true, payload: { requests: [] } };
      return { ok: true, payload: {} };
    });

    render(
      <MemoryRouter initialEntries={["/admin/alerts/channels"]}>
        <Alerts />
      </MemoryRouter>,
    );

    // Self-registered In-app bell and Phone shown with live availability badges
    const inAppCard = await screen.findByTestId("channel-card-in-app");
    expect(inAppCard).toHaveTextContent(/Browser connected/i);
    const pushCard = screen.getByTestId("channel-card-push");
    expect(pushCard).toHaveTextContent(/No phone registered/i);

    // Unconfigured Email channel is visible with Add button and preserves legacy `to` key in targetMetadata
    const emailCard = screen.getByTestId("channel-card-email");
    fireEvent.click(within(emailCard).getByRole("button", { name: /Add/i }));
    fireEvent.change(within(emailCard).getByLabelText(/Email address/i), { target: { value: "fresh@example.com" } });
    fireEvent.click(within(emailCard).getByRole("button", { name: /Save/i }));

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        "contacts.channels.add",
        expect.objectContaining({
          contactId: "contact_op",
          channel: "email",
          address: "fresh@example.com",
          targetMetadata: expect.objectContaining({ to: "fresh@example.com" }),
        }),
      ),
    );
  });
});
