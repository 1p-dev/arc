/** @vitest-environment jsdom */

/**
 * The model lists redraw once when the nearest account is back, and stay still until then, however far off that is.
 * A browser's timer holds about 24.8 days and fires at once when given more; the fake timers here do the same.
 */

import { Profiler, type ReactElement } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelChoice } from "@/monitors/hooks";
import type { ModelEffortState } from "@/hooks/useModelEffortState";

const NOW = new Date("2026-12-07T14:00:00Z").getTime();
const DAY_MS = 24 * 60 * 60 * 1000;

const mocks = vi.hoisted(() => ({ models: [] as unknown[] }));

vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useProviderAccounts: () => ({ data: null }),
}));
vi.mock("@/hooks/useOperatorProviderOrder", () => ({ useOperatorProviderOrder: () => [] }));
vi.mock("@/gateway/modelPurposesApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/modelPurposesApi")>()),
  useModelPurposes: () => ({ purposes: null }),
}));
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useConnectedModels: () => ({
    models: mocks.models,
    allModels: mocks.models,
    routers: [],
    providers: [],
    loading: false,
    error: null,
  }),
}));
vi.mock("@/hooks/useModelEffortState", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useModelEffortState")>()),
  useModelCatalogRevision: () => 1,
}));

import { ModelPickerModal } from "@/components/ModelPickerModal";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { ModelPickerPanel } from "@/components/chat/model-picker/ModelPickerPanel";
import { Dialog, DialogContent } from "@/components/ui/dialog";

function restingModel(until: number): ModelChoice {
  return {
    provider: "sample-provider",
    id: "sample-model",
    name: "Sample Model",
    connected: true,
    contextWindow: 200_000,
    reasoning: false,
    input: ["text"],
    capabilities: { agentic: "native" },
    availability: { state: "cooled", level: "account", reason: "cooled", source: "automatic", until },
  };
}

const PANEL_STATE: ModelEffortState = {
  effectiveModel: "sample-provider/sample-model",
  activeModel: null,
  routingModel: "sample-provider/sample-model",
  current: null,
  ready: true,
  label: "Sample Model",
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
  // Spread, so the object fits ModelEffortState both with these two fields and before it has them.
  ...{ chatFast: false, routeAsksAuto: false },
};

const LISTS: Array<[string, (models: ModelChoice[]) => ReactElement]> = [
  [
    "the routing list",
    (models) => (
      <ModelRoutingEditor modelList={["sample-provider/sample-model"]} onChange={() => {}} connectedModels={models} />
    ),
  ],
  ["the model pick window", (models) => <ModelPickerModal models={models} onSelect={() => {}} onClose={() => {}} />],
  [
    "the chat's model picker",
    () => (
      <Dialog open>
        <DialogContent>
          <ModelPickerPanel
            layout="columns"
            state={PANEL_STATE}
            onClose={() => {}}
            onMoreDetails={() => {}}
            searchRef={{ current: null }}
            providersRef={{ current: null }}
            modelsRef={{ current: null }}
          />
        </DialogContent>
      </Dialog>
    ),
  ],
];

/** Draws a list, lets its opening settle, and returns how often it has been drawn so far. */
function drawn(list: (models: ModelChoice[]) => ReactElement, until: number): () => number {
  const models = [restingModel(until)];
  mocks.models = models;
  const onRender = vi.fn();
  render(
    <MemoryRouter>
      <Profiler id="list" onRender={onRender}>
        {list(models)}
      </Profiler>
    </MemoryRouter>,
  );
  pass(1_000);
  return () => onRender.mock.calls.length;
}

function pass(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe.each(LISTS)("%s with a resting account", (_name, list) => {
  it("stays still while the account is back in 31 days", () => {
    const draws = drawn(list, NOW + 31 * DAY_MS);
    const settled = draws();
    // One step each: a timer set again by a redraw fires in the next step, not in the same one.
    for (let step = 0; step < 5; step += 1) pass(100);
    expect(draws()).toBe(settled);
  });

  it("redraws once the account is back", () => {
    const draws = drawn(list, NOW + 60_000);
    const settled = draws();
    pass(50_000);
    expect(draws()).toBe(settled);
    pass(10_000);
    expect(draws()).toBeGreaterThan(settled);
  });
});
