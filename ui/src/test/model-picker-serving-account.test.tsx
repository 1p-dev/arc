/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";
import { modelAvailabilityPresentation, type ModelAvailabilityVerdict } from "@/lib/modelAvailability";
import { ModelInfoModal } from "@/components/ModelInfoModal";
import { ModelPickerModal } from "@/components/ModelPickerModal";
import { collapsePickerProviderRows, collapseProviderRows } from "@/components/modelProviders";
import { resolvePickerProviderState } from "@/lib/pickerProviderState";
import { ModelRow } from "@/components/chat/model-picker/ModelRow";
import { modelCostLine, modelRowFacts } from "@/components/chat/model-picker/pickerRows";
import { ModelPickerPanel } from "@/components/chat/model-picker/ModelPickerPanel";
import type { ModelEffortState } from "@/hooks/useModelEffortState";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { GatewayContext } from "@/gateway/store";
import type { HarnessPoolView } from "@/gateway/harnessPool";
import type { AccountKind } from "@/lib/accountKind";
import type { AgentHarness } from "@/lib/harness-agents";
import CronJobForm from "@/components/cron/CronJobForm";
import type { CronJob } from "@/components/cron/cron-utils";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { AgentModelsDefault } from "@/components/settings/AgentModelsDefault";
import { TooltipProvider } from "@/components/ui/tooltip";
import { HarnessModelSection as AdminHarnessModelSection } from "@/pages/admin/harnesses/HarnessModelSection";
import { RoutingProfilesSection } from "@/pages/admin/harnesses/RoutingProfilesSection";
import { HarnessModelSection } from "@/pages/agents/harness/HarnessModelSection";

const NOW = new Date("2026-12-07T14:00:00Z").getTime();

const mocks = vi.hoisted(() => ({
  models: [] as ModelChoice[],
  providers: [] as ProviderMeta[],
  routing: {
    getRouting: vi.fn(async () => ({ table: {}, unavailable: [] })),
    setModelIgnored: vi.fn(),
    setModelSwitch: vi.fn(async () => ({})),
  },
  gateway: {
    status: "disconnected",
    request: vi.fn(
      async (_method?: string, _params?: unknown): Promise<{ ok: boolean; payload?: unknown }> => ({
        ok: true,
        payload: { sources: [] },
      }),
    ),
    on: () => () => {},
    onStatus: () => () => {},
  },
  gatewayStatus: { status: "disconnected" },
  providerUsage: { data: null, loading: false, refreshing: false, error: null, refetch: vi.fn() },
  providerAccounts: { data: null },
  modelPurposes: { purposes: null },
  providerOrder: [] as string[],
}));

vi.mock("@/gateway/jobsApi", () => ({
  useProviderAccounts: () => mocks.providerAccounts,
  useProviderUsage: () => mocks.providerUsage,
}));

vi.mock("@/gateway/routing", () => ({
  useRoutingApi: () => mocks.routing,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
  useGatewayStatus: () => mocks.gatewayStatus,
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/hooks/useOperatorProviderOrder", () => ({
  useOperatorProviderOrder: () => mocks.providerOrder,
}));

vi.mock("@/gateway/modelPurposesApi", () => ({
  useModelPurposes: () => mocks.modelPurposes,
}));

vi.mock("@/components/projects/EntityProjectsTab", () => ({
  EntityProjectsTab: () => null,
}));

vi.mock("@/monitors/hooks", () => ({
  useConnectedModels: () => ({
    models: mocks.models,
    allModels: mocks.models,
    routers: [],
    providers: mocks.providers,
    loading: false,
    error: null,
  }),
  refreshConnectedModels: vi.fn(),
  splitModelRef: (ref: string | null | undefined) => {
    if (!ref) return [null, null];
    const i = ref.indexOf("/");
    return i < 0 ? [null, ref] : [ref.slice(0, i), ref.slice(i + 1)];
  },
}));

vi.mock("@/hooks/useModelEffortState", () => ({
  matchesModelRef: (fullId: string, ref: string | null) => Boolean(ref && fullId === ref),
  useModelCatalogRevision: () => 1,
}));

function makeVerdict(overrides: Partial<ModelAvailabilityVerdict> = {}): ModelAvailabilityVerdict {
  return {
    automatic: true,
    pickable: true,
    enabled: true,
    canBill: false,
    billingPhrase: "in_your_plan",
    reason: "ready",
    explanation: "Ready",
    ...overrides,
  };
}

function makeModel(provider: string, id: string, name: string, extra: Partial<ModelChoice> = {}): ModelChoice {
  return {
    provider,
    id,
    name,
    connected: true,
    contextWindow: 1_000_000,
    reasoning: true,
    input: ["text", "image"],
    releasedAt: "2026-11-01",
    capabilities: { agentic: "native" },
    ...extra,
  };
}

function makePanelState(overrides: Partial<ModelEffortState> = {}): ModelEffortState {
  return {
    effectiveModel: "anthropic/claude-opus-5-5",
    activeModel: null,
    routingModel: "anthropic/claude-opus-5-5",
    current: null,
    ready: true,
    chatSettingsRead: true,
    label: "Claude Opus 5.5",
    spec: undefined,
    shape: "none",
    level: null,
    effortText: null,
    routeLevel: null,
    fast: false,
    chatFast: false,
    routeAsksAuto: false,
    pendingApply: false,
    fallback: null,
    routeLevelFor: () => null,
    levelOn: () => null,
    pickModel: () => "unchanged",
    pickEffort: () => {},
    setFast: () => {},
    autoModel: false,
    needsSelection: false,
    canStartOnAuto: false,
    routeIsAutoPick: false,
    pickAuto: () => {},
    chosenBy: null,
    ...overrides,
  };
}

const PLAIN_SIGNIN = makeModel("anthropic", "claude-opus-5-5", "Claude Opus 5.5", {
  billing: "in_your_plan",
  servedBy: {
    profileId: "anthropic:default",
    label: "Claude (Max)",
    billing: "in_your_plan",
  },
  verdict: makeVerdict({ billingPhrase: "in_your_plan" }),
});

const PAY_PER_USE_KEY = makeModel("openrouter", "deepseek-v3", "DeepSeek V3", {
  billing: "pay_per_use",
  servedBy: {
    profileId: "openrouter:api",
    label: "OpenRouter (Work key)",
    billing: "pay_per_use",
  },
  verdict: makeVerdict({
    automatic: false,
    pickable: true,
    enabled: true,
    canBill: true,
    billingPhrase: "pay_per_use",
    reason: "only_when_picked_account",
    explanation: "Only used when picked.",
  }),
});

const REFUSED_FRANK_CASE = makeModel("xai", "grok-4.7", "Grok 4.7", {
  billing: "pay_per_use",
  servingRefusal: {
    code: "only_when_picked",
    placedLabel: "xAI (me@)",
    keptOutLabel: "xAI (API key)",
    message: "xAI (me@) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
  },
  verdict: makeVerdict({
    automatic: false,
    pickable: false,
    enabled: true,
    canBill: true,
    billingPhrase: "pay_per_use",
    reason: "only_when_picked_account",
    explanation: "xAI (me@) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
  }),
});

const OFF_MODEL = makeModel("anthropic", "claude-legacy-off", "Claude 3.7 Legacy", {
  off: true,
  billing: "in_your_plan",
  verdict: makeVerdict({
    automatic: false,
    pickable: false,
    enabled: false,
    canBill: false,
    billingPhrase: "in_your_plan",
    reason: "disabled_model_for_kind",
    explanation: "Claude 3.7 Legacy is switched off for chat.",
  }),
});

const ALL_OFF_IN_ARC = [
  makeModel("xai", "grok-4.7", "Grok 4.7", {
    off: true,
    verdict: makeVerdict({
      automatic: false,
      pickable: false,
      enabled: false,
      canBill: false,
      billingPhrase: "in_your_plan",
      reason: "not_used_in_arc",
      explanation: "xAI (me@) is not used in Arc.",
    }),
  }),
];

beforeEach(() => {
  mocks.models = [PLAIN_SIGNIN, PAY_PER_USE_KEY, REFUSED_FRANK_CASE, OFF_MODEL];
  mocks.providers = [];
  mocks.gatewayStatus.status = "disconnected";
  mocks.gateway.request.mockReset();
  mocks.gateway.request.mockImplementation(async () => ({ ok: true, payload: { sources: [] } }));
});

afterEach(() => {
  cleanup();
  document.body.style.pointerEvents = "";
});

describe("T-1207: composer picker (ModelRow + ModelPickerPanel) shows serving account, Pay per use tag, and refusal", () => {
  it("names the sign-in with no Pay per use tag in the plain case", () => {
    const facts = modelRowFacts(PLAIN_SIGNIN, {
      effectiveModel: null,
      activeModel: null,
      routingModel: null,
      currentRow: null,
      now: NOW,
    });
    const { container } = render(
      <ModelRow
        model={PLAIN_SIGNIN}
        facts={facts}
        accountKind="subscription"
        expanded={false}
        onToggleExpanded={() => {}}
        highlighted={false}
        onPick={() => {}}
        onApply={() => {}}
        onMoreDetails={() => {}}
        tabStop
        onFocusItem={() => {}}
      />,
    );
    expect(container.querySelector("[data-served-by-label]")?.textContent).toContain("Claude (Max)");
    expect(screen.queryByText("Pay per use")).toBeNull();
    expect(container.querySelector("[data-serving-refusal]")).toBeNull();
  });

  it("names the pay-per-use account and tags it Pay per use", () => {
    const facts = modelRowFacts(PAY_PER_USE_KEY, {
      effectiveModel: null,
      activeModel: null,
      routingModel: null,
      currentRow: null,
      now: NOW,
    });
    const { container } = render(
      <ModelRow
        model={PAY_PER_USE_KEY}
        facts={facts}
        accountKind="api"
        expanded={false}
        onToggleExpanded={() => {}}
        highlighted={false}
        onPick={() => {}}
        onApply={() => {}}
        onMoreDetails={() => {}}
        tabStop
        onFocusItem={() => {}}
      />,
    );
    expect(container.querySelector("[data-served-by-label]")?.textContent).toContain("OpenRouter (Work key)");
    expect(screen.getByText("Pay per use")).toBeTruthy();
  });

  it("Frank's refused case: disables the row, names no serving account, shows Won't fall back and the refusal message", () => {
    const onPick = vi.fn();
    const facts = modelRowFacts(REFUSED_FRANK_CASE, {
      effectiveModel: null,
      activeModel: null,
      routingModel: null,
      currentRow: null,
      now: NOW,
    });
    expect(facts.disabled).toBe(true);
    expect(facts.servedBy).toBeNull();
    expect(facts.servingRefusal).toContain("xAI (me@) is switched off in Arc.");

    const { container } = render(
      <ModelRow
        model={REFUSED_FRANK_CASE}
        facts={facts}
        accountKind="api"
        expanded={false}
        onToggleExpanded={() => {}}
        highlighted={false}
        onPick={onPick}
        onApply={() => {}}
        onMoreDetails={() => {}}
        tabStop
        onFocusItem={() => {}}
      />,
    );
    expect(container.querySelector("[data-served-by]")).toBeNull();
    expect(screen.getByText("Won't fall back")).toBeTruthy();
    expect(container.querySelector("[data-serving-refusal]")?.textContent).toBe(
      "xAI (me@) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
    );
    fireEvent.click(container.querySelector("[data-picker-item]") as HTMLElement);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("harness chat suppresses Arc servedBy account line and does not drop billing on Arc servingRefusal", () => {
    const plainFacts = modelRowFacts(PLAIN_SIGNIN, {
      effectiveModel: null,
      activeModel: null,
      routingModel: null,
      currentRow: null,
      now: NOW,
      harness: true,
    });
    expect(plainFacts.servedBy).toBeNull();
    expect(plainFacts.harness).toBe(true);

    const { container: plainContainer, unmount } = render(
      <ModelRow
        model={PLAIN_SIGNIN}
        facts={plainFacts}
        accountKind="subscription"
        expanded
        onToggleExpanded={() => {}}
        highlighted={false}
        onPick={() => {}}
        onApply={() => {}}
        onMoreDetails={() => {}}
        tabStop
        onFocusItem={() => {}}
      />,
    );
    expect(plainContainer.querySelector("[data-served-by]")).toBeNull();
    expect(plainContainer.textContent).not.toContain("Claude (Max)");
    unmount();

    const refusedFacts = modelRowFacts(REFUSED_FRANK_CASE, {
      effectiveModel: null,
      activeModel: null,
      routingModel: null,
      currentRow: null,
      now: NOW,
      harness: true,
    });
    expect(refusedFacts.disabled).toBe(false);
    expect(refusedFacts.servingRefusal).toBeNull();
    const { container: refusedContainer } = render(
      <ModelRow
        model={REFUSED_FRANK_CASE}
        facts={refusedFacts}
        accountKind="api"
        expanded={false}
        onToggleExpanded={() => {}}
        highlighted={false}
        onPick={() => {}}
        onApply={() => {}}
        onMoreDetails={() => {}}
        tabStop
        onFocusItem={() => {}}
      />,
    );
    expect(refusedContainer.querySelector("[data-serving-refusal]")).toBeNull();
    expect(refusedContainer.textContent).toContain("Pay per use");
  });

  it("shows empty all-off-in-Arc state in ModelPickerPanel", () => {
    mocks.models = ALL_OFF_IN_ARC;
    render(
      <MemoryRouter>
        <Dialog open>
          <DialogContent>
            <ModelPickerPanel
              layout="columns"
              state={makePanelState()}
              onClose={() => {}}
              onMoreDetails={() => {}}
              searchRef={{ current: null }}
              providersRef={{ current: null }}
              modelsRef={{ current: null }}
            />
          </DialogContent>
        </Dialog>
      </MemoryRouter>,
    );
    expect(screen.getByText("No models you can pick: every account is off in Arc")).toBeTruthy();
    expect(screen.getByText("Open Accounts")).toBeTruthy();
  });
});

describe("T-1207: ModelPickerModal shows serving account, Pay per use tag, refused, off, and empty states", () => {
  it("renders plain, pay-per-use, refused, and off rows distinctly", () => {
    render(
      <MemoryRouter>
        <ModelPickerModal
          models={[PLAIN_SIGNIN, PAY_PER_USE_KEY, REFUSED_FRANK_CASE, OFF_MODEL]}
          onSelect={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>,
    );

    const claudeBtn = screen.getByRole("button", { name: /Use Claude Opus 5\.5/i });
    expect(within(claudeBtn).getByText("Claude (Max)")).toBeTruthy();
    expect(within(claudeBtn).queryByText("Pay per use")).toBeNull();

    const orBtn = screen.getByRole("button", { name: /Use DeepSeek V3/i });
    expect(within(orBtn).getByText("OpenRouter (Work key)")).toBeTruthy();
    expect(within(orBtn).getByText("Pay per use")).toBeTruthy();

    const grokBtn = screen.getByRole("button", { name: /Use Grok 4\.7/i });
    expect(within(grokBtn).getByText("Won't fall back")).toBeTruthy();
    expect(
      within(grokBtn).getByText(
        "xAI (me@) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
      ),
    ).toBeTruthy();
    expect(grokBtn.querySelector("[data-served-by]")).toBeNull();

    const offBtn = screen.getByRole("button", { name: /Use Claude 3\.7 Legacy/i });
    expect(within(offBtn).getByText("Off")).toBeTruthy();
    expect(within(offBtn).getByText("Claude 3.7 Legacy is switched off for chat.")).toBeTruthy();
  });

  it("shows empty all-off-in-Arc state when every account is off in Arc", () => {
    render(
      <MemoryRouter>
        <ModelPickerModal models={ALL_OFF_IN_ARC} onSelect={() => {}} onClose={() => {}} />
      </MemoryRouter>,
    );
    expect(screen.getByText("No models you can pick: every account is off in Arc")).toBeTruthy();
    expect(screen.getByText("Open Accounts")).toBeTruthy();
  });
});

describe("placed plan switched off in Arc beside an only-when-picked API key", () => {
  // Real wire rows from `runtime/src/agents/auth-profiles/routability.ts`
  // (`profileRoutabilityOfKind`, lines 1217-1240) -> `onboard-status.ts`
  // (`routabilityFields`, lines 115-139) -> `onboard-account-use.ts`
  // (`withAccountUses`, lines 37-65): an off-in-Arc account always sends
  // `routable: false` with `uses.arc.allowed: false`, keeping its `place`.
  const ANTHROPIC_ACTIVE: ProviderMeta = {
    id: "anthropic:default",
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    accountKind: "subscription",
    billing: "in_your_plan",
    place: "routable",
    routable: true,
    uses: { arc: { allowed: true, default: "on" } },
  };
  const XAI_OFF_PLACED_PLAN: ProviderMeta = {
    id: "xai:default",
    provider: "xai",
    source: "profile",
    type: "oauth",
    accountKind: "subscription",
    billing: "in_your_plan",
    place: "routable",
    routable: false,
    uses: { arc: { allowed: false, default: "on" } },
  };
  const XAI_OFF_NEVER_PLACED_PLAN: ProviderMeta = {
    id: "xai:default",
    provider: "xai",
    source: "profile",
    type: "oauth",
    accountKind: "subscription",
    billing: "in_your_plan",
    routable: false,
    uses: { arc: { allowed: false, default: "on" } },
  };
  const XAI_ON_PLAN: ProviderMeta = {
    id: "xai:default",
    provider: "xai",
    source: "profile",
    type: "oauth",
    accountKind: "subscription",
    billing: "in_your_plan",
    place: "routable",
    routable: true,
    uses: { arc: { allowed: true, default: "on" } },
  };
  const XAI_PROVIDER_OFF_PLAN: ProviderMeta = {
    id: "xai:default",
    provider: "xai",
    source: "profile",
    type: "oauth",
    accountKind: "subscription",
    billing: "in_your_plan",
    place: "routable",
    routable: false,
    routerPaused: true,
    uses: { arc: { allowed: true, default: "on" } },
  };
  const XAI_KEPT_OUT_KEY: ProviderMeta = {
    id: "xai:api-key",
    provider: "xai",
    source: "profile",
    type: "api_key",
    accountKind: "api",
    billing: "pay_per_use",
    place: "not_routable",
    routable: false,
    uses: { arc: { allowed: true, default: "on" } },
  };
  const XAI_PLACED_KEY: ProviderMeta = {
    id: "xai:api-key",
    provider: "xai",
    source: "profile",
    type: "api_key",
    accountKind: "api",
    billing: "pay_per_use",
    place: "routable",
    routable: true,
    uses: { arc: { allowed: true, default: "on" } },
  };
  const XAI_OFF_KEY: ProviderMeta = {
    id: "xai:api-key",
    provider: "xai",
    source: "profile",
    type: "api_key",
    accountKind: "api",
    billing: "pay_per_use",
    place: "not_routable",
    routable: false,
    uses: { arc: { allowed: false, default: "on" } },
  };
  const XAI_PROVIDERS: ProviderMeta[] = [ANTHROPIC_ACTIVE, XAI_OFF_PLACED_PLAN, XAI_KEPT_OUT_KEY];

  const XAI_NEVER_REFUSED = makeModel("xai", "grok-4.7", "Grok 4.7", {
    billing: "pay_per_use",
    cost: { input: 2, output: 6 },
    grades: {
      provider: {
        power: 8,
        cost: 4,
        speed: 7,
        relativeCost: 5,
        relativeCostBasis: "plan-rate",
      },
    },
    servingRefusal: {
      code: "only_when_picked",
      placedLabel: "xAI (sign-in)",
      keptOutLabel: "xAI (API key)",
      message: "xAI (sign-in) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
    },
    verdict: makeVerdict({
      automatic: false,
      pickable: false,
      enabled: true,
      canBill: true,
      billingPhrase: "pay_per_use",
      reason: "only_when_picked_model",
      explanation: "xAI (sign-in) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
    }),
  });

  const XAI_SECOND_REFUSED = makeModel("xai", "grok-4.20-reasoning", "Grok 4.20 Reasoning", {
    billing: "pay_per_use",
    cost: { input: 2, output: 6 },
    servingRefusal: {
      code: "only_when_picked",
      placedLabel: "xAI (sign-in)",
      keptOutLabel: "xAI (API key)",
      message: "xAI (sign-in) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
    },
    verdict: makeVerdict({
      automatic: false,
      pickable: false,
      enabled: true,
      canBill: true,
      billingPhrase: "pay_per_use",
      reason: "only_when_picked_model",
      explanation: "xAI (sign-in) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
    }),
  });

  const XAI_SWITCHED_OFF = makeModel("xai", "grok-4.20-0309-non-reasoning", "Grok 4.20 Non-Reasoning", {
    off: true,
    billing: "pay_per_use",
    cost: { input: 2, output: 6 },
    grades: {
      provider: {
        power: 6,
        cost: 3,
        speed: 8,
      },
    },
    verdict: makeVerdict({
      automatic: false,
      pickable: false,
      enabled: false,
      canBill: true,
      billingPhrase: "pay_per_use",
      reason: "disabled_model_for_kind",
      explanation: "Grok 4.20 Non-Reasoning is switched off for chat.",
    }),
  });

  const XAI_SERVED_BY_KEY = makeModel("xai", "grok-4.7", "Grok 4.7", {
    billing: "pay_per_use",
    cost: { input: 2, output: 6 },
    servedBy: {
      profileId: "xai:api-key",
      label: "xAI (API key)",
      billing: "pay_per_use",
    },
    verdict: makeVerdict({
      automatic: true,
      pickable: true,
      enabled: true,
      canBill: true,
      billingPhrase: "pay_per_use",
      reason: "ready",
      explanation: "Ready",
    }),
  });

  const XAI_SERVED_BY_PLAN = makeModel("xai", "grok-4.7", "Grok 4.7", {
    billing: "in_your_plan",
    servedBy: {
      profileId: "xai:default",
      label: "xAI (sign-in)",
      billing: "in_your_plan",
    },
    verdict: makeVerdict({
      automatic: true,
      pickable: true,
      enabled: true,
      canBill: false,
      billingPhrase: "in_your_plan",
      reason: "ready",
      explanation: "Ready",
    }),
  });

  const XAI_PROVIDER_OFF_REFUSED = makeModel("xai", "grok-4.7", "Grok 4.7", {
    billing: "pay_per_use",
    cost: { input: 2, output: 6 },
    servingRefusal: {
      code: "only_when_picked",
      placedLabel: "xAI (sign-in)",
      keptOutLabel: "xAI (API key)",
      message: "xAI (sign-in) can't serve this right now. xAI (API key) is used for chat only when you pick it.",
    },
    verdict: makeVerdict({
      automatic: false,
      pickable: false,
      enabled: true,
      canBill: true,
      billingPhrase: "pay_per_use",
      reason: "only_when_picked_account",
      explanation: "xAI (sign-in) can't serve this right now. xAI (API key) is used for chat only when you pick it.",
    }),
  });

  function renderPanel(
    stateOverrides: Partial<ModelEffortState> = {},
    panelExtra: Partial<Parameters<typeof ModelPickerPanel>[0]> = {},
    extraStateFields?: Record<string, unknown>,
  ) {
    const baseState = makePanelState(stateOverrides);
    const panelState = extraStateFields ? Object.assign(baseState, extraStateFields) : baseState;
    return render(
      <MemoryRouter>
        <Dialog open>
          <DialogContent>
            <ModelPickerPanel
              layout="columns"
              state={panelState}
              onClose={() => {}}
              onMoreDetails={() => {}}
              searchRef={{ current: null }}
              providersRef={{ current: null }}
              modelsRef={{ current: null }}
              {...panelExtra}
            />
          </DialogContent>
        </Dialog>
      </MemoryRouter>,
    );
  }

  function PanelWithRealInfoModal({
    stateOverrides = {},
  }: {
    stateOverrides?: Partial<ModelEffortState>;
  }) {
    const [info, setInfo] = useState<{
      model: ModelChoice;
      accountKind: AccountKind | undefined;
      offInArc?: boolean;
    } | null>(null);
    return (
      <MemoryRouter>
        <Dialog open>
          <DialogContent>
            <ModelPickerPanel
              layout="columns"
              state={makePanelState(stateOverrides)}
              onClose={() => {}}
              onMoreDetails={(model, accountKind, options?: { offInArc?: boolean }) =>
                setInfo({ model, accountKind, offInArc: options?.offInArc })
              }
              searchRef={{ current: null }}
              providersRef={{ current: null }}
              modelsRef={{ current: null }}
            />
            {info && (
              <ModelInfoModal
                model={info.model}
                subscription={info.accountKind === "subscription"}
                accountKind={info.accountKind}
                offInArc={info.offInArc}
                onClose={() => setInfo(null)}
              />
            )}
          </DialogContent>
        </Dialog>
      </MemoryRouter>
    );
  }

  it("keeps Subscription + single Off in Arc chip on provider row, plain heading, no billing chip, Off in Arc line, and Only when picked on never-switched rows in ModelPickerPanel", () => {
    mocks.models = [PLAIN_SIGNIN, XAI_NEVER_REFUSED, XAI_SWITCHED_OFF];
    mocks.providers = XAI_PROVIDERS;

    renderPanel();

    const xaiProviderBtn = document.querySelector('[data-provider="xai"]') as HTMLElement;
    expect(xaiProviderBtn).toBeTruthy();
    expect(within(xaiProviderBtn).getByText("Sub")).toBeTruthy();
    expect(within(xaiProviderBtn).getByText("Off in Arc")).toBeTruthy();
    expect(within(xaiProviderBtn).queryByText("API")).toBeNull();

    fireEvent.click(xaiProviderBtn);

    const modelsList = screen.getByRole("group", { name: "xAI models" });
    // Only one "Off in Arc" badge — on the provider row, not repeated on the list heading.
    expect(modelsList.firstElementChild?.textContent?.trim()).toBe("xAI · Subscription");
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(1);

    const grokRow = modelsList.querySelector('[data-model-row="xai/grok-4.7"]') as HTMLElement;
    expect(grokRow).toBeTruthy();
    expect(within(grokRow).getByText("Won't fall back")).toBeTruthy();
    expect(within(grokRow).getByText("Only when picked")).toBeTruthy();
    expect(within(grokRow).queryByText("Pay per use")).toBeNull();
    expect(within(grokRow).queryByText("API")).toBeNull();
    expect(grokRow.querySelector("[data-serving-refusal]")?.textContent).toBe(
      "Off in Arc. Switch it on in Accounts to use it.",
    );
    expect(grokRow.textContent).not.toContain("API key");

    // Expanded details omit paid per-token API cost on refused rows.
    expect(modelCostLine(XAI_NEVER_REFUSED, "subscription")).toBeNull();

    // Switched-off rows inside an off-in-Arc group also omit Pay per use.
    fireEvent.click(within(modelsList).getByRole("button", { name: /Switched off \(1\)/i }));
    const offRow = modelsList.querySelector('[data-model-row="xai/grok-4.20-0309-non-reasoning"]') as HTMLElement;
    expect(offRow).toBeTruthy();
    expect(within(offRow).queryByText("Pay per use")).toBeNull();
  });

  it("pressing a refused Off in Arc card in the chat picker does nothing and switches no account on", () => {
    mocks.models = [PLAIN_SIGNIN, XAI_NEVER_REFUSED];
    mocks.providers = XAI_PROVIDERS;
    const pickModel = vi.fn(() => "unchanged" as const);
    const onClose = vi.fn();
    mocks.routing.setModelSwitch.mockClear();
    mocks.gateway.request.mockClear();

    renderPanel({ pickModel }, { onClose });

    const xaiProviderBtn = document.querySelector('[data-provider="xai"]') as HTMLElement;
    expect(within(xaiProviderBtn).getByText("Off in Arc")).toBeTruthy();
    fireEvent.click(xaiProviderBtn);

    const modelsList = screen.getByRole("group", { name: "xAI models" });
    const grokRow = modelsList.querySelector('[data-model-row="xai/grok-4.7"]') as HTMLElement;
    const grokBtn = grokRow.querySelector("[data-picker-item]") as HTMLButtonElement;
    expect(grokBtn.getAttribute("aria-disabled")).toBe("true");
    expect(grokRow.querySelector("[data-serving-refusal]")?.textContent).toBe(
      "Off in Arc. Switch it on in Accounts to use it.",
    );

    fireEvent.click(grokBtn);
    fireEvent.doubleClick(grokBtn);
    fireEvent.keyDown(grokBtn, { key: "Enter" });

    expect(grokRow.hasAttribute("data-highlighted")).toBe(false);
    expect(pickModel).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.routing.setModelSwitch).not.toHaveBeenCalled();
    expect(mocks.gateway.request).not.toHaveBeenCalled();
    const useBtn = document.querySelector("[data-model-use]") as HTMLButtonElement;
    expect(useBtn?.disabled).toBe(true);
  });

  it("treats a never-placed plan switched off in Arc the same as a placed off plan in the chat picker, while ModelPickerModal stays at base", () => {
    const neverPlacedProviders: ProviderMeta[] = [ANTHROPIC_ACTIVE, XAI_OFF_NEVER_PLACED_PLAN, XAI_KEPT_OUT_KEY];
    mocks.models = [PLAIN_SIGNIN, XAI_NEVER_REFUSED];
    mocks.providers = neverPlacedProviders;

    renderPanel();
    const xaiProviderBtn = document.querySelector('[data-provider="xai"]') as HTMLElement;
    expect(within(xaiProviderBtn).getByText("Sub")).toBeTruthy();
    expect(within(xaiProviderBtn).getByText("Off in Arc")).toBeTruthy();
    fireEvent.click(xaiProviderBtn);
    const modelsList = screen.getByRole("group", { name: "xAI models" });
    expect(modelsList.firstElementChild?.textContent?.trim()).toBe("xAI · Subscription");
    expect(modelsList.querySelector("[data-serving-refusal]")?.textContent).toBe(
      "Off in Arc. Switch it on in Accounts to use it.",
    );

    cleanup();
    render(
      <MemoryRouter>
        <ModelPickerModal
          models={[PLAIN_SIGNIN, XAI_NEVER_REFUSED]}
          connectedProviders={neverPlacedProviders}
          onSelect={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>,
    );
    const xaiGroup = document.querySelector('[data-model-group="xai"]') as HTMLElement;
    expect(xaiGroup.querySelector('[data-account-kind="api"]')?.textContent).toBe("API");
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
    expect(xaiGroup.querySelector("[data-serving-refusal]")?.textContent).toBe(
      "xAI (sign-in) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
    );
  });

  it("lets a placed active API key win with no Off in Arc chip in both pickers", () => {
    const placedKeyProviders: ProviderMeta[] = [ANTHROPIC_ACTIVE, XAI_OFF_PLACED_PLAN, XAI_PLACED_KEY];
    mocks.models = [PLAIN_SIGNIN, XAI_SERVED_BY_KEY];
    mocks.providers = placedKeyProviders;

    renderPanel();
    const xaiProviderBtn = document.querySelector('[data-provider="xai"]') as HTMLElement;
    expect(within(xaiProviderBtn).getByText("API")).toBeTruthy();
    expect(within(xaiProviderBtn).queryByText("Sub")).toBeNull();
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
    fireEvent.click(xaiProviderBtn);
    const modelsList = screen.getByRole("group", { name: "xAI models" });
    expect(modelsList.firstElementChild?.textContent?.trim()).toBe("xAI · API");
    expect(within(modelsList).getByText("Pay per use")).toBeTruthy();
    expect(modelsList.querySelector("[data-served-by-label]")?.textContent).toContain("xAI (API key)");

    cleanup();
    render(
      <MemoryRouter>
        <ModelPickerModal
          models={[PLAIN_SIGNIN, XAI_SERVED_BY_KEY]}
          connectedProviders={placedKeyProviders}
          onSelect={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>,
    );
    const xaiGroup = document.querySelector('[data-model-group="xai"]') as HTMLElement;
    expect(xaiGroup.querySelector('[data-account-kind="api"]')?.textContent).toBe("API");
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
    expect(within(xaiGroup).getByText("Pay per use")).toBeTruthy();
  });

  it("keeps Subscription with no Off in Arc when plan is on beside an only-when-picked key", () => {
    const planOnProviders: ProviderMeta[] = [ANTHROPIC_ACTIVE, XAI_ON_PLAN, XAI_KEPT_OUT_KEY];
    mocks.models = [PLAIN_SIGNIN, XAI_SERVED_BY_PLAN];
    mocks.providers = planOnProviders;

    renderPanel();
    const xaiProviderBtn = document.querySelector('[data-provider="xai"]') as HTMLElement;
    expect(within(xaiProviderBtn).getByText("Sub")).toBeTruthy();
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
    fireEvent.click(xaiProviderBtn);
    const modelsList = screen.getByRole("group", { name: "xAI models" });
    expect(modelsList.firstElementChild?.textContent?.trim()).toBe("xAI · Subscription");
    expect(within(modelsList).getByText("In your plan")).toBeTruthy();

    cleanup();
    render(
      <MemoryRouter>
        <ModelPickerModal
          models={[PLAIN_SIGNIN, XAI_SERVED_BY_PLAN]}
          connectedProviders={planOnProviders}
          onSelect={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>,
    );
    const xaiGroup = document.querySelector('[data-model-group="xai"]') as HTMLElement;
    expect(xaiGroup.querySelector('[data-account-kind="subscription"]')?.textContent).toBe("Subscription");
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
  });

  it("hides the xAI group in both pickers when both plan and key are off in Arc", () => {
    const bothOffProviders: ProviderMeta[] = [ANTHROPIC_ACTIVE, XAI_OFF_PLACED_PLAN, XAI_OFF_KEY];
    mocks.models = [PLAIN_SIGNIN, ...ALL_OFF_IN_ARC];
    mocks.providers = bothOffProviders;

    renderPanel();
    expect(document.querySelector('[data-provider="xai"]')).toBeNull();
    expect(document.querySelector('[data-provider="anthropic"]')).toBeTruthy();

    cleanup();
    render(
      <MemoryRouter>
        <ModelPickerModal
          models={[PLAIN_SIGNIN, ...ALL_OFF_IN_ARC]}
          connectedProviders={bothOffProviders}
          onSelect={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>,
    );
    expect(document.querySelector('[data-model-group="xai"]')).toBeNull();
    expect(document.querySelector('[data-model-group="anthropic"]')).toBeTruthy();
  });

  it("keeps Subscription and one Off in Arc chip in a fresh chat with no model selected", () => {
    mocks.models = [PLAIN_SIGNIN, XAI_NEVER_REFUSED];
    mocks.providers = XAI_PROVIDERS;

    renderPanel({
      isNewChat: true,
      effectiveModel: null,
      activeModel: null,
      routingModel: null,
      needsSelection: true,
      label: "Model",
    });

    const xaiProviderBtn = document.querySelector('[data-provider="xai"]') as HTMLElement;
    expect(xaiProviderBtn).toBeTruthy();
    expect(within(xaiProviderBtn).getByText("Sub")).toBeTruthy();
    expect(within(xaiProviderBtn).getByText("Off in Arc")).toBeTruthy();
    expect(within(xaiProviderBtn).queryByText("API")).toBeNull();
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(1);

    fireEvent.click(xaiProviderBtn);
    const modelsList = screen.getByRole("group", { name: "xAI models" });
    expect(modelsList.firstElementChild?.textContent?.trim()).toBe("xAI · Subscription");
    expect(modelsList.querySelector("[data-serving-refusal]")?.textContent).toBe(
      "Off in Arc. Switch it on in Accounts to use it.",
    );
  });

  it("stays as at base (API, no Off in Arc) in a coding-harness chat and when Run on stages a coding harness", () => {
    mocks.models = [PLAIN_SIGNIN, XAI_NEVER_REFUSED];
    mocks.providers = XAI_PROVIDERS;

    // 1. Coding-harness chat running through Arc's endpoint (no own-sign-in billing).
    renderPanel(
      {
        effectiveModel: "xai/grok-4.7",
        activeModel: null,
        routingModel: "xai/grok-4.7",
        label: "Grok 4.7",
      },
      {
        harness: {
          agentId: "coder",
          harness: "claude",
          models: ["anthropic/claude-opus-5-5", "xai/grok-4.7"],
          source: "arc",
          running: "xai/grok-4.7",
        },
      },
    );

    const xaiProviderBtn = document.querySelector('[data-provider="xai"]') as HTMLElement;
    expect(xaiProviderBtn).toBeTruthy();
    expect(within(xaiProviderBtn).getByText("API")).toBeTruthy();
    expect(within(xaiProviderBtn).queryByText("Sub")).toBeNull();
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
    fireEvent.click(xaiProviderBtn);
    const modelsList = screen.getByRole("group", { name: "xAI models" });
    expect(modelsList.firstElementChild?.textContent?.trim()).toBe("xAI · API");

    // 2. Ordinary agent's new chat staged on a coding harness under Run on.
    cleanup();
    renderPanel(
      {
        isNewChat: true,
        runOn: "claude",
        effectiveModel: "anthropic/claude-opus-5-5",
        activeModel: null,
        routingModel: "anthropic/claude-opus-5-5",
      },
      { disableRunOn: true },
    );
    const runOnBtn = document.querySelector('[data-provider="xai"]') as HTMLElement;
    expect(runOnBtn).toBeTruthy();
    expect(within(runOnBtn).getByText("API")).toBeTruthy();
    expect(within(runOnBtn).queryByText("Sub")).toBeNull();
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
  });

  it("stays as at base (API, no Off in Arc) on a harness agent's Model page (both Default model and Add model pickers)", async () => {
    mocks.models = [PLAIN_SIGNIN, XAI_NEVER_REFUSED, XAI_SECOND_REFUSED];
    mocks.providers = XAI_PROVIDERS;

    const harness: AgentHarness = {
      id: "claude",
      displayName: "Claude Code",
      seeded: false,
      machine: null,
      mayChange: "folder",
      reach: "folder",
      readOnly: false,
      model: null,
      models: [],
      mcpServers: [],
      routingProfile: null,
      builtInRoutingProfile: "claude-code",
    };
    const request = vi.fn(async (method: string) =>
      method === "agent.harness.get"
        ? {
            ok: true,
            payload: {
              choices: {
                harnesses: ["claude"],
                readOnly: { claude: true },
                mcpServers: [],
                machines: [],
                models: {
                  models: ["anthropic/claude-opus-5-5", "xai/grok-4.7", "xai/grok-4.20-reasoning"],
                  automatic: "anthropic/claude-opus-5-5",
                },
                routingProfiles: [
                  {
                    id: "claude-code",
                    label: "Claude Code",
                    harness: "claude",
                    models: ["anthropic/claude-opus-5-5"],
                  },
                ],
              },
            },
          }
        : { ok: true, payload: {} },
    );

    const gwValue = {
      request,
      status: "disconnected",
      error: null,
      on: () => () => {},
      onStatus: () => () => {},
    };

    render(
      <MemoryRouter>
        <GatewayContext.Provider value={gwValue as never}>
          <HarnessModelSection agentId="coder" harness={harness} />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /^Default model:/ })).not.toBeDisabled());

    // Default model picker (`HarnessModelSection.tsx:303`)
    fireEvent.click(screen.getByRole("button", { name: /^Default model:/ }));
    const defaultGroup = document.querySelector('[data-model-group="xai"]') as HTMLElement;
    expect(defaultGroup).toBeTruthy();
    expect(defaultGroup.querySelector('[data-account-kind="api"]')?.textContent).toBe("API");
    expect(defaultGroup.querySelector('[data-account-kind="subscription"]')).toBeNull();
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
    expect(defaultGroup.querySelector("[data-serving-refusal]")?.textContent).toBe(
      "xAI (sign-in) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Close model picker" }));

    // Add model picker (`HarnessModelSection.tsx:319`)
    fireEvent.click(screen.getByRole("button", { name: "Add model" }));
    const addGroup = document.querySelector('[data-model-group="xai"]') as HTMLElement;
    expect(addGroup).toBeTruthy();
    expect(addGroup.querySelector('[data-account-kind="api"]')?.textContent).toBe("API");
    expect(addGroup.querySelector('[data-account-kind="subscription"]')).toBeNull();
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
    expect(addGroup.querySelector("[data-serving-refusal]")?.textContent).toBe(
      "xAI (sign-in) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
    );
  });

  it("stays as at base (API, no Off in Arc) in both pickers when the chat's pool holds no placed plan (servingRefusal.placedLabel absent)", () => {
    // `onboard.status` is install-wide and still lists the off-in-Arc plan from another pool,
    // while pool-scoped `models.list` omits `placedLabel` because the plan is not in this pool.
    const XAI_REFUSED_NO_PLACED_IN_POOL = makeModel("xai", "grok-4.7", "Grok 4.7", {
      billing: "pay_per_use",
      cost: { input: 2, output: 6 },
      servingRefusal: {
        code: "only_when_picked",
        keptOutLabel: "xAI (API key)",
        message: "xAI (API key) is used for chat only when you pick it.",
      },
      verdict: makeVerdict({
        automatic: false,
        pickable: false,
        enabled: true,
        canBill: true,
        billingPhrase: "pay_per_use",
        reason: "only_when_picked_account",
        explanation: "xAI (API key) is used for chat only when you pick it.",
      }),
    });
    mocks.models = [PLAIN_SIGNIN, XAI_REFUSED_NO_PLACED_IN_POOL];
    mocks.providers = XAI_PROVIDERS;

    renderPanel();
    const xaiProviderBtn = document.querySelector('[data-provider="xai"]') as HTMLElement;
    expect(within(xaiProviderBtn).getByText("API")).toBeTruthy();
    expect(within(xaiProviderBtn).queryByText("Sub")).toBeNull();
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
    fireEvent.click(xaiProviderBtn);
    const modelsList = screen.getByRole("group", { name: "xAI models" });
    expect(modelsList.firstElementChild?.textContent?.trim()).toBe("xAI · API");
    expect(modelsList.querySelector("[data-serving-refusal]")?.textContent).toBe(
      "xAI (API key) is used for chat only when you pick it.",
    );

    cleanup();
    render(
      <MemoryRouter>
        <ModelPickerModal
          models={[PLAIN_SIGNIN, XAI_REFUSED_NO_PLACED_IN_POOL]}
          connectedProviders={XAI_PROVIDERS}
          onSelect={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>,
    );
    const xaiGroup = document.querySelector('[data-model-group="xai"]') as HTMLElement;
    expect(xaiGroup.querySelector('[data-account-kind="api"]')?.textContent).toBe("API");
    expect(xaiGroup.querySelector('[data-account-kind="subscription"]')).toBeNull();
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
    expect(xaiGroup.querySelector("[data-serving-refusal]")?.textContent).toBe(
      "xAI (API key) is used for chat only when you pick it.",
    );
  });

  it("keeps the group as collapseProviderRows renders it (no Off in Arc) and lifts nothing when the chat is pinned to or running on xAI, including empty billing, in_your_plan billing, and fallbacks", () => {
    mocks.models = [PLAIN_SIGNIN, XAI_NEVER_REFUSED, XAI_SECOND_REFUSED];
    mocks.providers = XAI_PROVIDERS;

    // 1. Chat with the picked API key (`accountBilling: pay_per_use`).
    renderPanel(
      {
        effectiveModel: "xai/grok-4.7",
        activeModel: "xai/grok-4.7",
        label: "Grok 4.7",
      },
      {},
      { accountBilling: [{ provider: "xai", billing: "pay_per_use" }] },
    );

    const assertPanelBase = () => {
      const xaiProviderBtn = document.querySelector('[data-provider="xai"]') as HTMLElement;
      expect(xaiProviderBtn).toBeTruthy();
      expect(within(xaiProviderBtn).getByText("API")).toBeTruthy();
      expect(within(xaiProviderBtn).queryByText("Sub")).toBeNull();
      expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
      fireEvent.click(xaiProviderBtn);
      const modelsList = screen.getByRole("group", { name: "xAI models" });
      expect(modelsList.firstElementChild?.textContent?.trim()).toBe("xAI · API");
      const activeRow = modelsList.querySelector('[data-model-row="xai/grok-4.7"]') as HTMLElement;
      expect(within(activeRow).getByText("Won't fall back")).toBeTruthy();
      expect(within(activeRow).queryByText("Pay per use")).toBeNull();
      expect(activeRow.querySelector("[data-picker-item]")?.getAttribute("aria-disabled")).toBe("true");
      expect(activeRow.querySelector("[data-serving-refusal]")?.textContent).toBe(
        "xAI (sign-in) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
      );
    };

    assertPanelBase();

    // 2. Chat pinned to xAI with empty `accountBilling`: cannot prove it is on the plan -> base.
    cleanup();
    renderPanel({
      effectiveModel: "xai/grok-4.7",
      activeModel: "xai/grok-4.7",
      label: "Grok 4.7",
    });
    assertPanelBase();

    // 3. Chat pinned to xAI with `accountBilling: in_your_plan`: `chatAccountBilling` can emit
    //    `in_your_plan` while a picked key cools (`chat-served-billing.ts:33-38, 102-106`) -> base.
    cleanup();
    renderPanel(
      {
        effectiveModel: "xai/grok-4.7",
        activeModel: "xai/grok-4.7",
        label: "Grok 4.7",
      },
      {},
      { accountBilling: [{ provider: "xai", billing: "in_your_plan" }] },
    );
    assertPanelBase();

    // 4. Chat pinned to Anthropic, running on a fallback on xAI -> base.
    cleanup();
    renderPanel({
      effectiveModel: "anthropic/claude-opus-5-5",
      activeModel: "anthropic/claude-opus-5-5",
      routingModel: "anthropic/claude-opus-5-5",
      fallback: {
        selected: "anthropic/claude-opus-5-5",
        active: "xai/grok-4.7",
        selectedLabel: "Claude Opus 5.5",
        activeLabel: "Grok 4.7",
        reason: "rate limited",
      },
    });
    assertPanelBase();

    // 5. Chat pinned to Anthropic, running on a per-turn temporaryFallback on xAI -> base.
    cleanup();
    renderPanel({
      effectiveModel: "anthropic/claude-opus-5-5",
      activeModel: "anthropic/claude-opus-5-5",
      routingModel: "anthropic/claude-opus-5-5",
      temporaryFallback: {
        active: true,
        pinnedModel: "anthropic/claude-opus-5-5",
        fallbackModel: "xai/grok-4.7",
        pinnedLabel: "Claude Opus 5.5",
        fallbackLabel: "Grok 4.7",
        reason: "cooling",
      },
    });
    assertPanelBase();

    // 6. Queued model switch waiting for the current turn on xAI to finish (`confirmedModel` still on xAI) -> base.
    cleanup();
    renderPanel({
      effectiveModel: "anthropic/claude-opus-5-5",
      activeModel: "anthropic/claude-opus-5-5",
      confirmedModel: "xai/grok-4.7",
      routingModel: "anthropic/claude-opus-5-5",
      pendingApply: true,
    });
    assertPanelBase();

    // 7. Full picker (`ModelPickerModal`) with a bare pin on xAI -> base.
    cleanup();
    render(
      <MemoryRouter>
        <ModelPickerModal
          models={[PLAIN_SIGNIN, XAI_NEVER_REFUSED]}
          connectedProviders={XAI_PROVIDERS}
          currentModel="xai/grok-4.7"
          onSelect={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>,
    );
    const xaiGroup = document.querySelector('[data-model-group="xai"]') as HTMLElement;
    expect(xaiGroup.querySelector('[data-account-kind="api"]')?.textContent).toBe("API");
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
    expect(xaiGroup.querySelector("[data-serving-refusal]")?.textContent).toBe(
      "xAI (sign-in) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
    );
  });

  it("renders real All details (ModelInfoModal) with Off in Arc, row wording, and no cost line in the chat picker, while full picker All details stays at base", async () => {
    mocks.models = [PLAIN_SIGNIN, XAI_NEVER_REFUSED, XAI_SWITCHED_OFF];
    mocks.providers = XAI_PROVIDERS;

    // 1. Composer picker (`ModelPickerPanel` -> inline details + real `ModelInfoModal`).
    render(<PanelWithRealInfoModal />);
    fireEvent.click(document.querySelector('[data-provider="xai"]') as HTMLElement);
    const modelsList = screen.getByRole("group", { name: "xAI models" });

    // Refused row: expand inline details (no Cost line), then open All details.
    const grokRow = modelsList.querySelector('[data-model-row="xai/grok-4.7"]') as HTMLElement;
    fireEvent.click(within(grokRow).getByRole("button", { name: /Show details for Grok 4\.7/i }));
    expect(grokRow.textContent).not.toContain("In your plan");
    expect(grokRow.textContent).not.toContain("$2.00");
    fireEvent.click(within(grokRow).getByRole("button", { name: "All details" }));

    const refusedDialog = await screen.findByRole("dialog", { name: "Grok 4.7" });
    expect(refusedDialog.textContent).not.toContain("In your plan");
    expect(refusedDialog.textContent).not.toContain("drawn from your plan");
    expect(refusedDialog.querySelector('[data-model-grade="cost"]')).toBeNull();
    expect(refusedDialog.querySelector('[data-model-grade="relative-cost"]')).toBeNull();
    expect(refusedDialog.querySelector('[data-model-grade="power"]')).toBeTruthy();
    expect(refusedDialog.querySelector('[data-model-grade="speed"]')).toBeTruthy();
    expect(refusedDialog.querySelector("[data-model-info-off-in-arc]")?.textContent).toBe("Off in Arc");
    expect(refusedDialog.querySelector("[data-model-info-status]")?.textContent).toContain(
      "Off in Arc. Switch it on in Accounts to use it.",
    );
    fireEvent.click(within(refusedDialog).getByRole("button", { name: "Close model information" }));

    // Switched-off row: open Switched off fold, expand inline details (no Cost line), then open All details.
    fireEvent.click(within(modelsList).getByRole("button", { name: /Switched off \(1\)/i }));
    const offRow = modelsList.querySelector('[data-model-row="xai/grok-4.20-0309-non-reasoning"]') as HTMLElement;
    fireEvent.click(within(offRow).getByRole("button", { name: /Show details for Grok 4\.20 Non-Reasoning/i }));
    expect(offRow.textContent).not.toContain("In your plan");
    expect(offRow.textContent).not.toContain("$2.00");
    expect(modelCostLine(XAI_SWITCHED_OFF, "subscription", { groupOffInArc: true })).toBeNull();
    fireEvent.click(within(offRow).getByRole("button", { name: "All details" }));

    const offDialog = await screen.findByRole("dialog", { name: "Grok 4.20 Non-Reasoning" });
    expect(offDialog.textContent).not.toContain("In your plan");
    expect(offDialog.textContent).not.toContain("drawn from your plan");
    expect(offDialog.querySelector('[data-model-grade="cost"]')).toBeNull();
    expect(offDialog.querySelector("[data-model-info-off-in-arc]")?.textContent).toBe("Off in Arc");
    expect(offDialog.querySelector("[data-model-info-status]")?.textContent).toContain(
      "Grok 4.20 Non-Reasoning is switched off for chat.",
    );
    expect(offDialog.querySelector("[data-model-info-status]")?.textContent).toContain(
      "Off in Arc. Switch it on in Accounts to use it.",
    );

    // 2. Full picker (`ModelPickerModal` -> real `ModelInfoModal` via info button) stays as at base.
    cleanup();
    render(
      <MemoryRouter>
        <ModelPickerModal
          models={[PLAIN_SIGNIN, XAI_NEVER_REFUSED, XAI_SWITCHED_OFF]}
          connectedProviders={XAI_PROVIDERS}
          onSelect={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Grok 4.7 details" }));
    const modalRefusedInfo = await screen.findByRole("dialog", { name: "Grok 4.7" });
    expect(modalRefusedInfo.querySelector('[data-account-kind="api"]')?.textContent).toBe("API");
    expect(modalRefusedInfo.querySelector("[data-model-info-off-in-arc]")).toBeNull();
    expect(modalRefusedInfo.querySelector("[data-model-info-status]")).toBeNull();
    expect(modalRefusedInfo.textContent).not.toContain("In your plan");
  });

  it("keeps a job pinned @key1 unpickable (as at base) while key1 cools and a second only-when-picked key is free", () => {
    const XAI_KEPT_OUT_KEY1: ProviderMeta = {
      ...XAI_KEPT_OUT_KEY,
      id: "xai:key1",
    };
    const XAI_KEPT_OUT_KEY2: ProviderMeta = {
      ...XAI_KEPT_OUT_KEY,
      id: "xai:key2",
    };
    // Because key2 is free, pool-scoped `models.list` emits `reason: "only_when_picked_account"`
    // (not `cooldown_account`) with `pickable: false` and `servingRefusal`. The picker has no
    // per-account cooldown for key1 and must NOT lift `servingRefusal` or flip `pickable` to true.
    const refusalMessage =
      "xAI (sign-in) is switched off in Arc. xAI (key2) is used for chat only when you pick it.";
    const XAI_KEY1_COOLING_KEY2_FREE = makeModel("xai", "grok-4.7", "Grok 4.7", {
      billing: "pay_per_use",
      cost: { input: 2, output: 6 },
      servingRefusal: {
        code: "only_when_picked",
        placedLabel: "xAI (sign-in)",
        keptOutLabel: "xAI (key2)",
        message: refusalMessage,
      },
      verdict: makeVerdict({
        automatic: false,
        pickable: false,
        enabled: true,
        canBill: true,
        billingPhrase: "pay_per_use",
        reason: "only_when_picked_account",
        explanation: refusalMessage,
      }),
    });

    const onSelect = vi.fn();
    const onClear = vi.fn();
    render(
      <MemoryRouter>
        <ModelPickerModal
          models={[PLAIN_SIGNIN, XAI_KEY1_COOLING_KEY2_FREE, XAI_SECOND_REFUSED]}
          connectedProviders={[ANTHROPIC_ACTIVE, XAI_OFF_PLACED_PLAN, XAI_KEPT_OUT_KEY1, XAI_KEPT_OUT_KEY2]}
          currentModel="xai/grok-4.7@xai:key1"
          onSelect={onSelect}
          onClear={onClear}
          onClose={() => {}}
        />
      </MemoryRouter>,
    );

    const xaiGroup = document.querySelector('[data-model-group="xai"]') as HTMLElement;
    expect(xaiGroup.querySelector('[data-account-kind="api"]')?.textContent).toBe("API");
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);

    // Pinned model@account does not mark the bare card as selected (as at base), so clicking it selects rather than clearing.
    const pinnedBtn = within(xaiGroup).getByRole("button", { name: /^Use Grok 4\.7/i });
    expect(pinnedBtn.getAttribute("aria-pressed")).toBe("false");
    expect(within(pinnedBtn).getByText("Won't fall back")).toBeTruthy();
    expect(pinnedBtn.querySelector("[data-serving-refusal]")?.textContent).toBe(refusalMessage);
    expect(within(pinnedBtn).queryByText("API")).toBeNull();
    expect(modelAvailabilityPresentation(XAI_KEY1_COOLING_KEY2_FREE, NOW)?.unusable).toBe(true);
    fireEvent.click(pinnedBtn);
    expect(onSelect).toHaveBeenCalledWith("xai/grok-4.7");
    expect(onClear).not.toHaveBeenCalled();

    // A live `servedBy` key still wins with API and no Off in Arc.
    cleanup();
    render(
      <MemoryRouter>
        <ModelPickerModal
          models={[PLAIN_SIGNIN, XAI_SERVED_BY_KEY]}
          connectedProviders={XAI_PROVIDERS}
          onSelect={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>,
    );
    const servedGroup = document.querySelector('[data-model-group="xai"]') as HTMLElement;
    expect(servedGroup.querySelector('[data-account-kind="api"]')?.textContent).toBe("API");
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
  });

  it("does not show Off in Arc when a plan is switched off by its provider (routable: false, not off in Arc)", () => {
    const providerOffProviders: ProviderMeta[] = [ANTHROPIC_ACTIVE, XAI_PROVIDER_OFF_PLAN, XAI_KEPT_OUT_KEY];
    mocks.models = [PLAIN_SIGNIN, XAI_PROVIDER_OFF_REFUSED];
    mocks.providers = providerOffProviders;

    renderPanel();
    const xaiProviderBtn = document.querySelector('[data-provider="xai"]') as HTMLElement;
    expect(within(xaiProviderBtn).getByText("Sub")).toBeTruthy();
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
    fireEvent.click(xaiProviderBtn);
    const modelsList = screen.getByRole("group", { name: "xAI models" });
    expect(modelsList.firstElementChild?.textContent?.trim()).toBe("xAI · Subscription");
    expect(modelsList.querySelector("[data-serving-refusal]")?.textContent).toBe(
      "xAI (sign-in) can't serve this right now. xAI (API key) is used for chat only when you pick it.",
    );

    cleanup();
    render(
      <MemoryRouter>
        <ModelPickerModal
          models={[PLAIN_SIGNIN, XAI_PROVIDER_OFF_REFUSED]}
          connectedProviders={providerOffProviders}
          onSelect={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>,
    );
    const xaiGroup = document.querySelector('[data-model-group="xai"]') as HTMLElement;
    expect(xaiGroup.querySelector('[data-account-kind="subscription"]')?.textContent).toBe("Subscription");
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
    expect(xaiGroup.querySelector("[data-serving-refusal]")?.textContent).toBe(
      "xAI (sign-in) can't serve this right now. xAI (API key) is used for chat only when you pick it.",
    );

    // When a placed active key stands beside the provider-switched-off plan, the active key wins.
    cleanup();
    const providerOffWithActiveKey: ProviderMeta[] = [ANTHROPIC_ACTIVE, XAI_PROVIDER_OFF_PLAN, XAI_PLACED_KEY];
    mocks.models = [PLAIN_SIGNIN, XAI_SERVED_BY_KEY];
    mocks.providers = providerOffWithActiveKey;
    renderPanel();
    const activeKeyBtn = document.querySelector('[data-provider="xai"]') as HTMLElement;
    expect(within(activeKeyBtn).getByText("API")).toBeTruthy();
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
  });

  it("keeps ModelPickerModal at base across every caller including Default order, Admin Harnesses Model, Harnesses Profiles, CronJobForm, and ModelRoutingEditor", async () => {
    mocks.models = [PLAIN_SIGNIN, XAI_NEVER_REFUSED, XAI_SWITCHED_OFF];
    mocks.providers = XAI_PROVIDERS;
    const baseRefusal =
      "xAI (sign-in) is switched off in Arc. xAI (API key) is used for chat only when you pick it.";

    const assertModalBase = () => {
      const xaiGroup = document.querySelector('[data-model-group="xai"]') as HTMLElement;
      expect(xaiGroup).toBeTruthy();
      expect(xaiGroup.querySelector('[data-account-kind="api"]')?.textContent).toBe("API");
      expect(xaiGroup.querySelector('[data-account-kind="subscription"]')).toBeNull();
      expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
      expect(xaiGroup.querySelector("[data-serving-refusal]")?.textContent).toBe(baseRefusal);
    };

    // 1. Bare ModelPickerModal (no opt-in prop) stays at base.
    render(
      <MemoryRouter>
        <ModelPickerModal
          models={[PLAIN_SIGNIN, XAI_NEVER_REFUSED]}
          connectedProviders={XAI_PROVIDERS}
          onSelect={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>,
    );
    assertModalBase();

    // 2. Rendered Admin > Harnesses > Model (`pages/admin/harnesses/HarnessModelSection.tsx`).
    cleanup();
    const harnessView: HarnessPoolView = {
      harness: "claude",
      scope: "harness:claude",
      rule: null,
      onLimit: "fallover",
      list: [],
      pools: [],
      sessions: [],
      now: NOW,
    };
    render(
      <MemoryRouter>
        <AdminHarnessModelSection view={harnessView} onSave={async () => {}} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add a model" }));
    assertModalBase();

    // 3. Rendered Admin > Harnesses > Profiles (`pages/admin/harnesses/RoutingProfilesSection.tsx`).
    cleanup();
    mocks.gatewayStatus.status = "connected";
    mocks.gateway.request.mockImplementation(async (method?: string) =>
      method === "routing.profiles.list"
        ? {
            ok: true,
            payload: {
              profiles: [
                {
                  id: "team-coding",
                  label: "Team coding",
                  models: ["anthropic/claude-opus-5-5"],
                  onLimit: "fallover",
                  usedBy: { harnessAgents: [], agents: [], rules: [], default: false },
                },
              ],
            },
          }
        : { ok: true, payload: {} },
    );
    render(
      <MemoryRouter>
        <RoutingProfilesSection />
      </MemoryRouter>,
    );
    const editBtn = await screen.findByRole("button", { name: "Edit" });
    fireEvent.click(editBtn);
    fireEvent.click(screen.getByRole("button", { name: "Add a model" }));
    assertModalBase();

    // 4. Rendered job form (`components/cron/CronJobForm.tsx`).
    cleanup();
    const job: CronJob = {
      id: "job-1",
      name: "Daily report",
      enabled: true,
      createdAtMs: 1,
      updatedAtMs: 1,
      schedule: { kind: "cron", expr: "0 7 * * *" },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "Report" },
      state: {},
    };
    render(
      <MemoryRouter>
        <TooltipProvider>
          <CronJobForm open onClose={() => {}} onSubmit={vi.fn(async () => {})} editingJob={job} agents={[]} />
        </TooltipProvider>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Select model" }));
    assertModalBase();

    // 5. Default ModelRoutingEditor (Advanced Routing rules / named lists / AgentDetail Models) stays at base.
    cleanup();
    render(
      <MemoryRouter>
        <ModelRoutingEditor
          modelList={["anthropic/claude-opus-5-5"]}
          onChange={() => {}}
          connectedModels={mocks.models}
          connectedProviders={mocks.providers}
          chainKind="rule"
          addLabel="Add a model"
        />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add a model" }));
    assertModalBase();

    // 6. Rendered Default order (`components/settings/AgentModelsDefault.tsx`) also stays at base (its card can be pressed and switch the API key on).
    cleanup();
    render(
      <MemoryRouter>
        <AgentModelsDefault
          autoPick={false}
          onAutoPick={() => {}}
          autoNote=""
          onAutoNote={() => {}}
          chain={["anthropic/claude-opus-5-5"]}
          onChainChange={() => {}}
          connectedModels={mocks.models}
          connectedProviders={mocks.providers}
          switches={{ allowed: new Set(), blocked: new Set() }}
          onSetSwitch={async () => true}
        />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add a model" }));
    assertModalBase();
  });

  it("matches base legacyRow?.uses?.arc?.allowed === false in resolvePickerProviderState outside the narrowed case", () => {
    const onlyOffPlan: ProviderMeta[] = [XAI_OFF_PLACED_PLAN];
    const baseOnlyOff = resolvePickerProviderState({
      provider: "xai",
      legacyRows: collapseProviderRows(onlyOffPlan),
      pickerRows: collapsePickerProviderRows(onlyOffPlan),
      allProviders: onlyOffPlan,
      models: [XAI_NEVER_REFUSED],
      allowSwitchedOffPlan: false,
    });
    expect(baseOnlyOff.accountKind).toBe("subscription");
    expect(baseOnlyOff.offInArc).toBe(true);

    const baseWithKeptOutKey = resolvePickerProviderState({
      provider: "xai",
      legacyRows: collapseProviderRows(XAI_PROVIDERS),
      pickerRows: collapsePickerProviderRows(XAI_PROVIDERS),
      allProviders: XAI_PROVIDERS,
      models: [PLAIN_SIGNIN, XAI_NEVER_REFUSED],
      allowSwitchedOffPlan: false,
    });
    expect(baseWithKeptOutKey.accountKind).toBe("api");
    expect(baseWithKeptOutKey.offInArc).toBe(false);
  });

  it("keeps the composer picker at base until the chat's settings have been read", () => {
    mocks.models = [PLAIN_SIGNIN, XAI_NEVER_REFUSED];
    mocks.providers = XAI_PROVIDERS;
    const baseRefusal =
      "xAI (sign-in) is switched off in Arc. xAI (API key) is used for chat only when you pick it.";

    renderPanel({
      effectiveModel: "anthropic/claude-opus-5-5",
      activeModel: null,
      routingModel: "anthropic/claude-opus-5-5",
      ready: true,
      chatSettingsRead: false,
    });

    const xaiProviderBtn = document.querySelector('[data-provider="xai"]') as HTMLElement;
    expect(xaiProviderBtn).toBeTruthy();
    expect(within(xaiProviderBtn).getByText("API")).toBeTruthy();
    expect(within(xaiProviderBtn).queryByText("Sub")).toBeNull();
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
    fireEvent.click(xaiProviderBtn);
    const modelsList = screen.getByRole("group", { name: "xAI models" });
    expect(modelsList.firstElementChild?.textContent?.trim()).toBe("xAI · API");
    expect(modelsList.querySelector("[data-serving-refusal]")?.textContent).toBe(baseRefusal);
  });

  it("requires each refused row to carry its own servingRefusal.placedLabel before rewording it or marking All details Off in Arc", async () => {
    const rowWithoutPlacedMessage = "xAI (API key) is used for chat only when you pick it.";
    const XAI_REFUSED_NO_PLACED = makeModel("xai", "grok-4.20-reasoning", "Grok 4.20 Reasoning", {
      billing: "pay_per_use",
      cost: { input: 2, output: 6 },
      grades: {
        provider: {
          power: 8,
          cost: 4,
          speed: 7,
        },
      },
      servingRefusal: {
        code: "only_when_picked",
        keptOutLabel: "xAI (API key)",
        message: rowWithoutPlacedMessage,
      },
      verdict: makeVerdict({
        automatic: false,
        pickable: false,
        enabled: true,
        canBill: true,
        billingPhrase: "pay_per_use",
        reason: "only_when_picked_account",
        explanation: rowWithoutPlacedMessage,
      }),
    });
    mocks.models = [PLAIN_SIGNIN, XAI_NEVER_REFUSED, XAI_REFUSED_NO_PLACED];
    mocks.providers = XAI_PROVIDERS;

    // 1. Composer picker + real ModelInfoModal.
    render(<PanelWithRealInfoModal />);
    fireEvent.click(document.querySelector('[data-provider="xai"]') as HTMLElement);
    const modelsList = screen.getByRole("group", { name: "xAI models" });

    const withPlacedRow = modelsList.querySelector('[data-model-row="xai/grok-4.7"]') as HTMLElement;
    expect(withPlacedRow.querySelector("[data-serving-refusal]")?.textContent).toBe(
      "Off in Arc. Switch it on in Accounts to use it.",
    );

    const withoutPlacedRow = modelsList.querySelector('[data-model-row="xai/grok-4.20-reasoning"]') as HTMLElement;
    expect(withoutPlacedRow.querySelector("[data-serving-refusal]")?.textContent).toBe(rowWithoutPlacedMessage);

    fireEvent.click(within(withoutPlacedRow).getByRole("button", { name: /Show details for Grok 4\.20 Reasoning/i }));
    fireEvent.click(within(withoutPlacedRow).getByRole("button", { name: "All details" }));
    const infoDialog = await screen.findByRole("dialog", { name: "Grok 4.20 Reasoning" });
    expect(infoDialog.querySelector("[data-model-info-off-in-arc]")).toBeNull();
    expect(infoDialog.querySelector("[data-model-info-status]")?.textContent).toBe(rowWithoutPlacedMessage);
    expect(infoDialog.textContent).not.toContain("In your plan");
    expect(infoDialog.textContent).not.toContain("drawn from your plan");
    expect(infoDialog.querySelector('[data-model-grade="cost"]')).toBeNull();

    // 2. Full picker (`ModelPickerModal`) stays at base with each row's runtime refusal text.
    cleanup();
    render(
      <MemoryRouter>
        <ModelPickerModal
          models={[PLAIN_SIGNIN, XAI_NEVER_REFUSED, XAI_REFUSED_NO_PLACED]}
          connectedProviders={XAI_PROVIDERS}
          onSelect={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>,
    );
    const xaiGroup = document.querySelector('[data-model-group="xai"]') as HTMLElement;
    expect(xaiGroup.querySelector('[data-account-kind="api"]')?.textContent).toBe("API");
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
    const withPlacedBtn = within(xaiGroup).getByRole("button", { name: /Use Grok 4\.7/i });
    expect(withPlacedBtn.querySelector("[data-serving-refusal]")?.textContent).toBe(
      "xAI (sign-in) is switched off in Arc. xAI (API key) is used for chat only when you pick it.",
    );
    const withoutPlacedBtn = within(xaiGroup).getByRole("button", { name: /Use Grok 4\.20 Reasoning/i });
    expect(withoutPlacedBtn.querySelector("[data-serving-refusal]")?.textContent).toBe(rowWithoutPlacedMessage);
  });

  it("never shows Off in Arc beside API when a provider has two API keys with the placed one off in Arc", () => {
    const XAI_OFF_PLACED_KEY: ProviderMeta = {
      id: "xai:work-key",
      provider: "xai",
      source: "profile",
      type: "api_key",
      accountKind: "api",
      billing: "pay_per_use",
      place: "routable",
      routable: false,
      uses: { arc: { allowed: false, default: "on" } },
    };
    const twoKeysProviders: ProviderMeta[] = [ANTHROPIC_ACTIVE, XAI_OFF_PLACED_KEY, XAI_KEPT_OUT_KEY];
    const twoKeysRefusalMessage =
      "xAI (Work key) is switched off in Arc. xAI (API key) is used for chat only when you pick it.";
    const XAI_TWO_KEYS_REFUSED = makeModel("xai", "grok-4.7", "Grok 4.7", {
      billing: "pay_per_use",
      cost: { input: 2, output: 6 },
      servingRefusal: {
        code: "only_when_picked",
        placedLabel: "xAI (Work key)",
        keptOutLabel: "xAI (API key)",
        message: twoKeysRefusalMessage,
      },
      verdict: makeVerdict({
        automatic: false,
        pickable: false,
        enabled: true,
        canBill: true,
        billingPhrase: "pay_per_use",
        reason: "only_when_picked_account",
        explanation: twoKeysRefusalMessage,
      }),
    });

    mocks.models = [PLAIN_SIGNIN, XAI_TWO_KEYS_REFUSED];
    mocks.providers = twoKeysProviders;

    // 1. Composer picker.
    renderPanel();
    const xaiProviderBtn = document.querySelector('[data-provider="xai"]') as HTMLElement;
    expect(within(xaiProviderBtn).getByText("API")).toBeTruthy();
    expect(within(xaiProviderBtn).queryByText("Sub")).toBeNull();
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
    fireEvent.click(xaiProviderBtn);
    const modelsList = screen.getByRole("group", { name: "xAI models" });
    expect(modelsList.firstElementChild?.textContent?.trim()).toBe("xAI · API");
    expect(modelsList.querySelector("[data-serving-refusal]")?.textContent).toBe(twoKeysRefusalMessage);

    // 2. Full picker (`ModelPickerModal`).
    cleanup();
    render(
      <MemoryRouter>
        <ModelPickerModal
          models={[PLAIN_SIGNIN, XAI_TWO_KEYS_REFUSED]}
          connectedProviders={twoKeysProviders}
          onSelect={() => {}}
          onClose={() => {}}
        />
      </MemoryRouter>,
    );
    const xaiGroup = document.querySelector('[data-model-group="xai"]') as HTMLElement;
    expect(xaiGroup.querySelector('[data-account-kind="api"]')?.textContent).toBe("API");
    expect(document.querySelectorAll("[data-group-off-in-arc]")).toHaveLength(0);
    expect(xaiGroup.querySelector("[data-serving-refusal]")?.textContent).toBe(twoKeysRefusalMessage);
  });
});
