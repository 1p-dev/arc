/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SimulateBox } from "@/components/settings/RoutingSection";
import { WhatDecidesTrace } from "@/components/settings/WhatDecidesTrace";
import {
  buildWhatDecidesTrace,
  resolveWhatDecidesPoolHref,
} from "@/components/settings/what-decides-trace";
import type { AccountPool } from "@/gateway/accountPools";
import { useRoutingApi, type ResolvedRoute } from "@/gateway/routing";
import { GatewayContext } from "@/gateway/store";
import { LOADER_DELAY_MS } from "@/hooks/useDelayedTrue";
import type { ModelChoice } from "@/monitors/hooks";

const POOLS: AccountPool[] = [
  {
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["anthropic:work"],
    strategy: { kind: "inherit" },
    accountCount: 1,
  },
  {
    id: "550e8400-e29b-41d4-a716-446655440000",
    name: "Studio Pool",
    isDefault: false,
    accountOrder: ["openai:studio"],
    strategy: { kind: "inherit" },
    accountCount: 1,
  },
  {
    id: "pool-disabled-chat",
    name: "Images Only",
    isDefault: false,
    accountOrder: ["openai:img"],
    strategy: { kind: "inherit" },
    disabledKinds: { chat: true },
    accountCount: 1,
  },
];

const MODELS: ModelChoice[] = [
  { provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  { provider: "openai", id: "gpt-5.3", name: "GPT 5.3" },
];

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useRoutingApi().test pool context parsing", () => {
  const apiWith = (request: ReturnType<typeof vi.fn>) =>
    renderHook(() => useRoutingApi(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <GatewayContext.Provider value={{ request } as never}>{children}</GatewayContext.Provider>
      ),
    }).result.current;

  it("reads activePool, projectPoolPolicy, poolSource, poolExists, and fenced state from routing.test", async () => {
    const request = vi.fn().mockResolvedValueOnce({
      ok: true,
      payload: {
        route: {
          primary: { provider: "openai", model: "gpt-5.3" },
          fallbacks: [],
          source: "rule",
          matchedRuleId: "rule-studio",
          poolId: "550e8400-e29b-41d4-a716-446655440000",
          poolName: "Studio Pool",
        },
        activePool: {
          id: "550e8400-e29b-41d4-a716-446655440000",
          name: "Studio Pool",
          source: "project",
          exists: true,
          payerSummary: "Studio Pool pays",
        },
        projectPoolPolicy: {
          projectId: "north-project",
          projectName: "North Project",
          defaultPoolId: "550e8400-e29b-41d4-a716-446655440000",
          allowedPools: ["550e8400-e29b-41d4-a716-446655440000"],
          effectiveAllowedPools: ["550e8400-e29b-41d4-a716-446655440000"],
        },
      },
    });
    const api = apiWith(request);
    const route = await api.test({ projectId: "north-project" });

    expect(route.poolSource).toBe("project");
    expect(route.poolExists).toBe(true);
    expect(route.activePool?.name).toBe("Studio Pool");
    expect(route.projectPoolPolicy?.projectName).toBe("North Project");
  });

  it("propagates needsConfirmation, confirmationNote, and poolRefused from routing.test", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          route: {
            primary: { provider: "openai", model: "gpt-5.3" },
            fallbacks: [],
            source: "default",
            poolId: "outside-pool",
            poolName: "Outside Pool",
            poolSource: "session_explicit",
            poolExists: true,
          },
          activePool: {
            id: "outside-pool",
            name: "Outside Pool",
            source: "session_explicit",
            exists: true,
            payerSummary: "Outside Pool pays",
            needsConfirmation: true,
            confirmationNote:
              'Account pool "Outside Pool" is outside Studio Project\'s allowed pools (studio); picking it for a chat in Studio Project asks the operator to confirm first.',
            simulationNote:
              "Simulation only; picking this pool for a real chat checks project permissions again when applied.",
          },
          projectPoolPolicy: {
            projectId: "studio-project",
            projectName: "Studio Project",
            defaultPoolId: "studio",
            allowedPools: [],
            effectiveAllowedPools: ["studio"],
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          route: {
            fallbacks: [],
            source: "none",
            poolId: "ghost-pool",
            poolSource: "session_explicit",
            poolExists: false,
            poolRefused: true,
          },
          activePool: {
            id: "ghost-pool",
            name: "ghost-pool",
            source: "session_explicit",
            exists: false,
          },
          reason:
            'Account pool "ghost-pool" could not be found, so chat paused instead of falling back to another payer\'s accounts.',
        },
      });
    const api = apiWith(request);

    const confirmed = await api.test({ projectId: "studio-project", poolId: "outside-pool" });
    expect(confirmed.activePool?.needsConfirmation).toBe(true);
    expect(confirmed.activePool?.confirmationNote).toContain("Outside Pool");
    expect(confirmed.activePool?.simulationNote).toBe(
      "Simulation only; picking this pool for a real chat checks project permissions again when applied.",
    );
    expect(confirmed.poolSource).toBe("session_explicit");

    const refused = await api.test({ projectId: "studio-project", poolId: "ghost-pool" });
    expect(refused.poolRefused).toBe(true);
    expect(refused.poolExists).toBe(false);
    expect(refused.reason).toMatch(/could not be found/i);
  });

  it("propagates deleted pool and fenced store flags from routing.test", async () => {
    const request = vi.fn().mockResolvedValueOnce({
      ok: true,
      payload: {
        route: {
          fallbacks: [],
          source: "none",
          poolId: "99999999-1111-2222-3333-444444444444",
          poolSource: "agent",
          poolExists: false,
        },
        activePool: {
          id: "99999999-1111-2222-3333-444444444444",
          name: "99999999-1111-2222-3333-444444444444",
          source: "agent",
          exists: false,
          storeUnavailableFenced: true,
        },
      },
    });
    const api = apiWith(request);
    const route = await api.test({ agentId: "project-lead" });

    expect(route.poolExists).toBe(false);
    expect(route.poolStoreUnavailableFenced).toBe(true);
    expect(route.activePool?.exists).toBe(false);
  });
});

describe("buildWhatDecidesTrace pool facts and safety", () => {
  it("reports resolved project pool and why even when no explicit pool filter was selected", () => {
    const route: ResolvedRoute = {
      primary: { provider: "openai", model: "gpt-5.3" },
      fallbacks: [],
      source: "default",
      poolId: "550e8400-e29b-41d4-a716-446655440000",
      poolName: "Studio Pool",
      poolSource: "project",
      poolExists: true,
      activePool: {
        id: "550e8400-e29b-41d4-a716-446655440000",
        name: "Studio Pool",
        source: "project",
        exists: true,
        payerSummary: "Studio Pool pays",
        inheritedFallback: null,
      },
      projectPoolPolicy: {
        projectId: "north-project",
        projectName: "North Project",
        defaultPoolId: "550e8400-e29b-41d4-a716-446655440000",
        allowedPools: ["550e8400-e29b-41d4-a716-446655440000"],
        effectiveAllowedPools: ["550e8400-e29b-41d4-a716-446655440000"],
      },
    };
    const trace = buildWhatDecidesTrace({
      route,
      table: { default: { models: ["openai/gpt-5.3"] } },
      pools: POOLS,
      connectedModels: MODELS,
      unavailable: [],
    });

    expect(trace.activePoolName).toBe("Studio Pool");
    expect(trace.activePoolSource).toBe("project");
    expect(trace.activePoolSourceLabel).toBe("Project");
    expect(trace.activePoolReason).toBe("Studio Pool is in force: North Project's pool.");
    expect(trace.activePoolExists).toBe(true);
    expect(JSON.stringify(trace)).not.toContain("550e8400-e29b-41d4-a716-446655440000");
  });

  it("explains every ActivePoolSource tier cleanly", () => {
    const cases: Array<[NonNullable<ResolvedRoute["poolSource"]>, string, RegExp]> = [
      ["agent", "Agent", /this agent's own pool/i],
      ["session_explicit", "Your pick", /picked by you/i],
      ["session_inherited", "Inherited", /inherited from the chat/i],
      ["default", "Default", /no chat, agent or project pool is set/i],
    ];
    for (const [source, expectedLabel, expectedReason] of cases) {
      const trace = buildWhatDecidesTrace({
        route: {
          primary: { provider: "anthropic", model: "claude-opus-5-5" },
          fallbacks: [],
          source: "default",
          poolId: "default",
          poolName: "Default Pool",
          poolSource: source,
          poolExists: true,
        },
        table: {},
        pools: POOLS,
        connectedModels: MODELS,
        unavailable: [],
      });
      expect(trace.activePoolSourceLabel).toBe(expectedLabel);
      expect(trace.activePoolReason).toMatch(expectedReason);
    }
  });

  it("fails closed on a deleted pool without leaking its UUID or pretending it is Default Pool", () => {
    const missingUuid = "99999999-1111-2222-3333-444444444444";
    const trace = buildWhatDecidesTrace({
      route: {
        fallbacks: [],
        source: "none",
        poolId: missingUuid,
        poolName: missingUuid,
        poolSource: "agent",
        poolExists: false,
      },
      table: {},
      pools: POOLS,
      connectedModels: MODELS,
      unavailable: [],
    });

    expect(trace.activePoolExists).toBe(false);
    expect(trace.activePoolName).toBe("Deleted pool");
    expect(trace.activePoolReason).toContain("deleted");
    expect(trace.decidingSummary).toContain("deleted");
    expect(JSON.stringify(trace)).not.toContain(missingUuid);
  });

  it("flags an unreadable fenced pool store explicitly", () => {
    const trace = buildWhatDecidesTrace({
      route: {
        fallbacks: [],
        source: "none",
        poolId: "default",
        poolName: "Default Pool",
        poolSource: "default",
        poolExists: true,
        poolStoreUnavailableFenced: true,
      },
      table: {},
      pools: POOLS,
      connectedModels: MODELS,
      unavailable: [],
    });

    expect(trace.poolStoreUnavailableFenced).toBe(true);
    expect(trace.decidingSummary).toMatch(/fenced to an empty Default Pool/i);
  });

  it("treats the __unreadable__ sentinel as unreadable/fenced rather than deleted", () => {
    const trace = buildWhatDecidesTrace({
      route: {
        fallbacks: [],
        source: "none",
        poolId: "__unreadable__",
        poolName: "Account pools",
        poolSource: "agent",
        poolExists: false,
      },
      table: {},
      pools: POOLS,
      connectedModels: MODELS,
      unavailable: [],
    });

    expect(trace.poolStoreUnavailableFenced).toBe(true);
    expect(trace.activePoolName).toBe("Account pools");
    expect(trace.decidingSummary).toMatch(/could not be read/i);
    expect(trace.decidingSummary).not.toMatch(/deleted/i);
    expect(
      resolveWhatDecidesPoolHref({
        route: {
          fallbacks: [],
          source: "none",
          poolId: "__unreadable__",
          poolName: "Account pools",
          poolSource: "agent",
          poolExists: false,
        },
        pools: POOLS,
      }),
    ).toBe("/admin/accounts");
  });

  it("does not let sessionPin win when the pool is deleted, fenced, or has chat disabled", () => {
    const cases: Array<{ label: string; route: ResolvedRoute; pools: AccountPool[] }> = [
      {
        label: "deleted pool",
        route: {
          fallbacks: [],
          source: "none",
          poolId: "99999999-1111-2222-3333-444444444444",
          poolSource: "agent",
          poolExists: false,
        },
        pools: POOLS,
      },
      {
        label: "fenced pool",
        route: {
          fallbacks: [],
          source: "none",
          poolId: "default",
          poolSource: "default",
          poolExists: true,
          poolStoreUnavailableFenced: true,
        },
        pools: POOLS,
      },
      {
        label: "chat disabled pool",
        route: {
          fallbacks: [],
          source: "none",
          poolId: "pool-disabled-chat",
          poolName: "Images Only",
          poolSource: "agent",
          poolExists: true,
        },
        pools: POOLS,
      },
    ];

    for (const c of cases) {
      const trace = buildWhatDecidesTrace({
        route: c.route,
        table: {},
        pools: c.pools,
        connectedModels: MODELS,
        unavailable: [],
        sessionPinModel: "anthropic/claude-opus-5-5",
      });
      expect(trace.winningStepId, c.label).toBeNull();
      expect(trace.winningModelLabel, c.label).toBeNull();
      expect(trace.steps.find((s) => s.id === "session_pin")?.state, c.label).toBe("passed");
    }
  });

  it("builds /admin/accounts?pool=<id> for readable pools and plain /admin/accounts when deleted or unreadable", () => {
    expect(
      resolveWhatDecidesPoolHref({
        route: {
          primary: { provider: "openai", model: "gpt-5.3" },
          fallbacks: [],
          source: "default",
          poolId: "550e8400-e29b-41d4-a716-446655440000",
          poolName: "Studio Pool",
          poolSource: "project",
          poolExists: true,
        },
        pools: POOLS,
      }),
    ).toBe("/admin/accounts?pool=550e8400-e29b-41d4-a716-446655440000");

    expect(
      resolveWhatDecidesPoolHref({
        route: {
          primary: { provider: "anthropic", model: "claude-opus-5-5" },
          fallbacks: [],
          source: "default",
          poolId: "default",
          poolSource: "default",
          poolExists: true,
        },
        pools: POOLS,
      }),
    ).toBe("/admin/accounts?pool=default");

    expect(
      resolveWhatDecidesPoolHref({
        route: {
          fallbacks: [],
          source: "none",
          poolId: "99999999-1111-2222-3333-444444444444",
          poolSource: "agent",
          poolExists: false,
        },
        pools: POOLS,
      }),
    ).toBe("/admin/accounts");

    expect(
      resolveWhatDecidesPoolHref({
        route: {
          fallbacks: [],
          source: "none",
          poolId: "default",
          poolSource: "default",
          poolExists: true,
          poolStoreUnavailableFenced: true,
        },
        pools: POOLS,
      }),
    ).toBe("/admin/accounts");
  });

  it("builds a one-line confirmation note with pool names (not raw ids) when activePool.needsConfirmation is true", () => {
    const poolsWithSlugs: AccountPool[] = [
      ...POOLS,
      {
        id: "studio",
        name: "Studio Slug Pool",
        isDefault: false,
        accountOrder: ["openai:studio"],
        strategy: { kind: "inherit" },
        accountCount: 1,
      },
      {
        id: "outside-pool",
        name: "Outside Pool",
        isDefault: false,
        accountOrder: ["anthropic:outside"],
        strategy: { kind: "inherit" },
        accountCount: 1,
      },
    ];
    const trace = buildWhatDecidesTrace({
      route: {
        primary: { provider: "anthropic", model: "claude-opus-5-5" },
        fallbacks: [],
        source: "default",
        poolId: "outside-pool",
        poolName: "Outside Pool",
        poolSource: "session_explicit",
        poolExists: true,
        activePool: {
          id: "outside-pool",
          name: "Outside Pool",
          source: "session_explicit",
          exists: true,
          payerSummary: "Outside Pool pays",
          inheritedFallback: null,
          needsConfirmation: true,
          confirmationNote:
            'Account pool "Outside Pool" is outside Studio Project\'s allowed pools (default, studio, 550e8400-e29b-41d4-a716-446655440000); picking it asks to confirm.',
          simulationNote:
            "Simulation only; picking this pool for a real chat checks project permissions again when applied.",
        },
        projectPoolPolicy: {
          projectId: "studio-project",
          projectName: "Studio Project",
          defaultPoolId: "studio",
          allowedPools: ["default", "studio", "550e8400-e29b-41d4-a716-446655440000"],
          effectiveAllowedPools: ["default", "studio", "550e8400-e29b-41d4-a716-446655440000"],
        },
      },
      table: { default: { models: ["anthropic/claude-opus-5-5"] } },
      pools: poolsWithSlugs,
      connectedModels: MODELS,
      unavailable: [],
    });

    expect(trace.activePoolSourceLabel).toBe("Your pick");
    expect(trace.activePoolReason).toBe("Outside Pool is in force: picked by you.");
    expect(trace.poolConfirmationNote).toBe(
      "A real chat in Studio Project would ask you to confirm Outside Pool (allowed here: Default Pool, Studio Slug Pool, Studio Pool).",
    );
    expect(trace.poolSimulationNote).toBe(
      "Simulation only; picking this pool for a real chat checks project permissions again when applied.",
    );
    expect(trace.poolConfirmationNote).not.toContain("550e8400-e29b-41d4-a716-446655440000");
    expect(trace.poolConfirmationNote).not.toMatch(/\bstudio\b/);
    expect(trace.poolConfirmationNote).not.toMatch(/\bdefault\b/);
  });

  it("never prints raw slug or UUID pool ids or a misleading partial allowed list in confirmation notes", () => {
    const baseRoute = (effectiveAllowedPools: string[], projectName: string | null = "Studio Project"): ResolvedRoute => ({
      primary: { provider: "anthropic", model: "claude-opus-5-5" },
      fallbacks: [],
      source: "default",
      poolId: "outside-pool",
      poolName: "Outside Pool",
      poolSource: "session_explicit",
      poolExists: true,
      activePool: {
        id: "outside-pool",
        name: "Outside Pool",
        source: "session_explicit",
        exists: true,
        payerSummary: "Outside Pool pays",
        inheritedFallback: null,
        needsConfirmation: true,
      },
      projectPoolPolicy: {
        projectId: "studio-project",
        projectName,
        defaultPoolId: null,
        allowedPools: effectiveAllowedPools,
        effectiveAllowedPools,
      },
    });

    const unknownSlug = buildWhatDecidesTrace({
      route: baseRoute(["g1-billing"]),
      table: {},
      pools: POOLS,
      connectedModels: MODELS,
      unavailable: [],
    });
    expect(unknownSlug.poolConfirmationNote).toBe(
      "Outside Pool is outside Studio Project's allowed pools — a real chat in Studio Project would ask you to confirm it.",
    );
    expect(unknownSlug.poolConfirmationNote).not.toContain("g1-billing");

    const unknownUuid = buildWhatDecidesTrace({
      route: baseRoute(["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"]),
      table: {},
      pools: POOLS,
      connectedModels: MODELS,
      unavailable: [],
    });
    expect(unknownUuid.poolConfirmationNote).toBe(
      "Outside Pool is outside Studio Project's allowed pools — a real chat in Studio Project would ask you to confirm it.",
    );
    expect(unknownUuid.poolConfirmationNote).not.toContain("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");

    // Mixed known ("default") + unknown ("g1-billing") must NOT claim "(allowed here: Default Pool)"
    const mixed = buildWhatDecidesTrace({
      route: baseRoute(["default", "g1-billing"]),
      table: {},
      pools: POOLS,
      connectedModels: MODELS,
      unavailable: [],
    });
    expect(mixed.poolConfirmationNote).toBe(
      "Outside Pool is outside Studio Project's allowed pools — a real chat in Studio Project would ask you to confirm it.",
    );
    expect(mixed.poolConfirmationNote).not.toContain("allowed here:");
    expect(mixed.poolConfirmationNote).not.toContain("g1-billing");

    const noProjectName = buildWhatDecidesTrace({
      route: baseRoute(["g1-billing"], null),
      table: {},
      pools: POOLS,
      connectedModels: MODELS,
      unavailable: [],
    });
    expect(noProjectName.poolConfirmationNote).toBe(
      "Outside Pool is outside this project's allowed pools — a real chat would ask you to confirm it.",
    );
  });

  it("shows refusal reasons plainly for unknown or unreadable picked pools without falling back to Default Pool", () => {
    const unknownReason =
      'Account pool "ghost-pool" could not be found, so chat paused instead of falling back to another payer\'s accounts. Choose an active pool or restore it.';
    const unknownTrace = buildWhatDecidesTrace({
      route: {
        fallbacks: [],
        source: "none",
        poolId: "ghost-pool",
        poolName: "ghost-pool",
        poolSource: "session_explicit",
        poolExists: false,
        poolRefused: true,
        reason: unknownReason,
        activePool: {
          id: "ghost-pool",
          name: "ghost-pool",
          source: "session_explicit",
          exists: false,
          payerSummary: null,
          inheritedFallback: null,
        },
      },
      table: {},
      pools: POOLS,
      connectedModels: MODELS,
      unavailable: [],
    });

    expect(unknownTrace.poolRefused).toBe(true);
    expect(unknownTrace.activePoolExists).toBe(false);
    expect(unknownTrace.activePoolName).not.toBe("Default Pool");
    expect(unknownTrace.activePoolName).not.toBe("Deleted pool");
    expect(unknownTrace.decidingSummary).toBe(unknownReason);
    expect(unknownTrace.poolRefusalReason).toBe(unknownReason);
    expect(unknownTrace.winningStepId).toBeNull();
    expect(unknownTrace.winningModelLabel).toBeNull();
    expect(unknownTrace.steps.find((s) => s.id === "pool_strategy")?.state).toBe("stopped");
    expect(unknownTrace.steps.find((s) => s.id === "pool_strategy")?.detail).toBe(unknownReason);
    expect(unknownTrace.steps.find((s) => s.id === "default_strategy")?.state).toBe("not_reached");
    expect(unknownTrace.steps.find((s) => s.id === "default_strategy")?.detail).toMatch(/stopped at the pool step/i);
    expect(unknownTrace.steps.find((s) => s.id === "pool_account_order")?.state).toBe("not_reached");
    expect(unknownTrace.steps.find((s) => s.id === "pool_account_order")?.detail).toMatch(/stopped at the pool step/i);
    expect(
      resolveWhatDecidesPoolHref({
        route: {
          fallbacks: [],
          source: "none",
          poolId: "ghost-pool",
          poolSource: "session_explicit",
          poolExists: false,
          poolRefused: true,
          reason: unknownReason,
        },
        pools: POOLS,
      }),
    ).toBe("/admin/accounts");

    const unreadableReason =
      "Could not read the account pools, so chats can't use your connected accounts until it's readable again. Accounts that need no sign-in still work.";
    const unreadableDefaultTrace = buildWhatDecidesTrace({
      route: {
        fallbacks: [],
        source: "none",
        poolId: "default",
        poolName: "Default Pool",
        poolSource: "session_explicit",
        poolExists: false,
        poolRefused: true,
        reason: unreadableReason,
        activePool: {
          id: "default",
          name: "Default Pool",
          source: "session_explicit",
          exists: false,
          payerSummary: null,
          inheritedFallback: null,
        },
      },
      table: {},
      pools: POOLS,
      connectedModels: MODELS,
      unavailable: [],
    });

    expect(unreadableDefaultTrace.poolRefused).toBe(true);
    expect(unreadableDefaultTrace.activePoolExists).toBe(false);
    expect(unreadableDefaultTrace.activePoolName).not.toBe("Default Pool");
    expect(unreadableDefaultTrace.decidingSummary).toBe(unreadableReason);
    expect(
      resolveWhatDecidesPoolHref({
        route: {
          fallbacks: [],
          source: "none",
          poolId: "default",
          poolSource: "session_explicit",
          poolExists: false,
          poolRefused: true,
          reason: unreadableReason,
        },
        pools: POOLS,
      }),
    ).toBe("/admin/accounts");
  });
});

describe("WhatDecidesTrace UI dev-skills & states", () => {
  it("renders flat without nested bordered cards, uses round corner-shape on circles, and omits any harness line", () => {
    const trace = buildWhatDecidesTrace({
      route: {
        primary: { provider: "anthropic", model: "claude-opus-5-5" },
        fallbacks: [],
        source: "rule",
        matchedRuleId: "rule-coding",
        poolId: "550e8400-e29b-41d4-a716-446655440000",
        poolName: "Studio Pool",
        poolSource: "project",
        poolExists: true,
        routeDecision: {
          source: "rule",
          label: "Rule: Pool 550e8400-e29b-41d4-a716-446655440000 coding",
          effectiveModel: {
            provider: "anthropic",
            model: "claude-opus-5-5",
            label: "Claude Opus 5.5",
            effort: "high",
          },
        },
        passedOver: [{ ref: "openai/gpt-5.3", reason: "flagged_unavailable", why: "Temporarily unavailable" }],
      },
      table: { rules: [{ id: "rule-coding", when: [], use: { models: ["anthropic/claude-opus-5-5"] } }] },
      pools: POOLS,
      connectedModels: MODELS,
      unavailable: [],
    });

    const { container } = render(
      <MemoryRouter>
        <WhatDecidesTrace
          trace={trace}
          poolHref="/admin/accounts?pool=550e8400-e29b-41d4-a716-446655440000"
        />
      </MemoryRouter>,
    );

    const outer = container.querySelector("[data-what-decides-trace]") as HTMLElement;
    expect(outer.className).not.toContain("border-border");
    expect(outer.className).not.toContain("shadow-surface");

    const stepsList = container.querySelector("[data-what-decides-steps]") as HTMLElement;
    expect(stepsList.className).toContain("shadow-surface");
    expect(stepsList.className).toContain("rounded-2xl");

    // Not-reached steps use muted surface, never opacity
    const notReached = container.querySelector('[data-trace-state="not_reached"]') as HTMLElement;
    expect(notReached.className).not.toMatch(/\bopacity-\d+/);

    // Every rounded-full circle/pill opts out of squircle with [corner-shape:round]
    const roundEls = [...container.querySelectorAll(".rounded-full")];
    expect(roundEls.length).toBeGreaterThan(0);
    for (const el of roundEls) {
      expect(el.className).toContain("[corner-shape:round]");
    }

    // Fixed type scale: no text-[11px]
    expect(container.innerHTML).not.toContain("text-[11px]");

    // Pool UUID sanitized in rule detail; pool links to /admin/accounts?pool=<id>; strictly no harness line
    expect(container.textContent).toContain("Rule: Pool Studio Pool coding");
    expect(container.textContent).not.toContain("550e8400-e29b-41d4-a716-446655440000");

    // Phone 390 layout: header stacks below sm so Runs chip never squeezes title, and pool pill stays on one line
    const header = container.querySelector("[data-what-decides-header]") as HTMLElement | null;
    expect(header).not.toBeNull();
    expect(header?.className).toContain("flex-col");
    expect(header?.className).toContain("sm:flex-row");

    const poolPill = container.querySelector("[data-what-decides-pool]") as HTMLElement;
    expect(poolPill.className).toContain("whitespace-nowrap");
    expect(poolPill.className).not.toContain("flex-wrap");

    const poolLink = screen.getByRole("link", { name: "Studio Pool" });
    expect(poolLink).toHaveAttribute(
      "href",
      "/admin/accounts?pool=550e8400-e29b-41d4-a716-446655440000",
    );
    expect(poolLink.className).toContain("[@media(pointer:coarse)]:after:content-['']");
    expect(poolLink.className).toContain("[@media(pointer:coarse)]:after:h-11");
    expect(poolLink.className).toContain("[@media(pointer:coarse)]:after:w-[max(100%,44px)]");
    expect(poolLink.className).toContain("[@media(pointer:coarse)]:after:min-w-11");
    expect(poolLink.className).not.toContain("[@media(pointer:coarse)]:px-");
    expect(poolLink.className).not.toContain("[@media(pointer:coarse)]:-mx-");
    expect(poolLink.className).toContain("decoration-muted-foreground/60");

    // Winning step uses soft tint + soft inset ring (no 4px solid bar, no filled black circle or pill)
    const wonRow = container.querySelector('[data-trace-state="won"]') as HTMLElement;
    expect(wonRow.className).not.toContain("border-l-4");
    expect(wonRow.className).toContain("shadow-[inset_0_0_0_1.5px_hsl(var(--ring)/0.35)]");

    const wonBadge = wonRow.querySelector("[data-trace-step-badge]") as HTMLElement | null;
    expect(wonBadge).not.toBeNull();
    expect(wonBadge?.className).not.toMatch(/\bbg-primary\b/);
    expect(wonBadge?.className).toContain("color-mix");

    const wonPill = wonRow.querySelector("[data-trace-won-badge]") as HTMLElement | null;
    expect(wonPill).not.toBeNull();
    expect(wonPill?.className).not.toMatch(/\bbg-primary\b/);
    expect(wonPill?.className).toContain("color-mix");

    // Non-winning step number circles do not use bg-muted (which vanishes on dark bg-card)
    const inactiveBadges = [
      ...container.querySelectorAll('[data-trace-state="passed"] [data-trace-step-badge], [data-trace-state="not_reached"] [data-trace-step-badge]'),
    ];
    expect(inactiveBadges.length).toBeGreaterThan(0);
    for (const badge of inactiveBadges) {
      expect(badge.className).not.toMatch(/\bbg-muted\b/);
      expect(badge.className).toContain("bg-[hsl(var(--button-hover))]");
    }

    // Source tag inside bg-muted pill uses bg-background for dark-mode separation
    const sourceTag = container.querySelector('[data-what-decides-pool-source="project"]') as HTMLElement;
    expect(sourceTag.className).toContain("bg-background");
    expect(container.textContent).not.toMatch(/run on|harness/i);
  });

  it("waits 300ms before showing the loading message so fast responses do not flash", () => {
    vi.useFakeTimers();
    const trace = buildWhatDecidesTrace({
      route: {
        primary: { provider: "anthropic", model: "claude-opus-5-5" },
        fallbacks: [],
        source: "default",
        poolId: "default",
        poolSource: "default",
      },
      table: { default: { models: ["anthropic/claude-opus-5-5"] } },
      pools: POOLS,
      connectedModels: MODELS,
      unavailable: [],
    });

    const { container } = render(<WhatDecidesTrace trace={trace} loading />);
    const summary = () => container.querySelector("[data-what-decides-summary]")?.textContent ?? "";

    expect(summary()).not.toContain("Checking resolution chain");
    expect(summary()).toContain("Claude Opus 5.5");

    act(() => {
      vi.advanceTimersByTime(LOADER_DELAY_MS - 1);
    });
    expect(summary()).not.toContain("Checking resolution chain");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(summary()).toContain("Checking resolution chain");
  });

  it("renders danger Notice for deleted pool and hides Runs chip", () => {
    const trace = buildWhatDecidesTrace({
      route: {
        primary: { provider: "anthropic", model: "claude-opus-5-5" },
        fallbacks: [],
        source: "default",
        poolId: "99999999-1111-2222-3333-444444444444",
        poolSource: "agent",
        poolExists: false,
      },
      table: {},
      pools: POOLS,
      connectedModels: MODELS,
      unavailable: [],
    });

    const { container } = render(
      <MemoryRouter>
        <WhatDecidesTrace
          trace={trace}
          poolHref="/admin/accounts?pool=99999999-1111-2222-3333-444444444444"
        />
      </MemoryRouter>,
    );

    expect(container.querySelector("[data-what-decides-missing-pool]")).not.toBeNull();
    expect(container.querySelector('[data-what-decides-pool-source="deleted"]')).not.toBeNull();
    expect(screen.getByRole("link", { name: "Deleted pool" })).toHaveAttribute("href", "/admin/accounts");
    expect(container.querySelector("[data-what-decides-winner]")).toBeNull();
  });

  it("renders warning Notice for a fenced pool store, keeps plain /admin/accounts link, and hides Runs chip", () => {
    const trace = buildWhatDecidesTrace({
      route: {
        fallbacks: [],
        source: "none",
        poolId: "default",
        poolSource: "default",
        poolStoreUnavailableFenced: true,
      },
      table: {},
      pools: POOLS,
      connectedModels: MODELS,
      unavailable: [],
    });

    const { container } = render(
      <MemoryRouter>
        <WhatDecidesTrace trace={trace} poolHref="/admin/accounts?pool=default" />
      </MemoryRouter>,
    );
    expect(container.querySelector("[data-what-decides-fenced]")).not.toBeNull();
    expect(container.querySelector('[data-what-decides-pool-source="unavailable"]')).not.toBeNull();
    expect(screen.getByRole("link", { name: "Default Pool" })).toHaveAttribute("href", "/admin/accounts");
    expect(container.querySelector("[data-what-decides-winner]")).toBeNull();
  });

  it("renders warning Notice (not deleted) for the __unreadable__ sentinel", () => {
    const trace = buildWhatDecidesTrace({
      route: {
        fallbacks: [],
        source: "none",
        poolId: "__unreadable__",
        poolName: "Account pools",
        poolSource: "agent",
        poolExists: false,
      },
      table: {},
      pools: POOLS,
      connectedModels: MODELS,
      unavailable: [],
    });

    const { container } = render(
      <MemoryRouter>
        <WhatDecidesTrace trace={trace} />
      </MemoryRouter>,
    );
    expect(container.querySelector("[data-what-decides-fenced]")).not.toBeNull();
    expect(container.querySelector("[data-what-decides-missing-pool]")).toBeNull();
    expect(container.querySelector('[data-what-decides-pool-source="unavailable"]')).not.toBeNull();
    expect(screen.getByRole("link", { name: "Account pools" })).toHaveAttribute("href", "/admin/accounts");
  });
});

describe("SimulateBox live pool resolution, agent names, stale cue, and error retry", () => {
  it("shows real agent names (disambiguating duplicates) and displays routing.test's resolved project pool", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true,
      payload: {
        route: {
          primary: { provider: "openai", model: "gpt-5.3" },
          fallbacks: [],
          source: "default",
          poolId: "550e8400-e29b-41d4-a716-446655440000",
          poolName: "Studio Pool",
          poolSource: "project",
          poolExists: true,
        },
        activePool: {
          id: "550e8400-e29b-41d4-a716-446655440000",
          name: "Studio Pool",
          source: "project",
          exists: true,
          payerSummary: "Studio Pool pays",
        },
        projectPoolPolicy: {
          projectId: "north-project",
          projectName: "North Project",
          defaultPoolId: "550e8400-e29b-41d4-a716-446655440000",
          allowedPools: ["550e8400-e29b-41d4-a716-446655440000"],
          effectiveAllowedPools: ["550e8400-e29b-41d4-a716-446655440000"],
        },
      },
    });

    const { container } = render(
      <GatewayContext.Provider value={{ status: "connected", request, on: () => () => {} } as never}>
        <MemoryRouter>
          <SimulateBox
            agents={[
              { id: "main", name: "Main Agent" },
              { id: "helper-1", name: "Helper" },
              { id: "helper-2", name: "Helper" },
            ]}
            pools={POOLS}
            projects={[{ id: "north-project", name: "North Project" }]}
            connectedModels={MODELS}
            accountKindOf={() => undefined}
          />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    const agentSelect = container.querySelector("[data-simulate-agent-select]") as HTMLSelectElement;
    const optionTexts = [...agentSelect.options].map((o) => o.textContent);
    expect(optionTexts).toEqual(["Any agent", "Main Agent", "Helper (helper-1)", "Helper (helper-2)"]);

    // Pick a project without manually overriding the pool dropdown
    const projectSelect = container.querySelector("[data-simulate-project-select]") as HTMLSelectElement;
    fireEvent.change(projectSelect, { target: { value: "north-project" } });
    expect(container.querySelector("[data-what-decides-stale]")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /run simulation/i }));

    await waitFor(() => {
      expect(container.querySelector("[data-what-decides-pool]")?.textContent).toContain("Studio Pool");
    });
    expect(screen.getByRole("link", { name: "Studio Pool" })).toHaveAttribute(
      "href",
      "/admin/accounts?pool=550e8400-e29b-41d4-a716-446655440000",
    );
    expect(container.querySelector("[data-what-decides-pool-why]")?.textContent).toContain("North Project's pool");
    expect(container.querySelector("[data-simulate-result-pool]")?.textContent).toContain("Studio Pool");
    expect(container.querySelector("[data-simulate-result-pool]")?.textContent).toContain("Project");
    expect(container.querySelector("[data-what-decides-stale]")).toBeNull();
  });

  it("shows a Notice with Retry when routing.test fails and recovers on retry", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: { message: "gateway temporarily busy" } })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          route: {
            primary: { provider: "anthropic", model: "claude-opus-5-5" },
            fallbacks: [],
            source: "default",
            poolId: "default",
            poolSource: "default",
            poolExists: true,
          },
        },
      });

    const { container } = render(
      <GatewayContext.Provider value={{ status: "connected", request, on: () => () => {} } as never}>
        <SimulateBox agents={[]} pools={POOLS} connectedModels={MODELS} accountKindOf={() => undefined} />
      </GatewayContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /run simulation/i }));

    await waitFor(() => expect(container.querySelector("[data-simulate-error]")).not.toBeNull());
    expect(screen.getByRole("alert")).toHaveTextContent("gateway temporarily busy");

    fireEvent.click(screen.getByRole("button", { name: /^retry$/i }));

    await waitFor(() => expect(container.querySelector("[data-simulate-error]")).toBeNull());
    expect(container.querySelector("[data-what-decides-winner]")?.textContent).toContain("Claude Opus 5.5");
  });

  it("renders no Default Pool pill or Passed steps when routing.test returns INVALID_REQUEST", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: "INVALID_REQUEST", message: "invalid routing.test params" },
    });

    const { container } = render(
      <GatewayContext.Provider value={{ status: "connected", request, on: () => () => {} } as never}>
        <MemoryRouter>
          <SimulateBox agents={[]} pools={POOLS} connectedModels={MODELS} accountKindOf={() => undefined} />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /run simulation/i }));

    await waitFor(() => expect(container.querySelector("[data-simulate-error]")).not.toBeNull());
    const traceEl = container.querySelector("[data-what-decides-trace]") as HTMLElement;
    expect(traceEl.textContent).toContain("Simulation failed — retry to inspect this context.");
    expect(traceEl.textContent).not.toContain("Default Pool");
    expect(traceEl.textContent).not.toContain("Passed");
    expect(traceEl.querySelector("[data-what-decides-pool]")).toBeNull();
    expect(traceEl.querySelector("[data-what-decides-steps]")).toBeNull();
    expect(traceEl.querySelector("[data-what-decides-skipped]")).toBeNull();
    expect(container.querySelector('a[href*="pool=default"]')).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("invalid routing.test params");
    expect(screen.getByRole("button", { name: /^retry$/i })).toBeInTheDocument();
  });

  it("drops a late earlier routing.test response when a concurrent newer run finishes first", async () => {
    let resolveFirst!: (value: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    const request = vi
      .fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));

    const { container } = render(
      <GatewayContext.Provider value={{ status: "connected", request, on: () => () => {} } as never}>
        <MemoryRouter>
          <SimulateBox
            agents={[{ id: "main", name: "Main Agent" }]}
            pools={POOLS}
            connectedModels={MODELS}
            accountKindOf={() => undefined}
          />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    const poolSelect = container.querySelector("[data-simulate-pool-select]") as HTMLSelectElement;
    // Start request 1 for Studio Pool
    fireEvent.change(poolSelect, { target: { value: "550e8400-e29b-41d4-a716-446655440000" } });
    fireEvent.click(screen.getByRole("button", { name: /run simulation/i }));

    // While request 1 is still in flight, switch to Default Pool and start request 2 concurrently
    fireEvent.change(poolSelect, { target: { value: "default" } });
    fireEvent.click(screen.getByRole("button", { name: /run simulation/i }));
    expect(request).toHaveBeenCalledTimes(2);

    // Resolve request 2 FIRST
    await act(async () => {
      resolveSecond({
        ok: true,
        payload: {
          route: {
            primary: { provider: "anthropic", model: "claude-opus-5-5" },
            fallbacks: [],
            source: "default",
            poolId: "default",
            poolName: "Default Pool",
            poolSource: "default",
            poolExists: true,
          },
        },
      });
    });

    await waitFor(() =>
      expect(container.querySelector("[data-what-decides-pool]")?.textContent).toContain("Default Pool"),
    );

    // Resolve request 1 LATE — must be ignored (Default Pool remains displayed)
    await act(async () => {
      resolveFirst({
        ok: true,
        payload: {
          route: {
            primary: { provider: "openai", model: "gpt-5.3" },
            fallbacks: [],
            source: "default",
            poolId: "550e8400-e29b-41d4-a716-446655440000",
            poolName: "Studio Pool",
            poolSource: "session_explicit",
            poolExists: true,
          },
        },
      });
    });

    expect(container.querySelector("[data-what-decides-pool]")?.textContent).toContain("Default Pool");
    expect(container.querySelector("[data-what-decides-winner]")?.textContent).toContain("Claude Opus 5.5");
    expect(container.querySelector("[data-what-decides-stale]")).toBeNull();
  });

  it("resets lastRun on failed simulation so switching back to an earlier project never shows Default as fresh", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          route: {
            primary: { provider: "openai", model: "gpt-5.3" },
            fallbacks: [],
            source: "default",
            poolId: "550e8400-e29b-41d4-a716-446655440000",
            poolName: "Studio Pool",
            poolSource: "project",
            poolExists: true,
          },
        },
      })
      .mockResolvedValueOnce({ ok: false, error: { message: "gateway busy" } });

    const initialRoute: ResolvedRoute = {
      primary: { provider: "anthropic", model: "claude-opus-5-5" },
      fallbacks: [],
      source: "default",
      poolId: "default",
      poolName: "Default Pool",
      poolSource: "default",
      poolExists: true,
    };

    const { container } = render(
      <GatewayContext.Provider value={{ status: "connected", request, on: () => () => {} } as never}>
        <MemoryRouter>
          <SimulateBox
            agents={[]}
            pools={POOLS}
            projects={[
              { id: "proj-a", name: "Project A" },
              { id: "proj-b", name: "Project B" },
            ]}
            connectedModels={MODELS}
            initialRoute={initialRoute}
            accountKindOf={() => undefined}
          />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    const projectSelect = container.querySelector("[data-simulate-project-select]") as HTMLSelectElement;
    // 1. Run Project A (succeeds)
    fireEvent.change(projectSelect, { target: { value: "proj-a" } });
    fireEvent.click(screen.getByRole("button", { name: /run simulation/i }));
    await waitFor(() =>
      expect(container.querySelector("[data-what-decides-pool]")?.textContent).toContain("Studio Pool"),
    );

    // 2. Switch to Project B and run (fails)
    fireEvent.change(projectSelect, { target: { value: "proj-b" } });
    expect(container.querySelector("[data-simulate-result-stale]")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /run simulation/i }));
    await waitFor(() => expect(container.querySelector("[data-simulate-error]")).not.toBeNull());
    expect(container.querySelector("[data-what-decides-summary]")?.textContent).toMatch(/simulation failed/i);
    expect(container.querySelector("[data-simulate-result]")).toBeNull();

    // 3. Switch back to Project A: must mark trace stale (never present Default initialRoute as Project A)
    fireEvent.change(projectSelect, { target: { value: "proj-a" } });
    expect(container.querySelector("[data-what-decides-stale]")).not.toBeNull();
  });

  it("scrubs deleted-pool UUIDs from Decided by, explains deleted/fenced Model rows honestly, and keeps 44px phone touch targets", async () => {
    const missingUuid = "99999999-1111-2222-3333-444444444444";
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          route: {
            fallbacks: [],
            source: "none",
            poolId: missingUuid,
            poolName: missingUuid,
            poolSource: "agent",
            poolExists: false,
            reason: `Account pool "${missingUuid}" could not be found, so chat paused.`,
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          route: {
            fallbacks: [],
            source: "none",
            poolId: "default",
            poolName: "Default Pool",
            poolSource: "default",
            poolExists: true,
            poolStoreUnavailableFenced: true,
          },
        },
      });

    const { container } = render(
      <GatewayContext.Provider value={{ status: "connected", request, on: () => () => {} } as never}>
        <MemoryRouter>
          <SimulateBox
            agents={[{ id: "main", name: "Main Agent" }]}
            pools={POOLS}
            connectedModels={MODELS}
            accountKindOf={() => undefined}
          />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    // Check 44px phone/coarse touch targets on selects, Quick preview chips, and action buttons
    const select = container.querySelector("[data-simulate-agent-select]") as HTMLElement;
    expect(select.className).toContain("h-11");
    expect(select.className).toContain("[@media(pointer:coarse)]:h-11");
    const runBtn = screen.getByRole("button", { name: /run simulation/i });
    expect(runBtn.className).toContain("[@media(pointer:coarse)]:before:h-11");
    expect(runBtn.className).toContain("[@media(pointer:coarse)]:before:w-[max(100%,44px)]");
    const previewBtns = [...container.querySelectorAll("[data-routing-simulate] button")].filter(
      (btn) => btn !== runBtn,
    );
    expect(previewBtns.length).toBeGreaterThan(0);
    for (const btn of previewBtns) {
      expect(btn.className).toContain("[@media(pointer:coarse)]:before:h-11");
      expect(btn.className).toContain("[@media(pointer:coarse)]:before:w-[max(100%,44px)]");
    }

    // 1. Deleted pool simulation: never claims "no provider is connected" and never leaks raw UUID
    fireEvent.click(runBtn);
    await waitFor(() =>
      expect(container.querySelector("[data-simulate-result-model]")?.textContent).toContain(
        "assigned pool was deleted",
      ),
    );
    expect(container.textContent).not.toContain("no provider is connected");
    expect(container.textContent).not.toContain(missingUuid);
    expect(container.querySelector("[data-simulate-result-pool]")?.textContent).toContain("Deleted");

    // 2. Fenced pool simulation: shows Unavailable tag in both trace pill and detail readout
    fireEvent.click(runBtn);
    await waitFor(() =>
      expect(container.querySelector("[data-simulate-result-model]")?.textContent).toContain(
        "pool settings could not be read",
      ),
    );
    expect(container.querySelector("[data-simulate-result-pool]")?.textContent).toContain("Unavailable");
    expect(container.querySelector('[data-what-decides-pool-source="unavailable"]')).not.toBeNull();
  });

  it("never sends poolId together with chatSessionKey or sessionId, shows Your pick and confirmation note with pool names", async () => {
    const poolsWithOutside: AccountPool[] = [
      ...POOLS,
      {
        id: "outside-pool",
        name: "Outside Pool",
        isDefault: false,
        accountOrder: ["anthropic:outside"],
        strategy: { kind: "inherit" },
        accountCount: 1,
      },
    ];
    const request = vi.fn().mockResolvedValue({
      ok: true,
      payload: {
        route: {
          primary: { provider: "anthropic", model: "claude-opus-5-5" },
          fallbacks: [],
          source: "default",
          poolId: "outside-pool",
          poolName: "Outside Pool",
          poolSource: "session_explicit",
          poolExists: true,
        },
        activePool: {
          id: "outside-pool",
          name: "Outside Pool",
          source: "session_explicit",
          exists: true,
          payerSummary: "Outside Pool pays",
          needsConfirmation: true,
          confirmationNote:
            'Account pool "Outside Pool" is outside Studio Project\'s allowed pools (550e8400-e29b-41d4-a716-446655440000); picking it asks to confirm.',
          simulationNote:
            "Simulation only; picking this pool for a real chat checks project permissions again when applied.",
        },
        projectPoolPolicy: {
          projectId: "studio-project",
          projectName: "Studio Project",
          defaultPoolId: "550e8400-e29b-41d4-a716-446655440000",
          allowedPools: [],
          effectiveAllowedPools: ["550e8400-e29b-41d4-a716-446655440000"],
        },
      },
    });

    const { container } = render(
      <GatewayContext.Provider value={{ status: "connected", request, on: () => () => {} } as never}>
        <MemoryRouter>
          <SimulateBox
            agents={[{ id: "main", name: "Main Agent" }]}
            pools={poolsWithOutside}
            projects={[{ id: "studio-project", name: "Studio Project" }]}
            connectedModels={MODELS}
            accountKindOf={() => undefined}
          />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    const poolSelect = container.querySelector("[data-simulate-pool-select]") as HTMLSelectElement;
    const projectSelect = container.querySelector("[data-simulate-project-select]") as HTMLSelectElement;
    fireEvent.change(poolSelect, { target: { value: "outside-pool" } });
    fireEvent.change(projectSelect, { target: { value: "studio-project" } });
    fireEvent.click(screen.getByRole("button", { name: /run simulation/i }));

    await waitFor(() =>
      expect(container.querySelector("[data-what-decides-pool-confirmation]")).not.toBeNull(),
    );

    // Must send poolId without chatSessionKey or sessionId
    expect(request).toHaveBeenCalledTimes(1);
    const [method, params] = request.mock.calls[0] as [string, { context: Record<string, unknown> }];
    expect(method).toBe("routing.test");
    expect(params.context.poolId).toBe("outside-pool");
    expect(params.context.projectId).toBe("studio-project");
    expect(params.context).not.toHaveProperty("chatSessionKey");
    expect(params.context).not.toHaveProperty("sessionId");

    // Picked pool reads as the person's pick in both trace and Pool line
    expect(container.querySelector('[data-what-decides-pool-source="session_explicit"]')?.textContent).toBe(
      "Your pick",
    );
    expect(container.querySelector("[data-what-decides-pool-why]")?.textContent).toContain("picked by you");
    expect(container.querySelector("[data-simulate-result-pool]")?.textContent).toContain("Outside Pool");
    expect(container.querySelector("[data-simulate-result-pool]")?.textContent).toContain("Your pick");

    // Confirmation note names pools by human name, never raw pool id, and wraps cleanly on narrow screens
    const confirmationEl = container.querySelector("[data-what-decides-pool-confirmation]") as HTMLElement;
    const confirmation = confirmationEl?.textContent ?? "";
    const confirmationSpan = confirmationEl.querySelector("span") as HTMLElement;
    expect(confirmationSpan.className).toContain("min-w-0");
    expect(confirmationSpan.className).toContain("break-words");
    expect(confirmation).toContain("Studio Project");
    expect(confirmation).toContain("Outside Pool");
    expect(confirmation).toContain("Studio Pool");
    expect(confirmation).toMatch(/confirm/i);
    expect(confirmation).not.toContain("550e8400-e29b-41d4-a716-446655440000");
    expect(container.querySelector("[data-what-decides-pool-simulation-note]")?.textContent).toBe(
      "Simulation only; picking this pool for a real chat checks project permissions again when applied.",
    );
    expect(screen.getByRole("link", { name: "Outside Pool" })).toHaveAttribute(
      "href",
      "/admin/accounts?pool=outside-pool",
    );
  });

  it("renders refused unknown and unreadable picked pools with plain reasons, never Default Pool, and plain /admin/accounts link", async () => {
    const unknownReason =
      'Account pool "ghost-pool" could not be found, so chat paused instead of falling back to another payer\'s accounts.';
    const unreadableReason =
      "Could not read the account pools, so chats can't use your connected accounts until it's readable again.";
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          route: {
            fallbacks: [],
            source: "none",
            poolId: "ghost-pool",
            poolSource: "session_explicit",
            poolExists: false,
            poolRefused: true,
          },
          activePool: {
            id: "ghost-pool",
            name: "ghost-pool",
            source: "session_explicit",
            exists: false,
          },
          reason: unknownReason,
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          route: {
            fallbacks: [],
            source: "none",
            poolId: "550e8400-e29b-41d4-a716-446655440000",
            poolSource: "session_explicit",
            poolExists: false,
            poolRefused: true,
          },
          activePool: {
            id: "550e8400-e29b-41d4-a716-446655440000",
            name: "550e8400-e29b-41d4-a716-446655440000",
            source: "session_explicit",
            exists: false,
          },
          reason: unreadableReason,
        },
      });

    const { container } = render(
      <GatewayContext.Provider value={{ status: "connected", request, on: () => () => {} } as never}>
        <MemoryRouter>
          <SimulateBox
            agents={[{ id: "main", name: "Main Agent" }]}
            pools={POOLS}
            connectedModels={MODELS}
            accountKindOf={() => undefined}
          />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    const runBtn = screen.getByRole("button", { name: /run simulation/i });

    // 1. Unknown pool refusal
    fireEvent.click(runBtn);
    await waitFor(() =>
      expect(container.querySelector("[data-what-decides-refused-pool]")).not.toBeNull(),
    );
    expect(container.querySelector("[data-what-decides-refused-pool]")?.textContent).toContain(unknownReason);
    expect(container.querySelector("[data-what-decides-summary]")?.textContent).toContain(unknownReason);
    expect(container.querySelector("[data-simulate-result-model]")?.textContent).toContain(unknownReason);
    expect(container.querySelector("[data-what-decides-pool]")?.textContent).not.toContain("Default Pool");
    expect(container.querySelector("[data-simulate-result-pool]")?.textContent).not.toContain("Default Pool");
    expect(container.querySelector("[data-simulate-result-pool]")?.textContent).toContain("Unavailable");
    expect(container.querySelector("[data-what-decides-winner]")).toBeNull();
    expect(container.querySelector('[data-trace-step="pool_strategy"]')?.getAttribute("data-trace-state")).toBe(
      "stopped",
    );
    expect(container.querySelector('[data-trace-step="pool_strategy"] [data-trace-stopped-badge]')?.textContent).toContain(
      "Stopped",
    );
    expect(container.querySelector('[data-trace-step="default_strategy"]')?.getAttribute("data-trace-state")).toBe(
      "not_reached",
    );
    expect(container.querySelector('[data-trace-step="pool_account_order"]')?.getAttribute("data-trace-state")).toBe(
      "not_reached",
    );
    const stoppedRow = container.querySelector('[data-trace-step="pool_strategy"]') as HTMLElement;
    expect(stoppedRow.className).not.toContain("border-l-4");
    const laterNotReached = container.querySelector('[data-trace-step="pool_account_order"]') as HTMLElement;
    expect(laterNotReached.className).not.toMatch(/\bopacity-\d+/);
    expect(laterNotReached.textContent).toContain("Not reached");
    expect(screen.getByRole("link", { name: "Unavailable pool" })).toHaveAttribute("href", "/admin/accounts");

    // 2. Unreadable pool store refusal on a known pool
    fireEvent.click(runBtn);
    await waitFor(() =>
      expect(container.querySelector("[data-what-decides-refused-pool]")?.textContent).toContain(unreadableReason),
    );
    expect(container.querySelector("[data-what-decides-summary]")?.textContent).toContain(unreadableReason);
    expect(container.querySelector("[data-simulate-result-model]")?.textContent).toContain(unreadableReason);
    expect(container.querySelector("[data-what-decides-pool]")?.textContent).not.toContain("Default Pool");
    expect(container.querySelector("[data-simulate-result-pool]")?.textContent).not.toContain("Default Pool");
    expect(container.querySelector("[data-what-decides-winner]")).toBeNull();
    expect(screen.getByRole("link", { name: "Studio Pool" })).toHaveAttribute("href", "/admin/accounts");
  });

  it("shows runtime #1688 __unreadable__ refusal reason once in summary, notice, and Model row without Default Pool", async () => {
    const storeUnavailableReason =
      "Could not read the account pools, so chats can't use your connected accounts until it's readable again. Accounts that need no sign-in still work.";
    const request = vi.fn().mockResolvedValueOnce({
      ok: true,
      payload: {
        route: {
          fallbacks: [],
          source: "none",
          poolId: "__unreadable__",
          poolName: "Account pools",
          poolSource: "session_explicit",
          poolExists: false,
          poolRefused: true,
          reason: storeUnavailableReason,
        },
        activePool: {
          id: "__unreadable__",
          name: "Account pools",
          source: "session_explicit",
          exists: false,
        },
        reason: storeUnavailableReason,
      },
    });

    const { container } = render(
      <GatewayContext.Provider value={{ status: "connected", request, on: () => () => {} } as never}>
        <MemoryRouter>
          <SimulateBox
            agents={[{ id: "main", name: "Main Agent" }]}
            pools={POOLS}
            connectedModels={MODELS}
            accountKindOf={() => undefined}
          />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    const poolSelect = container.querySelector("[data-simulate-pool-select]") as HTMLSelectElement;
    fireEvent.change(poolSelect, { target: { value: "550e8400-e29b-41d4-a716-446655440000" } });
    fireEvent.click(screen.getByRole("button", { name: /run simulation/i }));

    await waitFor(() =>
      expect(container.querySelector("[data-what-decides-fenced]")).not.toBeNull(),
    );
    expect(container.querySelector("[data-what-decides-fenced]")?.textContent).toContain(storeUnavailableReason);
    expect(container.querySelector("[data-what-decides-summary]")?.textContent).toBe(storeUnavailableReason);
    expect(container.querySelector("[data-what-decides-pool-why]")).toBeNull();
    expect(container.querySelector("[data-simulate-result-model]")?.textContent).toContain(storeUnavailableReason);
    expect(container.querySelector("[data-what-decides-pool]")?.textContent).toContain("Account pools");
    expect(container.querySelector("[data-what-decides-pool]")?.textContent).not.toContain("Default Pool");
    expect(container.querySelector("[data-simulate-result-pool]")?.textContent).not.toContain("Default Pool");
    expect(container.querySelector("[data-what-decides-winner]")).toBeNull();
    expect(container.querySelector('[data-trace-step="pool_strategy"]')?.getAttribute("data-trace-state")).toBe(
      "stopped",
    );
    expect(container.querySelector('[data-trace-step="default_strategy"]')?.getAttribute("data-trace-state")).toBe(
      "not_reached",
    );
    expect(container.querySelector('[data-trace-step="pool_account_order"]')?.getAttribute("data-trace-state")).toBe(
      "not_reached",
    );
    expect(screen.getByRole("link", { name: "Account pools" })).toHaveAttribute("href", "/admin/accounts");
  });

  it("never sends chatSessionKey or sessionId across Quick preview, Retry with picked pool, and Session pin + picked pool", async () => {
    const request = vi
      .fn()
      // 1. Quick preview
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          route: {
            primary: { provider: "anthropic", model: "claude-opus-5-5" },
            fallbacks: [],
            source: "default",
            poolId: "default",
            poolName: "Default Pool",
            poolSource: "default",
            poolExists: true,
          },
        },
      })
      // 2. Picked pool fails with INVALID_REQUEST
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "INVALID_REQUEST", message: "invalid poolId" },
      })
      // 3. Retry with picked pool + session pin succeeds
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          route: {
            primary: { provider: "openai", model: "gpt-5.3" },
            fallbacks: [],
            source: "default",
            poolId: "550e8400-e29b-41d4-a716-446655440000",
            poolName: "Studio Pool",
            poolSource: "session_explicit",
            poolExists: true,
          },
          activePool: {
            id: "550e8400-e29b-41d4-a716-446655440000",
            name: "Studio Pool",
            source: "session_explicit",
            exists: true,
          },
        },
      })
      // 4. Picked pool + session pin refused: session pin must NOT win
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          route: {
            fallbacks: [],
            source: "none",
            poolId: "ghost-pool",
            poolSource: "session_explicit",
            poolExists: false,
            poolRefused: true,
          },
          activePool: {
            id: "ghost-pool",
            name: "ghost-pool",
            source: "session_explicit",
            exists: false,
          },
          reason: 'Account pool "ghost-pool" could not be found.',
        },
      });

    const { container } = render(
      <GatewayContext.Provider value={{ status: "connected", request, on: () => () => {} } as never}>
        <MemoryRouter>
          <SimulateBox
            agents={[{ id: "main", name: "Main Agent" }]}
            pools={POOLS}
            connectedModels={MODELS}
            accountKindOf={() => undefined}
          />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    const runBtn = screen.getByRole("button", { name: /run simulation/i });
    const previewBtn = [...container.querySelectorAll("[data-routing-simulate] button")].find(
      (btn) => btn !== runBtn,
    ) as HTMLButtonElement;

    // 1. Quick preview
    fireEvent.click(previewBtn);
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));

    // 2. Pick pool + set Session pin, run -> fails with INVALID_REQUEST
    const poolSelect = container.querySelector("[data-simulate-pool-select]") as HTMLSelectElement;
    const pinSelect = container.querySelector("[data-simulate-pin-select]") as HTMLSelectElement;
    fireEvent.change(poolSelect, { target: { value: "550e8400-e29b-41d4-a716-446655440000" } });
    fireEvent.change(pinSelect, { target: { value: "anthropic/claude-opus-5-5" } });
    fireEvent.click(runBtn);
    await waitFor(() => expect(container.querySelector("[data-simulate-error]")).not.toBeNull());

    // 3. Retry -> succeeds, session pin stays intact and wins on the valid picked pool
    fireEvent.click(screen.getByRole("button", { name: /^retry$/i }));
    await waitFor(() => expect(container.querySelector("[data-simulate-error]")).toBeNull());
    expect(pinSelect.value).toBe("anthropic/claude-opus-5-5");
    expect(container.querySelector('[data-trace-step="session_pin"]')?.getAttribute("data-trace-state")).toBe("won");
    expect(container.querySelector("[data-what-decides-winner]")?.textContent).toContain("Claude Opus 5.5");
    expect(container.querySelector('[data-what-decides-pool-source="session_explicit"]')?.textContent).toBe(
      "Your pick",
    );

    // 4. Refused picked pool with same session pin -> session pin must NOT win
    fireEvent.click(runBtn);
    await waitFor(() => expect(container.querySelector("[data-what-decides-refused-pool]")).not.toBeNull());
    expect(container.querySelector('[data-trace-step="session_pin"]')?.getAttribute("data-trace-state")).toBe("passed");
    expect(container.querySelector("[data-what-decides-winner]")).toBeNull();

    // Every single routing.test call omitted chatSessionKey and sessionId
    expect(request).toHaveBeenCalledTimes(4);
    for (const [, params] of request.mock.calls as Array<[string, { context: Record<string, unknown> }]>) {
      expect(params.context).not.toHaveProperty("chatSessionKey");
      expect(params.context).not.toHaveProperty("sessionId");
    }
    // Calls 2, 3, and 4 carried the picked poolId
    for (const idx of [1, 2, 3]) {
      const [, params] = request.mock.calls[idx] as [string, { context: Record<string, unknown> }];
      expect(params.context.poolId).toBe("550e8400-e29b-41d4-a716-446655440000");
    }
  });

  it("shows the existing error notice with Retry on INVALID_REQUEST for a malformed pool id", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "INVALID_REQUEST", message: "invalid poolId" },
      })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          route: {
            primary: { provider: "openai", model: "gpt-5.3" },
            fallbacks: [],
            source: "default",
            poolId: "550e8400-e29b-41d4-a716-446655440000",
            poolName: "Studio Pool",
            poolSource: "session_explicit",
            poolExists: true,
          },
          activePool: {
            id: "550e8400-e29b-41d4-a716-446655440000",
            name: "Studio Pool",
            source: "session_explicit",
            exists: true,
          },
        },
      });

    const { container } = render(
      <GatewayContext.Provider value={{ status: "connected", request, on: () => () => {} } as never}>
        <MemoryRouter>
          <SimulateBox
            agents={[]}
            pools={POOLS}
            connectedModels={MODELS}
            accountKindOf={() => undefined}
          />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /run simulation/i }));

    await waitFor(() => expect(container.querySelector("[data-simulate-error]")).not.toBeNull());
    expect(screen.getByRole("alert")).toHaveTextContent("invalid poolId");
    expect(container.querySelector("[data-simulate-result]")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^retry$/i }));

    await waitFor(() => expect(container.querySelector("[data-simulate-error]")).toBeNull());
    expect(container.querySelector("[data-what-decides-pool]")?.textContent).toContain("Studio Pool");
    expect(container.querySelector('[data-what-decides-pool-source="session_explicit"]')?.textContent).toBe(
      "Your pick",
    );
  });

  it("shows the cleared harness summary and omits rule model, pool, steps, and result card for agents on a harness", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true,
      payload: {
        route: {
          primary: { provider: "openai", model: "gpt-5.3" },
          fallbacks: ["anthropic/claude-opus-5-5"],
          source: "rule",
          matchedRuleId: "rule-antigravity",
          poolId: "550e8400-e29b-41d4-a716-446655440000",
          poolName: "Studio Pool",
          poolSource: "project",
          poolExists: true,
          routeDecision: {
            source: "rule",
            label: "Rule: Agent is Agy Coder",
            effectiveModel: {
              provider: "openai",
              model: "gpt-5.3",
              label: "GPT 5.3",
              effort: "high",
            },
          },
        },
        activePool: {
          id: "550e8400-e29b-41d4-a716-446655440000",
          name: "Studio Pool",
          source: "project",
          exists: true,
        },
      },
    });

    const agents = [
      { id: "main", name: "Main Agent" },
      {
        id: "agy-coder",
        name: "Agy Coder",
        harness: {
          displayName: "Antigravity CLI",
          model: "anthropic/claude-opus-5-5",
          routingProfile: null,
        },
      },
      {
        id: "claude-default",
        name: "Wren",
        harness: {
          displayName: "Claude Code",
          model: null,
          routingProfile: null,
        },
      },
      {
        id: "claude-profile",
        name: "Robin",
        harness: {
          displayName: "Claude Code",
          model: null,
          routingProfile: "team-coding",
        },
      },
      {
        id: "claude-both",
        name: "Kestrel",
        harness: {
          displayName: "Claude Code",
          model: "anthropic/claude-opus-5-5",
          routingProfile: "team-coding",
        },
      },
    ];

    const { container } = render(
      <GatewayContext.Provider value={{ status: "connected", request, on: () => () => {} } as never}>
        <MemoryRouter>
          <SimulateBox
            agents={agents}
            pools={POOLS}
            table={{
              rules: [
                {
                  id: "rule-antigravity",
                  when: [{ provider: "agent", value: "agy-coder" }],
                  use: { models: ["openai/gpt-5.3"] },
                },
              ],
            }}
            connectedModels={MODELS}
            accountKindOf={() => undefined}
          />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    const agentSelect = container.querySelector("[data-simulate-agent-select]") as HTMLSelectElement;
    const runBtn = screen.getByRole("button", { name: /run simulation/i });

    // 1. Antigravity agent with its own model (catalogue name, not raw id) and a rule naming another model.
    fireEvent.change(agentSelect, { target: { value: "agy-coder" } });
    fireEvent.click(runBtn);

    await waitFor(() =>
      expect(container.querySelector("[data-what-decides-summary]")?.textContent).toBe(
        "Agy Coder runs on Antigravity CLI and is set to use Claude Opus 5.5, unless a rule's Run on moves it to another harness.",
      ),
    );
    const traceSection = container.querySelector("[data-what-decides-trace]") as HTMLElement;
    expect(traceSection.textContent).not.toContain("GPT 5.3");
    expect(traceSection.textContent).not.toContain("gpt-5.3");
    expect(traceSection.textContent).not.toContain("claude-opus-5-5");
    expect(traceSection.textContent).not.toContain("Studio Pool");
    expect(traceSection.textContent).not.toContain("Runs:");
    expect(container.querySelector("[data-what-decides-pool]")).toBeNull();
    expect(container.querySelector("[data-what-decides-pool-why]")).toBeNull();
    expect(container.querySelector("[data-what-decides-winner]")).toBeNull();
    expect(container.querySelector("[data-what-decides-steps]")).toBeNull();
    expect(container.querySelector("[data-simulate-result]")).toBeNull();

    // 2. Claude Code agent with no model and no routing profile.
    fireEvent.change(agentSelect, { target: { value: "claude-default" } });
    fireEvent.click(runBtn);
    await waitFor(() =>
      expect(container.querySelector("[data-what-decides-summary]")?.textContent).toBe(
        "Wren runs on Claude Code and uses the model that harness is set to, unless a rule's Run on moves it to another harness.",
      ),
    );
    expect(container.querySelector("[data-what-decides-steps]")).toBeNull();
    expect(container.querySelector("[data-simulate-result]")).toBeNull();

    // 3. Claude Code agent with its own routing profile and no model.
    fireEvent.change(agentSelect, { target: { value: "claude-profile" } });
    fireEvent.click(runBtn);
    await waitFor(() =>
      expect(container.querySelector("[data-what-decides-summary]")?.textContent).toBe(
        "Robin runs on Claude Code and takes its model from its routing profile, unless that profile's Run on moves it to another harness.",
      ),
    );

    // 4. Claude Code agent with both a routing profile and its own model.
    fireEvent.change(agentSelect, { target: { value: "claude-both" } });
    fireEvent.click(runBtn);
    await waitFor(() =>
      expect(container.querySelector("[data-what-decides-summary]")?.textContent).toBe(
        "Kestrel runs on Claude Code and is set to use Claude Opus 5.5, unless its routing profile's Run on moves it to another harness.",
      ),
    );
  });

  it("disables Session pin with its note for a harness agent, restores a chosen pin for an ordinary agent, and keeps the last answer stale when switching agents", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true,
      payload: {
        route: {
          primary: { provider: "openai", model: "gpt-5.3" },
          fallbacks: [],
          source: "default",
          poolId: "default",
          poolName: "Default Pool",
          poolSource: "default",
          poolExists: true,
        },
        activePool: {
          id: "default",
          name: "Default Pool",
          source: "default",
          exists: true,
        },
      },
    });

    const agents = [
      { id: "main", name: "Main Agent" },
      {
        id: "claude-default",
        name: "Wren",
        harness: {
          displayName: "Claude Code",
          model: null,
          routingProfile: null,
        },
      },
    ];

    const { container } = render(
      <GatewayContext.Provider value={{ status: "connected", request, on: () => () => {} } as never}>
        <MemoryRouter>
          <SimulateBox
            agents={agents}
            pools={POOLS}
            connectedModels={MODELS}
            accountKindOf={() => undefined}
          />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    const agentSelect = container.querySelector("[data-simulate-agent-select]") as HTMLSelectElement;
    const pinSelect = container.querySelector("[data-simulate-pin-select]") as HTMLSelectElement;
    const runBtn = screen.getByRole("button", { name: /run simulation/i });

    // Ordinary agent: choose a Session pin and run -> pin wins and normal trace renders.
    fireEvent.change(agentSelect, { target: { value: "main" } });
    fireEvent.change(pinSelect, { target: { value: "anthropic/claude-opus-5-5" } });
    expect(pinSelect.disabled).toBe(false);
    expect(container.textContent).not.toContain("Not simulated for an agent on a harness.");

    fireEvent.click(runBtn);
    await waitFor(() =>
      expect(container.querySelector('[data-trace-step="session_pin"]')?.getAttribute("data-trace-state")).toBe("won"),
    );
    expect(container.querySelector("[data-simulate-result]")).not.toBeNull();

    // Pick harness agent without running: Session pin disables with note, last ordinary answer stays and shows Inputs changed.
    fireEvent.change(agentSelect, { target: { value: "claude-default" } });
    expect(pinSelect.disabled).toBe(true);
    expect(pinSelect.value).toBe("");
    expect(container.textContent).toContain("Not simulated for an agent on a harness.");
    expect(container.querySelector("[data-what-decides-stale]")?.textContent).toContain("Inputs changed");
    expect(container.querySelector("[data-what-decides-steps]")).not.toBeNull();

    // Run for harness agent -> harness summary takes over, no result card, no steps, no pin winner.
    fireEvent.click(runBtn);
    await waitFor(() =>
      expect(container.querySelector("[data-what-decides-summary]")?.textContent).toBe(
        "Wren runs on Claude Code and uses the model that harness is set to, unless a rule's Run on moves it to another harness.",
      ),
    );
    expect(container.querySelector("[data-what-decides-stale]")).toBeNull();
    expect(container.querySelector("[data-simulate-result]")).toBeNull();

    // Switch back to ordinary agent without running: chosen pin comes back, note disappears, last harness answer stays with Inputs changed.
    fireEvent.change(agentSelect, { target: { value: "main" } });
    expect(pinSelect.disabled).toBe(false);
    expect(pinSelect.value).toBe("anthropic/claude-opus-5-5");
    expect(container.textContent).not.toContain("Not simulated for an agent on a harness.");
    expect(container.querySelector("[data-what-decides-stale]")?.textContent).toContain("Inputs changed");
    expect(container.querySelector("[data-what-decides-summary]")?.textContent).toBe(
      "Wren runs on Claude Code and uses the model that harness is set to, unless a rule's Run on moves it to another harness.",
    );
  });
});
