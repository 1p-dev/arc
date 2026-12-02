/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Alerts from "@/pages/Alerts";

const mocks = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { request, on: () => () => {} },
    operatorRequests: {
      requests: [] as unknown[],
      notices: [] as unknown[],
      respond: vi.fn(async () => true),
      cancel: vi.fn(async () => true),
    },
    tabRoute: { tab: "modes" as const, setTab: vi.fn() },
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
    <button onClick={onClick}>{children}</button>
  ),
}));

vi.mock("@/lib/tab-routes", () => ({
  useTabRoute: () => mocks.tabRoute,
}));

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
    id: "slack",
    label: "Slack",
    addressing: { kind: "configured", fields: [{ key: "user_id", label: "Slack user ID" }], multiple: true },
    payload: { content: "full", markdown: true },
    answering: { modes: ["buttons", "native-reply"] },
    canUpdate: true,
    navigation: { openItem: false, openChat: false, openFreshChat: false },
    testable: true,
    availability: { ok: true },
  },
  {
    id: "whatsapp",
    label: "WhatsApp",
    addressing: { kind: "configured", fields: [{ key: "jid", label: "JID" }], multiple: true },
    payload: { content: "full", markdown: false },
    answering: { modes: ["native-reply"] },
    canUpdate: false,
    navigation: { openItem: false, openChat: false, openFreshChat: false },
    testable: true,
    availability: { ok: true },
  },
];

describe("Alerts routing canonical writes (N-08 / N-11)", () => {
  beforeEach(() => {
    mocks.request.mockReset();
  });

  it("writes canonical urgent/normal/low mode routing via contacts.modes.update", async () => {
    let mode = {
      id: "current",
      contactId: "contact_op",
      name: "Current",
      builtIn: true,
      routing: {
        urgent: { channels: ["telegram"], strategy: "all-at-once" },
        normal: { channels: ["telegram"], strategy: "all-at-once" },
        low: { channels: ["telegram"], strategy: "all-at-once" },
      },
      instructions: "",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };

    mocks.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "notifications.channels.list") return { ok: true, payload: { channels: DECLARATIONS } };
      if (method === "contacts.operator.get") {
        return {
          ok: true,
          payload: {
            contact: {
              id: "contact_op",
              channels: [
                { id: "r_tg", channel: "telegram", address: "100", verified: true, verifiedBy: "operator" },
                { id: "r_sl", channel: "slack", address: "U100", verified: true, verifiedBy: "operator" },
              ],
            },
          },
        };
      }
      if (method === "contacts.modes.list") {
        return {
          ok: true,
          payload: {
            contactId: "contact_op",
            modes: [mode],
            active: {
              contactId: "contact_op",
              modeId: "current",
              modeName: "Current",
              setBy: { kind: "operator", label: "You" },
              setAt: "2026-12-01T00:00:00.000Z",
            },
          },
        };
      }
      if (method === "contacts.modes.update") {
        mode = {
          ...mode,
          routing: params?.routing as typeof mode.routing,
          updatedAt: "2026-12-01T00:05:00.000Z",
        };
        return { ok: true, payload: { mode, warnings: [] } };
      }
      if (method === "operator.listRequests") {
        return { ok: true, payload: { requests: [] } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <MemoryRouter initialEntries={["/admin/alerts"]}>
        <Alerts />
      </MemoryRouter>,
    );

    const urgentRow = await screen.findByTestId("mode-level-urgent");
    const slackButton = within(urgentRow).getByRole("button", { name: /Slack/i });
    fireEvent.click(slackButton);
    fireEvent.click(screen.getByRole("button", { name: /Save changes/i }));

    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith(
        "contacts.modes.update",
        expect.objectContaining({
          modeId: "current",
          routing: expect.objectContaining({
            urgent: expect.objectContaining({ channels: ["telegram", "slack"], strategy: "all-at-once" }),
            normal: expect.objectContaining({ channels: ["telegram"], strategy: "all-at-once" }),
            low: expect.objectContaining({ channels: ["telegram"], strategy: "all-at-once" }),
          }),
        }),
      );
    });
  });

  it("shows a warning notice when operator card has unverified rows", async () => {
    mocks.request.mockImplementation(async (method: string) => {
      if (method === "notifications.channels.list") return { ok: true, payload: { channels: DECLARATIONS } };
      if (method === "contacts.operator.get") {
        return {
          ok: true,
          payload: {
            contact: {
              id: "contact_op",
              channels: [
                { id: "r_tg", channel: "telegram", address: "100", verified: true, verifiedBy: "operator" },
                {
                  id: "cch_wa_1",
                  channel: "whatsapp",
                  address: "+15550100001",
                  label: "mobile",
                  verified: false,
                  verifiedBy: null,
                },
              ],
            },
          },
        };
      }
      if (method === "contacts.modes.list") {
        return {
          ok: true,
          payload: {
            contactId: "contact_op",
            modes: [
              {
                id: "current",
                contactId: "contact_op",
                name: "Current",
                builtIn: true,
                routing: {
                  urgent: { channels: ["telegram"], strategy: "all-at-once" },
                  normal: { channels: ["telegram"], strategy: "all-at-once" },
                  low: { channels: ["telegram"], strategy: "all-at-once" },
                },
                instructions: "",
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
            ],
            active: {
              contactId: "contact_op",
              modeId: "current",
              modeName: "Current",
              setBy: { kind: "operator", label: "You" },
              setAt: "2026-12-01T00:00:00.000Z",
            },
          },
        };
      }
      if (method === "operator.listRequests") {
        return { ok: true, payload: { requests: [] } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <MemoryRouter initialEntries={["/admin/alerts"]}>
        <Alerts />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Not verified: alerts to you don.t go here until you verify it\./i)).toBeVisible();
    expect(screen.getByText("+15550100001")).toBeVisible();
  });
});
