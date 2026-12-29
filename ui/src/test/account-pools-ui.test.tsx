/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accountRowSubline,
  accountRowTag,
  buildAccountFilterChips,
  endpointLocationLabel,
  filterPoolAccounts,
  nextDefaultPoolName,
  orderAccountsForPool,
  reorderFlatIds,
} from "@/lib/accountPoolDisplay";
import { ROUTING_KINDS } from "@/lib/provider-kinds";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [] as string[], rules: [], lists: [] })),
      setTable: vi.fn(async () => undefined),
    },
    toast: { success: vi.fn(), error: vi.fn() },
    usageProviders: [] as Array<{
      provider: string;
      profileId?: string;
      viaRef?: string;
      plan?: string;
      stale?: boolean;
      error?: string;
      windows: unknown[];
    }>,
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
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: state.usageProviders }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/add-account/AddAccountDialog", () => ({ AddAccountDialog: () => null }));

import { ProvidersSection } from "@/components/settings/ProvidersSection";
import {
  ProviderAddButton,
  ProviderAddTriggerProvider,
  useRegisterAccountCount,
  useRegisterNewPoolTrigger,
  useRegisterProviderAddTrigger,
} from "@/components/settings/provider-add-trigger";

const DIRECT_CLAUDE = {
  id: "anthropic:work",
  provider: "anthropic",
  source: "profile",
  type: "oauth",
  accountKind: "subscription",
  customName: "Claude Work",
  account: { provider: "anthropic", profileSource: "oauth", planLabel: "Claude Max", fetchedAt: 1 },
};

const VIA_CLAUDE = {
  id: "via:cliproxy:a1",
  provider: "anthropic",
  source: "profile",
  type: "api_key",
  accountKind: "subscription",
  customName: "Shared Claude",
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix: "a1",
    ref: "ref-1",
    label: "CLIProxyAPI",
  },
};

const DIRECT_CHATGPT = {
  id: "openai-codex:main",
  provider: "openai-codex",
  source: "profile",
  type: "oauth",
  accountKind: "subscription",
  customName: "ChatGPT Main",
};

const VIA_ANTIGRAVITY = {
  id: "via:cliproxy:a2",
  provider: "google-antigravity",
  source: "profile",
  type: "api_key",
  accountKind: "subscription",
  customName: "Antigravity Team",
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix: "a2",
    ref: "ref-2",
    label: "CLIProxyAPI",
  },
};

const DIRECT_OPENAI_KEY = {
  id: "openai:key1",
  provider: "openai",
  source: "profile",
  type: "api_key",
  accountKind: "api",
  customName: "OpenAI Billing",
};

const DIRECT_XAI = {
  id: "xai:key1",
  provider: "xai",
  source: "profile",
  type: "api_key",
  accountKind: "api",
  customName: "xAI API",
};

const ROUTER_LOCAL = {
  id: "cliproxy:default",
  provider: "cliproxy",
  source: "profile",
  type: "api_key",
  routerType: "cliproxy",
  customName: "CLIProxyAPI",
  baseUrl: "http://127.0.0.1:8317/v1",
};

beforeEach(() => {
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.usageProviders = [];
});

afterEach(() => cleanup());

describe("pure account pool display & ordering helpers", () => {
  it("formats concise Direct and via CLIProxyAPI tags with plan tiers and zero raw internal IDs", () => {
    expect(accountRowTag(DIRECT_CLAUDE)).toBe("Claude · Direct · Claude Max");
    expect(accountRowTag(VIA_CLAUDE)).toBe("Claude · via CLIProxyAPI");
    expect(accountRowTag(VIA_CLAUDE, { usagePlan: "Claude Max 20x" })).toBe(
      "Claude · via CLIProxyAPI · Claude Max 20x",
    );
    expect(
      accountRowTag(
        {
          id: "openai-codex:via:cliproxy:a6",
          provider: "openai-codex",
          account: { planLabel: "plus" },
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a6",
            ref: "ref-6",
            label: "CLIProxyAPI",
          },
        },
      ),
    ).toBe("ChatGPT · via CLIProxyAPI · ChatGPT Plus");
    expect(accountRowTag(VIA_ANTIGRAVITY)).toBe("Antigravity · via CLIProxyAPI");
    expect(accountRowTag(VIA_ANTIGRAVITY, { usagePlan: "Google AI Pro" })).toBe(
      "Antigravity · via CLIProxyAPI · Google AI Pro",
    );
    expect(accountRowTag(VIA_CLAUDE)).not.toContain("via:cliproxy:a1");
  });

  it("formats keyless endpoint tags as Local on this machine, host name alone elsewhere, and no word when unknown", () => {
    expect(
      accountRowTag({
        id: "local-llm:config",
        provider: "local-llm",
        keyless: true,
        endpointLocation: "this machine",
      }),
    ).toBe("local-llm · Local");
    expect(
      accountRowTag({
        id: "team-llm:config",
        provider: "team-llm",
        keyless: true,
        endpointLocation: "llm.example.com",
      }),
    ).toBe("team-llm · llm.example.com");
    expect(
      accountRowTag({
        id: "unknown-llm:config",
        provider: "unknown-llm",
        keyless: true,
      }),
    ).toBe("unknown-llm");
    expect(
      accountRowTag({
        id: "google-vertex:config",
        provider: "google-vertex",
        keyless: true,
      }),
    ).toBe("Google Vertex");
    // Defensive guard against malformed values (full URLs, paths, credentials, named ports).
    expect(endpointLocationLabel("this machine")).toBe("Local");
    expect(endpointLocationLabel("llm.example.com")).toBe("llm.example.com");
    expect(endpointLocationLabel("[2001:db8::1]")).toBe("[2001:db8::1]");
    expect(endpointLocationLabel("https://llm.example.com/v1")).toBeUndefined();
    expect(endpointLocationLabel("user:pass@llm.example.com")).toBeUndefined();
    expect(endpointLocationLabel("llm.example.com:secret")).toBeUndefined();
    expect(endpointLocationLabel("llm.example.com/v1")).toBeUndefined();
  });

  it("omits a duplicate second line (case and spaces aside) and keeps one that adds more", () => {
    // Same text
    expect(accountRowSubline("relay-box", "relay-box")).toBeUndefined();
    expect(accountRowSubline("Google Vertex", "Google Vertex")).toBeUndefined();
    // Different text (adds location, provider, or transport)
    expect(accountRowSubline("harbor-llm", "harbor-llm · llm.harbor.example")).toBe("harbor-llm · llm.harbor.example");
    expect(accountRowSubline("Office Box", "relay-box")).toBe("relay-box");
    expect(accountRowSubline("Claude", "Claude · Direct")).toBe("Claude · Direct");
    // Only a difference in case (and spaces)
    expect(accountRowSubline("Relay-Box", "relay-box")).toBeUndefined();
    expect(accountRowSubline("google vertex", "Google Vertex")).toBeUndefined();
    expect(accountRowSubline("  Google   Vertex ", "Google Vertex")).toBeUndefined();
    expect(accountRowSubline("LM Box", "lmbox")).toBeUndefined();
  });

  it("orders Default Pool flat and interleaves direct and via accounts freely without group snapping", () => {
    const accounts = [DIRECT_CLAUDE, VIA_CLAUDE, DIRECT_CHATGPT];
    const ordered = orderAccountsForPool(accounts, {
      isDefault: true,
      accountOrder: ["via:cliproxy:a1", "openai-codex:main", "anthropic:work"],
    });
    expect(ordered.map((a) => a.id)).toEqual(["via:cliproxy:a1", "openai-codex:main", "anthropic:work"]);
    expect(reorderFlatIds(ordered.map((a) => a.id), 2, 0)).toEqual(["anthropic:work", "via:cliproxy:a1", "openai-codex:main"]);
  });

  it("builds filter chips and filters without mutating the underlying order", () => {
    const accounts = [DIRECT_CLAUDE, VIA_CLAUDE, DIRECT_CHATGPT, VIA_ANTIGRAVITY, DIRECT_OPENAI_KEY, DIRECT_XAI];
    const chips = buildAccountFilterChips(accounts);
    expect(chips.map((c) => c.label)).toContain("All");
    expect(chips.map((c) => c.label)).toContain("CLIProxyAPI");
    expect(filterPoolAccounts(accounts, "via:cliproxy").map((a) => a.id)).toEqual([
      "via:cliproxy:a1",
      "via:cliproxy:a2",
    ]);
    expect(nextDefaultPoolName([{ name: "Default Pool" }])).toBe("Pool #2");
    expect(nextDefaultPoolName([{ name: "Default Pool" }, { name: "Pool #2" }])).toBe("Pool #3");
  });
});

describe("Admin Accounts & Pools UI", () => {
  it("hides pool tabs and pool words when only Default Pool exists, shows plain Add account in header, hides raw via IDs, and renders compact Routers block", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return { ok: true, payload: { providers: [DIRECT_CLAUDE, VIA_CLAUDE, DIRECT_CHATGPT, ROUTER_LOCAL] } };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            pools: [
              {
                id: "default",
                name: "Default Pool",
                isDefault: true,
                accountOrder: ["anthropic:work", "via:cliproxy:a1", "openai-codex:main"],
                strategy: { kind: "inherit" },
                accountCount: 3,
              },
            ],
          },
        };
      }
      if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
      if (method === "routers.panel.status") {
        return {
          ok: true,
          payload: {
            instanceId: "cliproxy",
            supported: true,
            enabled: true,
            hasBaseUrl: true,
            routerOriginConfigured: true,
            managementKeyLinked: true,
            defaultPinnedSha256: [],
            ready: true,
          },
        };
      }
      return { ok: false, error: { message: "unknown" } };
    });

    const { container } = render(
      <MemoryRouter>
        <ProviderAddTriggerProvider>
          <ProviderAddButton />
          <ProvidersSection />
        </ProviderAddTriggerProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(container.querySelectorAll("[data-routing-row]")).toHaveLength(3);
      // Default Pool only shows plain "Add account" in header and hides "New pool" (zero pool words).
      expect(screen.getByRole("button", { name: "Add account" })).toBeInTheDocument();
    });
    expect(container.querySelector("[data-header-new-pool]")).toBeNull();
    // Zero pool tab clutter, no row remove button, no Advanced when uncustomised.
    expect(container.querySelector("[data-pool-header-strip]")).toBeNull();
    expect(container.querySelector("[data-row-remove-from-pool]")).toBeNull();
    expect(container.querySelector("[data-pool-advanced]")).toBeNull();
    // Never show raw `via:cliproxy:a1` internal IDs in visible UI text.
    expect(container.textContent).not.toContain("via:cliproxy:a1");
    expect(container.textContent).toContain("Claude · via CLIProxyAPI");
    // Compact Routers block at top (before the Default Pool accounts list) with Open Management, Sync, Settings.
    const routersSection = container.querySelector("[data-routers-section]") as HTMLElement;
    const firstAccountRow = container.querySelector("[data-routing-row]") as HTMLElement;
    expect(routersSection).not.toBeNull();
    expect(routersSection.textContent).toContain("Accounts behind a router appear in the list below");
    expect(routersSection.compareDocumentPosition(firstAccountRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const routerCard = container.querySelector('[data-router-connection-card="cliproxy:default"]') as HTMLElement;
    expect(routerCard).not.toBeNull();
    expect(routerCard.textContent).toContain("Local · 1 synced account");
    expect(within(routerCard).getByRole("link", { name: /Open Management/ })).toBeInTheDocument();
    expect(within(routerCard).getByRole("button", { name: /Sync/ })).toBeInTheDocument();
    expect(within(routerCard).getByRole("button", { name: /details/ })).toBeInTheDocument();
  });

  it("omits the Routers section when no router is connected", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return { ok: true, payload: { providers: [DIRECT_CLAUDE, DIRECT_CHATGPT] } };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            pools: [
              {
                id: "default",
                name: "Default Pool",
                isDefault: true,
                accountOrder: ["anthropic:work", "openai-codex:main"],
                strategy: { kind: "inherit" },
                accountCount: 2,
              },
            ],
          },
        };
      }
      if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
      return { ok: false, error: { message: "unknown" } };
    });

    const { container } = render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );

    await waitFor(() => expect(container.querySelectorAll("[data-routing-row]")).toHaveLength(2));
    expect(container.querySelector("[data-routers-section]")).toBeNull();
    expect(container.querySelector("[data-router-connection-card]")).toBeNull();
  });

  it("shows multi-pool selector tabs, pool tab editor (Add account, Remove from this pool, collapsed Advanced with all 13 capability switches), tab-strip New pool only, and filter popover for long lists", async () => {
    const allAccounts = [
      DIRECT_CLAUDE,
      VIA_CLAUDE,
      DIRECT_CHATGPT,
      VIA_ANTIGRAVITY,
      DIRECT_OPENAI_KEY,
      DIRECT_XAI,
      ROUTER_LOCAL,
    ];
    let pools = [
      {
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: allAccounts.filter((a) => a.id !== "cliproxy:default").map((a) => a.id),
        strategy: { kind: "inherit" as const },
        accountCount: 6,
      },
      {
        id: "studio",
        name: "Studio",
        isDefault: false,
        accountOrder: ["anthropic:work", "via:cliproxy:a1"],
        disabledKinds: { "image-generation": true as const },
        strategy: { kind: "auto" as const },
        accountCount: 2,
      },
    ];

    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: allAccounts } };
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "pools.list") return { ok: true, payload: { defaultPoolId: "default", pools } };
      if (method === "pools.update") {
        pools = pools.map((p) => (p.id === params?.id ? { ...p, ...(params as Record<string, unknown>) } : p));
        return { ok: true, payload: { pool: pools.find((p) => p.id === params?.id) } };
      }
      if (method === "pools.delete") {
        pools = pools.filter((p) => p.id !== params?.id);
        return { ok: true, payload: { ok: true } };
      }
      if (method === "routing.profiles.list") {
        return {
          ok: true,
          payload: {
            profiles: [{ id: "coding-fast", label: "Coding Fast", models: ["anthropic/claude-sonnet-5"], onLimit: "fallover", usedBy: { harnessAgents: [], agents: [], rules: [], default: false } }],
          },
        };
      }
      return { ok: false, error: { message: "unknown" } };
    });

    const { container } = render(
      <MemoryRouter>
        <ProviderAddTriggerProvider>
          <ProviderAddButton />
          <ProvidersSection />
        </ProviderAddTriggerProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(container.querySelector("[data-pool-header-strip]")).not.toBeNull();
      // Multi-pool view keeps only the tab-strip "+ New pool" and leaves header actions empty.
      expect(container.querySelector("[data-new-pool-tab]")).not.toBeNull();
    });
    expect(container.querySelector("[data-header-new-pool]")).toBeNull();
    // Pool settings pop-up button is gone.
    expect(container.querySelector("[data-pool-settings-trigger]")).toBeNull();
    // Connected Routers block renders above the pool selector strip and accounts list.
    const routersSection = container.querySelector("[data-routers-section]") as HTMLElement;
    const poolStrip = container.querySelector("[data-pool-header-strip]") as HTMLElement;
    expect(routersSection).not.toBeNull();
    expect(routersSection.compareDocumentPosition(poolStrip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Filter lives behind one icon trigger because Default Pool has 6 accounts.
    expect(container.querySelector("[data-account-filter-trigger]")).not.toBeNull();
    fireEvent.click(container.querySelector("[data-account-filter-trigger]")!);
    fireEvent.click(await screen.findByRole("option", { name: /CLIProxyAPI/ }));
    await waitFor(() => expect(container.querySelectorAll("[data-routing-row]")).toHaveLength(2));
    expect(container.querySelector('[data-account-filter-active-chip="via:cliproxy"]')).not.toBeNull();

    // Switch to Studio pool tab.
    fireEvent.click(container.querySelector('[data-pool-tab="studio"]')!);
    await waitFor(() => expect(container.querySelectorAll("[data-routing-row]")).toHaveLength(2));
    // Visible "Remove from this pool" button on each row.
    expect(container.querySelectorAll("[data-row-remove-from-pool]")).toHaveLength(2);
    // Collapsed Advanced line carries the strategy and capability summary.
    expect(container.querySelector("[data-pool-advanced-summary]")?.textContent).toContain("Auto");
    expect(container.querySelector("[data-pool-advanced-summary]")?.textContent).toContain("1 capability off");

    // Expand Advanced for Studio and verify all 13 routing kind switches, placement, and delete exist.
    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    expect(container.querySelectorAll("[data-pool-kind-switch]")).toHaveLength(ROUTING_KINDS.length);
    expect(container.querySelector("[data-pool-delete-trigger]")).not.toBeNull();
    expect(container.querySelector("[data-pool-placement-select]")?.textContent).toContain("Inherit install setting");
  });

  it("shows Account placement in the Advanced summary when overridden and saves capability/placement edits via pools.update", async () => {
    let pools: Array<{
      id: string;
      name: string;
      isDefault: boolean;
      accountOrder: string[];
      strategy: { kind: "inherit" };
      placement?: "spread" | "fill" | "reserve";
      accountCount: number;
    }> = [
      {
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: ["anthropic:work"],
        strategy: { kind: "inherit" },
        accountCount: 1,
      },
      {
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: ["via:cliproxy:a1", "anthropic:work"],
        strategy: { kind: "inherit" },
        placement: "fill",
        accountCount: 2,
      },
    ];
    const updateCalls: Array<Record<string, unknown>> = [];

    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: [DIRECT_CLAUDE, VIA_CLAUDE] } };
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "pools.list") return { ok: true, payload: { defaultPoolId: "default", pools } };
      if (method === "pools.update") {
        updateCalls.push(params ?? {});
        pools = pools.map((p) => {
          if (p.id !== params?.id) return p;
          const next = { ...p, ...(params as Record<string, unknown>) } as typeof p;
          if (params?.placement === null) delete next.placement;
          return next;
        });
        return { ok: true, payload: { pool: pools.find((p) => p.id === params?.id) } };
      }
      if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
      return { ok: false, error: { message: "unknown" } };
    });

    const { container } = render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );

    await waitFor(() => expect(container.querySelector("[data-pool-header-strip]")).not.toBeNull());
    // Default Pool has no override, so Advanced shows the default summary.
    expect(container.querySelector("[data-pool-advanced-summary]")?.textContent).toBe("Placement, routing, capabilities");

    // Switch to G1: Advanced summary displays the fill override.
    fireEvent.click(container.querySelector('[data-pool-tab="g1"]')!);
    await waitFor(() =>
      expect(container.querySelector("[data-pool-advanced-summary]")?.textContent).toContain("Fill (use order first)"),
    );

    // Expand Advanced for G1, verify placement select reflects Fill, and toggle a capability switch to trigger pools.update.
    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    const placementTrigger = container.querySelector("[data-pool-placement-select]");
    expect(placementTrigger?.textContent).toContain("Fill (use order first)");
    fireEvent.click(container.querySelector('[data-pool-kind-switch="image-generation"]')!);
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({ id: "g1", disabledKinds: { "image-generation": true } });
  });

  it("renders router rows with via CLIProxyAPI + observed plan tier, direct rows with Direct + plan tier, and CLIProxyAPI filter chip", async () => {
    const directClaude20x = {
      ...DIRECT_CLAUDE,
      account: { provider: "anthropic", profileSource: "oauth", planLabel: "Claude Max 20x", fetchedAt: 1 },
    };
    const routerClaude = {
      ...VIA_CLAUDE,
      id: "anthropic:via:cliproxy:a1",
      customName: "D1",
    };
    const routerCodex = {
      id: "openai-codex:via:cliproxy:a6",
      provider: "openai-codex",
      source: "profile",
      type: "api_key",
      accountKind: "subscription",
      customName: "Codex Router",
      account: { provider: "openai-codex", profileSource: "oauth", planLabel: "ChatGPT Plus", fetchedAt: 1 },
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a6",
        ref: "ref-6",
        label: "CLIProxyAPI",
      },
    };
    state.usageProviders = [
      {
        provider: "anthropic",
        profileId: "anthropic:via:cliproxy:a1",
        viaRef: "ref-1",
        plan: "Claude Max 20x",
        windows: [],
      },
      // Stale snapshot for VIA_ANTIGRAVITY must NOT leak its plan onto the row (P1-1).
      {
        provider: "google-antigravity",
        profileId: "via:cliproxy:a2",
        viaRef: "ref-2",
        plan: "Google AI Pro",
        stale: true,
        windows: [],
      },
    ];
    const accounts = [
      directClaude20x,
      routerClaude,
      routerCodex,
      VIA_ANTIGRAVITY,
      DIRECT_OPENAI_KEY,
      DIRECT_XAI,
      ROUTER_LOCAL,
    ];
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: accounts } };
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            pools: [
              {
                id: "default",
                name: "Default Pool",
                isDefault: true,
                accountOrder: accounts.filter((a) => a.id !== "cliproxy:default").map((a) => a.id),
                strategy: { kind: "inherit" },
                accountCount: 6,
              },
            ],
          },
        };
      }
      if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
      return { ok: false, error: { message: "unknown" } };
    });

    const { container } = render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );

    await waitFor(() => expect(container.querySelectorAll("[data-routing-row]")).toHaveLength(6));
    expect(container.textContent).toContain("Claude · Direct · Claude Max 20x");
    expect(container.textContent).toContain("Claude · via CLIProxyAPI · Claude Max 20x");
    expect(container.textContent).toContain("ChatGPT · via CLIProxyAPI · ChatGPT Plus");
    expect(container.textContent).toContain("Antigravity · via CLIProxyAPI");
    expect(container.textContent).not.toContain("Google AI Pro");
    fireEvent.click(container.querySelector("[data-account-filter-trigger]")!);
    const option = await screen.findByRole("option", { name: /CLIProxyAPI/ });
    expect(option.textContent).toContain("CLIProxyAPI");
  });

  it("keeps the header + New pool button mounted without effect churn when sibling context values update", async () => {
    const onNewPool = vi.fn();
    const onAddFirst = vi.fn();
    const onAddSecond = vi.fn();
    const observedButtons: Array<Element | null> = [];

    function Harness({ count, addFn }: { count: number | null; addFn: (() => void) | null }) {
      useRegisterNewPoolTrigger(onNewPool);
      useRegisterProviderAddTrigger(addFn);
      useRegisterAccountCount(count);
      return null;
    }

    const { container, rerender } = render(
      <ProviderAddTriggerProvider>
        <ProviderAddButton />
        <Harness count={null} addFn={null} />
      </ProviderAddTriggerProvider>,
    );

    await waitFor(() => expect(container.querySelector("[data-header-new-pool]")).not.toBeNull());
    const initialButton = container.querySelector("[data-header-new-pool]");
    observedButtons.push(initialButton);

    // Updating sibling count and add-account trigger changes ProviderAddTriggerContext's value object,
    // which must not tear down or remount the registered + New pool action.
    rerender(
      <ProviderAddTriggerProvider>
        <ProviderAddButton />
        <Harness count={3} addFn={onAddFirst} />
      </ProviderAddTriggerProvider>,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: /Add account/ })).toBeInTheDocument());
    observedButtons.push(container.querySelector("[data-header-new-pool]"));

    rerender(
      <ProviderAddTriggerProvider>
        <ProviderAddButton />
        <Harness count={4} addFn={onAddSecond} />
      </ProviderAddTriggerProvider>,
    );
    await waitFor(() => expect(container.querySelector("[data-header-new-pool]")).not.toBeNull());
    observedButtons.push(container.querySelector("[data-header-new-pool]"));

    expect(observedButtons.every((el) => el === initialButton)).toBe(true);
    fireEvent.click(initialButton!);
    expect(onNewPool).toHaveBeenCalledTimes(1);
  });

  it("does not show Default Pool as empty when a client-key-only router is in Default Pool, and still shows the empty state for genuinely empty pools", async () => {
    const clientOnlyRouter = {
      id: "cliproxy:default",
      provider: "cliproxy",
      source: "profile",
      type: "api_key",
      routerType: "cliproxy",
      customName: "CLIProxyAPI",
      baseUrl: "https://providers.example.test/v1",
      routable: true,
      place: "routable",
    };
    const pools = [
      {
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: ["cliproxy:default"],
        strategy: { kind: "inherit" as const },
        accountCount: 1,
      },
      {
        id: "pool-2",
        name: "Pool #2",
        isDefault: false,
        accountOrder: [] as string[],
        strategy: { kind: "inherit" as const },
        accountCount: 0,
      },
    ];

    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            configured: true,
            providers: [clientOnlyRouter],
            providerDefs: [{ id: "cliproxy", name: "CLIProxyAPI", router: true }],
          },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "pools.list") return { ok: true, payload: { defaultPoolId: "default", pools } };
      if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            profileId: "cliproxy:default",
            stepOpen: false,
            rows: [{ kind: "chat", place: "routable", routable: true, phrase: "pay_per_use", canBill: true }],
          },
        };
      }
      if (method === "routers.panel.status") {
        return {
          ok: true,
          payload: {
            instanceId: "cliproxy",
            supported: true,
            enabled: true,
            hasBaseUrl: true,
            routerOriginConfigured: true,
            managementKeyLinked: false,
            syncFailure: "no_key",
            defaultPinnedSha256: [],
            ready: false,
          },
        };
      }
      return { ok: false, error: { message: "unknown" } };
    });

    const { container } = render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );

    const routerCard = await waitFor(() => {
      const card = container.querySelector('[data-router-connection-card="cliproxy:default"]');
      if (!card || !card.textContent?.includes("No management key.")) {
        throw new Error("router card with panel status not settled");
      }
      return card as HTMLElement;
    });
    expect(routerCard.textContent).toContain("0 synced accounts");
    expect(routerCard.textContent).toContain("No management key.");
    expect(routerCard.textContent).toContain("Chat on");

    // Default Pool holds cliproxy:default, so it must NOT claim Default Pool has no accounts yet.
    expect(container.querySelector('[data-empty-custom-pool="default"]')).toBeNull();
    expect(container.textContent).not.toContain("Default Pool has no accounts yet");
    expect(container.textContent).not.toContain("Pick any of your connected accounts");

    // Switching to a genuinely empty pool (Pool #2) still shows the empty-pool prompt.
    fireEvent.click(container.querySelector('[data-pool-tab="pool-2"]')!);
    await waitFor(() => expect(container.querySelector('[data-empty-custom-pool="pool-2"]')).not.toBeNull());
    expect(container.textContent).toContain("Pool #2 has no accounts yet");
  });

  it("shows Local on this machine, host name elsewhere (on and off), no word when unknown, and never opens the router Address section", async () => {
    const keylessRows = [
      {
        id: "local-llm:config",
        provider: "local-llm",
        source: "config",
        type: "api_key",
        keyless: true as const,
        endpointLocation: "this machine",
        providerSwitchedOff: false,
      },
      {
        id: "team-llm:config",
        provider: "team-llm",
        source: "config",
        type: "api_key",
        keyless: true as const,
        endpointLocation: "llm.example.com",
        providerSwitchedOff: false,
      },
      {
        id: "off-llm:config",
        provider: "off-llm",
        source: "config",
        type: "api_key",
        keyless: true as const,
        endpointLocation: "off.example.com",
        providerSwitchedOff: true,
      },
      {
        id: "unknown-llm:config",
        provider: "unknown-llm",
        source: "config",
        type: "api_key",
        keyless: true as const,
        providerSwitchedOff: false,
      },
      {
        id: "google-vertex:config",
        provider: "google-vertex",
        source: "config",
        type: "api_key",
        keyless: true as const,
        providerSwitchedOff: false,
      },
    ];

    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: keylessRows } };
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            pools: [
              {
                id: "default",
                name: "Default Pool",
                isDefault: true,
                accountOrder: keylessRows.map((row) => row.id),
                strategy: { kind: "auto" },
                allowedHarnesses: ["arc"],
                revision: 1,
                createdAt: 1,
                updatedAt: 1,
              },
            ],
          },
        };
      }
      if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
      return { ok: false, error: { message: "unknown" } };
    });

    const { container } = render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );

    await waitFor(() => expect(container.querySelector('[data-routing-row="team-llm:config"]')).not.toBeNull());

    const rowText = (id: string) => container.querySelector(`[data-routing-row="${id}"]`)?.textContent ?? "";
    expect(rowText("local-llm:config")).toContain("local-llm · Local");
    expect(rowText("team-llm:config")).toContain("team-llm · llm.example.com");
    expect(rowText("team-llm:config")).not.toContain("Local");
    expect(rowText("off-llm:config")).toContain("off-llm · off.example.com");
    expect(rowText("off-llm:config")).not.toContain("Local");
    expect(rowText("unknown-llm:config")).not.toContain("Local");
    expect(rowText("unknown-llm:config")).not.toContain(" · ");
    expect(rowText("google-vertex:config")).toContain("Google Vertex");
    expect(rowText("google-vertex:config")).not.toContain("Local");
    expect(rowText("google-vertex:config")).not.toContain(" · ");

    // Opening the account window on a remote keyless custom endpoint must NOT open the router Address section.
    const remoteRow = container.querySelector('[data-routing-row="team-llm:config"]') as HTMLElement;
    fireEvent.click(within(remoteRow).getByRole("button", { name: /: details$/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("No key (a keyless endpoint)")).toBeInTheDocument();
    expect(within(dialog).queryByText("Address")).toBeNull();
    expect(within(dialog).queryByText("Not set")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /address/i })).toBeNull();
    expect(dialog.querySelector("[data-needs-address-notice]")).toBeNull();
  });

  it("leaves out the second line when it repeats the first (case and spaces aside) and keeps it when it says more", async () => {
    const rows = [
      {
        id: "relay-box:config",
        provider: "relay-box",
        source: "config",
        type: "api_key",
        keyless: true as const,
      },
      {
        id: "google-vertex:config",
        provider: "google-vertex",
        source: "config",
        type: "api_key",
        keyless: true as const,
      },
      {
        id: "harbor-llm:config",
        provider: "harbor-llm",
        source: "config",
        type: "api_key",
        keyless: true as const,
        endpointLocation: "llm.harbor.example",
      },
      {
        id: "office-box:config",
        provider: "studio-box",
        customName: "Office Box",
        source: "config",
        type: "api_key",
        keyless: true as const,
      },
      {
        id: "cased-box:config",
        provider: "atelier-box",
        customName: "Atelier-Box",
        source: "config",
        type: "api_key",
        keyless: true as const,
      },
      {
        id: "spaced-box:config",
        provider: "lmbox",
        customName: "LM Box",
        source: "config",
        type: "api_key",
        keyless: true as const,
      },
    ];

    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: rows } };
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            pools: [
              {
                id: "default",
                name: "Default Pool",
                isDefault: true,
                accountOrder: rows.map((row) => row.id),
                strategy: { kind: "auto" },
                allowedHarnesses: ["arc"],
                revision: 1,
                createdAt: 1,
                updatedAt: 1,
              },
            ],
          },
        };
      }
      if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
      return { ok: false, error: { message: "unknown" } };
    });

    const { container } = render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );

    await waitFor(() => expect(container.querySelector('[data-routing-row="relay-box:config"]')).not.toBeNull());

    const rowLines = (id: string) =>
      [...container.querySelectorAll(`[data-routing-row="${id}"] [role="button"][aria-label$=": details"] p`)].map(
        (el) => (el.textContent ?? "").trim(),
      );

    // Same: second line omitted
    expect(rowLines("relay-box:config")).toEqual(["relay-box"]);
    expect(rowLines("google-vertex:config")).toEqual(["Google Vertex"]);
    // Different: second line stays
    expect(rowLines("harbor-llm:config")).toEqual(["harbor-llm", "harbor-llm · llm.harbor.example"]);
    expect(rowLines("office-box:config")).toEqual(["Office Box", "studio-box"]);
    // Only a difference in case (or spaces): second line omitted
    expect(rowLines("cased-box:config")).toEqual(["Atelier-Box"]);
    expect(rowLines("spaced-box:config")).toEqual(["LM Box"]);
  });
});
