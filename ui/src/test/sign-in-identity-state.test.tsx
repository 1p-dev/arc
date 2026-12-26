/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HarnessSignInsSection } from "@/components/settings/machine-sign-in/HarnessSignInsSection";
import {
  confirmIdentityParamsOf,
  findExistingSignInForSeenEmail,
} from "@/components/settings/machine-sign-in/sign-in-identity-helpers";
import { PoolHarnessSignInsSection } from "@/components/settings/pools/PoolHarnessSignInsSection";
import type { AccountPool } from "@/gateway/accountPools";
import {
  createGatewayHarnessManagerSource,
  HarnessManagerSourceProvider,
  type MachineListItem,
  type MachineSignInRecord,
  type MachinesViewData,
} from "@/gateway/harnessManager";
import type { HarnessPoolView } from "@/gateway/harnessPool";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";

const state = vi.hoisted(() => {
  const request = vi.fn();
  const invalidateProviderUsage = vi.fn();
  const usageProviders: ProviderUsageSnapshot[] = [];
  return {
    request,
    invalidateProviderUsage,
    usageProviders,
    gateway: {
      status: "connected",
      request,
      on: vi.fn(() => () => {}),
    },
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
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => state.routing }));
vi.mock("@/gateway/providerUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerUsage")>()),
  invalidateProviderUsage: () => state.invalidateProviderUsage(),
  clearAccountCooldown: vi.fn(async () => undefined),
  subscribeProviderUsageRefresh: vi.fn(() => () => {}),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: 1_700_000_000_000, issues: [] }, loading: false }),
  useProviderUsage: () => ({
    data: { updatedAt: 1_700_000_000_000, providers: state.usageProviders },
    loading: false,
    refreshing: false,
    error: null,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useOptionalSiteAssist: () => null,
}));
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

import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { HarnessesOverviewTab } from "@/pages/admin/harnesses/HarnessesOverviewTab";

const FIXED_NOW = Date.UTC(2026, 11, 20, 12, 0, 0);

const SIGN_IN_HOME: MachineSignInRecord = {
  id: "ag:node-studio:home:agy-d1",
  storeId: "home:agy-d1",
  harness: "antigravity",
  machine: "studio-pc",
  nodeId: "node-studio",
  home: "agy-d1",
  storeKind: "default-posix",
  isolated: true,
  profileId: "google-antigravity:node-studio~agy-d1",
  customName: "Studio D1",
  signedIn: true,
  email: "alpha@example.com",
  plan: "Pro",
  probeStatus: "ok",
  agentIds: ["coder-1"],
  limitHitsToday: 0,
};

const SIGN_IN_DEFAULT: MachineSignInRecord = {
  id: "ag:node-studio:default",
  storeId: "default",
  harness: "antigravity",
  machine: "studio-pc",
  nodeId: "node-studio",
  storeKind: "default-posix",
  isolated: true,
  profileId: "google-antigravity:node-studio",
  customName: "Studio Default",
  signedIn: true,
  email: "default@example.com",
  plan: "Pro",
  probeStatus: "ok",
  agentIds: ["coder-2"],
  limitHitsToday: 0,
};

const SIGN_IN_OTHER: MachineSignInRecord = {
  id: "ag:node-laptop:home:agy-d2",
  storeId: "home:agy-d2",
  harness: "antigravity",
  machine: "laptop-2",
  nodeId: "node-laptop",
  home: "agy-d2",
  storeKind: "default-posix",
  isolated: true,
  profileId: "google-antigravity:node-laptop~agy-d2",
  customName: "Studio D2",
  signedIn: true,
  email: "beta@example.com",
  plan: "Ultra",
  probeStatus: "ok",
  agentIds: ["coder-3"],
  limitHitsToday: 0,
};

function makeUsageSnapshot(
  record: MachineSignInRecord,
  extra?: Partial<NonNullable<ProviderUsageSnapshot["signIn"]>>,
): ProviderUsageSnapshot {
  return {
    provider: record.harness,
    displayName: `Antigravity (${record.machine})`,
    profileId: record.profileId,
    accountLabel: record.customName ?? record.email ?? record.machine,
    plan: record.plan,
    windows: [],
    signIn: {
      harness: record.harness,
      nodeId: record.nodeId,
      ...(record.home ? { home: record.home } : {}),
      computerName: record.machine,
      ...(record.customName ? { customName: record.customName } : {}),
      agentIds: record.agentIds,
      email: record.email ?? undefined,
      ...extra,
    },
  };
}

const STUDIO_MACHINE: MachineListItem = {
  name: "studio-pc",
  kind: "sidekick",
  nodeId: "node-studio",
  displayName: "studio-pc",
  online: true,
  connectionState: "online",
  platform: "linux",
  osLabel: "Ubuntu 24.04",
  setup: [{ name: "antigravity", kind: "harness", installed: true, version: "1.5.30", checkedAt: FIXED_NOW }],
  notes: "",
  runningCount: 0,
  seatLimit: null,
};

const POOL_WITH_SIGN_INS: AccountPool = {
  id: "pool-team",
  name: "Team Pool",
  isDefault: false,
  strategy: { kind: "inherit" },
  accountOrder: [],
  accountCount: 0,
  allowedHarnessesPolicy: { mode: "all-compatible" },
  harnessSignIns: [
    {
      profileId: SIGN_IN_HOME.profileId!,
      provider: "google-antigravity",
      nodeId: SIGN_IN_HOME.nodeId,
      home: SIGN_IN_HOME.home,
      available: true,
      status: "signed-in",
    },
  ],
};

function makeHarnessesData(signIns: MachineSignInRecord[]): {
  views: Record<string, HarnessPoolView>;
  machinesData: MachinesViewData;
} {
  return {
    views: {
      antigravity: {
        harness: "antigravity",
        scope: "harness:antigravity",
        transportMode: "machine-signed-in",
        rule: null,
        onLimit: "fallover",
        list: [],
        pools: [],
        sessions: [],
        now: FIXED_NOW,
      },
    },
    machinesData: {
      now: FIXED_NOW,
      machinesSupported: true,
      signInsSupported: true,
      quotaSupported: false,
      machines: [STUDIO_MACHINE],
      unlistedComputers: [],
      signIns,
      quotaByKey: {},
      coderNames: {},
      endpointCodersByMachine: {},
      antigravityPoolView: null,
    },
  };
}

describe("Sign-in identity states and operator Confirm", () => {
  beforeEach(() => {
    state.request.mockReset();
    state.invalidateProviderUsage.mockReset();
    state.toast.success.mockReset();
    state.toast.error.mockReset();
    state.usageProviders.length = 0;
  });

  afterEach(() => {
    cleanup();
  });

  it("builds confirmIdentity params with home:<home> or default", () => {
    expect(
      confirmIdentityParamsOf(
        { harness: "antigravity", computerName: "studio-pc", home: "agy-d1" },
        SIGN_IN_HOME,
      ),
    ).toEqual({ harness: "antigravity", machine: "studio-pc", storeId: "home:agy-d1" });

    expect(
      confirmIdentityParamsOf(
        { harness: "antigravity", computerName: "studio-pc" },
        SIGN_IN_DEFAULT,
      ),
    ).toEqual({ harness: "antigravity", machine: "studio-pc", storeId: "default" });
  });

  it("renders no identity tag, details, or Confirm when none of the three fields is set", () => {
    const cleanSnapshot = makeUsageSnapshot(SIGN_IN_HOME);
    const { container } = render(
      <MemoryRouter>
        <HarnessSignInsSection
          signIns={[SIGN_IN_HOME]}
          quotaByKey={{}}
          usageSnapshots={[cleanSnapshot]}
          inRouter
          onRename={vi.fn(async () => {})}
          onConfirmIdentity={vi.fn()}
        />
      </MemoryRouter>,
    );

    expect(container.querySelector("[data-sign-in-identity-tag]")).toBeNull();
    expect(container.querySelector("[data-sign-in-identity-details]")).toBeNull();
    expect(container.querySelector("[data-sign-in-confirm]")).toBeNull();
    expect(screen.getByText("alpha@example.com")).toBeTruthy();
  });

  it.each([
    {
      stateName: "drift",
      extra: {
        identityDrift: { expected: "alpha@example.com", seen: "someone@example.com", since: FIXED_NOW },
      },
      tagText: "Different account",
      detailSubstring: "Chats started on the old account won't resume after you confirm: they'll offer a new session instead.",
      hasConfirm: true,
    },
    {
      stateName: "check",
      extra: { identityCheck: true as const },
      tagText: "Check this account",
      detailSubstring: "Arc hasn't checked which account this is yet.",
      hasConfirm: false,
    },
    {
      stateName: "rechecking",
      extra: { identityRecheckDue: true as const },
      tagText: "Rechecking",
      detailSubstring: "Restored from a backup. Arc checks who's signed in before the next start.",
      hasConfirm: false,
    },
  ])("renders $stateName on Accounts, a pool tab, and Harnesses with no em dashes or jargon", ({
    stateName,
    extra,
    tagText,
    detailSubstring,
    hasConfirm,
  }) => {
    const snap = makeUsageSnapshot(SIGN_IN_HOME, extra);

    // 1. Accounts (HarnessSignInsSection)
    const accountsRender = render(
      <MemoryRouter>
        <HarnessSignInsSection
          signIns={[SIGN_IN_HOME]}
          quotaByKey={{}}
          usageSnapshots={[snap]}
          inRouter
          onRename={vi.fn(async () => {})}
          onConfirmIdentity={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(accountsRender.container.querySelector(`[data-sign-in-identity-tag="${stateName}"]`)?.textContent).toContain(
      tagText,
    );
    expect(accountsRender.container.textContent).toContain(detailSubstring);
    expect(accountsRender.container.textContent).not.toContain("—");
    expect(accountsRender.container.textContent).not.toMatch(/\b(drift|anchor|probe|metadata)\b/i);
    expect(Boolean(accountsRender.container.querySelector("[data-sign-in-confirm]"))).toBe(hasConfirm);
    accountsRender.unmount();

    // 2. Pool tab (PoolHarnessSignInsSection)
    const poolRender = render(
      <MemoryRouter>
        <PoolHarnessSignInsSection
          pool={POOL_WITH_SIGN_INS}
          allSignIns={[SIGN_IN_HOME]}
          quotaByKey={{}}
          usageSnapshots={[snap]}
          onAddSignIn={vi.fn()}
          onRemoveSignIn={vi.fn()}
          onRenameSignIn={vi.fn(async () => {})}
          onConfirmIdentity={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(poolRender.container.querySelector(`[data-sign-in-identity-tag="${stateName}"]`)?.textContent).toContain(
      tagText,
    );
    expect(poolRender.container.textContent).toContain(detailSubstring);
    expect(Boolean(poolRender.container.querySelector("[data-sign-in-confirm]"))).toBe(hasConfirm);
    poolRender.unmount();

    // 3. Harnesses (HarnessesOverviewTab)
    state.usageProviders.push(snap);
    const { views, machinesData } = makeHarnessesData([SIGN_IN_HOME]);
    const harnessesRender = render(
      <MemoryRouter>
        <HarnessManagerSourceProvider value={createGatewayHarnessManagerSource(state.gateway as never)}>
          <HarnessesOverviewTab
            endpointIds={[]}
            views={views}
            loading={false}
            error={null}
            now={FIXED_NOW}
            reload={vi.fn(async () => {})}
            machinesData={machinesData}
            reloadMachines={vi.fn(async () => {})}
          />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );
    expect(harnessesRender.container.querySelector(`[data-sign-in-identity-tag="${stateName}"]`)?.textContent).toContain(
      tagText,
    );
    expect(harnessesRender.container.textContent).toContain(detailSubstring);
    expect(Boolean(harnessesRender.container.querySelector("[data-sign-in-confirm]"))).toBe(hasConfirm);
    harnessesRender.unmount();
  });

  it("names a plan that comes as a code on Accounts, a pool tab, and Harnesses", () => {
    const coded: MachineSignInRecord = { ...SIGN_IN_HOME, plan: "ultra-lite" };
    const { views, machinesData } = makeHarnessesData([coded]);
    const { container } = render(
      <MemoryRouter>
        <HarnessSignInsSection
          signIns={[coded]}
          quotaByKey={{}}
          usageSnapshots={[]}
          inRouter
          onRename={vi.fn(async () => {})}
        />
        <PoolHarnessSignInsSection
          pool={POOL_WITH_SIGN_INS}
          allSignIns={[coded]}
          quotaByKey={{}}
          usageSnapshots={[]}
          onAddSignIn={vi.fn()}
          onRemoveSignIn={vi.fn()}
          onRenameSignIn={vi.fn(async () => {})}
        />
        <HarnessManagerSourceProvider value={createGatewayHarnessManagerSource(state.gateway as never)}>
          <HarnessesOverviewTab
            endpointIds={[]}
            views={views}
            loading={false}
            error={null}
            now={FIXED_NOW}
            reload={vi.fn(async () => {})}
            machinesData={machinesData}
            reloadMachines={vi.fn(async () => {})}
          />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );
    const tags = [...container.querySelectorAll("[data-plan-tag]")].map((tag) => tag.textContent);
    expect(tags).toEqual(["Ultra Lite", "Ultra Lite", "Ultra Lite"]);
  });

  it("hides Confirm and names the existing sign-in when drift lands on another sign-in's email (same harness, any computer)", () => {
    const drifted = makeUsageSnapshot(SIGN_IN_HOME, {
      identityDrift: { expected: "alpha@example.com", seen: "beta@example.com", since: FIXED_NOW },
    });
    const existingOtherComputer = makeUsageSnapshot(SIGN_IN_OTHER);
    const differentHarnessSameEmail: ProviderUsageSnapshot = {
      ...existingOtherComputer,
      provider: "claude",
      profileId: "claude:node-laptop~other",
      signIn: {
        ...existingOtherComputer.signIn!,
        harness: "claude",
        customName: "Other Harness",
      },
    };

    // Another computer, same harness -> matches and returns "Studio D2"
    expect(findExistingSignInForSeenEmail([drifted, existingOtherComputer], drifted)).toBe("Studio D2");
    // Different harness with same email -> does not match
    expect(findExistingSignInForSeenEmail([drifted, differentHarnessSameEmail], drifted)).toBeNull();

    // Accounts row
    const accountsRender = render(
      <MemoryRouter>
        <HarnessSignInsSection
          signIns={[SIGN_IN_HOME, SIGN_IN_OTHER]}
          quotaByKey={{}}
          usageSnapshots={[drifted, existingOtherComputer]}
          inRouter
          onRename={vi.fn(async () => {})}
          onSignInAgain={vi.fn()}
          onConfirmIdentity={vi.fn()}
        />
      </MemoryRouter>,
    );
    const row = accountsRender.container.querySelector(`[data-harness-sign-in-row="${SIGN_IN_HOME.profileId}"]`)!;
    expect(row.textContent).toContain("beta@example.com is already Studio D2.");
    expect(row.textContent).toContain("Sign the expected account in again here.");
    expect(row.querySelector("[data-sign-in-confirm]")).toBeNull();
    expect(row.querySelector(`[data-harness-sign-in-reauth="${SIGN_IN_HOME.id}"]`)).not.toBeNull();
    accountsRender.unmount();

    // Pool tab row
    const poolRender = render(
      <MemoryRouter>
        <PoolHarnessSignInsSection
          pool={POOL_WITH_SIGN_INS}
          allSignIns={[SIGN_IN_HOME, SIGN_IN_OTHER]}
          quotaByKey={{}}
          usageSnapshots={[drifted, existingOtherComputer]}
          onAddSignIn={vi.fn()}
          onRemoveSignIn={vi.fn()}
          onRenameSignIn={vi.fn(async () => {})}
          onSignInAgain={vi.fn()}
          onConfirmIdentity={vi.fn()}
        />
      </MemoryRouter>,
    );
    const poolRow = poolRender.container.querySelector(`[data-pool-signin-row="${SIGN_IN_HOME.profileId}"]`)!;
    expect(poolRow.textContent).toContain("beta@example.com is already Studio D2.");
    expect(poolRow.querySelector("[data-sign-in-confirm]")).toBeNull();
    poolRender.unmount();

    // Harnesses row
    state.usageProviders.push(drifted, existingOtherComputer);
    const { views, machinesData } = makeHarnessesData([SIGN_IN_HOME]);
    const harnessesRender = render(
      <MemoryRouter>
        <HarnessManagerSourceProvider value={createGatewayHarnessManagerSource(state.gateway as never)}>
          <HarnessesOverviewTab
            endpointIds={[]}
            views={views}
            loading={false}
            error={null}
            now={FIXED_NOW}
            reload={vi.fn(async () => {})}
            machinesData={machinesData}
            reloadMachines={vi.fn(async () => {})}
          />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );
    const harnessRow = harnessesRender.container.querySelector(`[data-harness-instance-signin="${SIGN_IN_HOME.id}"]`)!;
    expect(harnessRow.textContent).toContain("beta@example.com is already Studio D2.");
    expect(harnessRow.querySelector("[data-sign-in-confirm]")).toBeNull();
    harnessesRender.unmount();
  });

  it("sends confirmIdentity with home:<home> and default storeId and refetches usage.status on success", async () => {
    const reloadMachines = vi.fn(async () => {});
    const driftedHome = makeUsageSnapshot(SIGN_IN_HOME, {
      identityDrift: { expected: "alpha@example.com", seen: "someone@example.com", since: FIXED_NOW },
    });
    const driftedDefault = makeUsageSnapshot(SIGN_IN_DEFAULT, {
      identityDrift: { expected: "default@example.com", seen: "another@example.com", since: FIXED_NOW },
    });
    state.usageProviders.push(driftedHome, driftedDefault);

    state.request.mockImplementation(async (method: string) => {
      if (method === "harnesses.signIns.confirmIdentity") {
        return { type: "res", id: "1", ok: true, payload: { ok: true } };
      }
      return { type: "res", id: "2", ok: true, payload: {} };
    });

    const { views, machinesData } = makeHarnessesData([SIGN_IN_HOME, SIGN_IN_DEFAULT]);
    render(
      <MemoryRouter>
        <HarnessManagerSourceProvider value={createGatewayHarnessManagerSource(state.gateway as never)}>
          <HarnessesOverviewTab
            endpointIds={[]}
            views={views}
            loading={false}
            error={null}
            now={FIXED_NOW}
            reload={vi.fn(async () => {})}
            machinesData={machinesData}
            reloadMachines={reloadMachines}
          />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    const homeRow = document.querySelector(`[data-harness-instance-signin="${SIGN_IN_HOME.id}"]`) as HTMLElement;
    fireEvent.click(within(homeRow).getByRole("button", { name: /Confirm someone@example\.com/i }));

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("harnesses.signIns.confirmIdentity", {
        harness: "antigravity",
        machine: "studio-pc",
        storeId: "home:agy-d1",
      });
    });
    await waitFor(() => {
      expect(state.invalidateProviderUsage).toHaveBeenCalledTimes(1);
      expect(reloadMachines).toHaveBeenCalledTimes(1);
    });

    const defaultRow = document.querySelector(`[data-harness-instance-signin="${SIGN_IN_DEFAULT.id}"]`) as HTMLElement;
    fireEvent.click(within(defaultRow).getByRole("button", { name: /Confirm another@example\.com/i }));

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("harnesses.signIns.confirmIdentity", {
        harness: "antigravity",
        machine: "studio-pc",
        storeId: "default",
      });
    });
    expect(state.invalidateProviderUsage).toHaveBeenCalledTimes(2);
  });

  it("shows exact refusal message with Refresh only for nothing_seen, and no Refresh for other codes", async () => {
    const nothingSeenMessage =
      "No status read on studio-pc has shown who is signed in there yet: refresh its sign-in status first, then confirm.";
    const operatorOnlyMessage =
      "Confirming which account a machine sign-in is requires the operator's own connection.";

    const driftedHome = makeUsageSnapshot(SIGN_IN_HOME, {
      identityDrift: { expected: "alpha@example.com", seen: "someone@example.com", since: FIXED_NOW },
    });
    const driftedDefault = makeUsageSnapshot(SIGN_IN_DEFAULT, {
      identityDrift: { expected: "default@example.com", seen: "another@example.com", since: FIXED_NOW },
    });
    state.usageProviders.push(driftedHome, driftedDefault);

    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.signIns.confirmIdentity") {
        if (params?.storeId === "home:agy-d1") {
          return {
            type: "res",
            id: "1",
            ok: false,
            payload: { code: "nothing_seen" },
            error: { code: "INVALID_REQUEST", message: nothingSeenMessage },
          };
        }
        return {
          type: "res",
          id: "2",
          ok: false,
          payload: { code: "needs_operator_confirmation", requiresConfirmation: true },
          error: { code: "INVALID_REQUEST", message: operatorOnlyMessage },
        };
      }
      if (method === "harnesses.signIns.refresh") {
        return { type: "res", id: "3", ok: true, payload: { now: FIXED_NOW, harness: "antigravity", signIns: [] } };
      }
      return { type: "res", id: "4", ok: true, payload: {} };
    });

    const { views, machinesData } = makeHarnessesData([SIGN_IN_HOME, SIGN_IN_DEFAULT]);
    render(
      <MemoryRouter>
        <HarnessManagerSourceProvider value={createGatewayHarnessManagerSource(state.gateway as never)}>
          <HarnessesOverviewTab
            endpointIds={[]}
            views={views}
            loading={false}
            error={null}
            now={FIXED_NOW}
            reload={vi.fn(async () => {})}
            machinesData={machinesData}
            reloadMachines={vi.fn(async () => {})}
          />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    // 1. nothing_seen -> exact message + Refresh button calling harnesses.signIns.refresh
    const homeRow = document.querySelector(`[data-harness-instance-signin="${SIGN_IN_HOME.id}"]`) as HTMLElement;
    fireEvent.click(within(homeRow).getByRole("button", { name: /Confirm someone@example\.com/i }));

    await waitFor(() => {
      expect(within(homeRow).getByRole("alert").textContent).toContain(nothingSeenMessage);
    });
    const refreshBtn = homeRow.querySelector(`[data-sign-in-confirm-refresh="${SIGN_IN_HOME.id}"]`) as HTMLElement;
    expect(refreshBtn).not.toBeNull();
    fireEvent.click(refreshBtn);

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("harnesses.signIns.refresh", {
        harness: "antigravity",
        machine: "studio-pc",
        storeId: "home:agy-d1",
      });
    });
    await waitFor(() => {
      expect(state.invalidateProviderUsage).toHaveBeenCalledTimes(1);
    });

    // 2. needs_operator_confirmation -> exact message, NO Refresh button
    const defaultRow = document.querySelector(`[data-harness-instance-signin="${SIGN_IN_DEFAULT.id}"]`) as HTMLElement;
    fireEvent.click(within(defaultRow).getByRole("button", { name: /Confirm another@example\.com/i }));

    await waitFor(() => {
      expect(within(defaultRow).getByRole("alert").textContent).toContain(operatorOnlyMessage);
    });
    expect(defaultRow.querySelector(`[data-sign-in-confirm-refresh="${SIGN_IN_DEFAULT.id}"]`)).toBeNull();
  });

  it("wires Confirm on Accounts (ProvidersSection) end-to-end and refetches usage.status", async () => {
    const driftedHome = makeUsageSnapshot(SIGN_IN_HOME, {
      identityDrift: { expected: "alpha@example.com", seen: "someone@example.com", since: FIXED_NOW },
    });
    state.usageProviders.push(driftedHome);

    state.request.mockImplementation(async (method: string) => {
      if (method === "providers.list") {
        return { type: "res", id: "1", ok: true, payload: { providers: [], models: [] } };
      }
      if (method === "pools.list") {
        return {
          type: "res",
          id: "2",
          ok: true,
          payload: {
            pools: [{ id: "default", name: "Default Pool", isDefault: true, strategy: "priority", accountOrder: [] }],
          },
        };
      }
      if (method === "harnesses.signIns.list") {
        return {
          type: "res",
          id: "3",
          ok: true,
          payload: { now: FIXED_NOW, harness: "antigravity", signIns: [SIGN_IN_HOME] },
        };
      }
      if (method === "harnesses.quota.get") {
        return { type: "res", id: "4", ok: true, payload: { harness: "antigravity", now: FIXED_NOW, hold: { thresholdPercent: 15 }, machines: [] } };
      }
      if (method === "harnesses.signIns.confirmIdentity") {
        return { type: "res", id: "5", ok: true, payload: { ok: true } };
      }
      return { type: "res", id: "6", ok: true, payload: {} };
    });

    render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );

    const confirmBtn = await screen.findByRole("button", { name: /Confirm someone@example\.com for Studio D1/i });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("harnesses.signIns.confirmIdentity", {
        harness: "antigravity",
        machine: "studio-pc",
        storeId: "home:agy-d1",
      });
    });
    await waitFor(() => {
      expect(state.invalidateProviderUsage).toHaveBeenCalled();
    });
  });
});
