/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountPool } from "@/gateway/accountPools";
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
  onUpdate: (params: Record<string, unknown>, callNumber: number) => Promise<ResponseFrame> | ResponseFrame;
}) {
  const updateCalls: Array<Record<string, unknown>> = [];
  const poolsRef = { current: opts.pools.map((p) => ({ ...p })) };

  state.request.mockImplementation(
    async (method: string, params?: Record<string, unknown>): Promise<ResponseFrame> => {
      if (method === "onboard.status") {
        return okFrame({ providers: [ACCOUNT_ALPHA] });
      }
      if (method === "config.get") return okFrame({ config: {} });
      if (method === "providers.available") return okFrame({ providers: [] });
      if (method === "routing.profiles.list") return okFrame({ profiles: [] });
      if (method === "models.purposes") return okFrame({ revision: 1, purposes: {} });
      if (method === "apikeys.list") return okFrame({ keys: [] });
      if (method === "harnesses.signIns.list") {
        return okFrame({ now: Date.now(), harness: "antigravity", signIns: [] });
      }
      if (method === "harnesses.quota.get") {
        return okFrame({ harness: "antigravity", now: Date.now(), hold: { thresholdPercent: 3 }, machines: [] });
      }
      if (method === "harnesses.pool.get") {
        return okFrame({ harness: params?.harness, transportMode: "endpoint-routed", poolId: "default" });
      }
      if (method === "pools.list") {
        return okFrame({
          defaultPoolId: "default",
          agentPools: {},
          unpooledProfileIds: [],
          pools: poolsRef.current,
        });
      }
      if (method === "pools.update") {
        const callParams = params ?? {};
        updateCalls.push(callParams);
        return opts.onUpdate(callParams, updateCalls.length);
      }
      return okFrame({});
    },
  );

  const rendered = render(
    <MemoryRouter>
      <ProvidersSection />
    </MemoryRouter>,
  );

  return { ...rendered, updateCalls };
}

async function openStudioAllowedHarnesses(container: HTMLElement): Promise<void> {
  await waitFor(() => expect(container.querySelector('[data-pool-tab="studio"]')).not.toBeNull());
  fireEvent.click(container.querySelector('[data-pool-tab="studio"]')!);
  await waitFor(() => expect(container.querySelector('[data-pool-allowed-harnesses="studio"]')).not.toBeNull());
  fireEvent.click(container.querySelector("[data-allowed-harnesses-trigger]")!);
  await waitFor(() => expect(container.querySelector('[data-allowed-harness-switch="codex"]')).not.toBeNull());
}

function switchFor(container: HTMLElement, harnessId: string): HTMLButtonElement {
  const el = container.querySelector(`[data-allowed-harness-switch="${harnessId}"]`);
  expect(el).not.toBeNull();
  return el as HTMLButtonElement;
}

beforeEach(() => {
  frameSeq = 0;
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.toast.info.mockReset();
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => cleanup());

describe("PoolAllowedHarnessesRow quick clicks save queue", () => {
  it("lands three quick clicks during a slow save, building on the pending choice and chaining revisions", async () => {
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

    await openStudioAllowedHarnesses(container);

    // Click 1: switch off Codex -> first save starts with rev-1.
    fireEvent.click(switchFor(container, "codex"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      id: "studio",
      allowedHarnesses: ["arc", "claude", "kimi", "opencode", "copilot", "antigravity"],
      expectedRevision: "rev-1",
    });

    // While save #1 is still in flight, switches must stay clickable and reflect the pending choice.
    expect(switchFor(container, "codex").getAttribute("aria-checked")).toBe("false");
    expect(switchFor(container, "kimi").disabled).toBe(false);
    expect(switchFor(container, "copilot").disabled).toBe(false);

    // Click 2 & Click 3 during the slow save: switch off Kimi Code and GitHub Copilot.
    fireEvent.click(switchFor(container, "kimi"));
    fireEvent.click(switchFor(container, "copilot"));

    expect(switchFor(container, "codex").getAttribute("aria-checked")).toBe("false");
    expect(switchFor(container, "kimi").getAttribute("aria-checked")).toBe("false");
    expect(switchFor(container, "copilot").getAttribute("aria-checked")).toBe("false");
    expect(switchFor(container, "claude").getAttribute("aria-checked")).toBe("true");
    // Saves go one at a time: still only save #1 in flight.
    expect(updateCalls).toHaveLength(1);

    // Resolve save #1 -> returns rev-2.
    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "kimi", "opencode", "copilot", "antigravity"],
            },
          }),
        }),
      );
    });

    // Save #2 runs with rev-2 and carries the pending choice from clicks 2 and 3.
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      allowedHarnesses: ["arc", "claude", "opencode", "antigravity"],
      expectedRevision: "rev-2",
    });

    // Resolve save #2 -> returns rev-3.
    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-3",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "opencode", "antigravity"],
            },
          }),
        }),
      );
    });

    await waitFor(() => expect(state.toast.success).toHaveBeenCalledTimes(1));
    expect(updateCalls).toHaveLength(2);
    expect(switchFor(container, "codex").getAttribute("aria-checked")).toBe("false");
    expect(switchFor(container, "kimi").getAttribute("aria-checked")).toBe("false");
    expect(switchFor(container, "copilot").getAttribute("aria-checked")).toBe("false");
    expect(switchFor(container, "arc").getAttribute("aria-checked")).toBe("true");
    expect(switchFor(container, "claude").getAttribute("aria-checked")).toBe("true");
    expect(switchFor(container, "opencode").getAttribute("aria-checked")).toBe("true");
    expect(switchFor(container, "antigravity").getAttribute("aria-checked")).toBe("true");
    expect(container.querySelector('[data-pool-conflict-banner="studio"]')).toBeNull();
    expect(state.toast.error).not.toHaveBeenCalled();
  });

  it("handles three synchronous back-to-back clicks before a re-render without stale whole-list overwrites", async () => {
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

    await openStudioAllowedHarnesses(container);

    // Three synchronous clicks in one tick before React re-renders.
    act(() => {
      fireEvent.click(switchFor(container, "codex"));
      fireEvent.click(switchFor(container, "kimi"));
      fireEvent.click(switchFor(container, "copilot"));
    });

    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]).toEqual({
      id: "studio",
      allowedHarnesses: ["arc", "claude", "kimi", "opencode", "copilot", "antigravity"],
      expectedRevision: "rev-1",
    });

    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "kimi", "opencode", "copilot", "antigravity"],
            },
          }),
        }),
      );
    });

    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      allowedHarnesses: ["arc", "claude", "opencode", "antigravity"],
      expectedRevision: "rev-2",
    });

    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-3",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "opencode", "antigravity"],
            },
          }),
        }),
      );
    });

    await waitFor(() => expect(state.toast.success).toHaveBeenCalledTimes(1));
    expect(switchFor(container, "codex").getAttribute("aria-checked")).toBe("false");
    expect(switchFor(container, "kimi").getAttribute("aria-checked")).toBe("false");
    expect(switchFor(container, "copilot").getAttribute("aria-checked")).toBe("false");
  });

  it("reverts switches to the last saved pool and reports the error on a failure in the middle", async () => {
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

    await openStudioAllowedHarnesses(container);

    // Click 1 -> save #1 in flight; Click 2 queued during save #1.
    fireEvent.click(switchFor(container, "codex"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    fireEvent.click(switchFor(container, "kimi"));

    // Save #1 succeeds with rev-2 -> save #2 starts with rev-2.
    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "kimi", "opencode", "copilot", "antigravity"],
            },
          }),
        }),
      );
    });
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      allowedHarnesses: ["arc", "claude", "opencode", "copilot", "antigravity"],
      expectedRevision: "rev-2",
    });

    // Click 3 queued while save #2 is in flight.
    fireEvent.click(switchFor(container, "copilot"));
    expect(switchFor(container, "copilot").getAttribute("aria-checked")).toBe("false");

    // Save #2 fails -> queued click 3 is dropped, switches revert to rev-2 (saved state), error toast names both unsaved changes.
    await act(async () => {
      flights[1].resolve(errorFrame("internal_error", "Storage write failed."));
    });

    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    const errMsg = String(state.toast.error.mock.calls[0]?.[0] ?? "");
    expect(errMsg).toContain("Studio");
    expect(errMsg).toContain("Block Kimi Code in Studio");
    expect(errMsg).toContain("Block GitHub Copilot CLI in Studio");
    expect(errMsg).toContain("Storage write failed.");
    expect(updateCalls).toHaveLength(2);
    expect(switchFor(container, "codex").getAttribute("aria-checked")).toBe("false");
    expect(switchFor(container, "kimi").getAttribute("aria-checked")).toBe("true");
    expect(switchFor(container, "copilot").getAttribute("aria-checked")).toBe("true");
    expect(container.querySelector('[data-pool-conflict-banner="studio"]')).toBeNull();

    // A later click works cleanly from rev-2.
    fireEvent.click(switchFor(container, "copilot"));
    await waitFor(() => expect(updateCalls).toHaveLength(3));
    expect(updateCalls[2]).toEqual({
      id: "studio",
      allowedHarnesses: ["arc", "claude", "kimi", "opencode", "antigravity"],
      expectedRevision: "rev-2",
    });
  });

  it("reverts switches to the fresh pool and shows the #1685 conflict banner with working Redo on a conflict in the middle", async () => {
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

    await openStudioAllowedHarnesses(container);

    // Click 1 -> save #1 in flight; Click 2 queued during save #1.
    fireEvent.click(switchFor(container, "codex"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    fireEvent.click(switchFor(container, "kimi"));

    // Save #1 succeeds with rev-2 -> save #2 starts with rev-2 (blocking Kimi Code).
    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "kimi", "opencode", "copilot", "antigravity"],
            },
          }),
        }),
      );
    });
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      allowedHarnesses: ["arc", "claude", "opencode", "copilot", "antigravity"],
      expectedRevision: "rev-2",
    });

    // Click 3 queued while save #2 is in flight.
    fireEvent.click(switchFor(container, "copilot"));
    expect(switchFor(container, "copilot").getAttribute("aria-checked")).toBe("false");

    // Save #2 hits pool_conflict: someone else renamed Studio and turned off Antigravity.
    const freshPool = makePool({
      id: "studio",
      name: "Studio Renamed",
      revision: "rev-other",
      allowedHarnessesPolicy: {
        mode: "restricted",
        harnesses: ["arc", "claude", "kimi", "opencode", "copilot"],
      },
    });
    await act(async () => {
      flights[1].resolve(conflictFrame(freshPool));
    });

    // Conflict banner appears, queued click 3 is NOT sent, switches show freshPool.
    const banner = await waitFor(() => {
      const el = container.querySelector('[data-pool-conflict-banner="studio"]') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(updateCalls).toHaveLength(2);
    expect(banner.textContent).toContain('Name is now "Studio Renamed"');
    expect(banner.textContent).toContain("Block Kimi Code in Studio Renamed");
    expect(banner.textContent).toContain("Block GitHub Copilot CLI in Studio Renamed");
    expect(switchFor(container, "codex").getAttribute("aria-checked")).toBe("false");
    expect(switchFor(container, "antigravity").getAttribute("aria-checked")).toBe("false");
    expect(switchFor(container, "kimi").getAttribute("aria-checked")).toBe("true");
    expect(switchFor(container, "copilot").getAttribute("aria-checked")).toBe("true");

    // Redo applies the conflicting Kimi Code toggle and then queued GitHub Copilot toggle in order.
    fireEvent.click(within(banner).getByRole("button", { name: "Redo my changes" }));
    await waitFor(() => expect(updateCalls).toHaveLength(3));
    expect(updateCalls[2]).toEqual({
      id: "studio",
      allowedHarnesses: ["arc", "claude", "opencode", "copilot"],
      expectedRevision: "rev-other",
    });

    await act(async () => {
      flights[2].resolve(
        okFrame({
          pool: makePool({
            ...freshPool,
            revision: "rev-after-kimi",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "opencode", "copilot"],
            },
          }),
        }),
      );
    });

    await waitFor(() => expect(updateCalls).toHaveLength(4));
    expect(updateCalls[3]).toEqual({
      id: "studio",
      allowedHarnesses: ["arc", "claude", "opencode"],
      expectedRevision: "rev-after-kimi",
    });

    await act(async () => {
      flights[3].resolve(
        okFrame({
          pool: makePool({
            ...freshPool,
            revision: "rev-final",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "opencode"],
            },
          }),
        }),
      );
    });

    await waitFor(() => expect(container.querySelector('[data-pool-conflict-banner="studio"]')).toBeNull());
    expect(switchFor(container, "kimi").getAttribute("aria-checked")).toBe("false");
    expect(switchFor(container, "copilot").getAttribute("aria-checked")).toBe("false");
    expect(switchFor(container, "antigravity").getAttribute("aria-checked")).toBe("false");
  });

  it("keeps a block someone else made when a harness switched off and straight back on is refused and redone", async () => {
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

    await openStudioAllowedHarnesses(container);

    // Codex off (save #1 in flight), then straight back on.
    fireEvent.click(switchFor(container, "codex"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    fireEvent.click(switchFor(container, "codex"));
    expect(switchFor(container, "codex").getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "kimi", "opencode", "copilot", "antigravity"],
            },
          }),
        }),
      );
    });
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({ id: "studio", allowedHarnesses: null, expectedRevision: "rev-2" });

    // Someone else blocked Antigravity meanwhile, so save #2 is refused.
    await act(async () => {
      flights[1].resolve(
        conflictFrame(
          makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-other",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "kimi", "opencode", "copilot"],
            },
          }),
        ),
      );
    });
    const banner = await waitFor(() => {
      const el = container.querySelector('[data-pool-conflict-banner="studio"]') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(banner.textContent).toContain("Allow Codex in Studio");

    // Redo switches Codex on and leaves Antigravity blocked.
    fireEvent.click(within(banner).getByRole("button", { name: "Redo my change" }));
    await waitFor(() => expect(updateCalls).toHaveLength(3));
    expect(updateCalls[2]).toEqual({
      id: "studio",
      allowedHarnesses: ["arc", "claude", "codex", "kimi", "opencode", "copilot"],
      expectedRevision: "rev-other",
    });
  });

  it("names and redoes both switches when one refused save carried two", async () => {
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

    await openStudioAllowedHarnesses(container);

    // Codex off (save #1 in flight), then two more switches that go out together as save #2.
    fireEvent.click(switchFor(container, "codex"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    fireEvent.click(switchFor(container, "kimi"));
    fireEvent.click(switchFor(container, "copilot"));

    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "kimi", "opencode", "copilot", "antigravity"],
            },
          }),
        }),
      );
    });
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      allowedHarnesses: ["arc", "claude", "opencode", "antigravity"],
      expectedRevision: "rev-2",
    });

    // Someone else blocked Antigravity meanwhile.
    const freshPool = makePool({
      id: "studio",
      name: "Studio",
      revision: "rev-other",
      allowedHarnessesPolicy: { mode: "restricted", harnesses: ["arc", "claude", "kimi", "opencode", "copilot"] },
    });
    await act(async () => {
      flights[1].resolve(conflictFrame(freshPool));
    });
    const banner = await waitFor(() => {
      const el = container.querySelector('[data-pool-conflict-banner="studio"]') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(banner.textContent).toContain("Block Kimi Code in Studio");
    expect(banner.textContent).toContain("Block GitHub Copilot CLI in Studio");

    fireEvent.click(within(banner).getByRole("button", { name: "Redo my changes" }));
    await waitFor(() => expect(updateCalls).toHaveLength(3));
    expect(updateCalls[2]).toEqual({
      id: "studio",
      allowedHarnesses: ["arc", "claude", "opencode", "copilot"],
      expectedRevision: "rev-other",
    });
    await act(async () => {
      flights[2].resolve(
        okFrame({
          pool: makePool({
            ...freshPool,
            revision: "rev-after-kimi",
            allowedHarnessesPolicy: { mode: "restricted", harnesses: ["arc", "claude", "opencode", "copilot"] },
          }),
        }),
      );
    });
    await waitFor(() => expect(updateCalls).toHaveLength(4));
    expect(updateCalls[3]).toEqual({
      id: "studio",
      allowedHarnesses: ["arc", "claude", "opencode"],
      expectedRevision: "rev-after-kimi",
    });
  });

  it("enforces at least one allowed harness on the pending choice and supports Reset to all compatible mid-save", async () => {
    const flights: Array<Deferred<ResponseFrame>> = [];
    const { container, updateCalls } = mountPools({
      pools: [
        makePool({ id: "default", name: "Default Pool", isDefault: true, revision: "rev-d1" }),
        makePool({
          id: "studio",
          name: "Studio",
          revision: "rev-1",
          allowedHarnessesPolicy: { mode: "restricted", harnesses: ["claude", "codex"] },
        }),
      ],
      onUpdate: () => {
        const d = deferred<ResponseFrame>();
        flights.push(d);
        return d.promise;
      },
    });

    await openStudioAllowedHarnesses(container);

    // Turn off Codex -> only Claude Code remains in the pending choice.
    fireEvent.click(switchFor(container, "codex"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      id: "studio",
      allowedHarnesses: ["claude"],
      expectedRevision: "rev-1",
    });

    // While save #1 is still in flight, Claude Code is immediately disabled as the last remaining harness.
    expect(switchFor(container, "claude").disabled).toBe(true);
    expect(container.querySelector("[data-allowed-harnesses-min-note]")).not.toBeNull();
    fireEvent.click(switchFor(container, "claude"));
    expect(switchFor(container, "claude").getAttribute("aria-checked")).toBe("true");

    // Clicking Reset to all compatible mid-save re-enables everything immediately and queues null.
    const resetBtn = container.querySelector("[data-allowed-harnesses-reset]") as HTMLButtonElement | null;
    expect(resetBtn).not.toBeNull();
    expect(resetBtn!.disabled).toBe(false);
    fireEvent.click(resetBtn!);
    expect(switchFor(container, "claude").disabled).toBe(false);
    expect(switchFor(container, "codex").getAttribute("aria-checked")).toBe("true");

    // Resolve save #1 -> save #2 sends allowedHarnesses: null with rev-2.
    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            allowedHarnessesPolicy: { mode: "restricted", harnesses: ["claude"] },
          }),
        }),
      );
    });
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      allowedHarnesses: null,
      expectedRevision: "rev-2",
    });

    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-3",
            allowedHarnessesPolicy: { mode: "all-compatible" },
          }),
        }),
      );
    });

    await waitFor(() => expect(state.toast.success).toHaveBeenCalledTimes(1));
    expect(container.querySelector("[data-allowed-harnesses-summary]")?.textContent).toBe("All compatible");
  });

  it("skips a redundant follow-up save when quick clicks return to the saved list, and shares the queue with other pool saves", async () => {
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

    await openStudioAllowedHarnesses(container);

    // Turn off Codex (save #1), then toggle Kimi off and back on while save #1 runs.
    fireEvent.click(switchFor(container, "codex"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    fireEvent.click(switchFor(container, "kimi"));
    expect(switchFor(container, "kimi").getAttribute("aria-checked")).toBe("false");
    fireEvent.click(switchFor(container, "kimi"));
    expect(switchFor(container, "kimi").getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "kimi", "opencode", "copilot", "antigravity"],
            },
          }),
        }),
      );
    });

    await waitFor(() => expect(state.toast.success).toHaveBeenCalledTimes(1));
    // Saved pool already matches pending choice, so no redundant second update is sent.
    expect(updateCalls).toHaveLength(1);

    // Start another pool save (Advanced rename) -> allowed harnesses shares the same queue, so switches stay clickable and queue behind it.
    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    const nameInput = await waitFor(() => container.querySelector("[data-pool-advanced-name]") as HTMLInputElement);
    fireEvent.change(nameInput, { target: { value: "Studio Two" } });
    fireEvent.keyDown(nameInput, { key: "Enter" });
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({ id: "studio", name: "Studio Two", expectedRevision: "rev-2" });
    expect(switchFor(container, "kimi").disabled).toBe(false);
    fireEvent.click(switchFor(container, "kimi"));
    expect(switchFor(container, "kimi").getAttribute("aria-checked")).toBe("false");

    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio Two",
            revision: "rev-3",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "kimi", "opencode", "copilot", "antigravity"],
            },
          }),
        }),
      );
    });
    await waitFor(() => expect(updateCalls).toHaveLength(3));
    expect(updateCalls[2]).toEqual({
      id: "studio",
      allowedHarnesses: ["arc", "claude", "opencode", "copilot", "antigravity"],
      expectedRevision: "rev-3",
    });

    await act(async () => {
      flights[2].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio Two",
            revision: "rev-4",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "opencode", "copilot", "antigravity"],
            },
          }),
        }),
      );
    });
    await waitFor(() => expect(switchFor(container, "kimi").getAttribute("aria-checked")).toBe("false"));
  });

  it("keeps draining queued quick clicks after unmount with the revision returned by the first save", async () => {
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

    await openStudioAllowedHarnesses(container);

    // Three quick clicks during a slow first save.
    fireEvent.click(switchFor(container, "codex"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    fireEvent.click(switchFor(container, "kimi"));
    fireEvent.click(switchFor(container, "copilot"));
    expect(updateCalls).toHaveLength(1);

    // Leave the page while save #1 is still in flight.
    unmount();

    // Save #1 resolves with rev-2 -> queued save #2 must still run carrying all three exclusions and rev-2.
    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "kimi", "opencode", "copilot", "antigravity"],
            },
          }),
        }),
      );
    });

    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "studio",
      allowedHarnesses: ["arc", "claude", "opencode", "antigravity"],
      expectedRevision: "rev-2",
    });

    await act(async () => {
      flights[1].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-3",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "opencode", "antigravity"],
            },
          }),
        }),
      );
    });

    await waitFor(() => expect(state.toast.success).toHaveBeenCalledTimes(1));
    expect(state.toast.error).not.toHaveBeenCalled();
  });

  it("shows an error toast naming the pool when a queued save fails after unmount", async () => {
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

    await openStudioAllowedHarnesses(container);

    fireEvent.click(switchFor(container, "codex"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    fireEvent.click(switchFor(container, "kimi"));

    unmount();

    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "kimi", "opencode", "copilot", "antigravity"],
            },
          }),
        }),
      );
    });
    await waitFor(() => expect(updateCalls).toHaveLength(2));

    await act(async () => {
      flights[1].resolve(errorFrame("internal_error", "Storage write failed."));
    });

    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    const message = String(state.toast.error.mock.calls[0]?.[0] ?? "");
    expect(message).toContain("Studio");
    expect(message).toMatch(/allowed harnesses/i);
    expect(message).toContain("Storage write failed.");
  });

  it("shows an error toast naming the pool when a queued save conflicts after unmount", async () => {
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

    await openStudioAllowedHarnesses(container);

    fireEvent.click(switchFor(container, "codex"));
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    fireEvent.click(switchFor(container, "kimi"));

    unmount();

    await act(async () => {
      flights[0].resolve(
        okFrame({
          pool: makePool({
            id: "studio",
            name: "Studio",
            revision: "rev-2",
            allowedHarnessesPolicy: {
              mode: "restricted",
              harnesses: ["arc", "claude", "kimi", "opencode", "copilot", "antigravity"],
            },
          }),
        }),
      );
    });
    await waitFor(() => expect(updateCalls).toHaveLength(2));

    const freshPool = makePool({
      id: "studio",
      name: "Studio",
      revision: "rev-other",
      allowedHarnessesPolicy: {
        mode: "restricted",
        harnesses: ["arc", "claude", "kimi", "opencode", "copilot"],
      },
    });
    await act(async () => {
      flights[1].resolve(conflictFrame(freshPool));
    });

    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    const message = String(state.toast.error.mock.calls[0]?.[0] ?? "");
    expect(message).toContain("Studio");
    expect(message).toMatch(/allowed harnesses/i);
  });
});
