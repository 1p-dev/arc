/** @vitest-environment jsdom */

// The model information card shows the catalogue's grades in two groups, each
// 0 to 10 on one scale across every provider: "This model" (the model itself,
// with where its grades come from) and "On <provider>" (power, cost, speed at
// its quickest setting and relative cost; on a plan the cost reads as included),
// then the sources with their credits. Fixture names.

import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const routing = vi.hoisted(() => ({ getRouting: vi.fn(), setModelIgnored: vi.fn() }));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => routing }));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderUsage: () => ({ data: null, loading: false, refreshing: false, error: null, refetch: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const gateway = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));
vi.mock("@/gateway/modelPurposesApi", () => ({ useModelPurposes: () => ({ purposes: null }) }));

import { ModelInfoModal } from "@/components/ModelInfoModal";
import type { ModelChoice } from "@/monitors/hooks";

const SOURCES = [
  {
    name: "Fixture Bench",
    url: "https://bench.example/data",
    licence: "CC BY 4.0",
    credit: "Fixture Bench, published online",
    readAt: "2026-09-25",
    covers: ["global"],
  },
  {
    name: "Fixture Speeds",
    url: "https://speeds.example",
    licence: "attribution; raw data not republished",
    credit: "Fixture Speeds",
    readAt: "2026-09-24",
    covers: ["power", "speed"],
  },
];

const MODEL: ModelChoice = {
  id: "fixture-mini",
  name: "Fixture Mini",
  provider: "player-one-fixture-host",
  grades: { provider: { power: 5, cost: 4, speed: 8 } },
};

const GLOBAL = {
  family: "fixture-mini",
  name: "Fixture Mini",
  overall: 7,
  reasoning: 6,
  coding: 8,
  agent: 5,
  speed: 4,
  evidence: {
    overall: "independent",
    reasoning: "independent",
    coding: "maker-reported",
    agent: "maker-reported",
  } as const,
  reference: "anthropic/fixture-mini",
};

// The card is portalled into the document body, outside the render container.
function tile(key: string, group = "provider"): string {
  return (
    document.querySelector(`[data-model-grade-group="${group}"][data-model-grade="${key}"]`)?.textContent ?? ""
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  routing.getRouting.mockResolvedValue({ table: {}, unavailable: [] });
  gateway.request.mockResolvedValue({ ok: true, payload: { sources: SOURCES } });
});

describe("the model card's grades on this provider", () => {
  it("shows power, cost and speed out of 10, with speed at its quickest setting", () => {
    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    expect(screen.getByText("On Player One Fixture Host")).toBeTruthy();
    expect(tile("power")).toContain("5 / 10");
    expect(tile("cost")).toContain("4 / 10");
    expect(tile("cost")).toContain("from its list price");
    expect(tile("speed")).toContain("8 / 10");
    expect(tile("speed")).toContain("at its quickest setting");
    expect(screen.getByText(/one scale across every provider/)).toBeTruthy();
  });

  it("reads the cost as in your plan when this installation's plan pays for the model, never as included", () => {
    render(<ModelInfoModal model={MODEL} subscription onClose={vi.fn()} />);
    expect(tile("cost")).toContain("In your plan");
    expect(tile("cost")).toContain("drawn from your plan");
    // "Included" means only "provided with Player One", the account kind (ruling of 2026-09-26).
    expect(tile("cost")).not.toContain("Included");
    expect(tile("cost")).not.toContain("/ 10");
  });

  it("says a model with no per-token price costs 0, and one with no price is unknown", () => {
    const free = render(
      <ModelInfoModal model={{ ...MODEL, grades: { provider: { power: 5, cost: 0, speed: 8 } } }} onClose={vi.fn()} />,
    );
    expect(tile("cost")).toContain("No per-token price");
    free.unmount();
    render(<ModelInfoModal model={{ ...MODEL, grades: { provider: { power: 5, speed: 8 } } }} onClose={vi.fn()} />);
    expect(tile("cost")).toContain("Unknown");
    expect(tile("cost")).toContain("No list price");
  });

  it("shows the relative cost with what it was measured from, and the speed facts a source states", () => {
    render(
      <ModelInfoModal
        model={{
          ...MODEL,
          grades: {
            provider: {
              power: 5,
              cost: 0,
              speed: 8,
              relativeCost: 3,
              relativeCostBasis: "maker-price",
              tokensPerSecond: 179.6,
              timeToFirstToken: 0.93,
              speedBasis: "claim",
            },
          },
        }}
        onClose={vi.fn()}
      />,
    );
    expect(tile("relative-cost")).toContain("3 / 10");
    expect(tile("relative-cost")).toContain("from the maker's list price");
    expect(screen.getByText("About 180 tokens a second, 0.9 s to the first token (the provider's figure).")).toBeTruthy();
  });

  it("shows no grades for a model the catalogue does not grade", () => {
    render(<ModelInfoModal model={{ ...MODEL, grades: undefined }} onClose={vi.fn()} />);
    expect(document.querySelector("[data-model-grades]")).toBeNull();
  });
});

describe("the model card's own grades for the model", () => {
  it("shows the model's grades across every provider, its speed on the maker's API, and where they come from", () => {
    render(<ModelInfoModal model={{ ...MODEL, grades: { ...MODEL.grades, global: GLOBAL } }} onClose={vi.fn()} />);
    expect(screen.getByText("This model")).toBeTruthy();
    expect(tile("overall", "global")).toContain("7 / 10");
    expect(tile("coding", "global")).toContain("8 / 10");
    expect(tile("agent", "global")).toContain("tool-using");
    expect(tile("reference-speed", "global")).toContain("4 / 10");
    expect(tile("reference-speed", "global")).toContain("on Claude's own API");
    expect(
      screen.getByText(
        "Coding and Agent from the maker's own published results; the rest from independent benchmark results.",
      ),
    ).toBeTruthy();
  });

  it("names independent and maker-only evidence plainly, and says when the model has no grades of its own", () => {
    const allIndependent = { ...GLOBAL, evidence: { overall: "independent" as const } };
    const independent = render(
      <ModelInfoModal
        model={{ ...MODEL, grades: { global: { ...allIndependent, reasoning: undefined, coding: undefined, agent: undefined } } }}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText("From independent benchmark results.")).toBeTruthy();
    independent.unmount();
    const maker = render(
      <ModelInfoModal
        model={{ ...MODEL, grades: { global: { ...GLOBAL, evidence: { overall: "maker-reported" } }, provider: MODEL.grades?.provider } }}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText(/the maker's own published results, until independent results are out/)).toBeTruthy();
    maker.unmount();
    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    expect(screen.getByText("No grades for the model itself yet.")).toBeTruthy();
  });

  it("credits the sources of the groups it shows", async () => {
    render(<ModelInfoModal model={{ ...MODEL, grades: { ...MODEL.grades, global: GLOBAL } }} onClose={vi.fn()} />);
    await waitFor(() => expect(document.querySelector("[data-model-grade-sources]")).not.toBeNull());
    const line = document.querySelector("[data-model-grade-sources]")?.textContent ?? "";
    expect(line).toContain("Fixture Bench, published online (CC BY 4.0)");
    // The line is the RPC's answer (the card reads it once per page load, so no call is asserted here).
    expect(line).toContain("Fixture Speeds (attribution; raw data not republished)");
  });
});
