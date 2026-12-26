/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountFilterPopover } from "@/components/settings/pools/AccountFilterPopover";
import { CreatePoolDialog } from "@/components/settings/pools/CreatePoolDialog";
import { PoolAddAccountControl } from "@/components/settings/pools/PoolAddAccountControl";
import { PoolAdvancedSection } from "@/components/settings/pools/PoolAdvancedSection";
import { PoolHeaderStrip } from "@/components/settings/pools/PoolHeaderStrip";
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
    useAssistDefinition: vi.fn(),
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
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: (...args: unknown[]) => state.useAssistDefinition(...args),
}));
vi.mock("@/site-assist/AssistPrompt", () => ({
  ASSIST_PILL_CLASS: "",
  AssistExplainButton: () => null,
  AssistPromptButton: ({ children }: { children?: React.ReactNode }) => (
    <button type="button" data-assist-prompt-button>
      {children}
    </button>
  ),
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
import AdminAccounts from "@/pages/admin/AdminAccounts";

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
  scopes: [],
  allowedModels: null,
  createdAt: Date.parse("2026-12-01T00:00:00Z"),
  expiresAt: null,
  revokedAt: null,
  lastUsedAt: null,
  useCount: 0,
  poolId: "g1",
};

beforeEach(() => {
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.useAssistDefinition.mockReset();
  HTMLElement.prototype.scrollIntoView = vi.fn();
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

  it("gives long account names a full-name title tooltip and wider popover width", () => {
    const longName = "Very Long Organization Account Name (production-eu-west)";
    const { container } = render(
      <PoolAddAccountControl
        poolName="G1"
        multiPool
        availableToAdd={[
          {
            id: "anthropic:long",
            name: longName,
            logoId: "anthropic",
            tag: "Claude · Direct · Claude Max 20x",
            unpooled: true,
            billing: "in_your_plan",
          },
        ]}
        onAddExisting={vi.fn()}
        onConnectNew={vi.fn()}
      />,
    );

    fireEvent.click(container.querySelector("[data-pool-add-account]")!);
    const popover = document.querySelector("[data-pool-add-account-popover]") as HTMLElement;
    expect(popover).not.toBeNull();
    expect(popover.className).not.toContain("w-80");

    const nameEl = within(popover).getByText(longName);
    expect(nameEl).toHaveAttribute("title", longName);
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
    // The tab names the projects sharing the pool beside its controls, so the count isn't said again here.
    expect(container.querySelector("[data-pool-shared-projects-note]")).toBeNull();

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

  it("labels a project with an allowed-pools list and no default as Project pool under its first pool, Allowed pool under others, and omits it from Default Pool unless listed", () => {
    const POOL_CLAUDE: AccountPool = {
      id: "claude-code",
      name: "Claude Code",
      isDefault: false,
      accountOrder: ["anthropic:cc"],
      accountCount: 1,
      strategy: { kind: "inherit" },
    };
    const projects = [
      { id: "p-list-no-default", name: "List Only", allowedPools: ["g1", "claude-code"] },
      { id: "p-list-with-default-second", name: "Default Second", allowedPools: ["g1", "default"] },
      { id: "p-list-with-default-first", name: "Default First", allowedPools: ["default", "g1"] },
      { id: "p-none", name: "No Settings" },
    ];

    const { container, rerender } = render(
      <MemoryRouter>
        <PoolUsedBySection pool={POOL_G1} multiPool projects={projects} boundKeys={[]} />
      </MemoryRouter>,
    );
    expect(container.querySelector('[data-used-by-project="p-list-no-default"]')?.textContent).toContain("Project pool");
    expect(container.querySelector('[data-used-by-project="p-list-with-default-second"]')?.textContent).toContain("Project pool");
    expect(container.querySelector('[data-used-by-project="p-list-with-default-first"]')?.textContent).toContain("Allowed pool");
    expect(container.querySelector('[data-used-by-project="p-none"]')).toBeNull();

    rerender(
      <MemoryRouter>
        <PoolUsedBySection pool={POOL_CLAUDE} multiPool projects={projects} boundKeys={[]} />
      </MemoryRouter>,
    );
    expect(container.querySelector('[data-used-by-project="p-list-no-default"]')?.textContent).toContain("Allowed pool");
    expect(container.querySelector('[data-used-by-project="p-list-with-default-second"]')).toBeNull();

    rerender(
      <MemoryRouter>
        <PoolUsedBySection pool={POOL_DEFAULT} multiPool projects={projects} boundKeys={[]} />
      </MemoryRouter>,
    );
    expect(container.querySelector('[data-used-by-project="p-list-no-default"]')).toBeNull();
    expect(container.querySelector('[data-used-by-project="p-list-with-default-second"]')?.textContent).toContain("Allowed pool");
    expect(container.querySelector('[data-used-by-project="p-list-with-default-second"]')?.textContent).not.toContain(
      "follows Default Pool",
    );
    expect(container.querySelector('[data-used-by-project="p-list-with-default-first"]')?.textContent).toContain("Project pool");
    expect(container.querySelector('[data-used-by-project="p-none"]')?.textContent).toContain("Project (follows Default Pool)");
  });

  describe("when the project list couldn't be read", () => {
    const usedBy = (props: Partial<React.ComponentProps<typeof PoolUsedBySection>>) => {
      const { container } = render(
        <MemoryRouter>
          <PoolUsedBySection
            pool={POOL_G1}
            multiPool
            projects={[]}
            projectsReadFailed
            boundKeys={[]}
            {...props}
          />
        </MemoryRouter>,
      );
      return container.querySelector("[data-pool-used-by]") as HTMLElement;
    };

    it("never says no projects use the pool", () => {
      const section = usedBy({});
      expect(section.textContent).toBe(
        "Used byNo harnesses or API keys use G1. Projects could not be read.",
      );
    });

    it("says so beside what else uses the pool", () => {
      const section = usedBy({ boundKeys: [KEY_G1] });
      expect(section.querySelector("h3")?.nextElementSibling?.textContent).toBe("1 API key");
      expect(section.querySelector("[data-used-by-projects-error]")?.textContent).toBe(
        "Projects could not be read.",
      );
    });

    it("keeps the projects of an earlier list, uncounted, and says they may be out of date", () => {
      const section = usedBy({
        projects: [
          { id: "p1", name: "Alpha", defaultPoolId: "g1" },
          { id: "p2", name: "Beta", defaultPoolId: "g1" },
        ],
      });
      expect(section.querySelectorAll("[data-used-by-project]")).toHaveLength(2);
      expect(section.querySelector("h3")?.nextElementSibling).toBeNull();
      expect(section.textContent).not.toContain("2 projects");
      expect(section.querySelector("[data-used-by-projects-error]")?.textContent).toBe(
        "Projects could not be read again, so the ones listed may be out of date.",
      );
    });

    it("says both when the harnesses couldn't be read either", () => {
      expect(usedBy({ harnessesError: true }).textContent).toBe(
        "Used byNo API keys use G1. Projects and harnesses could not be read.",
      );
      cleanup();
      const section = usedBy({ harnessesError: true, boundKeys: [KEY_G1] });
      expect(section.querySelector("[data-used-by-projects-error]")?.textContent).toBe(
        "Projects could not be read.",
      );
      expect(section.querySelector("[data-used-by-harnesses-error]")?.textContent).toBe(
        "Harnesses could not be read.",
      );
    });
  });

  it("hides Used by in Default Pool only even when 2+ projects and bound keys exist", () => {
    const { container } = render(
      <MemoryRouter>
        <PoolUsedBySection
          pool={POOL_DEFAULT}
          multiPool={false}
          projects={[
            { id: "p0", name: "Default Project" },
            { id: "p1", name: "Second Project" },
          ]}
          boundKeys={[KEY_G1]}
        />
      </MemoryRouter>,
    );
    expect(container.querySelector("[data-pool-used-by]")).toBeNull();
    expect(container.textContent).not.toContain("Default Pool");
  });
});

describe("ARIA & squircle structure", () => {
  it("keeps New pool outside role=tablist in PoolHeaderStrip and renders listitems in PoolAddAccountControl", () => {
    const { container } = render(
      <>
        <PoolHeaderStrip
          pools={[POOL_DEFAULT, POOL_G1]}
          activePoolId="default"
          onSelectPool={vi.fn()}
          onNewPool={vi.fn()}
        />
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
          ]}
          onAddExisting={vi.fn()}
          onConnectNew={vi.fn()}
        />
      </>,
    );

    const tablist = container.querySelector('[role="tablist"]') as HTMLElement;
    expect(tablist).not.toBeNull();
    expect(tablist.querySelector("[data-new-pool-tab]")).toBeNull();
    expect(container.querySelector("[data-new-pool-tab]")).not.toBeNull();
    expect([...tablist.children].every((child) => child.getAttribute("role") === "tab")).toBe(true);

    fireEvent.click(container.querySelector("[data-pool-add-account]")!);
    const list = document.querySelector("[data-pool-add-accounts-list]") as HTMLElement;
    expect(list.tagName).toBe("UL");
    expect(list.querySelectorAll("li > button[data-pool-add-existing]")).toHaveLength(1);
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

  it("keeps the name row on one line with the button's place held while the field is left", () => {
    const onSavePatch = vi.fn();
    const section = (pool: AccountPool) => (
      <MemoryRouter>
        <PoolAdvancedSection pool={pool} multiPool profiles={[]} boundKeys={[]} onSavePatch={onSavePatch} />
      </MemoryRouter>
    );
    const { container, rerender } = render(section(POOL_G1));
    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    const nameInput = container.querySelector("[data-pool-advanced-name]") as HTMLInputElement;
    const save = container.querySelector("[data-pool-advanced-name-save]") as HTMLButtonElement;

    // Nothing to save: the button can't be seen or pressed, and its place is held.
    expect(save).not.toBeNull();
    expect(save).toHaveClass("invisible");
    expect(save.disabled).toBe(true);
    expect(nameInput.parentElement).not.toHaveClass("flex-wrap");

    fireEvent.change(nameInput, { target: { value: "G1 Production" } });
    expect(save).not.toHaveClass("invisible");
    expect(save.disabled).toBe(false);

    // Leaving the field saves the name; the new name comes back at once and the row keeps the same parts.
    fireEvent.blur(nameInput);
    expect(onSavePatch.mock.calls).toEqual([[{ name: "G1 Production" }]]);
    rerender(section({ ...POOL_G1, name: "G1 Production" }));
    expect(container.querySelector("[data-pool-advanced-name-save]")).toBe(save);
    expect(save).toHaveClass("invisible");
    expect(nameInput.value).toBe("G1 Production");
  });

  it("saves routing strategy changes as exact partial patches and handles empty profiles cleanly", async () => {
    const onSavePatch = vi.fn();
    const { container, rerender } = render(
      <MemoryRouter>
        <PoolAdvancedSection
          pool={{ ...POOL_G1, strategy: { kind: "inherit" } }}
          multiPool
          profiles={[]}
          boundKeys={[]}
          onSavePatch={onSavePatch}
        />
      </MemoryRouter>,
    );

    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    const manageLink = screen.getByRole("link", { name: "Manage profiles" });
    expect(manageLink).toHaveAttribute("href", "/admin/routing/profiles");

    // Choosing "Use a routing profile" when no profiles exist shows an error toast and sends no patch.
    fireEvent.click(container.querySelector("[data-pool-strategy-select]")!);
    fireEvent.click(await screen.findByRole("option", { name: "Use a routing profile" }));
    expect(state.toast.error).toHaveBeenCalledWith(
      "Create a routing profile first, or choose Follow default routing.",
    );
    expect(onSavePatch).not.toHaveBeenCalled();

    // Choosing Auto sends only { strategy: { kind: "auto" } }.
    fireEvent.click(container.querySelector("[data-pool-strategy-select]")!);
    fireEvent.click(
      await screen.findByRole("option", { name: "Auto (choose best model in this pool)" }),
    );
    expect(onSavePatch).toHaveBeenLastCalledWith({ strategy: { kind: "auto" } });

    // With profiles available, choosing profile sends only { strategy: { kind: "profile", profileId } }.
    rerender(
      <MemoryRouter>
        <PoolAdvancedSection
          pool={{ ...POOL_G1, strategy: { kind: "auto" } }}
          multiPool
          profiles={[
            { id: "fast", label: "Coding Fast" },
            { id: "deep", label: "Deep Think" },
          ]}
          boundKeys={[]}
          onSavePatch={onSavePatch}
        />
      </MemoryRouter>,
    );
    fireEvent.click(container.querySelector("[data-pool-strategy-select]")!);
    fireEvent.click(await screen.findByRole("option", { name: "Use a routing profile" }));
    expect(onSavePatch).toHaveBeenLastCalledWith({
      strategy: { kind: "profile", profileId: "fast" },
    });

    // Switching back to inherit sends only { strategy: { kind: "inherit" } }.
    rerender(
      <MemoryRouter>
        <PoolAdvancedSection
          pool={{ ...POOL_G1, strategy: { kind: "profile", profileId: "fast" } }}
          multiPool
          profiles={[
            { id: "fast", label: "Coding Fast" },
            { id: "deep", label: "Deep Think" },
          ]}
          boundKeys={[]}
          onSavePatch={onSavePatch}
        />
      </MemoryRouter>,
    );
    fireEvent.click(container.querySelector("[data-pool-strategy-select]")!);
    fireEvent.click(await screen.findByRole("option", { name: "Follow default routing" }));
    expect(onSavePatch).toHaveBeenLastCalledWith({ strategy: { kind: "inherit" } });
  });

  it("saves account placement changes as exact partial patches including inherit -> null", async () => {
    const onSavePatch = vi.fn();
    const { container } = render(
      <MemoryRouter>
        <PoolAdvancedSection
          pool={{ ...POOL_G1, placement: "fill" }}
          multiPool
          profiles={[]}
          boundKeys={[]}
          onSavePatch={onSavePatch}
        />
      </MemoryRouter>,
    );

    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);

    fireEvent.click(container.querySelector("[data-pool-placement-select]")!);
    fireEvent.click(
      await screen.findByRole("option", { name: "Spread (balance across accounts)" }),
    );
    expect(onSavePatch).toHaveBeenLastCalledWith({ placement: "spread" });

    fireEvent.click(container.querySelector("[data-pool-placement-select]")!);
    fireEvent.click(
      await screen.findByRole("option", { name: "Reserve (uses install reserved account)" }),
    );
    expect(onSavePatch).toHaveBeenLastCalledWith({ placement: "reserve" });

    fireEvent.click(container.querySelector("[data-pool-placement-select]")!);
    fireEvent.click(await screen.findByRole("option", { name: "Inherit install setting" }));
    expect(onSavePatch).toHaveBeenLastCalledWith({ placement: null });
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

  it("shows the pool_in_use refusal inline with Cancel only when deleting a pool via Advanced is refused", async () => {
    const soloAccount = {
      id: "anthropic:solo",
      provider: "anthropic",
      source: "profile",
      type: "oauth",
      accountKind: "subscription",
      customName: "Claude Solo",
    };
    const pools = [
      {
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [] as string[],
        strategy: { kind: "inherit" as const },
        accountCount: 0,
      },
      {
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: ["anthropic:solo"],
        strategy: { kind: "inherit" as const },
        accountCount: 1,
      },
    ];

    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: [soloAccount] } };
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "pools.list")
        return { ok: true, payload: { defaultPoolId: "default", pools } };
      if (method === "pools.delete") {
        return {
          ok: false,
          error: {
            code: "pool_in_use",
            message: "Claude Solo is only in this pool: add it to another pool or disconnect it first.",
            details: {
              poolId: "g1",
              poolName: "G1",
              users: [{ kind: "account", id: "anthropic:solo", name: "Claude Solo" }],
            },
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

    await waitFor(() => expect(container.querySelector('[data-pool-tab="g1"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="g1"]')!);
    await waitFor(() =>
      expect(container.querySelector('[data-pool-advanced="g1"]')).not.toBeNull(),
    );

    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    fireEvent.click(container.querySelector("[data-pool-delete-trigger]")!);
    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete pool" }));

    const refusedDialog = await waitFor(() => {
      const el = document.querySelector(
        '[data-pool-delete-confirm][data-pool-delete-refused="true"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(refusedDialog.textContent).toContain("Can't delete G1");
    expect(refusedDialog.textContent).toContain(
      "Claude Solo is only in this pool: add it to another pool or disconnect it first.",
    );
    expect(within(refusedDialog).getAllByRole("button").map((b) => b.textContent?.trim())).toEqual([
      "Cancel",
    ]);
    expect(document.querySelector('[data-pool-membership-dialog="delete"]')).toBeNull();
  });

  it("keeps Add account reachable on a router-only pool in multi-pool mode without showing the empty-pool prompt", async () => {
    const clientOnlyRouter = {
      id: "cliproxy:default",
      provider: "cliproxy",
      source: "profile",
      type: "api_key",
      routerType: "cliproxy",
      customName: "CLIProxyAPI",
      baseUrl: "https://router.example.test/v1",
    };
    const directClaude = {
      id: "anthropic:work",
      provider: "anthropic",
      source: "profile",
      type: "oauth",
      accountKind: "subscription",
      customName: "Claude Work",
    };
    const pools = [
      {
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: ["anthropic:work"],
        strategy: { kind: "inherit" as const },
        accountCount: 1,
      },
      {
        id: "router-pool",
        name: "Router Pool",
        isDefault: false,
        accountOrder: ["cliproxy:default"],
        strategy: { kind: "inherit" as const },
        accountCount: 1,
      },
    ];

    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status")
        return { ok: true, payload: { providers: [clientOnlyRouter, directClaude] } };
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "pools.list")
        return { ok: true, payload: { defaultPoolId: "default", pools } };
      if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
      return { ok: false, error: { message: "unknown" } };
    });

    const { container } = render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(container.querySelector('[data-pool-tab="router-pool"]')).not.toBeNull(),
    );
    fireEvent.click(container.querySelector('[data-pool-tab="router-pool"]')!);
    await waitFor(() =>
      expect(container.querySelector('[data-pool-editor="router-pool"]')).not.toBeNull(),
    );

    // Must NOT show the false empty-pool prompt, and MUST still provide Add account.
    expect(container.querySelector('[data-empty-custom-pool="router-pool"]')).toBeNull();
    const addBtn = container.querySelector("[data-pool-add-account]") as HTMLButtonElement | null;
    expect(addBtn).not.toBeNull();
    fireEvent.click(addBtn!);
    expect(document.querySelector('[data-pool-add-existing="anthropic:work"]')).not.toBeNull();
  });

  it("registers a page assistant summary matching the pool tab editor without mentioning Pool Settings", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "pools.list")
        return { ok: true, payload: { defaultPoolId: "default", pools: [POOL_DEFAULT] } };
      if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
      return { ok: false };
    });

    render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );

    await waitFor(() => expect(state.useAssistDefinition).toHaveBeenCalled());
    const providersDef = state.useAssistDefinition.mock.calls
      .map(([def]) => def as { id?: string; summary?: string })
      .find((def) => def?.id === "settings-providers");
    expect(providersDef?.summary).toBeDefined();
    expect(providersDef!.summary).not.toContain("Pool Settings");
    expect(providersDef!.summary).toContain("Add account");
    expect(providersDef!.summary).toContain("Remove from this pool");
    expect(providersDef!.summary).toContain("Advanced");
  });

  it("renders Provider status inline beside Update routing in the AdminAccounts header, not on a separate body row", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                id: "anthropic:work",
                provider: "anthropic",
                source: "profile",
                type: "oauth",
                catalogueLinks: { status: "https://status.anthropic.com" },
              },
            ],
          },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "providers.available") return { ok: true, payload: { providers: [] } };
      if (method === "pools.list")
        return { ok: true, payload: { defaultPoolId: "default", pools: [POOL_DEFAULT] } };
      if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
      return { ok: false };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/accounts"]}>
        <AdminAccounts />
      </MemoryRouter>,
    );

    const statusLink = await waitFor(() => {
      const btn = container.querySelector(
        "[data-provider-status-link]",
      ) as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      return btn!;
    });
    const updateRouting = screen.getByRole("button", { name: "Update routing" });
    const bodySurface = container.querySelector(
      '[data-assist-surface="Admin › Accounts"]',
    ) as HTMLElement;
    expect(bodySurface).not.toBeNull();

    // Provider status lives in the PageHeader underDescription row beside Update routing,
    // NOT inside the page body below the header.
    expect(bodySurface.contains(statusLink)).toBe(false);
    const headerRow = updateRouting.closest(".mt-3") as HTMLElement | null;
    expect(headerRow).not.toBeNull();
    expect(headerRow!.contains(statusLink)).toBe(true);
  });

  it("gives PoolAdvancedSection controls and capability rows 44px coarse-pointer tap targets", async () => {
    render(
      <MemoryRouter>
        <PoolAdvancedSection
          pool={POOL_G1}
          multiPool
          profiles={[]}
          boundKeys={[]}
          busy={false}
          onSavePatch={vi.fn()}
          onDeletePool={vi.fn()}
        />
      </MemoryRouter>,
    );

    fireEvent.click(document.querySelector("[data-pool-advanced-trigger]") as HTMLButtonElement);

    const nameInput = document.querySelector("[data-pool-advanced-name]") as HTMLElement;
    const strategyTrigger = document.querySelector("[data-pool-strategy-select]") as HTMLElement;
    const placementTrigger = document.querySelector("[data-pool-placement-select]") as HTMLElement;
    const chatSwitch = document.querySelector('[data-pool-kind-switch="chat"]') as HTMLElement;

    expect(nameInput.className).toContain("[@media(pointer:coarse)]:min-h-11");
    expect(strategyTrigger.className).toContain("[@media(pointer:coarse)]:min-h-11");
    expect(placementTrigger.className).toContain("[@media(pointer:coarse)]:min-h-11");
    const switchLabel = chatSwitch.closest("label");
    expect(switchLabel).not.toBeNull();
    expect(switchLabel!.className).toContain("[@media(pointer:coarse)]:min-h-11");
  });
});
