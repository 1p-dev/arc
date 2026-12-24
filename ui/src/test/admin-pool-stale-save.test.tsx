/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describePoolChanges, planRedoOnFreshPool } from "@/components/settings/pools/poolConflict";
import {
  createAccountPool,
  parseAccountPool,
  PoolConflictError,
  updateAccountPool,
  type AccountPool,
} from "@/gateway/accountPools";
import type { MachineSignInRecord } from "@/gateway/harnessManager";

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

const ACCOUNT_CLAUDE = {
  id: "anthropic:work",
  provider: "anthropic",
  source: "profile",
  type: "oauth",
  accountKind: "subscription",
  customName: "Claude Work",
};

const ACCOUNT_OPENAI = {
  id: "openai:main",
  provider: "openai",
  source: "profile",
  type: "api_key",
  accountKind: "api",
  customName: "OpenAI Main",
};

const ACCOUNT_GEMINI = {
  id: "google-gemini:alt",
  provider: "google-gemini",
  source: "profile",
  type: "api_key",
  accountKind: "api",
  customName: "Gemini Alt",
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

function makePool(overrides: Partial<AccountPool> & { id: string; name: string }): AccountPool {
  return {
    isDefault: overrides.id === "default",
    revision: "rev-1",
    accountOrder: [ACCOUNT_CLAUDE.id],
    accountCount: overrides.accountOrder?.length ?? 1,
    strategy: { kind: "inherit" },
    allowedHarnessesPolicy: { mode: "all-compatible" },
    ...overrides,
  };
}

function conflictResponse(freshPool: AccountPool, message?: string) {
  return {
    ok: false,
    error: {
      code: "pool_conflict",
      message: message ?? "This pool changed since it was loaded. Reload the pool and try saving again.",
      details: {
        poolId: freshPool.id,
        currentRevision: freshPool.revision ?? null,
        pool: freshPool,
      },
    },
  };
}

async function waitForElement(root: ParentNode, selector: string): Promise<HTMLElement> {
  return waitFor(() => {
    const el = root.querySelector(selector) as HTMLElement | null;
    expect(el).not.toBeNull();
    return el!;
  });
}

beforeEach(() => {
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.toast.info.mockReset();
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => cleanup());

describe("accountPools revision and PoolConflictError contract", () => {
  it("parses string revision, null revision, and absent revision cleanly", () => {
    const withRev = parseAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      revision: " abc123 ",
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    expect(withRev?.revision).toBe("abc123");

    const nullRev = parseAccountPool({
      id: "broken",
      name: "Broken",
      isDefault: false,
      revision: null,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    expect(nullRev?.revision).toBeNull();

    const legacy = parseAccountPool({
      id: "legacy",
      name: "Legacy",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    expect(legacy?.revision).toBeUndefined();
  });

  it("sends expectedRevision, never sends expectedRevision: null, and parses pool_conflict into PoolConflictError", async () => {
    const req = vi.fn();

    // Passing null at runtime must fail locally before any RPC is sent.
    await expect(
      updateAccountPool({ request: req }, { id: "g1", name: "G1", expectedRevision: null as unknown as string }),
    ).rejects.toThrow(/repair/i);
    expect(req).not.toHaveBeenCalled();

    // Conflict response is read into PoolConflictError carrying parsed details.pool.
    const freshRow = makePool({
      id: "g1",
      name: "G1 Renamed",
      revision: "rev-2",
      accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
      allowedHarnessesPolicy: { mode: "restricted", harnesses: ["claude"] },
    });
    req.mockResolvedValueOnce(conflictResponse(freshRow));

    let caught: unknown;
    try {
      await updateAccountPool({ request: req }, { id: "g1", placement: "fill", expectedRevision: "rev-1" });
    } catch (err) {
      caught = err;
    }
    expect(req).toHaveBeenCalledWith("pools.update", {
      id: "g1",
      placement: "fill",
      expectedRevision: "rev-1",
    });
    expect(caught).toBeInstanceOf(PoolConflictError);
    const conflict = caught as PoolConflictError;
    expect(conflict.code).toBe("pool_conflict");
    expect(conflict.poolId).toBe("g1");
    expect(conflict.currentRevision).toBe("rev-2");
    expect(conflict.pool).toEqual(freshRow);
  });

  it("rejects partial, missing, or mismatched details.pool on pool_conflict by returning pool: null", async () => {
    const req = vi.fn();

    const cases = [
      // Missing details.pool
      { ok: false, error: { code: "pool_conflict", message: "Changed.", details: { poolId: "g1" } } },
      // Partial details.pool missing accountOrder and revision
      {
        ok: false,
        error: { code: "pool_conflict", message: "Changed.", details: { poolId: "g1", pool: { id: "g1" } } },
      },
      // Missing revision (would allow an unguarded redo without expectedRevision)
      {
        ok: false,
        error: {
          code: "pool_conflict",
          message: "Changed.",
          details: { poolId: "g1", pool: { id: "g1", name: "G1", accountOrder: [] } },
        },
      },
      // Empty-string revision
      {
        ok: false,
        error: {
          code: "pool_conflict",
          message: "Changed.",
          details: { poolId: "g1", pool: { id: "g1", name: "G1", accountOrder: [], revision: "   " } },
        },
      },
      // Mismatched pool id (returns another pool's row)
      {
        ok: false,
        error: {
          code: "pool_conflict",
          message: "Changed.",
          details: {
            poolId: "g1",
            pool: makePool({ id: "other", name: "Other", revision: "rev-other", accountOrder: [] }),
          },
        },
      },
    ];

    for (const response of cases) {
      req.mockResolvedValueOnce(response);
      let caught: unknown;
      try {
        await updateAccountPool({ request: req }, { id: "g1", placement: "fill", expectedRevision: "rev-1" });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PoolConflictError);
      expect((caught as PoolConflictError).pool).toBeNull();
    }
  });

  it("parses revision returned by pools.create", async () => {
    const req = vi.fn(async () => ({
      type: "res" as const,
      id: "req-1",
      ok: true,
      payload: {
        pool: makePool({ id: "team", name: "Team", revision: "rev-new", accountOrder: [] }),
      },
    }));
    const created = await createAccountPool({ request: req }, { name: "Team" });
    expect(created.revision).toBe("rev-new");
  });
});

describe("poolConflict diffing and safe Redo planning", () => {
  it("preserves concurrent additions on reorder Redo and refuses Redo when the moved account was removed", () => {
    const freshWithAddition = makePool({
      id: "g1",
      name: "G1",
      revision: "rev-2",
      accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id, ACCOUNT_GEMINI.id],
    });
    const redoAdded = planRedoOnFreshPool(freshWithAddition, {
      kind: "reorder",
      movedId: ACCOUNT_OPENAI.id,
      movedLabel: "OpenAI Main",
      targetId: ACCOUNT_CLAUDE.id,
      fromIndex: 1,
      toIndex: 0,
    });
    expect(redoAdded.canRedo).toBe(true);
    if (redoAdded.canRedo) {
      expect(redoAdded.input).toEqual({
        id: "g1",
        expectedRevision: "rev-2",
        accountOrder: [ACCOUNT_OPENAI.id, ACCOUNT_CLAUDE.id, ACCOUNT_GEMINI.id],
      });
    }

    const freshRemoved = makePool({
      id: "g1",
      name: "G1",
      revision: "rev-3",
      accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_GEMINI.id],
    });
    const redoRemoved = planRedoOnFreshPool(freshRemoved, {
      kind: "reorder",
      movedId: ACCOUNT_OPENAI.id,
      movedLabel: "OpenAI Main",
      targetId: ACCOUNT_CLAUDE.id,
      fromIndex: 1,
      toIndex: 0,
    });
    expect(redoRemoved.canRedo).toBe(false);
    if (redoRemoved.canRedo === false) {
      expect(redoRemoved.reason).toContain("OpenAI Main is no longer in G1");
    }
  });

  it("re-applies only the person's capability or harness toggle onto the fresh row and blocks Redo on null revision", () => {
    const freshWithOtherCap = makePool({
      id: "g1",
      name: "G1",
      revision: "rev-2",
      disabledKinds: { transcription: true },
    });
    const capPlan = planRedoOnFreshPool(freshWithOtherCap, {
      kind: "advanced",
      patch: { disabledKinds: { "image-generation": true } },
      toggledKind: { kind: "image-generation", enabled: false },
    });
    expect(capPlan.canRedo).toBe(true);
    if (capPlan.canRedo) {
      expect(capPlan.input.disabledKinds).toEqual({ transcription: true, "image-generation": true });
      expect(capPlan.input.expectedRevision).toBe("rev-2");
    }

    const freshWithOtherHarness = makePool({
      id: "g1",
      name: "G1",
      revision: "rev-2",
      allowedHarnessesPolicy: {
        mode: "restricted",
        harnesses: ["arc", "claude", "codex", "opencode", "copilot", "antigravity"],
      },
    });
    const harnessPlan = planRedoOnFreshPool(freshWithOtherHarness, {
      kind: "allowed-harnesses-toggle",
      harnessId: "codex",
      enabled: false,
    });
    expect(harnessPlan.canRedo).toBe(true);
    if (harnessPlan.canRedo) {
      expect(harnessPlan.input.allowedHarnesses).toEqual(["arc", "claude", "opencode", "copilot", "antigravity"]);
      expect(harnessPlan.input.expectedRevision).toBe("rev-2");
    }

    const unreadable = makePool({ id: "g1", name: "G1", revision: null });
    const blocked = planRedoOnFreshPool(unreadable, { kind: "advanced", patch: { placement: "fill" } });
    expect(blocked.canRedo).toBe(false);

    const changes = describePoolChanges(
      makePool({ id: "g1", name: "G1", accountOrder: [ACCOUNT_CLAUDE.id] }),
      makePool({ id: "g1", name: "Studio", accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id], placement: "fill" }),
      {
        profiles: [],
        nameOfAccount: (id) => (id === ACCOUNT_OPENAI.id ? "OpenAI Main" : id),
        nameOfSignIn: (id) => id,
      },
    );
    expect(changes.some((line) => line.includes('Name is now "Studio"'))).toBe(true);
    expect(changes.some((line) => line.includes("Added OpenAI Main"))).toBe(true);
    expect(changes.some((line) => line.includes("Fill"))).toBe(true);
  });
});

describe("ProvidersSection stale-save conflict handling and response adoption", () => {
  function mountWithPools(opts: {
    pools: AccountPool[];
    providers?: Array<Record<string, unknown>>;
    unpooledProfileIds?: string[];
    signIns?: MachineSignInRecord[];
    onPoolsList?: (callNumber: number) => unknown;
    onUpdate?: (params: Record<string, unknown>, callNumber: number) => unknown;
    onCreate?: (params: Record<string, unknown>) => unknown;
    onDelete?: (params: Record<string, unknown>) => unknown;
    onRemoveAccount?: (params: Record<string, unknown>) => unknown;
  }) {
    let poolsListCalls = 0;
    const updateCalls: Array<Record<string, unknown>> = [];
    const poolsRef = { current: opts.pools.map((p) => ({ ...p })) };

    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: { providers: opts.providers ?? [ACCOUNT_CLAUDE, ACCOUNT_OPENAI, ACCOUNT_GEMINI] },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "providers.available") return { ok: true, payload: { providers: [] } };
      if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
      if (method === "models.purposes") return { ok: true, payload: { revision: 1, purposes: {} } };
      if (method === "apikeys.list") return { ok: true, payload: { keys: [] } };
      if (method === "harnesses.signIns.list") {
        return {
          ok: true,
          payload: { now: Date.now(), harness: "antigravity", signIns: opts.signIns ?? [SIGN_IN_A, SIGN_IN_B] },
        };
      }
      if (method === "harnesses.quota.get") {
        return {
          ok: true,
          payload: { harness: "antigravity", now: Date.now(), hold: { thresholdPercent: 3 }, machines: [] },
        };
      }
      if (method === "harnesses.pool.get") {
        return { ok: true, payload: { harness: params?.harness, transportMode: "endpoint-routed", poolId: "default" } };
      }
      if (method === "pools.list") {
        poolsListCalls += 1;
        if (opts.onPoolsList) return opts.onPoolsList(poolsListCalls);
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            agentPools: {},
            unpooledProfileIds: opts.unpooledProfileIds ?? [],
            pools: poolsRef.current,
          },
        };
      }
      if (method === "pools.create") {
        if (opts.onCreate) return opts.onCreate(params ?? {});
        const created = makePool({
          id: "studio",
          name: String(params?.name ?? "Studio"),
          revision: "rev-created-1",
          accountOrder: [],
          accountCount: 0,
        });
        poolsRef.current = [...poolsRef.current, created];
        return { ok: true, payload: { pool: created } };
      }
      if (method === "pools.update") {
        updateCalls.push(params ?? {});
        if (opts.onUpdate) {
          return opts.onUpdate(params ?? {}, updateCalls.length);
        }
        const target = poolsRef.current.find((p) => p.id === params?.id);
        const updated = makePool({
          ...(target ?? { id: String(params?.id ?? "g1"), name: "G1" }),
          ...(typeof params?.name === "string" ? { name: params.name } : {}),
          ...(Array.isArray(params?.accountOrder)
            ? { accountOrder: params.accountOrder as string[], accountCount: (params.accountOrder as string[]).length }
            : {}),
          revision: `rev-saved-${updateCalls.length}`,
        });
        poolsRef.current = poolsRef.current.map((p) => (p.id === updated.id ? updated : p));
        return { ok: true, payload: { pool: updated } };
      }
      if (method === "pools.delete") {
        if (opts.onDelete) return opts.onDelete(params ?? {});
        poolsRef.current = poolsRef.current.filter((p) => p.id !== params?.id);
        return { ok: true, payload: { ok: true } };
      }
      if (method === "pools.removeAccount") {
        if (opts.onRemoveAccount) return opts.onRemoveAccount(params ?? {});
        return { ok: true, payload: { removedFrom: [String(params?.poolId ?? "g1")] } };
      }
      return { ok: true, payload: {} };
    });

    const rendered = render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );
    return {
      ...rendered,
      getPoolsListCalls: () => poolsListCalls,
      updateCalls,
      poolsRef,
    };
  }

  it("adopts pools.create and pools.update answers directly with no pools.list reload and sends the new revision on follow-up edits", async () => {
    const { container, getPoolsListCalls, updateCalls } = mountWithPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
        }),
        makePool({ id: "g1", name: "G1", revision: "rev-g1", accountOrder: [ACCOUNT_CLAUDE.id] }),
      ],
      onUpdate: (params, n) => {
        const base = makePool({
          id: "g1",
          name: typeof params.name === "string" ? params.name : "G1",
          revision: `rev-g${n + 1}`,
          accountOrder: Array.isArray(params.accountOrder) ? (params.accountOrder as string[]) : [ACCOUNT_CLAUDE.id],
          placement: params.placement === "fill" ? "fill" : undefined,
        });
        return { ok: true, payload: { pool: base } };
      },
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="g1"]')).not.toBeNull());
    const initialListCalls = getPoolsListCalls();

    // Create a new pool -> adopts created row with ZERO pools.list reloads.
    fireEvent.click(container.querySelector("[data-new-pool-tab]")!);
    const nameInput = await waitFor(() => document.querySelector("[data-new-pool-name-input]") as HTMLInputElement);
    fireEvent.change(nameInput, { target: { value: "Studio" } });
    fireEvent.click(document.querySelector("[data-new-pool-submit]")!);
    await waitFor(() => expect(container.querySelector('[data-pool-editor="studio"]')).not.toBeNull());
    expect(getPoolsListCalls()).toBe(initialListCalls);

    // Switch to G1, add an account, then rename: each save sends the latest revision with zero pools.list reloads.
    fireEvent.click(container.querySelector('[data-pool-tab="g1"]')!);
    await waitFor(() => expect(container.querySelector('[data-pool-editor="g1"]')).not.toBeNull());

    fireEvent.click(container.querySelector("[data-pool-add-account]")!);
    fireEvent.click(document.querySelector(`[data-pool-add-existing="${ACCOUNT_OPENAI.id}"]`)!);
    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      id: "g1",
      accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
      expectedRevision: "rev-g1",
    });
    expect(getPoolsListCalls()).toBe(initialListCalls);

    // Second save must send the revision returned by the first update ("rev-g2").
    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    const advName = container.querySelector("[data-pool-advanced-name]") as HTMLInputElement;
    fireEvent.change(advName, { target: { value: "G1 Prime" } });
    fireEvent.click(container.querySelector("[data-pool-advanced-name-save]")!);
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "g1",
      name: "G1 Prime",
      expectedRevision: "rev-g2",
    });
    expect(getPoolsListCalls()).toBe(initialListCalls);
  });

  it("handles pool_conflict on Advanced fields with no silent retry, shows fresh row and attempted change, and lets one-click Redo or Keep latest", async () => {
    const freshRow = makePool({
      id: "g1",
      name: "G1 Updated Elsewhere",
      revision: "rev-2",
      accountOrder: [ACCOUNT_CLAUDE.id],
      placement: "spread",
    });
    const { container, updateCalls } = mountWithPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id],
        }),
        makePool({ id: "g1", name: "G1", revision: "rev-1", accountOrder: [ACCOUNT_CLAUDE.id] }),
      ],
      onUpdate: (params, callNum) => {
        if (callNum === 1) return conflictResponse(freshRow);
        return {
          ok: true,
          payload: {
            pool: makePool({
              ...freshRow,
              placement: params.placement as AccountPool["placement"],
              revision: "rev-3",
            }),
          },
        };
      },
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="g1"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="g1"]')!);
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="g1"]')).not.toBeNull());

    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    fireEvent.click(container.querySelector("[data-pool-placement-select]")!);
    fireEvent.click(await screen.findByRole("option", { name: "Fill (use order first)" }));

    const banner = await waitFor(() => {
      const el = container.querySelector('[data-pool-conflict-banner="g1"]') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    // No silent retry: exactly one pools.update call happened.
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]).toEqual({ id: "g1", placement: "fill", expectedRevision: "rev-1" });
    // Fresh row adopted immediately (tab name & diff reflect "G1 Updated Elsewhere").
    expect(banner.textContent).toContain("Someone else changed G1 Updated Elsewhere");
    expect(banner.textContent).toContain('Name is now "G1 Updated Elsewhere"');
    expect(banner.textContent).toContain("Your change:");
    expect(banner.textContent).toContain("Fill");

    // One-click Redo sends the fresh row's revision ("rev-2") and clears the banner.
    fireEvent.click(within(banner).getByRole("button", { name: "Redo my change" }));
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({ id: "g1", placement: "fill", expectedRevision: "rev-2" });
    await waitFor(() => expect(container.querySelector('[data-pool-conflict-banner="g1"]')).toBeNull());
  });

  it("handles pool_conflict on Add account and keeps concurrent additions on Redo", async () => {
    const freshRow = makePool({
      id: "g1",
      name: "G1",
      revision: "rev-2",
      accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_GEMINI.id],
    });
    const { container, updateCalls } = mountWithPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id, ACCOUNT_GEMINI.id],
        }),
        makePool({ id: "g1", name: "G1", revision: "rev-1", accountOrder: [ACCOUNT_CLAUDE.id] }),
      ],
      onUpdate: (params, callNum) => {
        if (callNum === 1) return conflictResponse(freshRow);
        return {
          ok: true,
          payload: {
            pool: makePool({
              ...freshRow,
              accountOrder: params.accountOrder as string[],
              revision: "rev-3",
            }),
          },
        };
      },
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="g1"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="g1"]')!);
    await waitFor(() => expect(container.querySelector('[data-pool-editor="g1"]')).not.toBeNull());

    fireEvent.click(container.querySelector("[data-pool-add-account]")!);
    fireEvent.click(document.querySelector(`[data-pool-add-existing="${ACCOUNT_OPENAI.id}"]`)!);

    const banner = await waitForElement(container, '[data-pool-conflict-banner="g1"]');
    expect(banner).not.toBeNull();
    expect(updateCalls).toHaveLength(1);
    expect(banner.textContent).toContain("Added Gemini Alt");
    expect(banner.textContent).toContain("Add OpenAI Main to G1");

    fireEvent.click(within(banner).getByRole("button", { name: "Redo my change" }));
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    // Keeps Gemini Alt from the fresh row AND appends OpenAI Main with rev-2.
    expect(updateCalls[1]).toEqual({
      id: "g1",
      accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_GEMINI.id, ACCOUNT_OPENAI.id],
      expectedRevision: "rev-2",
    });
  });

  it("handles pool_conflict on harness sign-ins (add and remove) and allowed harnesses without silent retry", async () => {
    const freshAfterAdd = makePool({
      id: "g1",
      name: "G1",
      revision: "rev-2",
      harnessSignIns: [
        {
          profileId: SIGN_IN_B.profileId!,
          provider: "google-antigravity",
          nodeId: SIGN_IN_B.nodeId,
          home: SIGN_IN_B.home,
          status: "signed-in",
          available: true,
        },
      ],
    });
    const freshAfterRemove = makePool({
      id: "g1",
      name: "G1",
      revision: "rev-4",
      allowedHarnessesPolicy: {
        mode: "restricted",
        harnesses: ["arc", "claude", "codex", "opencode", "copilot", "antigravity"],
      },
      harnessSignIns: [
        {
          profileId: SIGN_IN_B.profileId!,
          provider: "google-antigravity",
          nodeId: SIGN_IN_B.nodeId,
          home: SIGN_IN_B.home,
          status: "signed-in",
          available: true,
        },
        {
          profileId: SIGN_IN_A.profileId!,
          provider: "google-antigravity",
          nodeId: SIGN_IN_A.nodeId,
          home: SIGN_IN_A.home,
          status: "signed-in",
          available: true,
        },
      ],
    });

    const { container, updateCalls } = mountWithPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id],
        }),
        makePool({ id: "g1", name: "G1", revision: "rev-1", accountOrder: [ACCOUNT_CLAUDE.id] }),
      ],
      onUpdate: (params, callNum) => {
        if (callNum === 1) return conflictResponse(freshAfterAdd);
        if (callNum === 2) {
          return {
            ok: true,
            payload: {
              pool: makePool({
                ...freshAfterAdd,
                revision: "rev-3",
                harnessSignIns: freshAfterRemove.harnessSignIns,
              }),
            },
          };
        }
        if (callNum === 3) return conflictResponse(freshAfterRemove);
        if (callNum === 4) {
          return {
            ok: true,
            payload: {
              pool: makePool({
                ...freshAfterRemove,
                revision: "rev-5",
                harnessSignIns: [freshAfterAdd.harnessSignIns![0]],
              }),
            },
          };
        }
        // Allowed harnesses conflict on call 5, Redo succeeds on call 6.
        if (callNum === 5) {
          return conflictResponse(
            makePool({
              ...freshAfterRemove,
              revision: "rev-6",
              harnessSignIns: [freshAfterAdd.harnessSignIns![0]],
              allowedHarnessesPolicy: {
                mode: "restricted",
                harnesses: ["arc", "claude", "codex", "opencode", "copilot", "antigravity"],
              },
            }),
          );
        }
        return {
          ok: true,
          payload: {
            pool: makePool({
              ...freshAfterRemove,
              revision: "rev-7",
              harnessSignIns: [freshAfterAdd.harnessSignIns![0]],
              allowedHarnessesPolicy: { mode: "restricted", harnesses: params.allowedHarnesses as string[] },
            }),
          },
        };
      },
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="g1"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="g1"]')!);
    await waitFor(() => expect(container.querySelector('[data-pool-harness-sign-ins="g1"]')).not.toBeNull());

    // 1. Add sign-in conflict -> Redo preserves SIGN_IN_B and adds SIGN_IN_A with rev-2.
    fireEvent.click(screen.getByRole("button", { name: /Add sign-in/i }));
    fireEvent.click(document.querySelector(`[data-pool-add-signin-option="${SIGN_IN_A.profileId}"]`)!);
    const addBanner = await waitForElement(container, '[data-pool-conflict-banner="g1"]');
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]).toEqual({
      id: "g1",
      harnessSignInRefs: [SIGN_IN_A.profileId],
      expectedRevision: "rev-1",
    });
    fireEvent.click(within(addBanner).getByRole("button", { name: "Redo my change" }));
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "g1",
      harnessSignInRefs: [SIGN_IN_B.profileId, SIGN_IN_A.profileId],
      expectedRevision: "rev-2",
    });

    // 2. Remove sign-in conflict -> Redo removes SIGN_IN_A using rev-4.
    const rowA = await waitForElement(container, `[data-pool-signin-row="${SIGN_IN_A.profileId}"]`);
    fireEvent.click(within(rowA).getByRole("button", { name: /Remove from pool/i }));
    const removeBanner = await waitForElement(container, '[data-pool-conflict-banner="g1"]');
    expect(updateCalls).toHaveLength(3);
    expect(updateCalls[2]).toEqual({
      id: "g1",
      harnessSignInRefs: [SIGN_IN_B.profileId],
      expectedRevision: "rev-3",
    });
    fireEvent.click(within(removeBanner).getByRole("button", { name: "Redo my change" }));
    await waitFor(() => expect(updateCalls).toHaveLength(4));
    expect(updateCalls[3]).toEqual({
      id: "g1",
      harnessSignInRefs: [SIGN_IN_B.profileId],
      expectedRevision: "rev-4",
    });

    // 3. Allowed harnesses toggle conflict -> Redo sends rev-6 and preserves concurrent restriction.
    fireEvent.click(screen.getByRole("button", { name: /Allowed harnesses/i }));
    fireEvent.click(screen.getByRole("switch", { name: /Allow Codex in G1/i }));
    const allowedBanner = await waitForElement(container, '[data-pool-conflict-banner="g1"]');
    expect(updateCalls).toHaveLength(5);
    expect(updateCalls[4].expectedRevision).toBe("rev-5");
    fireEvent.click(within(allowedBanner).getByRole("button", { name: "Redo my change" }));
    await waitFor(() => expect(updateCalls).toHaveLength(6));
    expect(updateCalls[5]).toEqual({
      id: "g1",
      allowedHarnesses: ["arc", "claude", "opencode", "copilot", "antigravity"],
      expectedRevision: "rev-6",
    });
  });

  it("handles pool_conflict on drag reorder (both keeping concurrent additions and refusing Redo when moved account was removed)", async () => {
    const freshWithNewAccount = makePool({
      id: "g1",
      name: "G1",
      revision: "rev-2",
      accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id, ACCOUNT_GEMINI.id],
    });
    const freshWithMovedRemoved = makePool({
      id: "g1",
      name: "G1",
      revision: "rev-3",
      accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_GEMINI.id],
    });

    const { container, updateCalls } = mountWithPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id, ACCOUNT_GEMINI.id],
        }),
        makePool({ id: "g1", name: "G1", revision: "rev-1", accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id] }),
      ],
      onUpdate: (_params, callNum) => {
        // First move hits conflict where Gemini was added; Redo hits a second conflict where OpenAI was removed!
        if (callNum === 1) return conflictResponse(freshWithNewAccount);
        return conflictResponse(freshWithMovedRemoved);
      },
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="g1"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="g1"]')!);
    await waitFor(() => expect(container.querySelector(`[data-routing-row="${ACCOUNT_OPENAI.id}"]`)).not.toBeNull());

    // Move OpenAI Main earlier via keyboard Alt+ArrowUp on its grip (standard RoutingList reorder path).
    const openAiGrip = screen.getByRole("button", { name: /Reorder OpenAI Main/i });
    fireEvent.keyDown(openAiGrip, { key: "ArrowUp", altKey: true });

    const banner1 = await waitForElement(container, '[data-pool-conflict-banner="g1"]');
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]).toEqual({
      id: "g1",
      accountOrder: [ACCOUNT_OPENAI.id, ACCOUNT_CLAUDE.id],
      expectedRevision: "rev-1",
    });
    // Fresh row (with Gemini Alt added) is rendered immediately; no silent retry.
    expect(container.querySelector(`[data-routing-row="${ACCOUNT_GEMINI.id}"]`)).not.toBeNull();
    expect(banner1.textContent).toContain("Added Gemini Alt");

    // Click Redo -> sends rev-2 keeping Gemini Alt, then hits second conflict where OpenAI Main is gone.
    fireEvent.click(within(banner1).getByRole("button", { name: "Redo my change" }));
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "g1",
      accountOrder: [ACCOUNT_OPENAI.id, ACCOUNT_CLAUDE.id, ACCOUNT_GEMINI.id],
      expectedRevision: "rev-2",
    });

    // Second conflict banner appears (no auto-retry loop!), explains OpenAI Main is gone, and offers no Redo button.
    const blockedMsg = await waitForElement(container, "[data-pool-conflict-redo-blocked]");
    expect(blockedMsg.textContent).toContain("OpenAI Main is no longer in G1");
    expect(container.querySelector("[data-pool-conflict-redo]")).toBeNull();
    expect(updateCalls).toHaveLength(2);

    // Keep latest dismisses the banner without any extra save call.
    fireEvent.click(container.querySelector("[data-pool-conflict-dismiss]")!);
    expect(container.querySelector('[data-pool-conflict-banner="g1"]')).toBeNull();
    expect(updateCalls).toHaveLength(2);
  });

  it("shows the repair notice and offers no save when a pool row has revision: null (never sends expectedRevision: null)", async () => {
    const { container, updateCalls, getPoolsListCalls } = mountWithPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id],
        }),
        makePool({
          id: "broken",
          name: "Broken Pool",
          revision: null,
          accountOrder: [ACCOUNT_CLAUDE.id],
          allowedHarnessesPolicy: { mode: "invalid", reason: "Stored JSON corrupt." },
        }),
      ],
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="broken"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="broken"]')!);

    const repairNotice = await waitForElement(container, '[data-pool-unreadable-revision="broken"]');
    expect(repairNotice.textContent).toContain("Broken Pool needs repair before saving");

    // Save controls are disabled: Add account, Allowed harnesses repair reset, Advanced controls.
    expect(container.querySelector("[data-pool-add-account]")?.hasAttribute("disabled")).toBe(true);
    expect(container.querySelector("[data-allowed-harnesses-repair-reset]")?.hasAttribute("disabled")).toBe(true);

    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    expect(container.querySelector("[data-pool-advanced-name]")?.hasAttribute("disabled")).toBe(true);

    expect(updateCalls).toHaveLength(0);

    // Reload button reloads pools.list without writing.
    const listsBeforeReload = getPoolsListCalls();
    fireEvent.click(container.querySelector("[data-pool-unreadable-reload]")!);
    await waitFor(() => expect(getPoolsListCalls()).toBe(listsBeforeReload + 1));
    expect(updateCalls).toHaveLength(0);
  });

  it("handles pool_conflict and null revision when adding an unpooled account", async () => {
    const freshG1 = makePool({
      id: "g1",
      name: "G1",
      revision: "rev-2",
      accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
    });
    const { container, updateCalls } = mountWithPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id],
        }),
        makePool({ id: "g1", name: "G1", revision: "rev-1", accountOrder: [ACCOUNT_CLAUDE.id] }),
        makePool({ id: "broken", name: "Broken", revision: null, accountOrder: [] }),
      ],
      unpooledProfileIds: [ACCOUNT_GEMINI.id],
      onUpdate: (params, callNum) => {
        if (callNum === 1) return conflictResponse(freshG1);
        return {
          ok: true,
          payload: {
            pool: makePool({
              ...freshG1,
              accountOrder: params.accountOrder as string[],
              revision: "rev-3",
            }),
          },
        };
      },
    });

    await waitFor(() => expect(container.querySelector(`[data-unpooled-row="${ACCOUNT_GEMINI.id}"]`)).not.toBeNull());

    // Picking a null-revision pool shows the repair error on the row and never calls pools.update.
    fireEvent.click(container.querySelector(`[data-unpooled-pool-picker="${ACCOUNT_GEMINI.id}"]`)!);
    fireEvent.click(await screen.findByRole("option", { name: /Broken/i }));
    fireEvent.click(container.querySelector(`[data-unpooled-add="${ACCOUNT_GEMINI.id}"]`)!);
    await waitFor(() =>
      expect(container.querySelector(`[data-unpooled-error="${ACCOUNT_GEMINI.id}"]`)?.textContent).toContain(
        "needs repair",
      ),
    );
    expect(updateCalls).toHaveLength(0);

    // Picking G1 hits pool_conflict, switches to G1 showing the conflict banner, and Redo succeeds with rev-2.
    fireEvent.click(container.querySelector(`[data-unpooled-pool-picker="${ACCOUNT_GEMINI.id}"]`)!);
    fireEvent.click(await screen.findByRole("option", { name: /^G1\b/i }));
    fireEvent.click(container.querySelector(`[data-unpooled-add="${ACCOUNT_GEMINI.id}"]`)!);

    const banner = await waitForElement(container, '[data-pool-conflict-banner="g1"]');
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]).toEqual({
      id: "g1",
      accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_GEMINI.id],
      expectedRevision: "rev-1",
    });

    fireEvent.click(within(banner).getByRole("button", { name: "Redo my change" }));
    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "g1",
      accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id, ACCOUNT_GEMINI.id],
      expectedRevision: "rev-2",
    });
    // Account removed from unpooled section after successful Redo without needing pools.list.
    await waitFor(() => expect(container.querySelector(`[data-unpooled-row="${ACCOUNT_GEMINI.id}"]`)).toBeNull());
  });

  it("reloads the pool row and bound keys before confirming Delete pool so the dialog shows current counts, and reloads after delete", async () => {
    let listStage = 0;
    const { container, getPoolsListCalls, poolsRef } = mountWithPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id],
        }),
        makePool({
          id: "g1",
          name: "G1",
          revision: "rev-1",
          accountOrder: [ACCOUNT_CLAUDE.id],
          accountCount: 1,
          apiKeyCount: 0,
        }),
      ],
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="g1"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="g1"]')!);
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="g1"]')).not.toBeNull());

    // Simulate another tab adding 2 accounts and binding 2 API keys before this tab clicks Delete pool.
    poolsRef.current = poolsRef.current.map((pool) =>
      pool.id === "g1"
        ? {
            ...pool,
            revision: "rev-2",
            accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id, ACCOUNT_GEMINI.id],
            accountCount: 3,
            apiKeyCount: 2,
          }
        : pool,
    );

    const listsBeforeDeleteTrigger = getPoolsListCalls();
    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    fireEvent.click(container.querySelector("[data-pool-delete-trigger]")!);

    const confirmDialog = await screen.findByRole("alertdialog");
    expect(getPoolsListCalls()).toBeGreaterThan(listsBeforeDeleteTrigger);
    expect(confirmDialog.textContent).toContain("G1 currently has 3 accounts.");
    expect(confirmDialog.textContent).toContain("2 API keys are bound to G1");

    listStage = getPoolsListCalls();
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete pool" }));

    await waitFor(() => expect(getPoolsListCalls()).toBeGreaterThan(listStage));
  });

  it("restores the pre-optimistic row, shows no Redo banner, and reloads when pool_conflict carries a malformed details.pool", async () => {
    let failReload = true;
    const { container, updateCalls, getPoolsListCalls } = mountWithPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
        }),
        makePool({
          id: "g1",
          name: "G1",
          revision: "rev-1",
          accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
        }),
      ],
      onPoolsList: (callNum) => {
        if (callNum > 1 && failReload) {
          return { ok: false, error: { message: "temporary outage" } };
        }
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            agentPools: {},
            unpooledProfileIds: [],
            pools: [
              makePool({
                id: "default",
                name: "Default Pool",
                isDefault: true,
                revision: "rev-d1",
                accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
              }),
              makePool({
                id: "g1",
                name: "G1",
                revision: "rev-1",
                accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
              }),
            ],
          },
        };
      },
      onUpdate: () => ({
        ok: false,
        error: {
          code: "pool_conflict",
          message: "This pool changed since it was loaded.",
          // Malformed partial row missing accountOrder and revision.
          details: { poolId: "g1", pool: { id: "g1" } },
        },
      }),
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="g1"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="g1"]')!);
    await waitFor(() => expect(container.querySelector(`[data-routing-row="${ACCOUNT_OPENAI.id}"]`)).not.toBeNull());

    const listsBefore = getPoolsListCalls();
    const openAiGrip = screen.getByRole("button", { name: /Reorder OpenAI Main/i });
    fireEvent.keyDown(openAiGrip, { key: "ArrowUp", altKey: true });

    await waitFor(() => expect(getPoolsListCalls()).toBeGreaterThan(listsBefore));
    expect(updateCalls).toHaveLength(1);
    expect(state.toast.error).toHaveBeenCalledWith(
      "This pool changed since it was loaded. (Move OpenAI Main to position 1)",
    );
    // Never opens a Redo banner on malformed conflict payload.
    expect(container.querySelector('[data-pool-conflict-banner="g1"]')).toBeNull();
    // Even though reload failed, the optimistic reorder is reverted and both accounts remain intact in original order.
    const rows = [...container.querySelectorAll("[data-routing-row]")].map((el) => el.getAttribute("data-routing-row"));
    expect(rows).toEqual([ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id]);
    failReload = false;
  });

  it("reloads the fresh revision after pools.removeAccount before the next pools.update", async () => {
    const { container, poolsRef, updateCalls } = mountWithPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
        }),
        makePool({
          id: "g1",
          name: "G1",
          revision: "rev-1",
          accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
        }),
      ],
      onRemoveAccount: () => {
        // Server advances g1's revision to rev-after-remove when Claude Work leaves g1.
        poolsRef.current = poolsRef.current.map((pool) =>
          pool.id === "g1"
            ? { ...pool, revision: "rev-after-remove", accountOrder: [ACCOUNT_OPENAI.id], accountCount: 1 }
            : pool,
        );
        return { ok: true, payload: { removedFrom: ["g1"] } };
      },
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="g1"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="g1"]')!);
    await waitFor(() =>
      expect(container.querySelector(`[data-row-remove-from-pool="${ACCOUNT_CLAUDE.id}"]`)).not.toBeNull(),
    );

    fireEvent.click(container.querySelector(`[data-row-remove-from-pool="${ACCOUNT_CLAUDE.id}"]`)!);
    const removeDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(removeDialog).getByRole("button", { name: /Remove from G1/i }));

    await waitFor(() => expect(container.querySelector(`[data-routing-row="${ACCOUNT_CLAUDE.id}"]`)).toBeNull());

    // Next pools.update on G1 must carry the freshly reloaded revision ("rev-after-remove").
    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    const nameInput = container.querySelector("[data-pool-advanced-name]") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "G1 After Remove" } });
    fireEvent.click(container.querySelector("[data-pool-advanced-name-save]")!);

    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      id: "g1",
      name: "G1 After Remove",
      expectedRevision: "rev-after-remove",
    });
  });

  it("does not open the Delete dialog for a different tab or on failed/already-deleted refresh in openDeleteConfirm", async () => {
    let resolveDelayedList: ((value: unknown) => void) | null = null;
    let mode: "delay" | "fail" | "gone" = "delay";

    const poolA = makePool({ id: "pool-a", name: "Pool A", revision: "rev-a1", accountOrder: [ACCOUNT_CLAUDE.id] });
    const poolB = makePool({ id: "pool-b", name: "Pool B", revision: "rev-b1", accountOrder: [ACCOUNT_OPENAI.id] });
    const poolDefault = makePool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      revision: "rev-d1",
      accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
    });

    const { container } = mountWithPools({
      pools: [poolDefault, poolA, poolB],
      onPoolsList: (callNum) => {
        if (callNum === 1) {
          return {
            ok: true,
            payload: {
              defaultPoolId: "default",
              agentPools: {},
              unpooledProfileIds: [],
              pools: [poolDefault, poolA, poolB],
            },
          };
        }
        if (mode === "delay") {
          return new Promise((resolve) => {
            resolveDelayedList = resolve;
          });
        }
        if (mode === "fail") {
          return { ok: false, error: { message: "gateway busy" } };
        }
        // "gone": pool-b was already deleted on the server.
        return {
          ok: true,
          payload: { defaultPoolId: "default", agentPools: {}, unpooledProfileIds: [], pools: [poolDefault, poolA] },
        };
      },
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="pool-a"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="pool-a"]')!);
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="pool-a"]')).not.toBeNull());

    // 1. Start Delete pool on Pool A, switch to Pool B before pools.list settles -> must NOT open Delete Pool B!
    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    fireEvent.click(container.querySelector("[data-pool-delete-trigger]")!);
    await waitFor(() => expect(resolveDelayedList).not.toBeNull());

    fireEvent.click(container.querySelector('[data-pool-tab="pool-b"]')!);
    await waitFor(() => expect(container.querySelector('[data-pool-advanced="pool-b"]')).not.toBeNull());

    await act(async () => {
      resolveDelayedList!({
        ok: true,
        payload: {
          defaultPoolId: "default",
          agentPools: {},
          unpooledProfileIds: [],
          pools: [poolDefault, poolA, poolB],
        },
      });
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();

    // 2. Refresh fails on Pool B -> toast error, must NOT open Delete dialog with stale counts.
    mode = "fail";
    fireEvent.click(container.querySelector("[data-pool-delete-trigger]")!);
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith("Could not refresh this pool before deleting. Try again."),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();

    // 3. Pool B was already deleted on the server -> toast info, must NOT open Delete dialog.
    mode = "gone";
    fireEvent.click(container.querySelector("[data-pool-delete-trigger]")!);
    await waitFor(() => expect(state.toast.info).toHaveBeenCalledWith("This pool was already deleted."));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("repairs a null-revision pool with allowedHarnessesError by widening to all compatible without expectedRevision", async () => {
    const { container, updateCalls, getPoolsListCalls } = mountWithPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id],
        }),
        makePool({
          id: "broken",
          name: "Broken Pool",
          revision: null,
          accountOrder: [ACCOUNT_CLAUDE.id],
          allowedHarnessesPolicy: { mode: "invalid", reason: "Stored allowedHarnesses JSON is corrupt." },
          allowedHarnessesError: "Stored allowedHarnesses JSON is corrupt.",
        }),
      ],
      onUpdate: (params, callNum) => {
        if (callNum === 1) {
          return {
            ok: true,
            payload: {
              pool: makePool({
                id: "broken",
                name: "Broken Pool",
                revision: "rev-repaired-1",
                accountOrder: [ACCOUNT_CLAUDE.id],
                allowedHarnessesPolicy: { mode: "all-compatible" },
              }),
            },
          };
        }
        return {
          ok: true,
          payload: {
            pool: makePool({
              id: "broken",
              name: typeof params.name === "string" ? params.name : "Broken Pool",
              revision: "rev-repaired-2",
              accountOrder: [ACCOUNT_CLAUDE.id],
              allowedHarnessesPolicy: { mode: "all-compatible" },
            }),
          },
        };
      },
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="broken"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="broken"]')!);

    const notice = await waitForElement(container, '[data-pool-unreadable-revision="broken"]');
    expect(within(notice).getByRole("button", { name: /Reload/i })).toBeTruthy();
    const repairBtn = within(notice).getByRole("button", { name: /all compatible/i });
    const listsBefore = getPoolsListCalls();

    fireEvent.click(repairBtn);

    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({ id: "broken", allowedHarnesses: null });
    expect("expectedRevision" in updateCalls[0]).toBe(false);
    // Adopts the returned row directly with no pools.list reload and drops the repair notice.
    await waitFor(() => expect(container.querySelector('[data-pool-unreadable-revision="broken"]')).toBeNull());
    expect(getPoolsListCalls()).toBe(listsBefore);

    // Normal saves now work using the repaired string revision.
    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    const nameInput = container.querySelector("[data-pool-advanced-name]") as HTMLInputElement;
    expect(nameInput.hasAttribute("disabled")).toBe(false);
    fireEvent.change(nameInput, { target: { value: "Fixed Pool" } });
    fireEvent.click(container.querySelector("[data-pool-advanced-name-save]")!);

    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({
      id: "broken",
      name: "Fixed Pool",
      expectedRevision: "rev-repaired-1",
    });
  });

  it("repairs a null-revision pool with harnessSignInRefsError by listing readable sign-ins and resending them (or null when none are readable)", async () => {
    const { container, updateCalls } = mountWithPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id],
        }),
        makePool({
          id: "broken",
          name: "Broken Pool",
          revision: null,
          accountOrder: [ACCOUNT_CLAUDE.id],
          harnessSignInRefsError: "Stored harnessSignInRefs contains invalid entry.",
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
        makePool({
          id: "broken-empty",
          name: "Broken Empty Sign-ins",
          revision: null,
          accountOrder: [ACCOUNT_CLAUDE.id],
          harnessSignInRefsError: "Stored harnessSignInRefs is unreadable JSON.",
          harnessSignIns: [],
        }),
      ],
      onUpdate: (params) => ({
        ok: true,
        payload: {
          pool: makePool({
            id: String(params.id),
            name: params.id === "broken" ? "Broken Pool" : "Broken Empty Sign-ins",
            revision: `rev-signins-repaired-${String(params.id)}`,
            accountOrder: [ACCOUNT_CLAUDE.id],
            ...(Array.isArray(params.harnessSignInRefs) && params.harnessSignInRefs.length > 0
              ? {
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
                }
              : {}),
          }),
        },
      }),
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="broken"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="broken"]')!);

    const notice = await waitForElement(container, '[data-pool-unreadable-revision="broken"]');
    // Lists the readable sign-in inside the repair notice and resends it to overwrite the read error.
    expect(notice.textContent).toContain("Workstation D1");
    expect(within(notice).getByRole("button", { name: /Reload/i })).toBeTruthy();

    const repairBtn = notice.querySelector("[data-pool-unreadable-repair]") as HTMLButtonElement | null;
    expect(repairBtn).not.toBeNull();
    fireEvent.click(repairBtn!);

    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({ id: "broken", harnessSignInRefs: [SIGN_IN_A.profileId!] });
    expect("expectedRevision" in updateCalls[0]).toBe(false);
    await waitFor(() => expect(container.querySelector('[data-pool-unreadable-revision="broken"]')).toBeNull());

    // When no readable sign-ins exist, repair sends harnessSignInRefs: null with no expectedRevision.
    fireEvent.click(container.querySelector('[data-pool-tab="broken-empty"]')!);
    const emptyNotice = await waitForElement(container, '[data-pool-unreadable-revision="broken-empty"]');
    fireEvent.click(emptyNotice.querySelector("[data-pool-unreadable-repair]") as HTMLButtonElement);

    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({ id: "broken-empty", harnessSignInRefs: null });
    expect("expectedRevision" in updateCalls[1]).toBe(false);
    await waitFor(() => expect(container.querySelector('[data-pool-unreadable-revision="broken-empty"]')).toBeNull());
  });

  it("repairs a null-revision pool with neither field error by sending all four older fields explicitly and naming accounts and settings", async () => {
    const { container, updateCalls } = mountWithPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
        }),
        makePool({
          id: "broken",
          name: "Broken Pool",
          revision: null,
          accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
          disabledKinds: { "image-generation": true },
          strategy: { kind: "auto" },
          placement: "fill",
          allowedHarnessesPolicy: { mode: "all-compatible" },
        }),
      ],
      onUpdate: () => ({
        ok: true,
        payload: {
          pool: makePool({
            id: "broken",
            name: "Broken Pool",
            revision: "rev-rewritten",
            accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
            disabledKinds: { "image-generation": true },
            strategy: { kind: "auto" },
            placement: "fill",
            allowedHarnessesPolicy: { mode: "all-compatible" },
          }),
        },
      }),
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="broken"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="broken"]')!);

    const notice = await waitForElement(container, '[data-pool-unreadable-revision="broken"]');
    expect(notice.textContent).toContain(
      "Some saved settings for Broken Pool couldn't be read. Arc is already using this pool as shown here; saving stores it as shown.",
    );
    expect(notice.textContent).toContain("Claude Work");
    expect(notice.textContent).toContain("OpenAI Main");
    expect(notice.textContent).toContain("Auto");
    expect(notice.textContent).toContain("Fill");
    expect(notice.textContent).toContain("Making images");
    expect(within(notice).getByRole("button", { name: /Reload/i })).toBeTruthy();

    const repairBtn = notice.querySelector("[data-pool-unreadable-repair]") as HTMLButtonElement | null;
    expect(repairBtn).not.toBeNull();
    fireEvent.click(repairBtn!);

    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      id: "broken",
      accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
      disabledKinds: { "image-generation": true },
      strategy: { kind: "auto" },
      placement: "fill",
    });
    expect("expectedRevision" in updateCalls[0]).toBe(false);
    await waitFor(() => expect(container.querySelector('[data-pool-unreadable-revision="broken"]')).toBeNull());
  });

  it("warns plainly when legacy-columns repair has an empty accountOrder, sends null for unset switches/placement, and shows runtime refusals verbatim", async () => {
    const runtimeRefusal = "Refused: cannot leave Claude Work in no pool.";
    const { container, updateCalls } = mountWithPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id],
        }),
        makePool({
          id: "empty-broken",
          name: "Empty Broken",
          revision: null,
          accountOrder: [],
          strategy: { kind: "inherit" },
          allowedHarnessesPolicy: { mode: "all-compatible" },
        }),
      ],
      onUpdate: () => ({
        ok: false,
        error: { message: runtimeRefusal },
      }),
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="empty-broken"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="empty-broken"]')!);

    const notice = await waitForElement(container, '[data-pool-unreadable-revision="empty-broken"]');
    expect(notice.textContent).toContain(
      "Some saved settings for Empty Broken couldn't be read. Arc is already using this pool as shown here; saving stores it as shown.",
    );
    expect(notice.textContent).toMatch(/no accounts in effect/i);
    expect(notice.textContent).toMatch(/adding accounts before saving/i);

    const repairBtn = notice.querySelector("[data-pool-unreadable-repair]") as HTMLButtonElement;
    fireEvent.click(repairBtn);

    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      id: "empty-broken",
      accountOrder: [],
      disabledKinds: null,
      strategy: { kind: "inherit" },
      placement: null,
    });
    expect("expectedRevision" in updateCalls[0]).toBe(false);

    await waitFor(() => {
      expect(notice.querySelector("[data-pool-unreadable-error]")?.textContent).toBe(runtimeRefusal);
    });
    expect(state.toast.error).toHaveBeenCalledWith(runtimeRefusal);
  });

  it("keeps showing the repair notice for what remains when revision is still null after one repair", async () => {
    const { container, updateCalls } = mountWithPools({
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id],
        }),
        makePool({
          id: "broken",
          name: "Broken Pool",
          revision: null,
          accountOrder: [ACCOUNT_CLAUDE.id],
          allowedHarnessesPolicy: { mode: "invalid", reason: "Corrupt allowedHarnesses." },
          allowedHarnessesError: "Corrupt allowedHarnesses.",
          harnessSignInRefsError: "Corrupt harnessSignInRefs.",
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
      ],
      onUpdate: (_params, callNum) => {
        if (callNum === 1) {
          // Allowed harnesses fixed, but harnessSignInRefsError remains -> revision is STILL null.
          return {
            ok: true,
            payload: {
              pool: makePool({
                id: "broken",
                name: "Broken Pool",
                revision: null,
                accountOrder: [ACCOUNT_CLAUDE.id],
                allowedHarnessesPolicy: { mode: "all-compatible" },
                harnessSignInRefsError: "Corrupt harnessSignInRefs.",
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
            },
          };
        }
        return {
          ok: true,
          payload: {
            pool: makePool({
              id: "broken",
              name: "Broken Pool",
              revision: "rev-all-clean",
              accountOrder: [ACCOUNT_CLAUDE.id],
              allowedHarnessesPolicy: { mode: "all-compatible" },
            }),
          },
        };
      },
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="broken"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="broken"]')!);

    // Step 1: allowedHarnessesError repair first.
    const notice1 = await waitForElement(container, '[data-pool-unreadable-revision="broken"]');
    fireEvent.click(within(notice1).getByRole("button", { name: /all compatible/i }));

    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({ id: "broken", allowedHarnesses: null });
    expect("expectedRevision" in updateCalls[0]).toBe(false);

    // Notice stays up for the remaining harnessSignInRefsError and now lists Workstation D1.
    await waitFor(() => {
      const notice2 = container.querySelector('[data-pool-unreadable-revision="broken"]');
      expect(notice2).not.toBeNull();
      expect(notice2?.textContent).toContain("Workstation D1");
    });

    const repairBtn2 = container.querySelector("[data-pool-unreadable-repair]") as HTMLButtonElement;
    fireEvent.click(repairBtn2);

    await waitFor(() => expect(updateCalls).toHaveLength(2));
    expect(updateCalls[1]).toEqual({ id: "broken", harnessSignInRefs: [SIGN_IN_A.profileId!] });
    expect("expectedRevision" in updateCalls[1]).toBe(false);

    // Revision is now a string -> notice drops cleanly.
    await waitFor(() => expect(container.querySelector('[data-pool-unreadable-revision="broken"]')).toBeNull());
  });

  it("keeps a hidden router connection at its original index when dragging accounts around it", async () => {
    const routerAccount = {
      id: "cliproxy:default",
      provider: "cliproxy",
      source: "profile",
      type: "api_key",
      routerType: "cliproxy",
      customName: "CLIProxyAPI",
      baseUrl: "https://router.example.test/v1",
    };

    const { container, updateCalls } = mountWithPools({
      providers: [ACCOUNT_CLAUDE, routerAccount, ACCOUNT_OPENAI],
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id, routerAccount.id, ACCOUNT_OPENAI.id],
        }),
        makePool({
          id: "g1",
          name: "G1",
          revision: "rev-1",
          accountOrder: [ACCOUNT_CLAUDE.id, routerAccount.id, ACCOUNT_OPENAI.id],
        }),
      ],
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="g1"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="g1"]')!);
    await waitFor(() => expect(container.querySelector(`[data-routing-row="${ACCOUNT_OPENAI.id}"]`)).not.toBeNull());

    // Drag the second visible account (OpenAI Main) above the first (Claude Work).
    // The router sits at index 1 between them and must keep index 1.
    const openAiGrip = screen.getByRole("button", { name: /Reorder OpenAI Main/i });
    fireEvent.keyDown(openAiGrip, { key: "ArrowUp", altKey: true });

    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      id: "g1",
      accountOrder: [ACCOUNT_OPENAI.id, routerAccount.id, ACCOUNT_CLAUDE.id],
      expectedRevision: "rev-1",
    });
  });

  it("keeps a hidden unknown id at the start of accountOrder when dragging visible accounts", async () => {
    const unknownId = "legacy:hidden-account";

    const { container, updateCalls } = mountWithPools({
      providers: [ACCOUNT_CLAUDE, ACCOUNT_OPENAI],
      pools: [
        makePool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          revision: "rev-d1",
          accountOrder: [ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
        }),
        makePool({
          id: "g1",
          name: "G1",
          revision: "rev-1",
          accountOrder: [unknownId, ACCOUNT_CLAUDE.id, ACCOUNT_OPENAI.id],
        }),
      ],
    });

    await waitFor(() => expect(container.querySelector('[data-pool-tab="g1"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-pool-tab="g1"]')!);
    await waitFor(() => expect(container.querySelector(`[data-routing-row="${ACCOUNT_OPENAI.id}"]`)).not.toBeNull());

    const openAiGrip = screen.getByRole("button", { name: /Reorder OpenAI Main/i });
    fireEvent.keyDown(openAiGrip, { key: "ArrowUp", altKey: true });

    await waitFor(() => expect(updateCalls).toHaveLength(1));
    expect(updateCalls[0]).toEqual({
      id: "g1",
      accountOrder: [unknownId, ACCOUNT_OPENAI.id, ACCOUNT_CLAUDE.id],
      expectedRevision: "rev-1",
    });
  });
});
