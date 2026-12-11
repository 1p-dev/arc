/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_NAV } from "@/components/nav/nav-tree";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { buildWhatDecidesTrace } from "@/components/settings/what-decides-trace";
import {
  OTHER_USES_TABS,
  ROUTING_TOP_TABS,
  ROUTING_VOICE_SUB_TABS,
  routingRouteFromPath,
} from "@/components/settings/routing-tabs";
import { adminRouteForLegacyPath } from "@/lib/legacy-routes";
import { fixtureModelPurposes, kindLists, listRow } from "@/test/helpers/model-purposes";
import type { ModelPurposes } from "@/gateway/modelPurposesApi";

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    error: null,
    request: vi.fn(),
    on: vi.fn(() => () => {}),
    onStatus: vi.fn(() => () => {}),
  },
  pools: [
    {
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:work", "via:cliproxy:a1"],
      strategy: { kind: "inherit" as const },
      accountCount: 2,
    },
    {
      id: "pool-studio-uuid-1234",
      name: "Studio",
      isDefault: false,
      accountOrder: ["via:cliproxy:a1"],
      strategy: { kind: "auto" as const },
      disabledKinds: {} as Record<string, true>,
      accountCount: 1,
    },
  ],
  purposes: null as ModelPurposes | null,
  purposesError: null as string | null,
  routingTable: {
    default: { models: ["anthropic/claude-opus-5-5[high]", "openai/gpt-5.3"] },
    rules: [
      {
        id: "rule-studio",
        when: [{ provider: "pool", value: "pool-studio-uuid-1234" }],
        use: { models: ["anthropic/claude-opus-5-5"] },
      },
    ],
  },
  testRoute: {
    primary: { provider: "anthropic", model: "claude-opus-5-5" },
    fallbacks: ["openai/gpt-5.3"],
    source: "rule" as const,
    matchedRuleId: "rule-studio",
    poolId: "pool-studio-uuid-1234",
    poolName: "Studio",
    routeDecision: {
      source: "rule" as const,
      label: "Rule: Studio routing",
      effectiveModel: {
        provider: "anthropic",
        model: "claude-opus-5-5",
        label: "Claude Opus 5.5",
        effort: "high",
      },
    },
    passedOver: [
      {
        ref: "openai/gpt-5.3",
        reason: "account_not_routable",
        why: "Accounts set to only when you pick them",
      },
    ],
    effort: [{ model: "anthropic/claude-opus-5-5", level: "high", source: "global-default" }],
  },
}));

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main" }, { id: "coder" }],
  useConnectedModels: () => ({
    models: [
      {
        provider: "anthropic",
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        availability: { status: "available" },
      },
      {
        provider: "openai",
        id: "gpt-5.3",
        name: "GPT 5.3",
        availability: { status: "cooling", reason: "Rate limit until 08:00" },
      },
    ],
    providers: [{ provider: "anthropic", connected: true, profiles: ["anthropic:work"] }],
    loading: false,
    error: null,
  }),
  refreshConnectedModels: vi.fn(),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useAssistDefinitions: vi.fn(),
  useSiteAssist: () => ({ isOpen: false, openWithPrompt: vi.fn(), activeDefinition: null }),
}));
vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistExplainButton: () => null,
  AssistPromptButton: () => null,
}));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

import { GatewayContext } from "@/gateway/store";
import type { GatewayClient } from "@/gateway/client";
import AdminRouting from "@/pages/admin/AdminRouting";

function resetGatewayInstance() {
  state.gateway = {
    status: "connected",
    error: null,
    request: vi.fn(),
    on: vi.fn(() => () => {}),
    onStatus: vi.fn(() => () => {}),
  };
}

function setupGateway() {
  state.gateway.request.mockImplementation(async (method: string) => {
    switch (method) {
      case "pools.list":
        return { ok: true, payload: { defaultPoolId: "default", pools: state.pools } };
      case "routing.get":
        return {
          ok: true,
          payload: {
            table: state.routingTable,
            unavailable: [],
            diagnostics: [],
            defaultRules: [],
            notRoutableModels: [],
            allowedModels: [],
            agentsMayAskOutsideRouting: false,
          },
        };
      case "routing.providers":
        return {
          ok: true,
          payload: {
            providers: [
              { id: "agent", label: "Agent", description: "Agent", options: "agents" },
              { id: "pool", label: "Pool", description: "Account pool" },
              { id: "project", label: "Project", description: "Active project" },
            ],
            roles: ["chat", "coding", "reasoning"],
          },
        };
      case "routing.test":
        return {
          ok: true,
          payload: {
            route: state.testRoute,
            routeDecision: state.testRoute.routeDecision,
            passedOver: state.testRoute.passedOver,
            effort: state.testRoute.effort,
          },
        };
      case "routing.profiles.list":
        return {
          ok: true,
          payload: {
            profiles: [
              {
                id: "claude-code",
                label: "Claude Code",
                harness: "claude",
                models: ["anthropic/claude-opus-5-5"],
                onLimit: "fallover",
                usedBy: { harnessAgents: [], agents: [], rules: [], default: false },
              },
            ],
          },
        };
      case "models.purposes":
        if (state.purposesError) {
          return { ok: false, error: { message: state.purposesError } };
        }
        return { ok: true, payload: state.purposes };
      case "config.get":
        return { ok: true, payload: { hash: "h1", config: {} } };
      case "voice.connections":
        return { ok: true, payload: { providers: [] } };
      case "voice.health":
        return { ok: true, payload: { ok: true, checks: [] } };
      default:
        return { ok: true, payload: {} };
    }
  });
}

function renderRoutingAt(path: string) {
  return render(
    <GatewayContext.Provider value={state.gateway as unknown as GatewayClient}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/admin/routing" element={<AdminRouting />} />
          <Route path="/admin/routing/effort" element={<AdminRouting />} />
          <Route path="/admin/routing/profiles" element={<AdminRouting />} />
          <Route path="/admin/routing/other" element={<AdminRouting />} />
          <Route path="/admin/routing/other/:otherTab" element={<AdminRouting />} />
          <Route path="/admin/routing/other/voice/:voiceTab" element={<AdminRouting />} />
        </Routes>
      </MemoryRouter>
    </GatewayContext.Provider>,
  );
}

beforeEach(() => {
  resetGatewayInstance();
  state.purposes = fixtureModelPurposes();
  state.purposesError = null;
  state.pools[0] = {
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["anthropic:work", "via:cliproxy:a1"],
    strategy: { kind: "inherit" },
    accountCount: 2,
  };
  setupGateway();
});

afterEach(() => {
  cleanup();
});

describe("P5-1: 3-page AI Providers nav & routing route parser", () => {
  it("shows exactly 3 sidebar items under AI Providers", () => {
    const aiProviders = ADMIN_NAV.find((n) => n.key === "admin-models");
    expect(aiProviders?.children?.map((c) => [c.label, c.to])).toEqual([
      ["Accounts & Pools", "/admin/accounts"],
      ["Routing & Models", "/admin/routing"],
      ["Harnesses", "/admin/harnesses"],
    ]);
  });

  it("parses every /admin/routing tab and Other Uses sub-tab cleanly", () => {
    expect(ROUTING_TOP_TABS.map((t) => t.key)).toEqual(["chat", "effort", "profiles", "other"]);
    expect(OTHER_USES_TABS.map((t) => t.key)).toEqual([
      "images",
      "vision",
      "voice",
      "decisions",
      "web-search",
      "embeddings",
    ]);
    expect(ROUTING_VOICE_SUB_TABS.map((t) => t.key)).toEqual(["speech", "transcription", "calls", "health"]);

    expect(routingRouteFromPath("/admin/routing")).toEqual({ topTab: "chat", otherTab: "images", voiceTab: "speech" });
    expect(routingRouteFromPath("/admin/routing/effort").topTab).toBe("effort");
    expect(routingRouteFromPath("/admin/routing/profiles").topTab).toBe("profiles");
    expect(routingRouteFromPath("/admin/routing/other/vision")).toEqual({
      topTab: "other",
      otherTab: "vision",
      voiceTab: "speech",
    });
    expect(routingRouteFromPath("/admin/routing/other/voice/calls")).toEqual({
      topTab: "other",
      otherTab: "voice",
      voiceTab: "calls",
    });
  });

  it("redirects all 19 legacy routes to exact /admin/routing tab destinations", () => {
    const pairs: Array<[string, string]> = [
      ["/admin/models", "/admin/routing"],
      ["/admin/models/effort", "/admin/routing/effort"],
      ["/admin/models/routing", "/admin/routing?section=rules"],
      ["/admin/models/simulate", "/admin/routing?section=simulate"],
      ["/admin/models/web-search", "/admin/routing/other/web-search"],
      ["/admin/images", "/admin/routing/other/images"],
      ["/admin/images/vision", "/admin/routing/other/vision"],
      ["/admin/embedding-models", "/admin/routing/other/embeddings"],
      ["/admin/memory-models", "/admin/routing/other/embeddings"],
      ["/admin/voice", "/admin/routing/other/voice"],
      ["/admin/voice/transcription", "/admin/routing/other/voice/transcription"],
      ["/admin/voice/calls", "/admin/routing/other/voice/calls"],
      ["/admin/voice/health", "/admin/routing/other/voice/health"],
      ["/admin/decision-models", "/admin/routing/other/decisions"],
      ["/admin/judgement-models", "/admin/routing/other/decisions"],
      ["/admin/harnesses/profiles", "/admin/routing/profiles"],
      ["/settings/models", "/admin/routing"],
      ["/settings/images", "/admin/routing/other/images"],
      ["/settings/voice", "/admin/routing/other/voice"],
    ];
    expect(pairs).toHaveLength(19);
    for (const [legacyPath, expectedTarget] of pairs) {
      expect(adminRouteForLegacyPath(legacyPath), legacyPath).toBe(expectedTarget);
    }
  });
});

describe("P5-1: What decides? 6-step resolution trace", () => {
  it("builds the exact 6-step resolution chain and highlights the winning step without leaking internal IDs", () => {
    const trace = buildWhatDecidesTrace({
      route: state.testRoute,
      table: state.routingTable,
      pools: state.pools,
      activePoolId: "pool-studio-uuid-1234",
      connectedModels: [
        { provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
        { provider: "openai", id: "gpt-5.3", name: "GPT 5.3" },
      ],
      unavailable: [],
    });

    expect(trace.steps.map((s) => s.label)).toEqual([
      "Session pin",
      "Chat route",
      "Rule",
      "Pool strategy",
      "Default strategy",
      "Pool account order",
    ]);
    expect(trace.winningStepId).toBe("rule");
    expect(trace.activePoolName).toBe("Studio");
    expect(trace.steps.find((s) => s.id === "session_pin")?.state).toBe("passed");
    expect(trace.steps.find((s) => s.id === "rule")?.state).toBe("won");
    expect(trace.steps.find((s) => s.id === "pool_account_order")?.state).toBe("not_reached");
    expect(trace.skipped.some((item) => item.key === "openai/gpt-5.3")).toBe(true);
    expect(JSON.stringify(trace)).not.toContain("via:cliproxy");
    expect(JSON.stringify(trace)).not.toContain("pool-studio-uuid-1234");
  });

  it("renders Chat & Rules with Default strategy, human-named pool rules, Simulate, and What decides? trace", async () => {
    const { container } = renderRoutingAt("/admin/routing");
    await waitFor(() => expect(container.querySelector("[data-what-decides-trace]")).not.toBeNull());

    expect(container.querySelector('[data-routing-section="default-strategy"]')).not.toBeNull();
    expect(container.querySelector('[data-routing-section="rules"]')).not.toBeNull();
    expect(container.querySelector('[data-routing-section="simulate"]')).not.toBeNull();

    // Rule list resolves pool UUID to human pool name "Studio"
    expect(await screen.findByText(/Pool is Studio/)).toBeInTheDocument();
    expect(container.textContent).not.toContain("pool-studio-uuid-1234");
    expect(container.textContent).not.toContain("via:cliproxy");

    // 6 resolution steps are rendered in order
    const steps = [...container.querySelectorAll("[data-trace-step]")].map((el) => el.getAttribute("data-trace-step"));
    expect(steps).toEqual([
      "session_pin",
      "chat_route",
      "rule",
      "pool_strategy",
      "default_strategy",
      "pool_account_order",
    ]);
    expect(container.querySelector('[data-trace-step="rule"]')?.getAttribute("data-trace-state")).toBe("won");
    expect(container.querySelector("[data-what-decides-skipped]")?.textContent).toContain("Accounts set to only when you pick them");

    // Default order rows display human model names matching "What decides?" (never raw IDs)
    const defaultSection = container.querySelector('[data-routing-section="default-strategy"]') as HTMLElement;
    const defaultRows = [...defaultSection.querySelectorAll("[data-routing-row]")].map((el) => el.textContent ?? "");
    expect(defaultRows.join(" | ")).toContain("Claude Opus 5.5");
    expect(defaultRows.join(" | ")).toContain("GPT 5.3");
    expect(defaultRows.join(" | ")).not.toContain("claude-opus-5-5");
    expect(defaultRows.join(" | ")).not.toContain("gpt-5.3");

    // Selecting a session pin immediately updates Step 1 to Won
    const pinSelect = container.querySelector("[data-simulate-pin-select]") as HTMLSelectElement;
    fireEvent.change(pinSelect, { target: { value: "anthropic/claude-opus-5-5" } });
    expect(container.querySelector('[data-trace-step="session_pin"]')?.getAttribute("data-trace-state")).toBe("won");
  });

  it("formats Default order rows via displayModelName even when connectedModels has not resolved the model", () => {
    const { container } = render(
      <ModelRoutingEditor
        modelList={["anthropic/claude-opus-5-5[high]", "openai-codex/gpt-5.3"]}
        onChange={vi.fn()}
        connectedModels={[]}
        connectedProviders={[]}
      />,
    );
    const opusRow = container.querySelector('[data-routing-row="anthropic/claude-opus-5-5"]') as HTMLElement;
    const gptRow = container.querySelector('[data-routing-row="openai-codex/gpt-5.3"]') as HTMLElement;
    expect(opusRow).toHaveTextContent("Claude Opus 5.5");
    expect(opusRow.textContent).not.toContain("claude-opus-5-5");
    expect(gptRow).toHaveTextContent("GPT 5.3");
    expect(gptRow.textContent).not.toContain("gpt-5.3");
  });
});

describe("P5-1: /admin/routing Profiles and Other Uses states", () => {
  it("renders shared Profiles tab at /admin/routing/profiles", async () => {
    renderRoutingAt("/admin/routing/profiles");
    expect(await screen.findByText("Claude Code")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Profiles" })).toHaveAttribute("aria-current", "page");
  });

  it("renders pool-disabled, all-cooling, and failed-probe states cleanly in Other Uses", async () => {
    // 1. Pool-disabled state on Images
    state.pools[0] = {
      ...state.pools[0],
      disabledKinds: { "image-generation": true },
    } as typeof state.pools[0];
    const { container } = renderRoutingAt("/admin/routing/other/images");
    await waitFor(() => expect(container.querySelector("[data-kind-pool-disabled]")).not.toBeNull());
    expect(container.querySelector("[data-kind-pool-disabled]")?.textContent).toContain("switched off for Default Pool");
    cleanup();

    // 2. All-cooling state on Decisions
    resetGatewayInstance();
    setupGateway();
    state.pools[0] = { ...state.pools[0], disabledKinds: undefined } as typeof state.pools[0];
    const coolingPurposes = fixtureModelPurposes();
    coolingPurposes.purposes.judgement.lists = kindLists(
      [
        listRow({
          key: "anthropic/claude-haiku-5",
          provider: "anthropic",
          id: "claude-haiku-5",
          name: "Claude Haiku 5",
          usable: false,
          reason: "unavailable",
        }),
      ],
      [],
    );
    state.purposes = coolingPurposes;
    const coolingRender = renderRoutingAt("/admin/routing/other/decisions");
    await waitFor(() =>
      expect(coolingRender.container.textContent).toContain(
        "Nothing answers right now — all accounts for these models are cooling or temporarily unavailable.",
      ),
    );
    cleanup();

    // 3. Failed-probe / load error state with Try again button on Web Search
    resetGatewayInstance();
    setupGateway();
    state.purposesError = "Gateway probe timed out";
    const errRender = renderRoutingAt("/admin/routing/other/web-search");
    const errNotice = await waitFor(() => {
      const el = errRender.container.querySelector("[data-kind-error]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(errNotice.textContent).toContain("Gateway probe timed out");
    expect(within(errNotice as HTMLElement).getByRole("button", { name: /Try again/i })).toBeInTheDocument();
  });
});
