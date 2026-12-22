/** @vitest-environment jsdom */

/**
 * Accounts & Pools excludes computers' own sign-ins (`type: "machine"`,
 * `isMachineSignInAccountRow`) from the account list, page title count, pool
 * counts, and Pool Settings modal, while keeping routed `:via:` accounts of
 * the same provider and showing a quiet link to Admin > Harnesses > Machines.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: ["anthropic", "google-antigravity"], rules: [], lists: [] })),
      setTable: vi.fn(async (_table: unknown) => undefined),
    },
    toast: { success: vi.fn(), error: vi.fn() },
    usage: [] as unknown[],
    pools: [] as Array<Record<string, unknown>>,
    signIns: [] as Array<Record<string, unknown>>,
    quotaMachines: [] as Array<Record<string, unknown>>,
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => state.routing }));
vi.mock("@/gateway/providerUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerUsage")>()),
  invalidateProviderUsage: vi.fn(),
  clearAccountCooldown: vi.fn(async () => undefined),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: state.usage }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/setup/ProviderSetupScreen", () => ({ ProviderSetupScreen: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ProviderDetailModal", () => ({ ProviderDetailModal: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { ProviderAddTriggerProvider, useAccountCount } from "@/components/settings/provider-add-trigger";

const NOW = Date.now();
const CLAUDE = {
  id: "anthropic:max",
  provider: "anthropic",
  source: "profile",
  type: "oauth",
  routable: true,
  accountKind: "subscription",
  customName: "Work",
  account: { provider: "anthropic", profileSource: "oauth", email: "sam@example.com", planLabel: "Claude Max 20x", fetchedAt: NOW },
};
const VIA_ANTIGRAVITY = {
  id: "google-antigravity:via:cliproxy:a2",
  provider: "google-antigravity",
  source: "profile",
  type: "api_key",
  routable: true,
  accountKind: "subscription",
  customName: "Shared Antigravity",
  via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a2", ref: "ref-a2", label: "CLIProxyAPI" },
};
const MACHINE_ROW = {
  id: "google-antigravity:node-1",
  provider: "google-antigravity",
  source: "profile",
  type: "machine",
  routable: false,
  billing: "in_your_plan",
  accountKind: "subscription",
  machineSignIn: {
    nodeId: "node-1",
    computerName: "studio-laptop",
    email: "sam@example.com",
    emailUnchecked: true,
    status: "signed-in",
    statusAt: NOW - 60_000,
    plan: "Ultra",
    onlyHarness: "antigravity",
  },
};

function answer(rows: unknown[], pools: Array<Record<string, unknown>> = []) {
  state.pools = pools;
  state.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "onboard.status") return { ok: true, payload: { providers: rows, accountOrder: {} } };
    if (method === "pools.list") {
      if (state.pools.length === 0) return { ok: false, error: { code: "UNKNOWN", message: "unknown" } };
      return { ok: true, payload: { pools: state.pools, defaultPoolId: "default", agentPools: {} } };
    }
    if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "providers.usedFor") {
      return {
        ok: true,
        payload: {
          ok: true,
          profileId: params.profileId,
          stepOpen: false,
          rows: [{ kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false }],
        },
      };
    }
    if (method === "models.purposes") return { ok: true, payload: {} };
    if (method === "harnesses.signIns.list") {
      return { ok: true, payload: { now: NOW, harness: "antigravity", signIns: state.signIns } };
    }
    if (method === "harnesses.quota.get") {
      return { ok: true, payload: { harness: "antigravity", now: NOW, hold: { thresholdPercent: 3 }, machines: state.quotaMachines } };
    }
    if (method === "providers.setAccountName") {
      return { ok: true, payload: { ok: true, profileId: params.profileId, name: params.name } };
    }
    return { ok: true, payload: {} };
  });
}

function TitleReadout() {
  const count = useAccountCount();
  return <h1 data-accounts-title>{count !== null ? `Accounts (${count})` : "Accounts"}</h1>;
}

beforeEach(() => {
  window.localStorage.clear();
  state.request.mockReset();
  state.usage = [];
  state.pools = [];
  state.signIns = [];
  state.quotaMachines = [];
});

afterEach(cleanup);

const rowOf = (id: string) => document.querySelector(`[data-routing-row="${id}"]`);

describe("Accounts & Pools excludes computers' own sign-ins", () => {
  it("drops machine sign-in rows from the list, title count, pool tab counts, and Pool Settings modal while keeping routed accounts", async () => {
    answer(
      [CLAUDE, VIA_ANTIGRAVITY, MACHINE_ROW],
      [
        {
          id: "default",
          name: "Default Pool",
          isDefault: true,
          accountOrder: ["anthropic:max", "google-antigravity:via:cliproxy:a2", "google-antigravity:node-1"],
          strategy: { kind: "inherit" },
          accountCount: 3,
          readyCount: 2,
        },
        {
          id: "pool-client",
          name: "Client Work",
          isDefault: false,
          accountOrder: ["anthropic:max"],
          strategy: { kind: "inherit" },
          accountCount: 1,
          readyCount: 1,
        },
      ],
    );

    render(
      <MemoryRouter initialEntries={["/admin/accounts"]}>
        <ProviderAddTriggerProvider>
          <TitleReadout />
          <ProvidersSection />
        </ProviderAddTriggerProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(rowOf("anthropic:max")).not.toBeNull());
    expect(rowOf("google-antigravity:via:cliproxy:a2")).not.toBeNull();
    expect(rowOf("google-antigravity:node-1")).toBeNull();

    // Title count and Default Pool tab count both exclude the machine sign-in row.
    await waitFor(() => expect(document.querySelector("[data-accounts-title]")).toHaveTextContent("Accounts (2)"));
    const defaultTab = document.querySelector('[data-pool-tab="default"]') as HTMLElement;
    expect(defaultTab).toHaveTextContent("Default Pool");
    expect(defaultTab).toHaveTextContent("2");

    // Quiet footer line links to Admin > Harnesses > Machines.
    const note = document.querySelector("[data-machine-sign-ins-link]") as HTMLElement;
    expect(note).toHaveTextContent("Computers' own sign-ins are managed in Admin › Harnesses › Machines.");
    expect(within(note).getByRole("link", { name: "Admin › Harnesses › Machines" })).toHaveAttribute(
      "href",
      "/admin/harnesses?tab=machines",
    );

    // Pool Add account popover does not offer the machine sign-in row.
    fireEvent.click(document.querySelector('[data-pool-tab="pool-client"]') as HTMLElement);
    fireEvent.click(document.querySelector("[data-pool-add-account]") as HTMLElement);
    const addList = await waitFor(() => {
      const el = document.querySelector("[data-pool-add-accounts-list]") as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(addList).toHaveTextContent("Shared Antigravity");
    expect(addList).not.toHaveTextContent("studio-laptop");
    expect(addList).not.toHaveTextContent("google-antigravity:node-1");
  });

  it("shows the empty state and quiet link when only a machine sign-in exists, and hides the link when embedded", async () => {
    answer([MACHINE_ROW]);

    const { rerender } = render(
      <MemoryRouter>
        <ProviderAddTriggerProvider>
          <TitleReadout />
          <ProvidersSection />
        </ProviderAddTriggerProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText("Connect your first provider")).toBeInTheDocument());
    expect(rowOf("google-antigravity:node-1")).toBeNull();
    expect(document.querySelector("[data-accounts-title]")).toHaveTextContent("Accounts");
    expect(document.querySelector("[data-machine-sign-ins-link]")).not.toBeNull();

    rerender(
      <MemoryRouter>
        <ProviderAddTriggerProvider>
          <TitleReadout />
          <ProvidersSection embedded />
        </ProviderAddTriggerProvider>
      </MemoryRouter>,
    );
    expect(document.querySelector("[data-machine-sign-ins-link]")).toBeNull();
  });

  it("lets a fresher live usage plan update a stale Claude router row even when a machine sign-in is present", async () => {
    const tOld = Date.parse("2026-12-10T18:52:00Z");
    const tFresh = Date.parse("2026-12-11T10:30:00Z");
    const claudeRouter = {
      id: "anthropic:via:cliproxy:a8",
      provider: "anthropic",
      source: "profile",
      type: "api_key",
      routable: true,
      accountKind: "subscription",
      via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a8", ref: "ref-a8", label: "CLIProxyAPI" },
      account: {
        provider: "anthropic",
        profileSource: "oauth",
        email: "d3@example.com",
        planLabel: "Claude Max 5x",
        fetchedAt: tOld,
      },
    };
    state.usage = [
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a8",
        viaRef: "ref-a8",
        plan: "Claude Max 20x",
        planObservedAt: tFresh,
        lastSuccessAt: tFresh,
        windows: [{ label: "5h", usedPercent: 0 }],
      },
    ];
    answer([claudeRouter, MACHINE_ROW]);
    render(<ProvidersSection />);

    const claudeRow = await waitFor(() => {
      const found = rowOf("anthropic:via:cliproxy:a8");
      if (!found) throw new Error("no claude router row");
      return found as HTMLElement;
    });
    expect(rowOf("google-antigravity:node-1")).toBeNull();
    expect(claudeRow).toHaveTextContent("Claude Max 20x");
    expect(claudeRow).not.toHaveTextContent("Claude Max 5x");
  });

  it("renders the Harness sign-ins section on Accounts with inline rename while keeping sign-ins out of pools", async () => {
    state.signIns = [
      {
        id: "work-linux:default",
        storeId: "default",
        harness: "antigravity",
        machine: "work-linux",
        nodeId: "node-1",
        storeKind: "default-posix",
        isolated: true,
        label: "Isolated store",
        profileId: "google-antigravity:node-1",
        signedIn: true,
        email: "d1@example.com",
        plan: "Google AI Ultra",
        probeStatus: "ok",
        agentIds: ["agy-1"],
        limitHitsToday: 0,
      },
      {
        id: "work-linux:home:agy-d2",
        storeId: "home:agy-d2",
        harness: "antigravity",
        machine: "work-linux",
        nodeId: "node-1",
        home: "agy-d2",
        storeKind: "default-posix",
        isolated: true,
        label: "Home ~/agy-d2",
        profileId: "google-antigravity:node-1~agy-d2",
        signedIn: true,
        email: "d2@example.com",
        plan: "Google AI Ultra",
        probeStatus: "ok",
        agentIds: ["agy-2"],
        limitHitsToday: 0,
      },
      {
        id: "work-win:file",
        storeId: "file",
        harness: "antigravity",
        machine: "work-win",
        nodeId: "node-2",
        storeKind: "isolated-file",
        isolated: true,
        label: "Isolated store",
        profileId: "google-antigravity:node-2",
        signedIn: true,
        email: "win@example.com",
        plan: "Google AI Ultra",
        probeStatus: "ok",
        agentIds: ["agy-win"],
        limitHitsToday: 0,
      },
    ];
    state.quotaMachines = [
      {
        nodeId: "node-1",
        storeId: "default",
        displayName: "work-linux",
        online: true,
        quota: {
          status: "ok",
          groups: [
            {
              id: "gemini",
              name: "Gemini Models",
              buckets: [{ id: "gemini-weekly", name: "Weekly", window: "weekly", remainingPercent: 5, usedPercent: 95, remainingFraction: 0.05 }],
              minRemainingPercent: 5,
              holdingStarts: false,
            },
          ],
        },
      },
    ];

    answer(
      [CLAUDE, MACHINE_ROW],
      [
        {
          id: "default",
          name: "Default Pool",
          isDefault: true,
          accountOrder: ["anthropic:max"],
          strategy: { kind: "inherit" },
          accountCount: 1,
          readyCount: 1,
        },
        {
          id: "pool-client",
          name: "Client Work",
          isDefault: false,
          accountOrder: ["anthropic:max"],
          strategy: { kind: "inherit" },
          accountCount: 1,
          readyCount: 1,
        },
      ],
    );

    render(
      <MemoryRouter initialEntries={["/admin/accounts"]}>
        <ProviderAddTriggerProvider>
          <TitleReadout />
          <ProvidersSection />
        </ProviderAddTriggerProvider>
      </MemoryRouter>,
    );

    const section = await waitFor(() => {
      const el = document.querySelector("[data-harness-sign-ins-section]") as HTMLElement | null;
      if (!el) throw new Error("no harness sign-ins section");
      return el;
    });

    expect(section).toHaveTextContent("Harness sign-ins");
    expect(section).toHaveTextContent("3 sign-ins on 2 computers");
    expect(section).toHaveTextContent("work-linux · default home");
    expect(section).toHaveTextContent("d1@example.com");
    expect(section).toHaveTextContent("work-linux · ~/agy-d2");
    expect(section).toHaveTextContent("work-win · Windows");
    expect(section).toHaveTextContent("Google AI Ultra");
    expect(section).toHaveTextContent("Gemini · week");
    expect(section).toHaveTextContent("5% left");
    expect(section).not.toHaveTextContent("95%");
    expect(section.querySelector('[data-harness-sign-in-meter][data-quota-tone="automatic"]')).not.toBeNull();
    expect(section).toHaveTextContent("All sign-ins on your computers are managed in");
    expect(within(section).getByRole("link", { name: "Harnesses › Machines" })).toHaveAttribute(
      "href",
      "/admin/harnesses?tab=machines",
    );

    // Still absent from pool rows, title count, and Pool Settings modal.
    const claudeAccountRow = rowOf("anthropic:max") as HTMLElement;
    expect(claudeAccountRow).not.toBeNull();
    expect(rowOf("google-antigravity:node-1")).toBeNull();
    await waitFor(() => expect(document.querySelector("[data-accounts-title]")).toHaveTextContent("Accounts (1)"));

    // Harness sign-ins section sits below the pool's accounts and API keys card, and stays the same across pool tabs.
    const poolBoundKeys = document.querySelector('[data-pool-bound-keys="default"]') as HTMLElement | null;
    expect(poolBoundKeys).not.toBeNull();
    expect(claudeAccountRow.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(poolBoundKeys!.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(document.querySelector('[data-pool-tab="pool-client"]') as HTMLElement);
    await waitFor(() => {
      const clientBoundKeys = document.querySelector('[data-pool-bound-keys="pool-client"]') as HTMLElement | null;
      const stillThere = document.querySelector("[data-harness-sign-ins-section]") as HTMLElement | null;
      expect(clientBoundKeys).not.toBeNull();
      expect(stillThere).not.toBeNull();
      expect(clientBoundKeys!.compareDocumentPosition(stillThere!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(stillThere).toHaveTextContent("3 sign-ins on 2 computers");
    });

    // Rename ~/agy-d2 inline via AccountRowName -> providers.setAccountName.
    const homeRow = document.querySelector('[data-harness-sign-in-row="google-antigravity:node-1~agy-d2"]') as HTMLElement;
    fireEvent.click(within(homeRow).getByRole("button", { name: "Rename ~/agy-d2" }));
    const input = within(homeRow).getByRole("textbox");
    fireEvent.change(input, { target: { value: "Antigravity d2" } });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("providers.setAccountName", {
        profileId: "google-antigravity:node-1~agy-d2",
        name: "Antigravity d2",
      }),
    );
    await waitFor(() => expect(homeRow).toHaveTextContent("Antigravity d2"));
  });
});
