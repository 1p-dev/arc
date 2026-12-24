/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listAccountPools } from "@/gateway/accountPools";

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
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/add-account/AddAccountDialog", () => ({ AddAccountDialog: () => null }));

import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { ProviderAddTriggerProvider } from "@/components/settings/provider-add-trigger";

const ROUTER_LOCAL = {
  id: "cliproxy:default",
  provider: "cliproxy",
  source: "profile",
  type: "api_key",
  routerType: "cliproxy",
  customName: "CLIProxyAPI",
  baseUrl: "http://127.0.0.1:8317/v1",
};

const DEFAULT_CLAUDE = {
  id: "anthropic:via:cliproxy:a1",
  provider: "anthropic",
  source: "profile",
  type: "oauth",
  accountKind: "subscription",
  customName: "Studio Claude",
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix: "a1",
    ref: "ref-a1",
    label: "CLIProxyAPI",
  },
  account: { provider: "anthropic", profileSource: "oauth", email: "studio@example.com", planLabel: "Claude Max", fetchedAt: 1 },
};

const G1_CLAUDE = {
  id: "anthropic:via:cliproxy:a2",
  provider: "anthropic",
  source: "profile",
  type: "oauth",
  accountKind: "subscription",
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix: "a2",
    ref: "ref-a2",
    label: "CLIProxyAPI",
  },
  account: { provider: "anthropic", profileSource: "oauth", email: "g1-main@example.com", planLabel: "Claude Max", fetchedAt: 1 },
};

const UNPLACED_ROUTER_1 = {
  id: "anthropic:via:cliproxy:a8",
  provider: "anthropic",
  source: "profile",
  type: "oauth",
  accountKind: "subscription",
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix: "a8",
    ref: "ref-a8",
    label: "CLIProxyAPI",
  },
  account: { provider: "anthropic", profileSource: "oauth", email: "alex@g1.example.com", planLabel: "Claude Max", fetchedAt: 1 },
};

const UNPLACED_ROUTER_2 = {
  id: "anthropic:via:cliproxy:a9",
  provider: "anthropic",
  source: "profile",
  type: "oauth",
  accountKind: "subscription",
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix: "a9",
    ref: "ref-a9",
    label: "CLIProxyAPI",
  },
  account: { provider: "anthropic", profileSource: "oauth", email: "maya@g1.example.com", planLabel: "Claude Max", fetchedAt: 1 },
};

const HELD_OUT_DIRECT = {
  id: "openai:held-out",
  provider: "openai",
  source: "profile",
  type: "api_key",
  accountKind: "api",
  customName: "Held OpenAI Key",
};

type PoolStub = {
  id: string;
  name: string;
  isDefault: boolean;
  accountOrder: string[];
  disabledKinds?: Record<string, true>;
  strategy: { kind: "inherit" };
  accountCount: number;
  readyCount?: number;
};

function setupGateway(opts: {
  providers: Array<Record<string, unknown>>;
  pools: PoolStub[];
  unpooledProfileIds: string[];
  onPoolsUpdate?: (params: Record<string, unknown>) => Promise<{ ok: boolean; payload?: unknown; error?: { message: string } }>;
}) {
  const poolsState = opts.pools.map((pool) => ({ ...pool, accountOrder: [...pool.accountOrder] }));
  let unpooledState = [...opts.unpooledProfileIds];

  state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    switch (method) {
      case "onboard.status":
        return { ok: true, payload: { providers: opts.providers, accountOrder: {} } };
      case "config.get":
        return { ok: true, payload: { config: {} } };
      case "providers.available":
        return { ok: true, payload: { providers: [] } };
      case "providers.usedFor":
        return {
          ok: true,
          payload: {
            profileId: String(params?.profileId ?? ""),
            stepOpen: false,
            rows: [{ kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false, position: 1 }],
          },
        };
      case "routers.panel.status":
        return { ok: true, payload: { supported: true, ready: true, links: {} } };
      case "routing.profiles.list":
        return { ok: true, payload: { profiles: [] } };
      case "models.purposes":
        return { ok: true, payload: { revision: 1, purposes: {} } };
      case "pools.list":
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            agentPools: {},
            unpooledProfileIds: [...unpooledState],
            pools: poolsState.map((pool) => ({
              ...pool,
              accountOrder: [...pool.accountOrder],
              accountCount: pool.accountOrder.length,
              readyCount: pool.accountOrder.length,
            })),
          },
        };
      case "pools.update": {
        if (opts.onPoolsUpdate) {
          return opts.onPoolsUpdate(params ?? {});
        }
        const id = String(params?.id ?? "");
        const target = poolsState.find((pool) => pool.id === id);
        if (!target) return { ok: false, error: { message: "Pool not found." } };
        if (Array.isArray(params?.accountOrder)) {
          target.accountOrder = params.accountOrder.filter((entry): entry is string => typeof entry === "string");
          const placed = new Set(poolsState.flatMap((pool) => pool.accountOrder));
          unpooledState = unpooledState.filter((profileId) => !placed.has(profileId));
        }
        return {
          ok: true,
          payload: {
            pool: {
              ...target,
              accountOrder: [...target.accountOrder],
              accountCount: target.accountOrder.length,
            },
          },
        };
      }
      default:
        return { ok: true, payload: {} };
    }
  });
}

function renderAccountsPage() {
  return render(
    <MemoryRouter initialEntries={["/admin/accounts"]}>
      <ProviderAddTriggerProvider>
        <ProvidersSection />
      </ProviderAddTriggerProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
});

afterEach(() => cleanup());

describe("listAccountPools unpooledProfileIds parsing", () => {
  it("parses deduplicated non-empty unpooledProfileIds and defaults to [] when absent", async () => {
    const withUnpooled = await listAccountPools({
      request: vi.fn(async () => ({
        type: "res" as const,
        id: "1",
        ok: true,
        payload: {
          defaultPoolId: "default",
          pools: [{ id: "default", name: "Default Pool", isDefault: true, accountOrder: [], strategy: { kind: "inherit" } }],
          unpooledProfileIds: [" anthropic:via:cliproxy:a8 ", "", "anthropic:via:cliproxy:a8", "anthropic:via:cliproxy:a9"],
        },
      })),
    });
    expect(withUnpooled.unpooledProfileIds).toEqual(["anthropic:via:cliproxy:a8", "anthropic:via:cliproxy:a9"]);

    const withoutField = await listAccountPools({
      request: vi.fn(async () => ({
        type: "res" as const,
        id: "2",
        ok: true,
        payload: {
          defaultPoolId: "default",
          pools: [{ id: "default", name: "Default Pool", isDefault: true, accountOrder: [], strategy: { kind: "inherit" } }],
        },
      })),
    });
    expect(withoutField.unpooledProfileIds).toEqual([]);
  });
});

describe("Accounts & Pools unplaced router accounts (T-1215)", () => {
  it("renders nothing on single-pool installs even when unpooledProfileIds is non-empty", async () => {
    setupGateway({
      providers: [ROUTER_LOCAL, DEFAULT_CLAUDE, UNPLACED_ROUTER_1],
      pools: [
        { id: "default", name: "Default Pool", isDefault: true, accountOrder: [DEFAULT_CLAUDE.id], strategy: { kind: "inherit" }, accountCount: 1 },
      ],
      unpooledProfileIds: [UNPLACED_ROUTER_1.id],
    });

    renderAccountsPage();
    await screen.findByText("Studio Claude");
    expect(document.querySelector("[data-unpooled-accounts]")).toBeNull();
  });

  it("renders nothing on multi-pool installs when there are no unplaced accounts", async () => {
    setupGateway({
      providers: [ROUTER_LOCAL, DEFAULT_CLAUDE, G1_CLAUDE],
      pools: [
        { id: "default", name: "Default Pool", isDefault: true, accountOrder: [DEFAULT_CLAUDE.id], strategy: { kind: "inherit" }, accountCount: 1 },
        { id: "g1", name: "G1", isDefault: false, accountOrder: [G1_CLAUDE.id], strategy: { kind: "inherit" }, accountCount: 1 },
      ],
      unpooledProfileIds: [],
    });

    renderAccountsPage();
    await screen.findByText("Studio Claude");
    expect(document.querySelector('[data-pool-tab="g1"]')).not.toBeNull();
    expect(document.querySelector("[data-unpooled-accounts]")).toBeNull();
  });

  it("shows one unplaced router account with calm info notice and disabled Add until a pool is chosen", async () => {
    setupGateway({
      providers: [ROUTER_LOCAL, DEFAULT_CLAUDE, G1_CLAUDE, UNPLACED_ROUTER_1],
      pools: [
        { id: "default", name: "Default Pool", isDefault: true, accountOrder: [DEFAULT_CLAUDE.id], strategy: { kind: "inherit" }, accountCount: 1 },
        { id: "g1", name: "G1", isDefault: false, accountOrder: [G1_CLAUDE.id], strategy: { kind: "inherit" }, accountCount: 1 },
      ],
      unpooledProfileIds: [UNPLACED_ROUTER_1.id],
    });

    renderAccountsPage();
    const notice = await screen.findByText("1 new router account is not in a pool yet, so no chat uses it.");
    expect(notice.closest("[data-notice]")?.getAttribute("data-notice")).toBe("info");

    const row = document.querySelector(`[data-unpooled-row="${UNPLACED_ROUTER_1.id}"]`) as HTMLElement;
    expect(row).not.toBeNull();
    expect(within(row).getByText("alex@g1.example.com")).toBeTruthy();
    expect(within(row).getByText("Claude · via CLIProxyAPI · Claude Max")).toBeTruthy();
    const addButton = within(row).getByRole("button", { name: "Add" }) as HTMLButtonElement;
    expect(addButton.disabled).toBe(true);
  });

  it("shows two unplaced router accounts and removes the placed row after choosing G1 and clicking Add", async () => {
    setupGateway({
      providers: [ROUTER_LOCAL, DEFAULT_CLAUDE, G1_CLAUDE, UNPLACED_ROUTER_1, UNPLACED_ROUTER_2],
      pools: [
        { id: "default", name: "Default Pool", isDefault: true, accountOrder: [DEFAULT_CLAUDE.id], strategy: { kind: "inherit" }, accountCount: 1 },
        { id: "g1", name: "G1", isDefault: false, accountOrder: [G1_CLAUDE.id], disabledKinds: { chat: true }, strategy: { kind: "inherit" }, accountCount: 1 },
      ],
      unpooledProfileIds: [UNPLACED_ROUTER_1.id, UNPLACED_ROUTER_2.id],
    });

    renderAccountsPage();
    await screen.findByText("2 new router accounts are not in a pool yet, so no chat uses them.");
    expect(document.querySelector(`[data-unpooled-row="${UNPLACED_ROUTER_1.id}"]`)).not.toBeNull();
    expect(document.querySelector(`[data-unpooled-row="${UNPLACED_ROUTER_2.id}"]`)).not.toBeNull();

    // Open pool picker for first unplaced account; even a pool with Chat off is selectable for placement.
    const picker = document.querySelector(`[data-unpooled-pool-picker="${UNPLACED_ROUTER_1.id}"]`) as HTMLButtonElement;
    fireEvent.click(picker);
    const g1Option = await screen.findByRole("option", { name: /G1/ });
    fireEvent.click(g1Option);

    const addBtn = document.querySelector(`[data-unpooled-add="${UNPLACED_ROUTER_1.id}"]`) as HTMLButtonElement;
    expect(addBtn.disabled).toBe(false);
    fireEvent.click(addBtn);

    await waitFor(() => {
      expect(document.querySelector(`[data-unpooled-row="${UNPLACED_ROUTER_1.id}"]`)).toBeNull();
    });
    expect(state.request).toHaveBeenCalledWith("pools.update", {
      id: "g1",
      accountOrder: [G1_CLAUDE.id, UNPLACED_ROUTER_1.id],
    });
    expect(state.toast.success).toHaveBeenCalledWith("Added alex@g1.example.com to G1.");
    await screen.findByText("1 new router account is not in a pool yet, so no chat uses it.");
    expect(document.querySelector(`[data-unpooled-row="${UNPLACED_ROUTER_2.id}"]`)).not.toBeNull();
  });

  it("uses general wording when a non-router held-out account is unplaced", async () => {
    setupGateway({
      providers: [ROUTER_LOCAL, DEFAULT_CLAUDE, G1_CLAUDE, HELD_OUT_DIRECT],
      pools: [
        { id: "default", name: "Default Pool", isDefault: true, accountOrder: [DEFAULT_CLAUDE.id], strategy: { kind: "inherit" }, accountCount: 1 },
        { id: "g1", name: "G1", isDefault: false, accountOrder: [G1_CLAUDE.id], strategy: { kind: "inherit" }, accountCount: 1 },
      ],
      unpooledProfileIds: [HELD_OUT_DIRECT.id],
    });

    renderAccountsPage();
    await screen.findByText("1 account is not in a pool yet, so no chat uses it.");
    expect(document.querySelector(`[data-unpooled-row="${HELD_OUT_DIRECT.id}"]`)).not.toBeNull();
  });

  it("hides the row while pools.update is in flight and restores it with an error notice if the save is refused", async () => {
    let resolveUpdate!: (value: { ok: boolean; error?: { message: string } }) => void;
    const pendingUpdate = new Promise<{ ok: boolean; error?: { message: string } }>((resolve) => {
      resolveUpdate = resolve;
    });

    setupGateway({
      providers: [ROUTER_LOCAL, DEFAULT_CLAUDE, G1_CLAUDE, UNPLACED_ROUTER_1],
      pools: [
        { id: "default", name: "Default Pool", isDefault: true, accountOrder: [DEFAULT_CLAUDE.id], strategy: { kind: "inherit" }, accountCount: 1 },
        { id: "g1", name: "G1", isDefault: false, accountOrder: [G1_CLAUDE.id], strategy: { kind: "inherit" }, accountCount: 1 },
      ],
      unpooledProfileIds: [UNPLACED_ROUTER_1.id],
      onPoolsUpdate: () => pendingUpdate,
    });

    renderAccountsPage();
    await screen.findByText("1 new router account is not in a pool yet, so no chat uses it.");

    fireEvent.click(document.querySelector(`[data-unpooled-pool-picker="${UNPLACED_ROUTER_1.id}"]`) as HTMLButtonElement);
    fireEvent.click(await screen.findByRole("option", { name: /G1/ }));
    const addBtn = document.querySelector(`[data-unpooled-add="${UNPLACED_ROUTER_1.id}"]`) as HTMLButtonElement;
    fireEvent.click(addBtn);

    // While saving: the row is gone optimistically and no error is shown.
    await waitFor(() => {
      expect(document.querySelector(`[data-unpooled-row="${UNPLACED_ROUTER_1.id}"]`)).toBeNull();
    });
    expect(state.toast.error).not.toHaveBeenCalled();

    // After the refused save: error names pool, account, and reason; row returns with Add disabled until a pool is picked again.
    resolveUpdate({ ok: false, error: { message: "Pool write refused by gateway." } });

    await waitFor(() => {
      expect(state.toast.error).toHaveBeenCalledWith(
        "Couldn't save G1 (Add alex@g1.example.com to G1): Pool write refused by gateway.",
      );
    });
    const restoredRow = await waitFor(() => {
      const row = document.querySelector(`[data-unpooled-row="${UNPLACED_ROUTER_1.id}"]`) as HTMLElement | null;
      expect(row).not.toBeNull();
      return row!;
    });
    const restoredAddBtn = restoredRow.querySelector(
      `[data-unpooled-add="${UNPLACED_ROUTER_1.id}"]`,
    ) as HTMLButtonElement;
    expect(restoredAddBtn).not.toBeNull();
    expect(restoredAddBtn.disabled).toBe(true);
    expect(state.toast.success).not.toHaveBeenCalled();

    // Choosing a pool again re-enables Add.
    fireEvent.click(restoredRow.querySelector(`[data-unpooled-pool-picker="${UNPLACED_ROUTER_1.id}"]`) as HTMLButtonElement);
    fireEvent.click(await screen.findByRole("option", { name: /G1/ }));
    expect(restoredAddBtn.disabled).toBe(false);
  });

  it('marks unplaced accounts as "Not in any pool" in the pool Add account popover', async () => {
    setupGateway({
      providers: [ROUTER_LOCAL, DEFAULT_CLAUDE, G1_CLAUDE, UNPLACED_ROUTER_1],
      pools: [
        { id: "default", name: "Default Pool", isDefault: true, accountOrder: [DEFAULT_CLAUDE.id], strategy: { kind: "inherit" }, accountCount: 1 },
        { id: "g1", name: "G1", isDefault: false, accountOrder: [G1_CLAUDE.id], strategy: { kind: "inherit" }, accountCount: 1 },
      ],
      unpooledProfileIds: [UNPLACED_ROUTER_1.id],
    });

    renderAccountsPage();
    await screen.findByText("Studio Claude");

    fireEvent.click(document.querySelector('[data-pool-tab="g1"]') as HTMLButtonElement);
    fireEvent.click(document.querySelector("[data-pool-add-account]") as HTMLButtonElement);

    const list = await waitFor(() => {
      const el = document.querySelector("[data-pool-add-accounts-list]") as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    const pill = list.querySelector(`[data-pool-account-unpooled="${UNPLACED_ROUTER_1.id}"]`);
    expect(pill?.textContent).toBe("Not in any pool");
    expect(list.querySelector(`[data-pool-account-unpooled="${DEFAULT_CLAUDE.id}"]`)).toBeNull();
    // Already-included G1 account is not offered again.
    expect(list.querySelector(`[data-pool-add-existing="${G1_CLAUDE.id}"]`)).toBeNull();

    // Order in Add account list: unpooled accounts first, then other connected accounts (including routers).
    const ids = [...list.querySelectorAll("[data-pool-add-existing]")].map((el) =>
      el.getAttribute("data-pool-add-existing"),
    );
    expect(ids).toEqual([UNPLACED_ROUTER_1.id, DEFAULT_CLAUDE.id, ROUTER_LOCAL.id]);
  });
});
