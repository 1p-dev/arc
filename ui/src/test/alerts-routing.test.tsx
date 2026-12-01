import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Alerts from "@/pages/Alerts";

const mocks = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { request },
    operatorRequests: {
      requests: [] as unknown[],
      notices: [] as unknown[],
      respond: vi.fn(async () => true),
      cancel: vi.fn(async () => true),
    },
    tabRoute: { tab: "routing" as const, setTab: vi.fn() },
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

describe("Alerts routing canonical writes (N-08 P2-2)", () => {
  beforeEach(() => {
    mocks.request.mockReset();
  });

  it("reads legacy critical routing and writes canonical urgent while clearing critical on toggle", async () => {
    let config: { channels: Record<string, Array<Record<string, string>>>; routing: Record<string, string[]> } = {
      channels: {
        telegram: [{ chat_id: "100" }],
        slack: [{ user_id: "U100" }],
      },
      routing: {
        critical: ["telegram"],
        normal: ["telegram"],
        fyi: ["telegram"],
      },
    };

    mocks.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "operator.getConfig") {
        return { ok: true, payload: config };
      }
      if (method === "operator.listRequests") {
        return { ok: true, payload: { requests: [] } };
      }
      if (method === "operator.setConfig") {
        const incoming = (params?.routing ?? {}) as Record<string, string[]>;
        const nextRouting: Record<string, string[]> = { ...config.routing, ...incoming };
        if ("urgent" in incoming) {
          delete nextRouting.critical;
        }
        if ("low" in incoming) {
          delete nextRouting.fyi;
        }
        config = { ...config, routing: nextRouting };
        return { ok: true, payload: config };
      }
      return { ok: true, payload: {} };
    });

    render(
      <MemoryRouter initialEntries={["/admin/alerts"]}>
        <Alerts />
      </MemoryRouter>,
    );

    const urgentHeading = await screen.findByText("Urgent");
    const urgentCard = urgentHeading.closest("div.rounded-lg") as HTMLElement;
    expect(urgentCard).not.toBeNull();

    // Telegram starts enabled from legacy `critical`, Slack starts off.
    expect(within(urgentCard).getByRole("button", { name: "Telegram" })).toHaveAttribute("title", "Click to remove");
    const slackButton = within(urgentCard).getByRole("button", { name: "Slack" });
    expect(slackButton).toHaveAttribute("title", "Click to add");

    fireEvent.click(slackButton);

    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith("operator.setConfig", {
        routing: { urgent: ["telegram", "slack"] },
      });
    });

    await waitFor(() => {
      expect(within(urgentCard).getByRole("button", { name: "Slack" })).toHaveAttribute("title", "Click to remove");
    });
    expect(config.routing).toEqual({
      urgent: ["telegram", "slack"],
      normal: ["telegram"],
      fyi: ["telegram"],
    });
    expect(config.routing).not.toHaveProperty("critical");
  });

  it("shows a warning notice when operator.getConfig reports unverified operator card rows", async () => {
    mocks.request.mockImplementation(async (method: string) => {
      if (method === "operator.getConfig") {
        return {
          ok: true,
          payload: {
            channels: { telegram: [{ chat_id: "100" }] },
            routing: { urgent: ["telegram"], normal: ["telegram"], low: ["telegram"] },
            unverifiedChannels: [
              {
                id: "cch_wa_1",
                channel: "whatsapp",
                address: "+15550100001",
                label: "mobile",
                verified: false,
                verifiedBy: null,
                carriesRouting: true,
              },
            ],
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
