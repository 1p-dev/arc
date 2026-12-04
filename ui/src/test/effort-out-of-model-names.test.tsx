/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { displayModelName, stripEffortFromModelName } from "@/components/modelProviders";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { ModelEffortPicker } from "@/components/chat/model-picker/ModelEffortPicker";
import type { ModelChoice } from "@/monitors/hooks";

const FOLDED_NEON: ModelChoice = {
  id: "gemini-4-neon-xhigh",
  provider: "google-antigravity",
  name: "Gemini 4 Neon",
  canonicalRef: "google/gemini-4-neon",
  connected: true,
  contextWindow: 1_048_576,
  reasoning: true,
  billing: "in_your_plan",
  effort: {
    levels: ["low", "medium", "high", "xhigh"],
    native: "high",
    default: "high",
  },
  effortVariants: {
    low: "gemini-4-neon-low",
    medium: "gemini-4-neon-medium",
    high: "gemini-4-neon-high",
    xhigh: "gemini-4-neon-xhigh",
  },
  foldedIds: ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh"],
};

const FOLDED_OPUS_AGY: ModelChoice = {
  id: "claude-opus-5-5",
  provider: "google-antigravity",
  name: "Claude Opus 5.5",
  canonicalRef: "anthropic/claude-opus-5-5",
  connected: true,
  contextWindow: 200_000,
  reasoning: true,
  billing: "in_your_plan",
  effort: {
    levels: ["low", "medium", "high"],
    native: "high",
    default: "high",
  },
  effortVariants: {
    low: "claude-opus-5-5",
    medium: "claude-opus-5-5",
    high: "claude-opus-5-5",
  },
  foldedIds: ["claude-opus-5-5", "claude-opus-5-5-medium", "claude-opus-5-5-low"],
};

const state = vi.hoisted(() => ({
  activeModel: "google-antigravity/gemini-4-neon-high" as string | null,
  effectiveModel: "google-antigravity/gemini-4-neon-high" as string | null,
  confirmedModel: "google-antigravity/gemini-4-neon-high" as string | null,
  activeEffort: "high" as string | null,
  selectModel: vi.fn(),
  selectEffort: vi.fn(),
  selectFast: vi.fn(),
  models: [] as ModelChoice[],
  lookupModel: null as ModelChoice | null,
}));

vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModelOptional: () => ({
    effectiveModel: state.effectiveModel,
    activeModel: state.activeModel,
    confirmedModel: state.confirmedModel,
    routingModel: "google-antigravity/gemini-4-neon-xhigh",
    activeEffort: state.activeEffort,
    activeEffortIsOverride: true,
    activeFast: false,
    pendingApply: false,
    modelReady: true,
    autoModel: false,
    routeIsAutoPick: false,
    needsModelSelection: false,
    isChatStarted: () => true,
    selectModel: state.selectModel,
    selectEffort: state.selectEffort,
    selectFast: state.selectFast,
    selectAuto: vi.fn(),
    cancelQueuedModelChange: () => false,
    routeThinking: null,
    routedEntryEfforts: null,
    modelFallback: null,
    temporaryFallback: null,
    routeDecision: null,
    repinNotice: null,
    modelRefusal: null,
    accountBilling: null,
    sessionChosenBy: { by: "you" },
    routedChosenBy: null,
  }),
}));

vi.mock("@/monitors/hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/monitors/hooks")>();
  return {
    ...actual,
    useSingleModelLookup: () => ({ model: state.lookupModel, settled: true, loading: false, error: null }),
    useConnectedModels: () => ({
      models: state.models,
      allModels: state.models,
      routers: [],
      providers: [
        {
          provider: "google-antigravity",
          source: "profile",
          type: "oauth",
          catalogueAccount: { plan: "always" },
        },
      ],
      loading: false,
      error: null,
    }),
  };
});

vi.mock("@/hooks/useOperatorProviderOrder", () => ({
  useOperatorProviderOrder: () => ["google-antigravity"],
}));

vi.mock("@/gateway/modelPurposesApi", () => ({
  useModelPurposes: () => ({ purposes: null }),
}));

vi.mock("@/hooks/use-surface", () => ({
  useSurface: () => ({ mobile: false, sidekickPanel: false }),
}));

describe("effort-out-of-model-names UI contract", () => {
  beforeEach(() => {
    state.models = [FOLDED_NEON, FOLDED_OPUS_AGY];
    state.activeModel = "google-antigravity/gemini-4-neon-high";
    state.effectiveModel = "google-antigravity/gemini-4-neon-high";
    state.confirmedModel = "google-antigravity/gemini-4-neon-high";
    state.activeEffort = "high";
    state.lookupModel = { ...FOLDED_NEON, id: "gemini-4-neon-high" };
    state.selectModel.mockReset();
    state.selectEffort.mockReset();
    state.selectFast.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("strips bracketed effort words in displayModelName while keeping non-effort qualifiers", () => {
    expect(stripEffortFromModelName("Gemini 4 Neon (XHigh)")).toBe("Gemini 4 Neon");
    expect(stripEffortFromModelName("Gemini 4 Hydrogen (High)")).toBe("Gemini 4 Hydrogen");
    expect(stripEffortFromModelName("Claude Opus 5.5 (Medium)")).toBe("Claude Opus 5.5");
    expect(stripEffortFromModelName("Claude Opus 4.6 (Thinking)")).toBe("Claude Opus 4.6");
    expect(displayModelName({ id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" })).toBe("Gemini 4 Neon");
    expect(displayModelName({ id: "gemini-4-neon-xhigh" })).toBe("Gemini 4 Neon");
    expect(displayModelName({ id: "claude-opus-5-5(high)" })).toBe("Claude Opus 5.5");
    expect(displayModelName({ id: "gemini-3.8-flash-tiered", name: "Gemini 3.8 Flash (Tiered)" })).toBe(
      "Gemini 3.8 Flash (Tiered)",
    );
    expect(
      displayModelName({ id: "gemini-3.1-flash-image", name: "Gemini 3.1 Flash Image (Nano Banana 2)" }),
    ).toBe("Gemini 3.1 Flash Image (Nano Banana 2)");
  });

  it("shows clean trigger label without (XHigh)/(High), highlights folded row for saved sibling ref, and dispatches Option A id on effort switch", () => {
    render(
      <MemoryRouter>
        <ModelEffortPicker />
      </MemoryRouter>,
    );

    const trigger = document.querySelector("[data-composer-model-trigger]") as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(trigger.textContent).toContain("Gemini 4 Neon");
    expect(trigger.textContent).toContain("High");
    expect(trigger.textContent).not.toMatch(/\((?:Low|Medium|High|XHigh)\)/i);

    // Open picker modal: saved sibling ref (`gemini-4-neon-high`) highlights the one folded row `Gemini 4 Neon`.
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Choose a model" });
    const rows = within(dialog).getAllByText("Gemini 4 Neon");
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(dialog.textContent).not.toMatch(/\((?:Low|Medium|High|XHigh|Thinking)\)/i);

    const selectedRow = dialog.querySelector('[data-model-row][data-selected]') as HTMLElement;
    expect(selectedRow).not.toBeNull();
    expect(selectedRow.textContent).toContain("Gemini 4 Neon");

    // Switch effort from High to Extra (xhigh) on the folded row's full combined ladder -> dispatches Option A id `-xhigh`!
    const effortGroup = within(dialog).getByRole("radiogroup", { name: "Effort for Gemini 4 Neon" });
    const extraRadio = within(effortGroup).getByRole("radio", { name: /^Extra/ });
    fireEvent.click(extraRadio);
    fireEvent.click(within(dialog).getByRole("button", { name: "Use" }));

    expect(state.selectModel).toHaveBeenCalledWith("google-antigravity/gemini-4-neon-xhigh", "xhigh");
    expect(state.selectEffort).not.toHaveBeenCalled();
  });

  it("dispatches Option A sibling id when picking a folded row with a chosen effort (Low -> -low)", () => {
    state.activeModel = "google-antigravity/claude-opus-5-5";
    state.effectiveModel = "google-antigravity/claude-opus-5-5";
    state.confirmedModel = "google-antigravity/claude-opus-5-5";
    state.lookupModel = FOLDED_OPUS_AGY;

    render(
      <MemoryRouter>
        <ModelEffortPicker />
      </MemoryRouter>,
    );

    fireEvent.click(document.querySelector("[data-composer-model-trigger]") as HTMLButtonElement);
    const dialog = screen.getByRole("dialog", { name: "Choose a model" });
    const neonRow = [...dialog.querySelectorAll<HTMLElement>("[data-model-row]")].find((el) =>
      el.textContent?.includes("Gemini 4 Neon"),
    )!;
    fireEvent.click(neonRow.querySelector<HTMLElement>("[data-picker-item]")!);

    const effortGroup = within(dialog).getByRole("radiogroup", { name: "Effort for Gemini 4 Neon" });
    fireEvent.click(within(effortGroup).getByRole("radio", { name: /^Low/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Use" }));

    expect(state.selectModel).toHaveBeenCalledWith("google-antigravity/gemini-4-neon-low", "low");
  });

  it("resolves saved sibling refs cleanly in Admin ModelRoutingEditor without effort words", () => {
    const { container } = render(
      <ModelRoutingEditor
        modelList={["google-antigravity/gemini-4-neon-high", "google-antigravity/claude-opus-5-5-medium"]}
        onChange={vi.fn()}
        connectedModels={[FOLDED_NEON, FOLDED_OPUS_AGY]}
        connectedProviders={[
          {
            provider: "google-antigravity",
            source: "profile",
            type: "oauth",
            billing: "in_your_plan",
          },
        ]}
      />,
    );

    const neonRow = container.querySelector('[data-routing-row="google-antigravity/gemini-4-neon-high"]') as HTMLElement;
    const opusRow = container.querySelector(
      '[data-routing-row="google-antigravity/claude-opus-5-5-medium"]',
    ) as HTMLElement;
    expect(neonRow).toHaveTextContent("Gemini 4 Neon");
    expect(neonRow.textContent).not.toMatch(/\((?:High|XHigh|Medium|Low)\)/i);
    expect(opusRow).toHaveTextContent("Claude Opus 5.5");
    expect(opusRow.textContent).not.toMatch(/\((?:High|XHigh|Medium|Low)\)/i);
  });
});
