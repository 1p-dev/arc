/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountPool } from "@/gateway/accountPools";
import type { MachineSignInRecord } from "@/gateway/harnessManager";
import type { RoutingProfile } from "@/gateway/routingProfiles";
import type { ResponseFrame } from "@/gateway/types";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [] as string[], rules: [], lists: [] })),
      setTable: vi.fn(async () => undefined),
    },
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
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

import { ProvidersSection } from "@/components/settings/ProvidersSection";

const ACCOUNT_ALPHA = {
  id: "anthropic:alpha",
  provider: "anthropic",
  source: "profile",
  type: "oauth",
  accountKind: "subscription",
  customName: "Alpha Account",
};

const ACCOUNT_BETA = {
  id: "openai:beta",
  provider: "openai",
  source: "profile",
  type: "api_key",
  accountKind: "api",
  customName: "Beta Account",
};

const ACCOUNT_GAMMA = {
  id: "google-gemini:gamma",
  provider: "google-gemini",
  source: "profile",
  type: "api_key",
  accountKind: "api",
  customName: "Gamma Account",
};

const SIGN_IN_A: MachineSignInRecord = {
  id: "ag-w1",
  storeId: "home:agy-d1",
  harness: "antigravity",
  machine: "workstation-1",
  nodeId: "node-w1",
  home: "agy-d1",
  storeKind: "default-posix",
  isolated: true,
  profileId: "google-antigravity:node-w1~agy-d1",
  customName: "Workstation D1",
  signedIn: true,
  email: "dev1@example.com",
  probeStatus: "ok",
  agentIds: [],
  limitHitsToday: 0,
};

const SIGN_IN_B: MachineSignInRecord = {
  id: "ag-w2",
  storeId: "home:agy-d2",
  harness: "antigravity",
  machine: "workstation-2",
  nodeId: "node-w2",
  home: "agy-d2",
  storeKind: "default-posix",
  isolated: true,
  profileId: "google-antigravity:node-w2~agy-d2",
  customName: "Workstation D2",
  signedIn: true,
  email: "dev2@example.com",
  probeStatus: "ok",
  agentIds: [],
  limitHitsToday: 0,
};

const PROFILES: RoutingProfile[] = [
  {
    id: "fast",
    label: "Fast",
    models: [],
    onLimit: "fallover",
    usedBy: { harnessAgents: [], agents: [], rules: [], default: false },
  },
  {
    id: "deep",
    label: "Deep",
    models: [],
    onLimit: "fallover",
    usedBy: { harnessAgents: [], agents: [], rules: [], default: false },
  },
];

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let frameSeq = 0;

function okFrame(payload: unknown): ResponseFrame {
  frameSeq += 1;
  return {
    type: "res",
    id: `req-${frameSeq}`,
    ok: true,
    payload,
  };
}

function errorFrame(code: string, message: string, details?: Record<string, unknown>): ResponseFrame {
  frameSeq += 1;
  return {
    type: "res",
    id: `req-${frameSeq}`,
    ok: false,
    error: {
      code,
      message,
      ...(details ? { details: details as NonNullable<ResponseFrame["error"]>["details"] } : {}),
    },
  };
}

function conflictFrame(freshPool: AccountPool, message?: string): ResponseFrame {
  return errorFrame(
    "pool_conflict",
    message ?? "This pool changed since it was loaded. Reload the pool and try saving again.",
    {
      poolId: freshPool.id,
      currentRevision: freshPool.revision ?? null,
      pool: freshPool,
    },
  );
}

function makePool(overrides: Partial<AccountPool> & { id: string; name: string }): AccountPool {
  const accountOrder = overrides.accountOrder ?? [ACCOUNT_ALPHA.id];
  return {
    isDefault: overrides.id === "default",
    revision: "rev-1",
    accountOrder,
    accountCount: overrides.accountCount ?? accountOrder.length,
    strategy: { kind: "inherit" },
    allowedHarnessesPolicy: { mode: "all-compatible" },
    ...overrides,
  };
}

function mountPools(opts: {
  pools: AccountPool[];
  providers?: Array<Record<string, unknown>>;
  signIns?: MachineSignInRecord[];
  profiles?: RoutingProfile[];
  unpooledProfileIds?: string[];
  poolsSupported?: boolean;
  onUpdate?: (params: Record<string, unknown>, callNumber: number) => Promise<ResponseFrame> | ResponseFrame;
  onRemoveAccount?: (params: Record<string, unknown>, callNumber: number) => Promise<ResponseFrame> | ResponseFrame;
}) {
  const updateCalls: Array<Record<string, unknown>> = [];
  const removeAccountCalls: Array<Record<string, unknown>> = [];
  let poolsListCalls = 0;
  const poolsRef = { current: opts.pools.map((p) => ({ ...p })) };

  state.request.mockImplementation(
    async (method: string, params?: Record<string, unknown>): Promise<ResponseFrame> => {
      if (method === "onboard.status") {
        return okFrame({ providers: opts.providers ?? [ACCOUNT_ALPHA, ACCOUNT_BETA, ACCOUNT_GAMMA] });
      }
      if (method === "config.get") return okFrame({ config: {} });
      if (method === "providers.available") return okFrame({ providers: [] });
      if (method === "routing.profiles.list") return okFrame({ profiles: opts.profiles ?? PROFILES });
      if (method === "models.purposes") return okFrame({ revision: 1, purposes: {} });
      if (method === "apikeys.list") return okFrame({ keys: [] });
      if (method === "harnesses.signIns.list") {
        return okFrame({ now: Date.now(), harness: "antigravity", signIns: opts.signIns ?? [SIGN_IN_A, SIGN_IN_B] });
      }
      if (method === "harnesses.quota.get") {
        return okFrame({ harness: "antigravity", now: Date.now(), hold: { thresholdPercent: 3 }, machines: [] });
      }
      if (method === "harnesses.pool.get") {
        return okFrame({ harness: params?.harness, transportMode: "endpoint-routed", poolId: "default" });
      }
      if (method === "pools.list") {
        poolsListCalls += 1;
        if (opts.poolsSupported === false) {
          return errorFrame("method_not_found", "Unknown method: pools.list");
        }
        return okFrame({
          defaultPoolId: "default",
          agentPools: {},
          unpooledProfileIds: opts.unpooledProfileIds ?? [],
          pools: poolsRef.current,
        });
      }
      if (method === "pools.update") {
        const callParams = params ?? {};
        updateCalls.push(callParams);
        if (opts.onUpdate) {
          return opts.onUpdate(callParams, updateCalls.length);
        }
        return okFrame({ pool: poolsRef.current[0] });
      }
      if (method === "pools.removeAccount") {
        const callParams = params ?? {};
        removeAccountCalls.push(callParams);
        if (opts.onRemoveAccount) {
          return opts.onRemoveAccount(callParams, removeAccountCalls.length);
        }
        return okFrame({ removedFrom: [String(callParams.poolId ?? "studio")] });
      }
      if (method === "providers.setAccountOrder") {
        return okFrame({ ok: true });
      }
      return okFrame({});
    },
  );

  const rendered = render(
    <MemoryRouter>
      <ProvidersSection />
    </MemoryRouter>,
  );

  return { ...rendered, updateCalls, removeAccountCalls, poolsRef, getPoolsListCalls: () => poolsListCalls };
}

async function openPoolTab(container: HTMLElement, poolId: string): Promise<void> {
  await waitFor(() => expect(container.querySelector(`[data-pool-tab="${poolId}"]`)).not.toBeNull());
  fireEvent.click(container.querySelector(`[data-pool-tab="${poolId}"]`)!);
  await waitFor(() => expect(container.querySelector(`[data-pool-editor="${poolId}"]`)).not.toBeNull());
}

async function openPoolAdvanced(container: HTMLElement, poolId: string): Promise<void> {
  await openPoolTab(container, poolId);
  await waitFor(() => expect(container.querySelector(`[data-pool-advanced="${poolId}"]`)).not.toBeNull());
  fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
  await waitFor(() => expect(container.querySelector("[data-pool-capabilities-grid]")).not.toBeNull());
}

function kindSwitch(container: HTMLElement, kind: string): HTMLButtonElement {
  const el = container.querySelector(`[data-pool-kind-switch="${kind}"]`);
  expect(el).not.toBeNull();
  return el as HTMLButtonElement;
}

beforeEach(() => {
  frameSeq = 0;
  state.request.mockReset();
  state.routing.getTable.mockClear();
  state.routing.setTable.mockClear();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.toast.info.mockReset();
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => cleanup());

describe("Shared per-pool save queue", () => {
  it("keeps a capability switch click made straight after typing a new pool name", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({ id: "studio", name: "Studio", revision: "rev-1" }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolAdvanced(container, "studio");

    const nameInput = container.querySelector("[data-pool-advanced-name]") as HTMLInputElement;
    const webSearch = kindSwitch(container, "web-search");

    // Drive like a person: focus name input, type a new name, then press on the capability switch.
    nameInput.focus();
    fireEvent.change(nameInput, { target: { value: "Studio Prime" } });

    fireEvent.pointerDown(webSearch);
    fireEvent.mouseDown(webSearch);
    fireEvent.blur(nameInput, { relatedTarget: webSearch });
    webSearch.focus();

    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      id: "studio",
      name: "Studio Prime",
      expectedRevision: "rev-1",
    });

    // Release and click on the switch while the rename save is still in flight.
    fireEvent.pointerUp(webSearch);
    fireEvent.mouseUp(webSearch);
    fireEvent.click(webSearch);

    expect(webSearch.disabled).toBe(false);
    expect(webSearch.getAttribute("aria-checked")).toBe("false");

    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({ id: "studio", name: "Studio Prime", revision: "rev-2" }),
        }),
      );
    });

    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      disabledKinds: { "web-search": true },
      expectedRevision: "rev-2",
    });

    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio Prime",
            revision: "rev-3",
            disabledKinds: { "web-search": true },
          }),
        }),
      );
    });

    await waitFor(() => expect(state.toast.success).toHaveBeenCalledTimes(1));
    expect(webSearch.getAttribute("aria-checked")).toBe("false");
  });

  it("keeps a second capability switch click made while the first saves and drops clicks that cancel out", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({ id: "studio", name: "Studio", revision: "rev-1" }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolAdvanced(container, "studio");

    const webSearch = kindSwitch(container, "web-search");
    const imageGen = kindSwitch(container, "image-generation");
    const transcription = kindSwitch(container, "transcription");

    // Click 1 starts save #1.
    fireEvent.click(webSearch);
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      id: "studio",
      disabledKinds: { "web-search": true },
      expectedRevision: "rev-1",
    });

    // Click 2 queues while save #1 runs; Click 3+4 toggle transcription off and back on (cancels out).
    expect(imageGen.disabled).toBe(false);
    fireEvent.click(imageGen);
    fireEvent.click(transcription);
    expect(transcription.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(transcription);
    expect(transcription.getAttribute("aria-checked")).toBe("true");
    expect(imageGen.getAttribute("aria-checked")).toBe("false");
    expect(updateCalls).toHaveLength(1);

    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            disabledKinds: { "web-search": true },
          }),
        }),
      );
    });

    // Only image-generation is sent next (transcription cancelled out cleanly).
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      disabledKinds: { "web-search": true, "image-generation": true },
      expectedRevision: "rev-2",
    });

    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-3",
            disabledKinds: { "web-search": true, "image-generation": true },
          }),
        }),
      );
    });

    await waitFor(() => expect(state.toast.success).toHaveBeenCalledTimes(1));
    expect(updateCalls).toHaveLength(2);
    expect(webSearch.getAttribute("aria-checked")).toBe("false");
    expect(imageGen.getAttribute("aria-checked")).toBe("false");
    expect(transcription.getAttribute("aria-checked")).toBe("true");
  });

  it("queues rapid sign-in add and remove clicks in order", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({ id: "studio", name: "Studio", revision: "rev-1", harnessSignIns: [] }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolTab(container, "studio");

    // Add sign-in A -> starts save #1, immediately shows sign-in A.
    fireEvent.click(container.querySelector("[data-pool-add-signin-trigger]")!);
    fireEvent.click(document.querySelector(`[data-pool-add-signin-option="${SIGN_IN_A.profileId}"]`)!);
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      id: "studio",
      harnessSignInRefs: [SIGN_IN_A.profileId],
      expectedRevision: "rev-1",
    });
    expect(container.querySelector(`[data-pool-signin-row="${SIGN_IN_A.profileId}"]`)).not.toBeNull();

    // Add sign-in B while save #1 runs -> immediately shows sign-in B and queues behind save #1.
    const addTrigger = container.querySelector("[data-pool-add-signin-trigger]") as HTMLButtonElement;
    expect(addTrigger.disabled).toBe(false);
    fireEvent.click(addTrigger);
    fireEvent.click(document.querySelector(`[data-pool-add-signin-option="${SIGN_IN_B.profileId}"]`)!);
    expect(container.querySelector(`[data-pool-signin-row="${SIGN_IN_B.profileId}"]`)).not.toBeNull();
    expect(updateCalls).toHaveLength(1);

    const refA = {
      profileId: SIGN_IN_A.profileId!,
      provider: "google-antigravity",
      nodeId: SIGN_IN_A.nodeId,
      home: SIGN_IN_A.home,
      status: "signed-in" as const,
      available: true,
    };
    const refB = {
      profileId: SIGN_IN_B.profileId!,
      provider: "google-antigravity",
      nodeId: SIGN_IN_B.nodeId,
      home: SIGN_IN_B.home,
      status: "signed-in" as const,
      available: true,
    };

    await act(async () => {
      flights[0].resolve(okFrame({ pool: makePool({ id: "studio", name: "Studio", revision: "rev-2", harnessSignIns: [refA] }) }));
    });
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      harnessSignInRefs: [SIGN_IN_A.profileId, SIGN_IN_B.profileId],
      expectedRevision: "rev-2",
    });
    await act(async () => {
      flights[1].resolve(
        okFrame({ pool: makePool({ id: "studio", name: "Studio", revision: "rev-3", harnessSignIns: [refA, refB] }) }),
      );
    });

    // Now remove both sign-ins quickly while save #3 runs.
    fireEvent.click(container.querySelector(`[data-pool-signin-remove="${SIGN_IN_A.profileId}"]`)!);
    await waitFor(() => expect(updateCalls).toHaveLength(3));
    expect(updateCalls[2]).toEqual({
      id: "studio",
      harnessSignInRefs: [SIGN_IN_B.profileId],
      expectedRevision: "rev-3",
    });

    const removeB = container.querySelector(`[data-pool-signin-remove="${SIGN_IN_B.profileId}"]`) as HTMLButtonElement;
    expect(removeB.disabled).toBe(false);
    fireEvent.click(removeB);
    expect(container.querySelector(`[data-pool-signin-row="${SIGN_IN_B.profileId}"]`)).toBeNull();

    await act(async () => {
      flights[2].resolve(okFrame({ pool: makePool({ id: "studio", name: "Studio", revision: "rev-4", harnessSignIns: [refB] }) }));
    });
    await waitFor(() => expect(updateCalls).toHaveLength(4));
    expect(updateCalls[3]).toEqual({
      id: "studio",
      harnessSignInRefs: null,
      expectedRevision: "rev-4",
    });
    await act(async () => {
      flights[3].resolve(okFrame({ pool: makePool({ id: "studio", name: "Studio", revision: "rev-5", harnessSignIns: [] }) }));
    });
    expect(container.querySelector("[data-pool-signins-empty]")).not.toBeNull();
  });

  it("queues routing strategy, routing profile, and account placement changes during a slow save", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({ id: "studio", name: "Studio", revision: "rev-1" }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolAdvanced(container, "studio");

    // Pick "Use a routing profile" (defaults to "fast") -> starts save #1.
    fireEvent.click(container.querySelector("[data-pool-strategy-select]")!);
    fireEvent.click(await screen.findByRole("option", { name: "Use a routing profile" }));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      id: "studio",
      strategy: { kind: "profile", profileId: "fast" },
      expectedRevision: "rev-1",
    });

    // While save #1 runs, switch the profile to "Deep" AND change placement to "Fill".
    const profileSelect = await waitFor(() => {
      const el = container.querySelector("[data-pool-profile-select]") as HTMLButtonElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(profileSelect.disabled).toBe(false);
    fireEvent.click(profileSelect);
    fireEvent.click(await screen.findByRole("option", { name: "Deep" }));

    const placementSelect = container.querySelector("[data-pool-placement-select]") as HTMLButtonElement;
    expect(placementSelect.disabled).toBe(false);
    fireEvent.click(placementSelect);
    fireEvent.click(await screen.findByRole("option", { name: "Fill (use order first)" }));

    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            strategy: { kind: "profile", profileId: "fast" },
          }),
        }),
      );
    });

    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      strategy: { kind: "profile", profileId: "deep" },
      expectedRevision: "rev-2",
    });

    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-3",
            strategy: { kind: "profile", profileId: "deep" },
          }),
        }),
      );
    });

    await waitFor(() => expect(updateCalls).toHaveLength(3));
    expect(updateCalls[2]).toEqual({
      id: "studio",
      placement: "fill",
      expectedRevision: "rev-3",
    });

    await act(async () => {
      flights[2].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-4",
            strategy: { kind: "profile", profileId: "deep" },
            placement: "fill",
          }),
        }),
      );
    });

    await waitFor(() => expect(state.toast.success).toHaveBeenCalledTimes(1));
  });

  it("queues rapid Add account clicks and back-to-back account reorders in order", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id, ACCOUNT_GAMMA.id],
        }),
        makePool({ id: "studio", name: "Studio", revision: "rev-1", accountOrder: [ACCOUNT_ALPHA.id] }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolTab(container, "studio");

    // Add Beta -> save #1 starts, Beta immediately appears.
    fireEvent.click(container.querySelector("[data-pool-add-account]")!);
    fireEvent.click(document.querySelector(`[data-pool-add-existing="${ACCOUNT_BETA.id}"]`)!);
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      id: "studio",
      accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
      expectedRevision: "rev-1",
    });

    // While save #1 runs, add Gamma -> Gamma immediately appears and queues.
    fireEvent.click(container.querySelector("[data-pool-add-account]")!);
    fireEvent.click(document.querySelector(`[data-pool-add-existing="${ACCOUNT_GAMMA.id}"]`)!);
    expect(container.querySelector(`[data-routing-row="${ACCOUNT_GAMMA.id}"]`)).not.toBeNull();

    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({ id: "studio", name: "Studio", revision: "rev-2", accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id] }),
        }),
      );
    });
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id, ACCOUNT_GAMMA.id],
      expectedRevision: "rev-2",
    });
    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-3",
            accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id, ACCOUNT_GAMMA.id],
          }),
        }),
      );
    });

    // Two rapid account moves while move #1 is still saving: move Gamma up once, then move Gamma up again.
    const gammaGrip = screen.getByRole("button", { name: /Reorder Gamma Account/i });
    fireEvent.keyDown(gammaGrip, { key: "ArrowUp", altKey: true });
    await waitFor(() => expect(updateCalls).toHaveLength(3));
    expect(updateCalls[2]).toEqual({
      id: "studio",
      accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_GAMMA.id, ACCOUNT_BETA.id],
      expectedRevision: "rev-3",
    });

    // Immediately move Gamma up again while save #3 is in flight.
    const gammaGripAfterFirst = screen.getByRole("button", { name: /Reorder Gamma Account/i });
    fireEvent.keyDown(gammaGripAfterFirst, { key: "ArrowUp", altKey: true });
    const projectedRows = [...container.querySelectorAll("[data-routing-row]")].map((el) =>
      el.getAttribute("data-routing-row"),
    );
    expect(projectedRows).toEqual([ACCOUNT_GAMMA.id, ACCOUNT_ALPHA.id, ACCOUNT_BETA.id]);

    await act(async () => {
      flights[2].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-4",
            accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_GAMMA.id, ACCOUNT_BETA.id],
          }),
        }),
      );
    });

    await waitFor(() => expect(updateCalls).toHaveLength(4));
    expect(updateCalls[3]).toEqual({
      id: "studio",
      accountOrder: [ACCOUNT_GAMMA.id, ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
      expectedRevision: "rev-4",
    });

    await act(async () => {
      flights[3].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-5",
            accountOrder: [ACCOUNT_GAMMA.id, ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
          }),
        }),
      );
    });
    expect(container.querySelector('[data-pool-conflict-banner="studio"]')).toBeNull();
  });

  it("queues two unpooled accounts added quickly to the same pool with chained revisions", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1", accountOrder: [ACCOUNT_ALPHA.id] }),
        makePool({ id: "studio", name: "Studio", revision: "rev-1", accountOrder: [ACCOUNT_ALPHA.id] }),
      ],
      unpooledProfileIds: [ACCOUNT_BETA.id, ACCOUNT_GAMMA.id],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await waitFor(() => expect(container.querySelector(`[data-unpooled-row="${ACCOUNT_BETA.id}"]`)).not.toBeNull());

    // Pick Studio for Beta and click Add -> starts save #1, Beta disappears from unpooled immediately.
    fireEvent.click(container.querySelector(`[data-unpooled-pool-picker="${ACCOUNT_BETA.id}"]`)!);
    fireEvent.click(await screen.findByRole("option", { name: /^Studio\b/i }));
    fireEvent.click(container.querySelector(`[data-unpooled-add="${ACCOUNT_BETA.id}"]`)!);
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      id: "studio",
      accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
      expectedRevision: "rev-1",
    });
    expect(container.querySelector(`[data-unpooled-row="${ACCOUNT_BETA.id}"]`)).toBeNull();

    // While save #1 is still in flight, pick Studio for Gamma and click Add.
    fireEvent.click(container.querySelector(`[data-unpooled-pool-picker="${ACCOUNT_GAMMA.id}"]`)!);
    fireEvent.click(await screen.findByRole("option", { name: /^Studio\b/i }));
    fireEvent.click(container.querySelector(`[data-unpooled-add="${ACCOUNT_GAMMA.id}"]`)!);
    expect(container.querySelector(`[data-unpooled-row="${ACCOUNT_GAMMA.id}"]`)).toBeNull();
    expect(updateCalls).toHaveLength(1);

    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({ id: "studio", name: "Studio", revision: "rev-2", accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id] }),
        }),
      );
    });

    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id, ACCOUNT_GAMMA.id],
      expectedRevision: "rev-2",
    });

    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-3",
            accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id, ACCOUNT_GAMMA.id],
          }),
        }),
      );
    });

    await waitFor(() => expect(state.toast.success).toHaveBeenCalledTimes(1));
    expect(container.querySelector("[data-unpooled-accounts]")).toBeNull();
  });

  it("queues mixed controls (capability switch, account move, and sign-in add) during one slow save", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
        }),
        makePool({
          id: "studio",
          name: "Studio",
          revision: "rev-1",
          accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
          harnessSignIns: [],
        }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolAdvanced(container, "studio");

    // 1. Toggle web-search off -> save #1 starts.
    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      id: "studio",
      disabledKinds: { "web-search": true },
      expectedRevision: "rev-1",
    });

    // 2. While save #1 is in flight, move Beta above Alpha.
    const betaGrip = screen.getByRole("button", { name: /Reorder Beta Account/i });
    fireEvent.keyDown(betaGrip, { key: "ArrowUp", altKey: true });

    // 3. Still while save #1 is in flight, add sign-in A.
    fireEvent.click(container.querySelector("[data-pool-add-signin-trigger]")!);
    fireEvent.click(document.querySelector(`[data-pool-add-signin-option="${SIGN_IN_A.profileId}"]`)!);

    expect(updateCalls).toHaveLength(1);

    // Resolve save #1 -> rev-2 -> triggers move (save #2).
    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
            disabledKinds: { "web-search": true },
            harnessSignIns: [],
          }),
        }),
      );
    });
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      accountOrder: [ACCOUNT_BETA.id, ACCOUNT_ALPHA.id],
      expectedRevision: "rev-2",
    });

    // Resolve save #2 -> rev-3 -> triggers sign-in add (save #3).
    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-3",
            accountOrder: [ACCOUNT_BETA.id, ACCOUNT_ALPHA.id],
            disabledKinds: { "web-search": true },
            harnessSignIns: [],
          }),
        }),
      );
    });
    await waitFor(() => expect(updateCalls).toHaveLength(3));
    expect(updateCalls[2]).toEqual({
      id: "studio",
      harnessSignInRefs: [SIGN_IN_A.profileId],
      expectedRevision: "rev-3",
    });

    await act(async () => {
      flights[2].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-4",
            accountOrder: [ACCOUNT_BETA.id, ACCOUNT_ALPHA.id],
            disabledKinds: { "web-search": true },
            harnessSignIns: [
              {
                profileId: SIGN_IN_A.profileId!,
                provider: "google-antigravity",
                nodeId: SIGN_IN_A.nodeId,
                home: SIGN_IN_A.home,
                status: "signed-in",
                available: true,
              },
            ],
          }),
        }),
      );
    });

    await waitFor(() => expect(state.toast.success).toHaveBeenCalledTimes(1));
    expect(container.querySelector('[data-pool-conflict-banner="studio"]')).toBeNull();
  });

  it("names every unsaved change on a refusal in the middle, skips changes that no longer apply on Redo, and handles a second refusal without auto-retry", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
        }),
        makePool({
          id: "studio",
          name: "Studio",
          revision: "rev-1",
          accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
          harnessSignIns: [],
        }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolAdvanced(container, "studio");

    // Save #1 (move Beta above Alpha) in flight; while it saves, queue sign-in A and web-search off.
    fireEvent.keyDown(screen.getByRole("button", { name: /Reorder Beta Account/i }), { key: "ArrowUp", altKey: true });
    await waitFor(() => expect(updateCalls).toHaveLength(1));

    fireEvent.click(container.querySelector("[data-pool-add-signin-trigger]")!);
    fireEvent.click(document.querySelector(`[data-pool-add-signin-option="${SIGN_IN_A.profileId}"]`)!);
    fireEvent.click(kindSwitch(container, "web-search"));

    // Save #1 is refused: someone else removed Beta Account from Studio.
    const freshAfterConflict1 = makePool({
      id: "studio",
      name: "Studio",
      revision: "rev-other-1",
      accountOrder: [ACCOUNT_ALPHA.id],
      harnessSignIns: [],
    });
    await act(async () => {
      flights[0].resolve(conflictFrame(freshAfterConflict1));
    });

    const banner = await waitFor(() => {
      const el = container.querySelector('[data-pool-conflict-banner="studio"]') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    // Queue stopped; every unsaved change is listed.
    expect(updateCalls).toHaveLength(1);
    expect(banner.textContent).toContain("Move Beta Account to position 1");
    expect(banner.textContent).toContain("Add sign-in Workstation D1 to Studio");
    expect(banner.textContent).toContain("Turn off Web search");
    expect(banner.textContent).toContain("Beta Account is no longer in Studio");

    // Controls reverted to freshPool.
    expect(kindSwitch(container, "web-search").getAttribute("aria-checked")).toBe("true");
    expect(container.querySelector(`[data-pool-signin-row="${SIGN_IN_A.profileId}"]`)).toBeNull();

    // Redo skips the impossible move (and tells the user), saves sign-in A, then hits a SECOND conflict on web-search.
    fireEvent.click(within(banner).getByRole("button", { name: "Redo my changes" }));
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(state.toast.info).toHaveBeenCalledWith(expect.stringContaining("Beta Account is no longer in Studio"));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      harnessSignInRefs: [SIGN_IN_A.profileId],
      expectedRevision: "rev-other-1",
    });

    const refA = {
      profileId: SIGN_IN_A.profileId!,
      provider: "google-antigravity",
      nodeId: SIGN_IN_A.nodeId,
      home: SIGN_IN_A.home,
      status: "signed-in" as const,
      available: true,
    };
    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({
            ...freshAfterConflict1,
            revision: "rev-after-signin",
            harnessSignIns: [refA],
          }),
        }),
      );
    });

    await waitFor(() => expect(updateCalls).toHaveLength(3));
    expect(updateCalls[2]).toEqual({
      id: "studio",
      disabledKinds: { "web-search": true },
      expectedRevision: "rev-after-signin",
    });

    // Second refusal on web-search -> banner shows ONLY what's left (web-search), never auto-retries.
    const freshAfterConflict2 = makePool({
      ...freshAfterConflict1,
      name: "Studio v2",
      revision: "rev-other-2",
      harnessSignIns: [refA],
    });
    await act(async () => {
      flights[2].resolve(conflictFrame(freshAfterConflict2));
    });

    await waitFor(() => {
      const updatedBanner = container.querySelector('[data-pool-conflict-banner="studio"]');
      expect(updatedBanner?.textContent).toContain("Studio v2");
      expect(updatedBanner?.textContent).toContain("Turn off Web search");
      expect(updatedBanner?.textContent).not.toContain("Add sign-in Workstation D1");
      expect(updatedBanner?.textContent).not.toContain("Move Beta Account");
    });
    expect(updateCalls).toHaveLength(3);

    // Keep latest drops what's left with no extra save.
    fireEvent.click(container.querySelector("[data-pool-conflict-dismiss]")!);
    expect(container.querySelector('[data-pool-conflict-banner="studio"]')).toBeNull();
    expect(updateCalls).toHaveLength(3);
  });

  it("reverts controls and names every unsaved change on a non-conflict failure in the middle", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({ id: "studio", name: "Studio", revision: "rev-1" }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolAdvanced(container, "studio");

    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    fireEvent.click(kindSwitch(container, "image-generation"));

    // Save #1 succeeds -> save #2 starts; queue a third switch while save #2 runs.
    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({ id: "studio", name: "Studio", revision: "rev-2", disabledKinds: { "web-search": true } }),
        }),
      );
    });
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    fireEvent.click(kindSwitch(container, "transcription"));

    // Save #2 fails -> controls revert to rev-2, error names both unsaved switches.
    await act(async () => {
      flights[1].resolve(errorFrame("internal_error", "Disk full."));
    });

    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    const msg = String(state.toast.error.mock.calls[0]?.[0] ?? "");
    expect(msg).toContain("Studio");
    expect(msg).toContain("Turn off Making images");
    expect(msg).toContain("Turn off Transcription");
    expect(msg).toContain("Disk full.");

    expect(kindSwitch(container, "web-search").getAttribute("aria-checked")).toBe("false");
    expect(kindSwitch(container, "image-generation").getAttribute("aria-checked")).toBe("true");
    expect(kindSwitch(container, "transcription").getAttribute("aria-checked")).toBe("true");
  });

  it("keeps draining queued edits after unmount and names the pool and unsaved edits if one fails", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, unmount, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({ id: "studio", name: "Studio", revision: "rev-1" }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolAdvanced(container, "studio");

    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    fireEvent.click(kindSwitch(container, "image-generation"));
    fireEvent.click(kindSwitch(container, "transcription"));

    unmount();

    // Save #1 resolves after unmount -> save #2 still starts with rev-2.
    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({ id: "studio", name: "Studio", revision: "rev-2", disabledKinds: { "web-search": true } }),
        }),
      );
    });
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      disabledKinds: { "web-search": true, "image-generation": true },
      expectedRevision: "rev-2",
    });

    // Save #2 fails after unmount -> toast names Studio and both unsaved switches.
    await act(async () => {
      flights[1].resolve(errorFrame("internal_error", "Gateway restarting."));
    });
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    const msg = String(state.toast.error.mock.calls[0]?.[0] ?? "");
    expect(msg).toContain("Studio");
    expect(msg).toContain("Turn off Making images");
    expect(msg).toContain("Turn off Transcription");
    expect(msg).toContain("Gateway restarting.");
  });

  it("asks before the tab closes only while a change still waits, also after the page is left", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, unmount, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({ id: "studio", name: "Studio", revision: "rev-1" }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });
    const asksBeforeClosing = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };

    await openPoolAdvanced(container, "studio");
    expect(asksBeforeClosing()).toBe(false);

    // One save in flight is already with the server: nothing waits.
    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(asksBeforeClosing()).toBe(false);

    fireEvent.click(kindSwitch(container, "image-generation"));
    expect(asksBeforeClosing()).toBe(true);
    unmount();
    expect(asksBeforeClosing()).toBe(true);

    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({ id: "studio", name: "Studio", revision: "rev-2", disabledKinds: { "web-search": true } }),
        }),
      );
    });
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(asksBeforeClosing()).toBe(false);

    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-3",
            disabledKinds: { "web-search": true, "image-generation": true },
          }),
        }),
      );
    });
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledTimes(1));
    expect(asksBeforeClosing()).toBe(false);
  });

  it("isolates queues per pool when switching tabs mid-queue", async () => {
    const flightsByPool: Record<string, Array<Deferred<ResponseFrame>>> = { studio: [], sandbox: [] };
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({ id: "studio", name: "Studio", revision: "rev-s1" }),
        makePool({ id: "sandbox", name: "Sandbox", revision: "rev-b1" }),
      ],
      onUpdate: (params) => {
        const poolId = String(params.id);
        const d = deferred<ResponseFrame>();
        flightsByPool[poolId] = flightsByPool[poolId] ?? [];
        flightsByPool[poolId].push(d);
        return d.promise;
      },
    });

    // Queue two switches on Studio.
    await openPoolAdvanced(container, "studio");
    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    fireEvent.click(kindSwitch(container, "image-generation"));

    // Switch to Sandbox mid-queue and click a switch there.
    fireEvent.click(container.querySelector('[data-pool-tab="sandbox"]')!);
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="sandbox"]')).not.toBeNull());
    fireEvent.click(kindSwitch(container, "transcription"));

    // Sandbox saves immediately in parallel on its own queue with rev-b1, without waiting on Studio.
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "sandbox",
      disabledKinds: { transcription: true },
      expectedRevision: "rev-b1",
    });

    // Resolve Sandbox save #1, then Studio save #1 -> Studio save #2 still goes to Studio with rev-s2.
    await act(async () => {
      flightsByPool.sandbox[0].resolve(
        okFrame({
          pool: makePool({ id: "sandbox", name: "Sandbox", revision: "rev-b2", disabledKinds: { transcription: true } }),
        }),
      );
      flightsByPool.studio[0].resolve(
        okFrame({
          pool: makePool({ id: "studio", name: "Studio", revision: "rev-s2", disabledKinds: { "web-search": true } }),
        }),
      );
    });

    await waitFor(() => expect(updateCalls).toHaveLength(3));
    expect(updateCalls[2]).toEqual({
      id: "studio",
      disabledKinds: { "web-search": true, "image-generation": true },
      expectedRevision: "rev-s2",
    });

    await act(async () => {
      flightsByPool.studio[1].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-s3",
            disabledKinds: { "web-search": true, "image-generation": true },
          }),
        }),
      );
    });
  });

  it("waits for a pool's queue before preparing Delete pool and keeps legacy reorder working without pools", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls, getPoolsListCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({ id: "studio", name: "Studio", revision: "rev-1" }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolAdvanced(container, "studio");
    const listCallsBefore = getPoolsListCalls();

    // Start a slow save, then click Delete pool while it's in flight.
    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));

    fireEvent.click(container.querySelector("[data-pool-delete-trigger]")!);
    // Delete preparation waits for the queue — pools.list has not been called yet and dialog is not open yet.
    expect(getPoolsListCalls()).toBe(listCallsBefore);
    expect(screen.queryByRole("alertdialog")).toBeNull();

    // Resolve the queued save -> Delete preparation now refreshes and opens the confirmation dialog.
    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({ id: "studio", name: "Studio", revision: "rev-2", disabledKinds: { "web-search": true } }),
        }),
      );
    });

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Delete Studio?");
    expect(getPoolsListCalls()).toBeGreaterThan(listCallsBefore);

    cleanup();

    // Legacy path (server without pools.*): handleListMove still updates legacy routing table.
    const legacy = mountPools({
      pools: [],
      providers: [ACCOUNT_ALPHA, ACCOUNT_BETA],
      poolsSupported: false,
    });
    await waitFor(() =>
      expect(legacy.container.querySelector(`[data-routing-row="${ACCOUNT_BETA.id}"]`)).not.toBeNull(),
    );
    fireEvent.keyDown(screen.getByRole("button", { name: /Reorder Beta Account/i }), { key: "ArrowUp", altKey: true });
    await waitFor(() => expect(state.routing.setTable).toHaveBeenCalledTimes(1));
    expect(legacy.updateCalls).toHaveLength(0);
  });

  it("keeps an earlier un-dismissed refusal when a second refusal arrives, and skips already-satisfied or impossible queued changes appropriately", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
        }),
        makePool({
          id: "studio",
          name: "Studio",
          revision: "rev-1",
          accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
        }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolAdvanced(container, "studio");

    // 1. First refusal on web-search.
    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    const fresh1 = makePool({
      id: "studio",
      name: "Studio A",
      revision: "rev-2",
      accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
    });
    await act(async () => {
      flights[0].resolve(conflictFrame(fresh1));
    });
    await waitFor(() => expect(container.querySelector('[data-pool-conflict-banner="studio"]')).not.toBeNull());

    // 2. Without dismissing banner #1, user clicks image-generation and THAT also hits pool_conflict.
    fireEvent.click(kindSwitch(container, "image-generation"));
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    const fresh2 = makePool({
      id: "studio",
      name: "Studio B",
      revision: "rev-3",
      accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
    });
    await act(async () => {
      flights[1].resolve(conflictFrame(fresh2));
    });

    // Banner must name BOTH refused changes (nothing disappears without being named).
    await waitFor(() => {
      const banner = container.querySelector('[data-pool-conflict-banner="studio"]');
      expect(banner?.textContent).toContain("Turn off Web search");
      expect(banner?.textContent).toContain("Turn off Making images");
    });

    // Dismiss and verify normal queue handling when a queued change becomes impossible mid-queue vs already satisfied.
    fireEvent.click(container.querySelector("[data-pool-conflict-dismiss]")!);
    expect(container.querySelector('[data-pool-conflict-banner="studio"]')).toBeNull();

    // Start save #3 (web-search off), queue move of Beta and transcription off.
    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(3));
    fireEvent.keyDown(screen.getByRole("button", { name: /Reorder Beta Account/i }), { key: "ArrowUp", altKey: true });
    fireEvent.click(kindSwitch(container, "transcription"));

    // Save #3 returns a pool where Beta was already removed (impossible move) AND transcription is already off (already satisfied).
    await act(async () => {
      flights[2].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio B",
            revision: "rev-4",
            accountOrder: [ACCOUNT_ALPHA.id],
            disabledKinds: { "web-search": true, transcription: true },
          }),
        }),
      );
    });

    // Impossible move tells the person; already-satisfied transcription is skipped quietly -> no extra pools.update sent.
    await waitFor(() =>
      expect(state.toast.info).toHaveBeenCalledWith(expect.stringContaining("Beta Account is no longer in Studio B")),
    );
    expect(state.toast.info).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledTimes(1));
    expect(updateCalls).toHaveLength(3);
  });

  it("keeps the conflict banner and its whole unsaved list across an ordinary save, disables Redo during the save, and redoes from the newest revision", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({ id: "studio", name: "Studio", revision: "rev-1" }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolAdvanced(container, "studio");

    // 1. Trigger a refusal with two unsaved changes (web-search + image-generation).
    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    fireEvent.click(kindSwitch(container, "image-generation"));

    const freshAfterConflict = makePool({
      id: "studio",
      name: "Studio Renamed",
      revision: "rev-conflict",
    });
    await act(async () => {
      flights[0].resolve(conflictFrame(freshAfterConflict));
    });

    const banner = await waitFor(() => {
      const el = container.querySelector('[data-pool-conflict-banner="studio"]') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(banner.textContent).toContain("Turn off Web search");
    expect(banner.textContent).toContain("Turn off Making images");

    // 2. Make an ordinary save (turn off transcription) while the conflict banner is open.
    fireEvent.click(kindSwitch(container, "transcription"));
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      disabledKinds: { transcription: true },
      expectedRevision: "rev-conflict",
    });

    // While the ordinary save is in flight, Redo must be disabled.
    const redoDuringSave = container.querySelector("[data-pool-conflict-redo]") as HTMLButtonElement | null;
    expect(redoDuringSave).not.toBeNull();
    expect(redoDuringSave!.disabled).toBe(true);

    // Resolve the ordinary save -> returns rev-ordinary.
    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio Renamed",
            revision: "rev-ordinary",
            disabledKinds: { transcription: true },
          }),
        }),
      );
    });

    await waitFor(() => expect(state.toast.success).toHaveBeenCalledTimes(1));

    // The conflict banner and its whole list MUST still be visible after the ordinary save.
    const bannerAfterSave = container.querySelector('[data-pool-conflict-banner="studio"]') as HTMLElement | null;
    expect(bannerAfterSave).not.toBeNull();
    expect(bannerAfterSave!.textContent).toContain("Turn off Web search");
    expect(bannerAfterSave!.textContent).toContain("Turn off Making images");

    // 3. Redo is now enabled and saves both changes onto the newest saved pool (rev-ordinary, keeping transcription off).
    const redoBtn = container.querySelector("[data-pool-conflict-redo]") as HTMLButtonElement;
    expect(redoBtn.disabled).toBe(false);
    fireEvent.click(redoBtn);

    await waitFor(() => expect(updateCalls).toHaveLength(3));
    expect(updateCalls[2]).toEqual({
      id: "studio",
      disabledKinds: { transcription: true, "web-search": true },
      expectedRevision: "rev-ordinary",
    });

    await act(async () => {
      flights[2].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio Renamed",
            revision: "rev-redo-1",
            disabledKinds: { transcription: true, "web-search": true },
          }),
        }),
      );
    });

    await waitFor(() => expect(updateCalls).toHaveLength(4));
    expect(updateCalls[3]).toEqual({
      id: "studio",
      disabledKinds: { transcription: true, "web-search": true, "image-generation": true },
      expectedRevision: "rev-redo-1",
    });

    await act(async () => {
      flights[3].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio Renamed",
            revision: "rev-redo-2",
            disabledKinds: { transcription: true, "web-search": true, "image-generation": true },
          }),
        }),
      );
    });

    await waitFor(() => expect(container.querySelector('[data-pool-conflict-banner="studio"]')).toBeNull());
  });

  it("saves a click made during a Redo after the Redo finishes and clears the banner once Redo completes", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({ id: "studio", name: "Studio", revision: "rev-1" }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolAdvanced(container, "studio");

    // Cause a conflict with one unsaved change (web-search).
    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    await act(async () => {
      flights[0].resolve(conflictFrame(makePool({ id: "studio", name: "Studio", revision: "rev-conflict" })));
    });

    const banner = await waitFor(() => {
      const el = container.querySelector('[data-pool-conflict-banner="studio"]') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    // Click Redo -> starts save #2 (web-search).
    fireEvent.click(within(banner).getByRole("button", { name: "Redo my change" }));
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      disabledKinds: { "web-search": true },
      expectedRevision: "rev-conflict",
    });

    // While Redo is in flight, click a new switch (transcription).
    fireEvent.click(kindSwitch(container, "transcription"));
    expect(kindSwitch(container, "transcription").getAttribute("aria-checked")).toBe("false");
    expect(updateCalls).toHaveLength(2);

    // Resolve Redo save -> banner clears immediately, and the click made during Redo now saves with rev-redo.
    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({ id: "studio", name: "Studio", revision: "rev-redo", disabledKinds: { "web-search": true } }),
        }),
      );
    });

    await waitFor(() => expect(updateCalls).toHaveLength(3));
    expect(container.querySelector('[data-pool-conflict-banner="studio"]')).toBeNull();
    expect(updateCalls[2]).toEqual({
      id: "studio",
      disabledKinds: { "web-search": true, transcription: true },
      expectedRevision: "rev-redo",
    });

    await act(async () => {
      flights[2].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-after-click",
            disabledKinds: { "web-search": true, transcription: true },
          }),
        }),
      );
    });
    expect(kindSwitch(container, "transcription").getAttribute("aria-checked")).toBe("false");
  });

  it("updates the banner to list only remaining unsaved changes when a Redo fails partway with an ordinary error, and next Redo succeeds", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({ id: "studio", name: "Studio", revision: "rev-1" }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolAdvanced(container, "studio");

    // Conflict with two unsaved changes: web-search and image-generation.
    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    fireEvent.click(kindSwitch(container, "image-generation"));
    await act(async () => {
      flights[0].resolve(conflictFrame(makePool({ id: "studio", name: "Studio", revision: "rev-conflict" })));
    });

    const banner1 = await waitFor(() => {
      const el = container.querySelector('[data-pool-conflict-banner="studio"]') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    // Click Redo -> change #1 (web-search) saves with rev-redo-1; change #2 (image-generation) fails with an ordinary error.
    fireEvent.click(within(banner1).getByRole("button", { name: "Redo my changes" }));
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({ id: "studio", name: "Studio", revision: "rev-redo-1", disabledKinds: { "web-search": true } }),
        }),
      );
    });

    await waitFor(() => expect(updateCalls).toHaveLength(3));
    expect(updateCalls[2]).toEqual({
      id: "studio",
      disabledKinds: { "web-search": true, "image-generation": true },
      expectedRevision: "rev-redo-1",
    });

    await act(async () => {
      flights[2].resolve(errorFrame("internal_error", "Transient disk error."));
    });

    // Banner now lists ONLY what is still unsaved (image-generation), not the already-saved web-search.
    await waitFor(() => {
      const b = container.querySelector('[data-pool-conflict-banner="studio"]');
      expect(b).not.toBeNull();
      expect(b?.textContent).toContain("Turn off Making images");
      expect(b?.textContent).not.toContain("Turn off Web search");
    });

    // Clicking Redo again sends ONLY image-generation with rev-redo-1 (not stale rev-conflict).
    const retryBtn = container.querySelector("[data-pool-conflict-redo]") as HTMLButtonElement;
    expect(retryBtn.textContent).toBe("Redo my change");
    fireEvent.click(retryBtn);

    await waitFor(() => expect(updateCalls).toHaveLength(4));
    expect(updateCalls[3]).toEqual({
      id: "studio",
      disabledKinds: { "web-search": true, "image-generation": true },
      expectedRevision: "rev-redo-1",
    });

    await act(async () => {
      flights[3].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-redo-2",
            disabledKinds: { "web-search": true, "image-generation": true },
          }),
        }),
      );
    });
    await waitFor(() => expect(container.querySelector('[data-pool-conflict-banner="studio"]')).toBeNull());
  });

  it("lists only the other person's change after a Redo saves one of the unsaved changes and fails on the next", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({ id: "studio", name: "Studio", revision: "rev-1" }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });
    await openPoolAdvanced(container, "studio");
    const changes = () => container.querySelector("[data-pool-conflict-changes]")?.textContent ?? "";

    // Someone else turned off transcription; web search and making images wait unsaved.
    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    fireEvent.click(kindSwitch(container, "image-generation"));
    const theirs = makePool({
      id: "studio",
      name: "Studio",
      revision: "rev-theirs",
      disabledKinds: { transcription: true },
    });
    await act(async () => {
      flights[0].resolve(conflictFrame(theirs));
    });
    await waitFor(() => expect(changes()).toMatch(/^Turned off [^.]+\.$/));
    const theirChange = changes();

    // The Redo saves web search, then making images fails.
    fireEvent.click(container.querySelector("[data-pool-conflict-redo]")!);
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: { ...theirs, revision: "rev-redo-1", disabledKinds: { transcription: true, "web-search": true } },
        }),
      );
    });
    await waitFor(() => expect(updateCalls).toHaveLength(3));
    await act(async () => {
      flights[2].resolve(errorFrame("internal_error", "Transient disk error."));
    });

    await waitFor(() =>
      expect(container.querySelector("[data-pool-conflict-attempt]")?.textContent).toBe(
        "Your change: Turn off Making images.",
      ),
    );
    expect(changes()).toBe(theirChange);
  });

  it("lists what someone else changed at both refusals, and not the person's own save between them", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({ id: "studio", name: "Studio", revision: "rev-1" }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });
    await openPoolAdvanced(container, "studio");

    // First refusal: someone else renamed the pool.
    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    const renamed = makePool({ id: "studio", name: "Studio North", revision: "rev-2" });
    await act(async () => {
      flights[0].resolve(conflictFrame(renamed));
    });
    await waitFor(() => expect(container.querySelector('[data-pool-conflict-banner="studio"]')).not.toBeNull());

    // The person's own save goes through while the banner is open.
    fireEvent.click(kindSwitch(container, "transcription"));
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    const own = { ...renamed, revision: "rev-3", disabledKinds: { transcription: true as const } };
    await act(async () => {
      flights[1].resolve(okFrame({ pool: own }));
    });
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledTimes(1));

    // Second refusal: someone else added an account.
    fireEvent.click(kindSwitch(container, "image-generation"));
    await waitFor(() => expect(updateCalls).toHaveLength(3));
    await act(async () => {
      flights[2].resolve(
        conflictFrame({
          ...own,
          revision: "rev-4",
          accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
          accountCount: 2,
        }),
      );
    });

    await waitFor(() => {
      const lines = [...container.querySelectorAll("[data-pool-conflict-changes] li")].map((li) => li.textContent);
      expect(lines).toEqual(['Name is now "Studio North" (was "Studio").', "Added Beta Account."]);
    });
    const unsaved = container.querySelector("[data-pool-conflict-attempt]")?.textContent;
    expect(unsaved).toContain("Turn off Web search");
    expect(unsaved).toContain("Turn off Making images");
  });

  it("shows a toast naming the pool and unsaved changes when a refusal happens on a pool whose tab is not open", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({ id: "studio", name: "Studio", revision: "rev-s1" }),
        makePool({ id: "sandbox", name: "Sandbox", revision: "rev-b1" }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolAdvanced(container, "studio");
    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    fireEvent.click(kindSwitch(container, "image-generation"));

    // Switch to Sandbox while Studio's save is in flight.
    fireEvent.click(container.querySelector('[data-pool-tab="sandbox"]')!);
    await waitFor(() => expect(container.querySelector('[data-pool-editor="sandbox"]')).not.toBeNull());

    // Studio's save hits pool_conflict while Sandbox is open.
    await act(async () => {
      flights[0].resolve(conflictFrame(makePool({ id: "studio", name: "Studio External", revision: "rev-s2" })));
    });

    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    const msg = String(state.toast.error.mock.calls[0]?.[0] ?? "");
    expect(msg).toContain("Studio External");
    expect(msg).toContain("Turn off Web search");
    expect(msg).toContain("Turn off Making images");
    // Still on Sandbox tab; switching back to Studio shows the conflict banner.
    expect(container.querySelector('[data-pool-editor="sandbox"]')).not.toBeNull();
    fireEvent.click(container.querySelector('[data-pool-tab="studio"]')!);
    await waitFor(() => expect(container.querySelector('[data-pool-conflict-banner="studio"]')).not.toBeNull());
  });

  it("waits for the pool queue before removing an account, and stops without removing if that queue fails", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls, removeAccountCalls, poolsRef } = mountPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
        }),
        makePool({
          id: "studio",
          name: "Studio",
          revision: "rev-1",
          accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
        }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
      onRemoveAccount: () => {
        poolsRef.current = poolsRef.current.map((pool) =>
          pool.id === "studio"
            ? { ...pool, revision: "rev-after-remove", accountOrder: [ACCOUNT_BETA.id], accountCount: 1 }
            : pool,
        );
        return okFrame({ removedFrom: ["studio"] });
      },
    });

    await openPoolAdvanced(container, "studio");

    // 1. Start a slow save on Studio, then confirm removing Alpha Account from Studio.
    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));

    fireEvent.click(container.querySelector(`[data-row-remove-from-pool="${ACCOUNT_ALPHA.id}"]`)!);
    const dialog1 = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog1).getByRole("button", { name: /Remove from Studio/i }));

    // Must wait for the in-flight queue before calling pools.removeAccount.
    expect(removeAccountCalls).toHaveLength(0);

    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
            disabledKinds: { "web-search": true },
          }),
        }),
      );
    });

    await waitFor(() => expect(removeAccountCalls).toHaveLength(1));
    await waitFor(() => expect(container.querySelector(`[data-routing-row="${ACCOUNT_ALPHA.id}"]`)).toBeNull());

    // 2. Start another slow save on Studio, then confirm removing Beta Account; save hits conflict -> removal must NOT run.
    fireEvent.click(kindSwitch(container, "image-generation"));
    await waitFor(() => expect(updateCalls).toHaveLength(2));

    fireEvent.click(container.querySelector(`[data-row-remove-from-pool="${ACCOUNT_BETA.id}"]`)!);
    const dialog2 = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog2).getByRole("button", { name: /Remove from Studio/i }));
    expect(removeAccountCalls).toHaveLength(1);

    await act(async () => {
      flights[1].resolve(
        conflictFrame(
          makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-other",
            accountOrder: [ACCOUNT_BETA.id],
            disabledKinds: { "web-search": true },
          }),
        ),
      );
    });

    await waitFor(() => expect(container.querySelector('[data-pool-conflict-banner="studio"]')).not.toBeNull());
    expect(removeAccountCalls).toHaveLength(1);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("preserves allowed-harnesses toggles through the at-least-one rule without cancelling pairs (only Claude -> allow Codex, block Claude, allow Kimi, block Codex -> Kimi alone)", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({
          id: "studio",
          name: "Studio",
          revision: "rev-1",
          allowedHarnessesPolicy: { mode: "restricted", harnesses: ["claude"] },
        }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolAdvanced(container, "studio");
    fireEvent.click(container.querySelector("[data-allowed-harnesses-trigger]")!);
    await waitFor(() => expect(container.querySelector('[data-allowed-harness-switch="codex"]')).not.toBeNull());

    const harnessSwitch = (id: string) =>
      container.querySelector(`[data-allowed-harness-switch="${id}"]`) as HTMLButtonElement;

    // Start a slow save first so all four allowed-harnesses clicks sit in the queue.
    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));

    // Only Claude allowed -> allow Codex, block Claude, allow Kimi, block Codex.
    fireEvent.click(harnessSwitch("codex"));
    expect(harnessSwitch("codex").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(harnessSwitch("claude"));
    expect(harnessSwitch("claude").getAttribute("aria-checked")).toBe("false");
    fireEvent.click(harnessSwitch("kimi"));
    expect(harnessSwitch("kimi").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(harnessSwitch("codex"));

    // Pending UI must show Kimi alone.
    expect(harnessSwitch("claude").getAttribute("aria-checked")).toBe("false");
    expect(harnessSwitch("codex").getAttribute("aria-checked")).toBe("false");
    expect(harnessSwitch("kimi").getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            disabledKinds: { "web-search": true },
            allowedHarnessesPolicy: { mode: "restricted", harnesses: ["claude"] },
          }),
        }),
      );
    });

    // Save #2 must send Kimi alone with rev-2.
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      allowedHarnesses: ["kimi"],
      expectedRevision: "rev-2",
    });

    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-3",
            disabledKinds: { "web-search": true },
            allowedHarnessesPolicy: { mode: "restricted", harnesses: ["kimi"] },
          }),
        }),
      );
    });
    expect(harnessSwitch("claude").getAttribute("aria-checked")).toBe("false");
    expect(harnessSwitch("codex").getAttribute("aria-checked")).toBe("false");
    expect(harnessSwitch("kimi").getAttribute("aria-checked")).toBe("true");
  });

  it("reports a queued change skipped as impossible even after unmount", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, unmount, updateCalls } = mountPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
        }),
        makePool({
          id: "studio",
          name: "Studio",
          revision: "rev-1",
          accountOrder: [ACCOUNT_ALPHA.id, ACCOUNT_BETA.id],
        }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openPoolAdvanced(container, "studio");

    fireEvent.click(kindSwitch(container, "web-search"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    fireEvent.keyDown(screen.getByRole("button", { name: /Reorder Beta Account/i }), { key: "ArrowUp", altKey: true });

    unmount();

    // Save #1 returns a pool where Beta was removed -> queued move can no longer be done and must still notify after unmount.
    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            accountOrder: [ACCOUNT_ALPHA.id],
            disabledKinds: { "web-search": true },
          }),
        }),
      );
    });

    await waitFor(() =>
      expect(state.toast.info).toHaveBeenCalledWith(expect.stringContaining("Beta Account is no longer in Studio")),
    );
  });
});
