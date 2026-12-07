/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";
import type { ModelAvailabilityVerdict } from "@/lib/modelAvailability";
import { ModelPickerModal } from "@/components/ModelPickerModal";
import { ModelRow } from "@/components/chat/model-picker/ModelRow";
import { modelRowFacts } from "@/components/chat/model-picker/pickerRows";
import { ModelPickerPanel } from "@/components/chat/model-picker/ModelPickerPanel";
import type { ModelEffortState } from "@/hooks/useModelEffortState";
import { Dialog, DialogContent } from "@/components/ui/dialog";

const NOW = new Date("2026-12-07T14:00:00Z").getTime();

const mocks = vi.hoisted(() => ({
  models: [] as ModelChoice[],
  providers: [] as ProviderMeta[],
}));

vi.mock("@/gateway/jobsApi", () => ({
  useProviderAccounts: () => ({ data: null }),
}));

vi.mock("@/hooks/useOperatorProviderOrder", () => ({
  useOperatorProviderOrder: () => [],
}));

vi.mock("@/gateway/modelPurposesApi", () => ({
  useModelPurposes: () => ({ purposes: null }),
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

vi.mock("@/components/ModelInfoModal", () => ({
  ModelInfoModal: () => null,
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

function makePanelState(): ModelEffortState {
  return {
    effectiveModel: "anthropic/claude-opus-5-5",
    activeModel: null,
    routingModel: "anthropic/claude-opus-5-5",
    current: null,
    ready: true,
    label: "Claude Opus 5.5",
    spec: undefined,
    shape: "none",
    level: null,
    effortText: null,
    routeLevel: null,
    fast: false,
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
});

afterEach(() => {
  cleanup();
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
