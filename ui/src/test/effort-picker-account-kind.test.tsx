/** @vitest-environment jsdom */

// The Effort tab's model picker (Agent Models > Effort) says what kind of
// account each provider and row is: "API", "Subscription" or "Included".
// Fixture providers and models only.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, fixtureProviderAccount } from "@/test/helpers/models";

vi.stubGlobal(
  "ResizeObserver",
  class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const state = vi.hoisted(() => ({ request: vi.fn() }));
const gateway = { status: "connected" as const, error: null, request: state.request, on: vi.fn(() => () => {}) };

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

import { DefaultEffortCard } from "@/components/settings/DefaultEffortSection";
import { resolveProviderFamily } from "@/components/modelProviders";

// A per-token provider, and one whose accounts say whether they are on a plan (this one is marked on).
// The UI fixture projects no effort, so each gets a ladder the picker can offer.
const LADDER = { levels: ["low", "medium", "high"], native: "medium", default: "high" } as const;
const METERED = { ...fixtureModel("api-flagship"), effort: { ...LADDER, levels: [...LADDER.levels] } };
const MARKED = { ...fixtureModel("plan-default"), effort: { ...LADDER, levels: [...LADDER.levels] } };

beforeEach(() => {
  state.request.mockReset().mockImplementation(async (method: string) =>
    method === "config.get"
      ? { ok: true, payload: { hash: "h", config: { agents: { defaults: {} } } } }
      : { ok: false, error: { message: `Unexpected method: ${method}` } },
  );
});
afterEach(() => cleanup());

describe("the Effort tab's model picker", () => {
  it("labels each provider and each row with its account's kind", async () => {
    render(
      <DefaultEffortCard
        connectedModels={[METERED, MARKED]}
        connectedProviders={[
          { provider: METERED.provider, source: "profile", type: "api_key", catalogueBilling: { perToken: true, plan: false } },
          {
            provider: MARKED.provider,
            source: "profile",
            type: "api_key",
            accountPlan: true,
            catalogueAccount: fixtureProviderAccount(MARKED.provider),
            catalogueBilling: { perToken: true, plan: true },
          },
        ]}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Model-specific default" }));
    fireEvent.click(screen.getByRole("button", { name: "Choose a model for an effort override" }));
    await screen.findByRole("textbox", { name: "Search connected models" });

    const header = (provider: string) =>
      screen.getByText(resolveProviderFamily(provider).label).querySelector("[data-account-kind]")?.textContent;
    expect(header(METERED.provider)).toBe("API");
    expect(header(MARKED.provider)).toBe("Subscription");
    const rowKind = (model: typeof METERED) =>
      screen
        .getByRole("button", { name: `Select ${model.name} (${model.provider}/${model.id})` })
        .querySelector("[data-account-kind]")?.textContent;
    expect(rowKind(METERED)).toBe("API");
    expect(rowKind(MARKED)).toBe("Subscription");
  });
});
