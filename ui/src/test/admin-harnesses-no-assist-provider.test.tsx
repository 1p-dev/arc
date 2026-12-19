/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HarnessesOverviewTab } from "@/pages/admin/harnesses/HarnessesOverviewTab";
import type { HarnessPoolView } from "@/gateway/harnessPool";

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({
    httpBaseUrl: "https://mai.example.test",
    request: vi.fn(async () => ({ ok: false })),
    on: vi.fn(() => () => {}),
  }),
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));

afterEach(() => {
  cleanup();
});

describe("HarnessesOverviewTab outside SiteAssistProvider", () => {
  it("renders and opens Set up cleanly without throwing when no SiteAssistProvider is mounted", async () => {
    const views: Record<string, HarnessPoolView> = {
      antigravity: {
        harness: "antigravity",
        scope: "harness:antigravity",
        transportMode: "machine-signed-in",
        rule: null,
        onLimit: "fallover",
        list: [],
        pools: [],
        sessions: [],
        now: Date.now(),
      },
      claude: {
        harness: "claude",
        scope: "harness:claude",
        transportMode: "endpoint-routed",
        poolId: "default",
        poolName: "Default Pool",
        rule: null,
        onLimit: "fallover",
        list: [],
        pools: [],
        sessions: [],
        now: Date.now(),
      },
    };

    const { container } = render(
      <MemoryRouter>
        <HarnessesOverviewTab
          endpointIds={["claude"]}
          views={views}
          loading={false}
          error={null}
          now={Date.now()}
          reload={async () => {}}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText("Arc")).toBeInTheDocument();
    fireEvent.click(container.querySelector('[data-harness-setup-trigger="claude"]') as HTMLElement);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("The page assistant is not available in this window.");
    expect(dialog.querySelector("[data-setup-assist-button]")).toBeDisabled();
  });
});
