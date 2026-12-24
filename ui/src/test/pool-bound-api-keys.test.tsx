/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountPoolChooser } from "@/components/pools/AccountPoolChooser";
import { PoolBoundKeysSection } from "@/components/settings/pools/PoolBoundKeysSection";
import { PoolAdvancedSection } from "@/components/settings/pools/PoolAdvancedSection";
import { parseAccountPool, type AccountPool } from "@/gateway/accountPools";
import { resolveKeyPool, type ApiKeyRecord } from "@/pages/api-keys/key-format";

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));

vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: () => null,
}));

const POOL_1P: AccountPool = {
  id: "pool-1p",
  name: "1p",
  isDefault: false,
  accountOrder: ["anthropic:1p"],
  strategy: { kind: "inherit" },
  accountCount: 1,
  readyCount: 1,
  apiKeyCount: 2,
};

const POOL_DEFAULT: AccountPool = {
  id: "default",
  name: "Default Pool",
  isDefault: true,
  accountOrder: ["anthropic:work"],
  strategy: { kind: "inherit" },
  accountCount: 1,
  readyCount: 1,
  apiKeyCount: 0,
};

const BOUND_KEYS: ApiKeyRecord[] = [
  {
    id: "k1",
    name: "1p-only backend",
    keyPrefix: "ek_8a3f",
    scopes: ["completions"],
    createdAt: Date.now() - 86_400_000,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    useCount: 12,
    poolId: "pool-1p",
    allowedModels: ["anthropic/claude-sonnet-4-5", "anthropic/claude-haiku-4-5"],
  },
  {
    id: "k2",
    name: "1p release bot",
    keyPrefix: "ek_4c19",
    scopes: ["completions"],
    createdAt: Date.now() - 86_400_000,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    useCount: 4,
    poolId: "pool-1p",
    allowedModels: null,
  },
];

afterEach(() => {
  cleanup();
});

describe("Accounts & Pools: bound API keys and delete-pool warning", () => {
  it("parses apiKeyCount from pools.list rows", () => {
    const parsed = parseAccountPool({
      id: "pool-1p",
      name: "1p",
      isDefault: false,
      accountOrder: ["anthropic:1p"],
      accountCount: 1,
      apiKeyCount: 2,
    });
    expect(parsed?.apiKeyCount).toBe(2);
  });

  it("shows live bound API keys for the open pool with count, models, and link to API keys", () => {
    render(
      <MemoryRouter>
        <PoolBoundKeysSection pool={POOL_1P} poolsCount={3} keys={BOUND_KEYS} />
      </MemoryRouter>,
    );

    const section = screen.getByRole("region", { name: /API keys bound to 1p/i });
    expect(within(section).getByText("2")).toBeTruthy();
    expect(within(section).getByText("1p-only backend")).toBeTruthy();
    expect(within(section).getByText("1p release bot")).toBeTruthy();
    expect(within(section).getByText("anthropic/claude-sonnet-4-5")).toBeTruthy();
    expect(within(section).getByText("All models in pool")).toBeTruthy();
    const link = within(section).getByRole("link", { name: /manage in api keys/i });
    expect(link.getAttribute("href")).toBe("/admin/api-keys");
  });

  it("hides the bound API keys section on single-pool installs when no keys are bound", () => {
    const { container } = render(
      <MemoryRouter>
        <PoolBoundKeysSection pool={POOL_DEFAULT} poolsCount={1} keys={[]} />
      </MemoryRouter>,
    );

    expect(container.querySelector("[data-pool-bound-keys]")).toBeNull();
  });

  it("warns in the delete-pool confirmation dialog when API keys are bound to the pool", async () => {
    const onDelete = vi.fn();
    render(
      <MemoryRouter>
        <PoolAdvancedSection
          pool={POOL_1P}
          multiPool
          profiles={[]}
          boundKeys={BOUND_KEYS}
          boundKeyCount={2}
          onSavePatch={() => undefined}
          onDeletePool={onDelete}
        />
      </MemoryRouter>,
    );

    fireEvent.click(document.querySelector("[data-pool-advanced-trigger]")!);
    fireEvent.click(screen.getByRole("button", { name: /delete pool/i }));
    const alert = await screen.findByRole("alertdialog");
    expect(within(alert).getByText("2 API keys are bound to 1p")).toBeTruthy();
    expect(
      within(alert).getByText(/Arc refuses to delete 1p while 1p-only backend and 1p release bot are bound to it\. Move them to another pool or revoke them in API keys first\./i),
    ).toBeTruthy();
  });

  it("omits the bound API keys warning in the delete-pool dialog when no keys are bound", async () => {
    render(
      <MemoryRouter>
        <PoolAdvancedSection
          pool={{ ...POOL_1P, apiKeyCount: 0 }}
          multiPool
          profiles={[]}
          boundKeys={[]}
          boundKeyCount={0}
          onSavePatch={() => undefined}
          onDeletePool={() => undefined}
        />
      </MemoryRouter>,
    );

    fireEvent.click(document.querySelector("[data-pool-advanced-trigger]")!);
    fireEvent.click(screen.getByRole("button", { name: /delete pool/i }));
    const alert = await screen.findByRole("alertdialog");
    expect(alert.querySelector("[data-pool-delete-keys-warning]")).toBeNull();
  });

  it("supports custom unsetOption and danglingLabel in AccountPoolChooser", async () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <MemoryRouter>
        <AccountPoolChooser
          variant="dropdown"
          pools={[POOL_DEFAULT, POOL_1P]}
          value={null}
          onChange={onChange}
          allowInherit
          unsetOption={{ label: "Default behaviour", detail: "Use default routing" }}
          label="Account pool for this key"
        />
      </MemoryRouter>,
    );

    const trigger = screen.getByRole("button", { name: /account pool for this key: default behaviour/i });
    fireEvent.click(trigger);
    expect(await screen.findByText("Use default routing")).toBeTruthy();

    rerender(
      <MemoryRouter>
        <AccountPoolChooser
          variant="dropdown"
          pools={[POOL_DEFAULT, POOL_1P]}
          value="pool-deleted"
          danglingPoolId="pool-deleted"
          danglingLabel="Pool deleted"
          onChange={onChange}
          allowInherit
          unsetOption={{ label: "Default behaviour", detail: "Use default routing" }}
          label="Account pool for this key"
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole("button", { name: /account pool for this key: pool deleted/i })).toBeTruthy();
  });

  it("resolves key pool states cleanly across loading, failed list, failed refresh with cached pool, and real deletion", () => {
    expect(resolveKeyPool({ poolId: null }, [POOL_DEFAULT], { loading: true, error: "fail" })).toEqual({
      kind: "unbound",
    });
    expect(resolveKeyPool({ poolId: "pool-1p" }, [POOL_DEFAULT], { loading: true })).toEqual({
      kind: "loading",
      poolId: "pool-1p",
    });
    expect(resolveKeyPool({ poolId: "pool-1p" }, [POOL_DEFAULT], { loading: false, error: "store down" })).toEqual({
      kind: "unavailable",
      poolId: "pool-1p",
    });
    // Failed refresh after a good load: pool is still in the list in hand.
    expect(
      resolveKeyPool({ poolId: "pool-1p" }, [POOL_DEFAULT, POOL_1P], { loading: false, error: "refresh failed" }),
    ).toEqual({
      kind: "bound",
      pool: POOL_1P,
      chatOff: false,
    });
    // Loaded (or older runtime without pools, error: null): missing pool is deleted.
    expect(resolveKeyPool({ poolId: "pool-gone" }, [POOL_DEFAULT], { loading: false, error: null })).toEqual({
      kind: "deleted",
      poolId: "pool-gone",
    });
  });
});
