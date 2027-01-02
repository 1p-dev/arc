/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PoolAdvancedSection } from "@/components/settings/pools/PoolAdvancedSection";
import { parseAccountPoolPlacement, type AccountPool } from "@/gateway/accountPools";
import { summarizePoolPlacement } from "@/lib/accountPoolDisplay";

Element.prototype.scrollIntoView = function () {};

const POOL: AccountPool = {
  id: "studio",
  name: "Studio",
  isDefault: false,
  accountOrder: ["anthropic:a", "anthropic:b"],
  strategy: { kind: "inherit" },
  accountCount: 2,
};

const DEFAULT_POOL: AccountPool = {
  id: "default",
  name: "Default Pool",
  isDefault: true,
  accountOrder: ["anthropic:a", "anthropic:b"],
  strategy: { kind: "inherit" },
  accountCount: 2,
};

const EXPECTED_SENTENCE =
  "Set per pool: new work goes to the account whose weekly or monthly window refills soonest, skipping accounts at or near their 5-hour limit.";

afterEach(() => {
  cleanup();
});

describe("Soonest refill first placement UI", () => {
  it("offers Soonest refill first in the menu, saves soonest-refill, and shows its per-pool sentence", async () => {
    const onSavePatch = vi.fn();
    const { container, rerender } = render(
      <MemoryRouter>
        <PoolAdvancedSection
          pool={POOL}
          multiPool
          profiles={[]}
          boundKeys={[]}
          onSavePatch={onSavePatch}
        />
      </MemoryRouter>,
    );

    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    fireEvent.click(container.querySelector("[data-pool-placement-select]")!);
    fireEvent.click(await screen.findByRole("option", { name: "Soonest refill first" }));
    expect(onSavePatch).toHaveBeenLastCalledWith({ placement: "soonest-refill" });

    rerender(
      <MemoryRouter>
        <PoolAdvancedSection
          pool={{ ...POOL, placement: "soonest-refill" }}
          multiPool
          profiles={[]}
          boundKeys={[]}
          onSavePatch={onSavePatch}
        />
      </MemoryRouter>,
    );

    expect(container.textContent).toContain(EXPECTED_SENTENCE);

    fireEvent.click(container.querySelector("[data-pool-placement-select]")!);
    fireEvent.click(await screen.findByRole("option", { name: "Inherit install setting" }));
    expect(onSavePatch).toHaveBeenLastCalledWith({ placement: null });
  });

  it("offers Soonest refill first on Default Pool as well", async () => {
    const onSavePatch = vi.fn();
    const { container } = render(
      <MemoryRouter>
        <PoolAdvancedSection
          pool={DEFAULT_POOL}
          multiPool
          profiles={[]}
          boundKeys={[]}
          onSavePatch={onSavePatch}
        />
      </MemoryRouter>,
    );

    fireEvent.click(container.querySelector("[data-pool-advanced-trigger]")!);
    fireEvent.click(container.querySelector("[data-pool-placement-select]")!);
    fireEvent.click(await screen.findByRole("option", { name: "Soonest refill first" }));
    expect(onSavePatch).toHaveBeenLastCalledWith({ placement: "soonest-refill" });
  });

  it("parses and summarizes Soonest refill first without changing Fill, Spread, or Reserve labels", () => {
    expect(parseAccountPoolPlacement("soonest-refill")).toBe("soonest-refill");
    expect(summarizePoolPlacement("soonest-refill")).toBe("Soonest refill first");
    expect(summarizePoolPlacement("fill")).toBe("Fill (use order first)");
    expect(summarizePoolPlacement("spread")).toBe("Spread");
    expect(summarizePoolPlacement("reserve")).toBe("Reserve");
    expect(summarizePoolPlacement(undefined)).toBe("Inherit install setting");
  });
});
