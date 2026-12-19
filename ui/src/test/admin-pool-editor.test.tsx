/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountFilterPopover } from "@/components/settings/pools/AccountFilterPopover";
import { CreatePoolDialog } from "@/components/settings/pools/CreatePoolDialog";
import { PoolAddAccountControl } from "@/components/settings/pools/PoolAddAccountControl";
import { PoolAdvancedSection } from "@/components/settings/pools/PoolAdvancedSection";
import { PoolUsedBySection } from "@/components/settings/pools/PoolUsedBySection";
import type { AccountPool } from "@/gateway/accountPools";
import type { ApiKeyRecord } from "@/pages/api-keys/key-format";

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
  subscribeProviderUsageRefresh: vi.fn(() => () => {}),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({
  ASSIST_PILL_CLASS: "",
  AssistPromptButton: () => null,
}));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({
  isModelFresh: () => true,
  modelVersion: () => 1,
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/add-account/AddAccountDialog", () => ({ AddAccountDialog: () => null }));

import { ProviderStatusBar } from "@/components/settings/ProviderStatusBar";
import { ProvidersSection } from "@/components/settings/ProvidersSection";

const POOL_DEFAULT: AccountPool = {
  id: "default",
  name: "Default Pool",
  isDefault: true,
  accountOrder: ["anthropic:work", "openai-codex:main"],
  accountCount: 2,
  strategy: { kind: "inherit" },
};

const POOL_G1: AccountPool = {
  id: "g1",
  name: "G1",
  isDefault: false,
  accountOrder: ["anthropic:work"],
  accountCount: 1,
  strategy: { kind: "inherit" },
  placement: "fill",
};

const KEY_G1: ApiKeyRecord = {
  id: "key-1",
  name: "G1 automation",
  keyPrefix: "p1_g1_abc",
  allowedModels: null,
  createdAt: "2026-12-01T00:00:00Z",
  revokedAt: null,
  poolId: "g1",
};

beforeEach(() => {
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
});

afterEach(() => cleanup());

describe("ProviderStatusBar quiet links-only popover", () => {
  it("renders a quiet trigger opening a links-only popover for connected providers with status pages", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                provider: "anthropic",
                source: "profile",
                catalogueLinks: { status: "https://status.anthropic.com" },
              },
              {
                provider: "openai",
                source: "profile",
                catalogueLinks: { status: "https://status.openai.com" },
              },
              {
                provider: "ollama",
                source: "profile",
                catalogueLinks: {},
              },
            ],
          },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "providers.available") return { ok: true, payload: { providers: [] } };
      return { ok: false };
    });

    const { container } = render(<ProviderStatusBar />);

    const trigger = await waitFor(() => {
      const btn = container.querySelector(
        "[data-provider-status-link]",
      ) as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    expect(trigger.textContent).toContain("Provider status");
    // No upfront horizontal strip of provider links before opening.
    expect(document.querySelector("[data-provider-status-entry]")).toBeNull();

    fireEvent.click(trigger);
    const anthropicLink = await screen.findByRole("link", { name: /Claude|Anthropic/i });
    expect(anthropicLink).toHaveAttribute("href", "https://status.anthropic.com");
    expect(anthropicLink).toHaveAttribute("target", "_blank");
    const openaiLink = screen.getByRole("link", { name: /OpenAI/i });
    expect(openaiLink).toHaveAttribute("href", "https://status.openai.com");
    // Providers without a published status page are omitted.
    expect(screen.queryByRole("link", { name: /Ollama/i })).toBeNull();
  });

  it("renders nothing when no connected provider has a status page", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "providers.available") return { ok: true, payload: { providers: [] } };
      return { ok: false };
    });

    const { container } = render(<ProviderStatusBar />);
    await waitFor(() => expect(state.request).toHaveBeenCalledWith("onboard.status", {}));
    expect(container.querySelector("[data-provider-status-bar]")).toBeNull();
  });
});

describe("AccountFilterPopover", () => {
  const sixAccounts = [
    { id: "a1", provider: "anthropic" },
    { id: "a2", provider: "anthropic" },
    { id: "a3", provider: "openai" },
    { id: "a4", provider: "openai" },
    { id: "a5", provider: "xai" },
    { id: "a6", provider: "google-gemini" },
  ];

  it("opens options on trigger click, selects a filter, and clears via active pill", async () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <AccountFilterPopover accounts={sixAccounts} activeFilter="all" onChange={onChange} />,
    );

    expect(container.querySelector("[data-account-filter-active-chip]")).toBeNull();
    fireEvent.click(container.querySelector("[data-account-filter-trigger]")!);
    const option = await screen.findByRole("option", { name: /OpenAI/ });
    fireEvent.click(option);
    expect(onChange).toHaveBeenCalledWith("service:openai");

    rerender(
      <AccountFilterPopover
        accounts={sixAccounts}
        activeFilter="service:openai"
        onChange={onChange}
      />,
    );
    const activeChip = container.querySelector(
      '[data-account-filter-active-chip="service:openai"]',
    ) as HTMLButtonElement;
    expect(activeChip).not.toBeNull();
    fireEvent.click(activeChip);
    expect(onChange).toHaveBeenCalledWith("all");
  });
});

describe("PoolAddAccountControl", () => {
  it("opens Add account directly in single-pool mode without a popover", () => {
    const onAddExisting = vi.fn();
    const onConnectNew = vi.fn();
    const { container } = render(
      <PoolAddAccountControl
        poolName="Default Pool"
        multiPool={false}
        availableToAdd={[]}
        onAddExisting={onAddExisting}
        onConnectNew={onConnectNew}
      />,
    );

    fireEvent.click(container.querySelector("[data-pool-add-account]")!);
    expect(onConnectNew).toHaveBeenCalledTimes(1);
    expect(document.querySelector("[data-pool-add-account-popover]")).toBeNull();
  });

  it("lists accounts not yet in this pool (including routers) first, then Connect a new account", async () => {
    const onAddExisting = vi.fn();
    const onConnectNew = vi.fn();
    const { container } = render(
      <PoolAddAccountControl
        poolName="G1"
        multiPool
        availableToAdd={[
          {
            id: "openai-codex:main",
            name: "ChatGPT Main",
            logoId: "openai-codex",
            tag: "ChatGPT · Direct",
          },
          {
            id: "cliproxy:default",
            name: "CLIProxyAPI",
            logoId: "cliproxy",
            tag: "Router · 127.0.0.1:8317",
          },
        ]}
        onAddExisting={onAddExisting}
        onConnectNew={onConnectNew}
      />,
    );

    fireEvent.click(container.querySelector("[data-pool-add-account]")!);
    const routerOption = document.querySelector(
      '[data-pool-add-existing="cliproxy:default"]',
    ) as HTMLButtonElement;
    expect(routerOption).not.toBeNull();
    fireEvent.click(routerOption);
    expect(onAddExisting).toHaveBeenCalledWith("cliproxy:default");

    fireEvent.click(container.querySelector("[data-pool-add-account]")!);
    const connectNew = document.querySelector(
      "[data-pool-connect-new-account]",
    ) as HTMLButtonElement;
    expect(connectNew).not.toBeNull();
    fireEvent.click(connectNew);
    expect(onConnectNew).toHaveBeenCalledTimes(1);
  });
});

describe("PoolUsedBySection", () => {
  it("renders projects and bound API keys as links and collapses more than 4 projects behind Show all", () => {
    const onSelectProject = vi.fn();
    const projects = [
      { id: "p1", name: "Alpha", defaultPoolId: "g1" },
      { id: "p2", name: "Beta", defaultPoolId: "g1" },
      { id: "p3", name: "Gamma", defaultPoolId: "g1" },
      { id: "p4", name: "Delta", defaultPoolId: "g1" },
      { id: "p5", name: "Epsilon", allowedPools: ["g1"] },
    ];

    const { container, rerender } = render(
      <MemoryRouter>
        <PoolUsedBySection
          pool={POOL_G1}
          multiPool
          projects={projects}
          boundKeys={[KEY_G1]}
          onSelectProject={onSelectProject}
        />
      </MemoryRouter>,
    );

    expect(container.querySelectorAll("[data-used-by-project]")).toHaveLength(4);
    expect(container.querySelector('[data-used-by-key="key-1"]')?.getAttribute("href")).toBe(
      "/admin/api-keys",
    );
    expect(container.querySelector("[data-pool-shared-projects-note]")?.textContent).toContain(
      "5 projects and 1 API key",
    );

    const moreBtn = container.querySelector("[data-used-by-more-projects]") as HTMLButtonElement;
    expect(moreBtn.textContent).toContain("1 more project");
    fireEvent.click(moreBtn);
    expect(container.querySelectorAll("[data-used-by-project]")).toHaveLength(5);

    fireEvent.click(container.querySelector('[data-used-by-project="p1"]')!);
    expect(onSelectProject).toHaveBeenCalledWith("p1");

    // Switching pools resets Show all cleanly at render time.
    rerender(
      <MemoryRouter>
        <PoolUsedBySection
          pool={POOL_DEFAULT}
          multiPool
          projects={[{ id: "p0", name: "Default Project" }]}
          boundKeys={[]}
          onSelectProject={onSelectProject}
        />
      </MemoryRouter>,
    );
    expect(container.textContent).toContain("Project (follows Default Pool)");
  });

  it("hides Used by in Default Pool only when there is at most one project and no bound keys", () => {
    const { container } = render(
      <MemoryRouter>
        <PoolUsedBySection
          pool={POOL_DEFAULT}
          multiPool={false}
          projects={[{ id: "p0", name: "Default Project" }]}
          boundKeys={[]}
        />
      </MemoryRouter>,
    );
    expect(container.querySelector("[data-pool-used-by]")).toBeNull();
  });
});

describe("PoolAdvancedSection", () => {
  it("hides Advanced in Default Pool only when uncustomised, and shows it when customised", () => {
    const { container, rerender } = render(
      <MemoryRouter>
        <PoolAdvancedSection
          pool={POOL_DEFAULT}
          multiPool={false}
          profiles={[]}
          boundKeys={[]}
          onSavePatch={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(container.querySelector("[data-pool-advanced]")).toBeNull();

    rerender(
      <MemoryRouter>
        <PoolAdvancedSection
          pool={{ ...POOL_DEFAULT, placement: "fill" }}
          multiPool={false}
          profiles={[]}
          boundKeys={[]}
          onSavePatch={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(container.querySelector("[data-pool-advanced]")).not.toBeNull();
    expect(container.querySelector("[data-pool-advanced-summary]")?.textContent).toContain(
      "Fill (use order first)",
    );
  });

  it("renames a non-default pool and omits rename/delete on Default Pool", () => {
    const onSavePatch = vi.fn();
    const { container, rerender } = render(
      <MemoryRouter>
        <PoolAdvancedSection
          pool={POOL_G1}
          multiPool
          profiles={[]}
          boundKeys={[]}
          onSavePatch={onSavePatch}
          onDeletePool={vi.fn()}
        />
      </MemoryRouter>,
    );

    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    const nameInput = container.querySelector("[data-pool-advanced-name]") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "G1 Production" } });
    fireEvent.click(container.querySelector("[data-pool-advanced-name-save]")!);
    expect(onSavePatch).toHaveBeenCalledWith({ name: "G1 Production" });

    rerender(
      <MemoryRouter>
        <PoolAdvancedSection
          pool={POOL_DEFAULT}
          multiPool
          profiles={[]}
          boundKeys={[]}
          onSavePatch={onSavePatch}
          onDeletePool={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(container.querySelector("[data-pool-advanced-name]")).toBeNull();
    expect(container.querySelector("[data-pool-delete-trigger]")).toBeNull();
  });
});

describe("CreatePoolDialog", () => {
  it("submits the entered pool name and resets when reopened", () => {
    const onCreate = vi.fn();
    const { rerender } = render(
      <CreatePoolDialog open defaultName="Pool #2" onOpenChange={vi.fn()} onCreate={onCreate} />,
    );

    const input = document.querySelector("[data-new-pool-name-input]") as HTMLInputElement;
    expect(input.value).toBe("Pool #2");
    fireEvent.change(input, { target: { value: "Client Work" } });
    fireEvent.click(document.querySelector("[data-new-pool-submit]")!);
    expect(onCreate).toHaveBeenCalledWith("Client Work");

    rerender(
      <CreatePoolDialog
        open={false}
        defaultName="Pool #3"
        onOpenChange={vi.fn()}
        onCreate={onCreate}
      />,
    );
    rerender(
      <CreatePoolDialog open defaultName="Pool #3" onOpenChange={vi.fn()} onCreate={onCreate} />,
    );
    expect((document.querySelector("[data-new-pool-name-input]") as HTMLInputElement).value).toBe(
      "Pool #3",
    );
  });
});

describe("ProvidersSection pool tab editor integration", () => {
  it("includes router connections not yet in the pool inside Add account and wires visible Remove from this pool to PoolMembershipDialog", async () => {
    const directClaude = {
      id: "anthropic:work",
      provider: "anthropic",
      source: "profile",
      type: "oauth",
      accountKind: "subscription",
      customName: "Claude Work",
    };
    const router = {
      id: "cliproxy:default",
      provider: "cliproxy",
      source: "profile",
      type: "api_key",
      routerType: "cliproxy",
      customName: "CLIProxyAPI",
      baseUrl: "https://router.example.test/v1",
    };
    let pools = [
      {
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: ["anthropic:work", "cliproxy:default"],
        strategy: { kind: "inherit" as const },
        accountCount: 2,
      },
      {
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: ["anthropic:work"],
        strategy: { kind: "inherit" as const },
        accountCount: 1,
      },
    ];
    const updateCalls: Array<Record<string, unknown>> = [];

    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status")
        return { ok: true, payload: { providers: [directClaude, router] } };
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "pools.list")
        return { ok: true, payload: { defaultPoolId: "default", pools } };
      if (method === "pools.update") {
        updateCalls.push(params ?? {});
        pools = pools.map((p) =>
          p.id === params?.id ? { ...p, ...(params as Record<string, unknown>) } : p,
        );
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

    await waitFor(() => expect(container.querySelector('[data-pool-tab="g1"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="g1"]')!);
    await waitFor(() => expect(container.querySelector('[data-pool-editor="g1"]')).not.toBeNull());

    // Open Add account on G1: the CLIProxyAPI router connection is offered and can be added.
    fireEvent.click(container.querySelector("[data-pool-add-account]")!);
    const addRouterBtn = document.querySelector(
      '[data-pool-add-existing="cliproxy:default"]',
    ) as HTMLButtonElement;
    expect(addRouterBtn).not.toBeNull();
    fireEvent.click(addRouterBtn);
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      id: "g1",
      accountOrder: ["anthropic:work", "cliproxy:default"],
    });

    // Clicking visible "Remove from this pool" on Claude Work opens PoolMembershipDialog (not ProviderDetailModal).
    const removeBtn = container.querySelector(
      '[data-row-remove-from-pool="anthropic:work"]',
    ) as HTMLButtonElement;
    expect(removeBtn).not.toBeNull();
    expect(removeBtn.textContent).toBe("Remove from this pool");
    fireEvent.click(removeBtn);
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/Remove Claude Work from G1\?/)).toBeInTheDocument();
  });
});
