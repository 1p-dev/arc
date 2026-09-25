/** @vitest-environment jsdom */

// The model information card shows the catalogue's power, cost and speed, each
// 0 to 10 on one scale across every provider, with speed at the model's
// quickest setting and, on a plan, the cost read as included. Fixture names.

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const routing = vi.hoisted(() => ({ getRouting: vi.fn(), setModelIgnored: vi.fn() }));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => routing }));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderUsage: () => ({ data: null, loading: false, refreshing: false, error: null, refetch: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ModelInfoModal } from "@/components/ModelInfoModal";
import type { ModelChoice } from "@/monitors/hooks";

const MODEL: ModelChoice = {
  id: "fixture-mini",
  name: "Fixture Mini",
  provider: "easy-fixture-host",
  grades: { provider: { power: 5, cost: 4, speed: 8 } },
};

// The card is portalled into the document body, outside the render container.
function tile(key: string): string {
  return document.querySelector(`[data-model-grade="${key}"]`)?.textContent ?? "";
}

beforeEach(() => {
  vi.clearAllMocks();
  routing.getRouting.mockResolvedValue({ table: {}, unavailable: [] });
});

describe("the model card's grades", () => {
  it("shows power, cost and speed out of 10, with speed at its quickest setting", () => {
    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    expect(tile("power")).toContain("5 / 10");
    expect(tile("cost")).toContain("4 / 10");
    expect(tile("cost")).toContain("from its list price");
    expect(tile("speed")).toContain("8 / 10");
    expect(tile("speed")).toContain("at its quickest setting");
    expect(screen.getByText(/one scale across every provider/)).toBeTruthy();
  });

  it("reads the cost as included when this installation's plan pays for the model", () => {
    render(<ModelInfoModal model={MODEL} subscription onClose={vi.fn()} />);
    expect(tile("cost")).toContain("Included");
    expect(tile("cost")).toContain("in your plan");
    expect(tile("cost")).not.toContain("/ 10");
  });

  it("says a model with no per-token price costs 0, and one with no price is unknown", () => {
    const free = render(<ModelInfoModal model={{ ...MODEL, grades: { provider: { power: 5, cost: 0, speed: 8 } } }} onClose={vi.fn()} />);
    expect(tile("cost")).toContain("No per-token price");
    free.unmount();
    const unpriced = render(<ModelInfoModal model={{ ...MODEL, grades: { provider: { power: 5, speed: 8 } } }} onClose={vi.fn()} />);
    expect(tile("cost")).toContain("Unknown");
    expect(tile("cost")).toContain("No list price");
  });

  it("shows no grades for a model the catalogue does not grade", () => {
    render(<ModelInfoModal model={{ ...MODEL, grades: undefined }} onClose={vi.fn()} />);
    expect(document.querySelector("[data-model-grades]")).toBeNull();
  });
});
