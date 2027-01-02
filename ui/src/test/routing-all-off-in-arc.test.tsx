/** @vitest-environment jsdom */

import { cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoutingSection } from "@/components/settings/RoutingSection";
import { GatewayContext } from "@/gateway/store";
import { allAccountsOffInArc } from "@/lib/modelAvailability";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";

const mocks = vi.hoisted(() => ({
  models: [] as ModelChoice[],
  providers: [] as ProviderMeta[],
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Main" }],
  useConnectedModels: () => ({ models: mocks.models, providers: mocks.providers }),
  refreshConnectedModels: vi.fn(),
}));
vi.mock("@/gateway/accountPools", () => ({
  DEFAULT_POOL_ID: "default",
  DEFAULT_POOL_NAME: "Default Pool",
  useAccountPools: () => ({ pools: [] }),
}));
vi.mock("@/gateway/modelPurposesApi", () => ({
  useModelPurposes: () => ({
    purposes: { purposes: { judgement: { providers: [] } }, auto: { routable: false } },
  }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinitions: vi.fn(),
  useSiteAssist: () => ({ isOpen: false }),
}));
vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistPromptButton: ({ children }: { children?: React.ReactNode }) => <button type="button">{children}</button>,
}));

const OFF_ACCOUNT: ProviderMeta = {
  id: "anthropic:api-1",
  provider: "anthropic",
  source: "profile",
  uses: { arc: { allowed: false, default: "off" } },
};

const ON_ACCOUNT: ProviderMeta = {
  id: "openai:api-1",
  provider: "openai",
  source: "profile",
};

const OFF_MODEL: ModelChoice = {
  id: "claude-haiku-5-5",
  name: "Claude Haiku 5.5",
  provider: "anthropic",
  connected: true,
  verdict: {
    pickable: false,
    enabled: false,
    automatic: false,
    canBill: true,
    billingPhrase: "pay_per_use",
    reason: "not_used_in_arc",
    explanation: "Not used in Arc",
  },
};

function makeGateway() {
  return {
    status: "connected" as const,
    error: null,
    request: vi.fn(async (method: string) => {
      if (method === "routing.get") {
        return {
          ok: true,
          payload: {
            table: { defaultOrder: [], rules: [] },
            unavailable: [],
            diagnostics: [],
            defaultRules: [],
            notRoutableModels: [],
            allowedModels: [],
            agentsMayAskOutsideRouting: false,
          },
        };
      }
      if (method === "routing.providers") {
        return { ok: true, payload: { providers: [], roles: [] } };
      }
      if (method === "routing.test") {
        return { ok: true, payload: { route: { fallbacks: [], source: "none" } } };
      }
      return { ok: true, payload: {} };
    }),
    on: vi.fn(() => () => {}),
    onStatus: vi.fn(() => () => {}),
  };
}

beforeEach(() => {
  mocks.models = [];
  mocks.providers = [];
});

afterEach(() => {
  cleanup();
});

describe("RoutingSection default order notice when every account is off in Arc", () => {
  it("detects when every connected account is off in Arc via allAccountsOffInArc", () => {
    expect(allAccountsOffInArc({ models: [], providers: [] })).toBe(false);
    expect(allAccountsOffInArc({ models: [OFF_MODEL], providers: [] })).toBe(true);
    expect(allAccountsOffInArc({ models: [], providers: [OFF_ACCOUNT] })).toBe(true);
    expect(
      allAccountsOffInArc({
        models: [],
        providers: [OFF_ACCOUNT, ON_ACCOUNT],
      }),
    ).toBe(false);
  });

  it("says every account is off in Arc when accounts exist but are switched off in Arc", async () => {
    mocks.models = [OFF_MODEL];
    mocks.providers = [OFF_ACCOUNT];
    const gateway = makeGateway();

    render(
      <MemoryRouter initialEntries={["/admin/routing"]}>
        <GatewayContext.Provider value={gateway as never}>
          <RoutingSection viewMode="chat-and-rules" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    const notice = await waitFor(() => {
      const el = document.querySelector("[data-routing-follow-default-pool]");
      if (!el?.textContent?.includes("every account is off in Arc")) throw new Error("waiting for notice");
      return el as HTMLElement;
    });
    expect(notice.textContent).toContain(
      "none yet, because every account is off in Arc. Switch one on under Accounts & Pools.",
    );
    expect(notice.textContent).not.toContain("no account is connected");
  });

  it("keeps saying no account is connected when nothing is connected", async () => {
    const gateway = makeGateway();

    render(
      <MemoryRouter initialEntries={["/admin/routing"]}>
        <GatewayContext.Provider value={gateway as never}>
          <RoutingSection viewMode="chat-and-rules" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    const notice = await waitFor(() => {
      const el = document.querySelector("[data-routing-follow-default-pool]");
      if (!el?.textContent?.includes("no account is connected")) throw new Error("waiting for notice");
      return el as HTMLElement;
    });
    expect(notice.textContent).toContain(
      "none yet, because no account is connected. Connect one under Accounts & Pools.",
    );
  });
});
