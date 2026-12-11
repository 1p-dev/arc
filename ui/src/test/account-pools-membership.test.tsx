/** @vitest-environment jsdom */

import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountActionBar } from "@/components/provider-detail/AccountActionBar";
import { RoutingList } from "@/components/routing-list/RoutingList";
import { PoolMembershipDialog, type PoolMembershipAsk } from "@/components/settings/pools/PoolMembershipDialog";
import { PoolSettingsModal } from "@/components/settings/pools/PoolSettingsModal";
import { providerDefs } from "@/components/setup/provider-defs";
import { orderAccountsForPool } from "@/lib/accountPoolDisplay";
import { disconnectStopNote, disconnectThenApply, type RemoveResponse } from "@/lib/poolMembershipDisconnect";
import { CUSTOM_CHOICE_ID, storedProviderOfChoice } from "@/components/add-account/catalogue";

/** D-1207 (Frank, 7 Dec 2026): an account joins only the pools it's added to; Default is an ordinary pool. */

afterEach(() => cleanup());

const rows = [
  { id: "anthropic:a", provider: "anthropic" },
  { id: "anthropic:g1", provider: "anthropic" },
  { id: "openai:b", provider: "openai" },
];

describe("Default shows only its own list", () => {
  it("lists only Default's accounts, never an account that sits only in G1", () => {
    const ordered = orderAccountsForPool(rows, { isDefault: true, accountOrder: ["openai:b", "anthropic:a"] });
    expect(ordered.map((r) => r.id)).toEqual(["openai:b", "anthropic:a"]);
  });

  it("shows every account on a runtime without pools, its stand-in Default's list first", () => {
    const ordered = orderAccountsForPool(rows, { isDefault: true, accountOrder: ["openai:b"] }, [], {}, { onlyListed: false });
    expect(ordered.map((r) => r.id)).toEqual(["openai:b", "anthropic:a", "anthropic:g1"]);
  });
});

function renderAsk(ask: PoolMembershipAsk) {
  const handlers = { onRemove: vi.fn(), onDisconnect: vi.fn(), onMoveToDefault: vi.fn(), onOpenChange: vi.fn() };
  render(<PoolMembershipDialog ask={ask} {...handlers} />);
  return handlers;
}

const claude = { id: "anthropic:a", name: "Claude Work" };
const g1 = { id: "g1", name: "G1" };
const studio = { id: "studio", name: "Studio" };
const defaultPool = { id: "default", name: "Default Pool" };

describe("the Remove dialog", () => {
  it("removes from this pool only, naming the other pools with 'also remove it from those'", () => {
    const h = renderAsk({ kind: "remove", account: claude, pool: defaultPool, otherPools: [g1, studio] });
    expect(screen.getByText("It stays in G1, Studio unless you remove it from those too.")).toBeTruthy();
    expect(screen.getByText("Also remove it from those")).toBeTruthy();
    expect(document.querySelector("[data-last-pool-warning]")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Also remove it from G1" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove from Default Pool" }));
    expect(h.onRemove).toHaveBeenCalledWith(["g1"]);
    expect(h.onDisconnect).not.toHaveBeenCalled();
  });

  it("says once that ticking every other pool disconnects it, in the same dialog", () => {
    const h = renderAsk({ kind: "remove", account: claude, pool: defaultPool, otherPools: [g1] });
    fireEvent.click(screen.getByRole("checkbox", { name: "Also remove it from G1" }));
    // The body no longer says it stays in G1 once G1 is ticked too (review P3-10).
    expect(screen.queryByText(/It stays in G1/)).toBeNull();
    expect(screen.getByText("It's also in G1, and you've chosen to remove it from those too.")).toBeTruthy();
    expect(document.querySelector("[data-last-pool-warning]")?.textContent).toContain(
      "This is its last pool, so this disconnects the account.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(h.onDisconnect).toHaveBeenCalledWith(["g1"]);
    expect(h.onRemove).not.toHaveBeenCalled();
  });

  it("warns at once when this is its only pool, and says a disconnect may ask its own questions", () => {
    renderAsk({ kind: "remove", account: claude, pool: g1, otherPools: [] });
    const warning = document.querySelector("[data-last-pool-warning]")?.textContent ?? "";
    expect(warning).toContain("This is its last pool, so this disconnects the account.");
    expect(warning).toContain("A disconnect may ask about chats that use the account, or about its plan.");
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
  });

  it("sends a router copy in its last pool to the router, with nothing to press (Mai, 19:30)", () => {
    renderAsk({
      kind: "remove",
      account: { id: "anthropic:via:cliproxy:a1", name: "D1", routerCopy: true, routerName: "CLIProxyAPI" },
      pool: defaultPool,
      otherPools: [],
    });
    expect(document.querySelector("[data-router-copy-blocked]")?.textContent).toBe("D1 lives in CLIProxyAPI: remove it there.");
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
  });
});

describe("a pool edit or delete that would leave accounts in no pool", () => {
  it("edit: names them and says saving disconnects them, one confirm", () => {
    const h = renderAsk({ kind: "edit", pool: g1, accounts: [claude] });
    expect(screen.getByText("Claude Work is in no other pool.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect and save" }));
    expect(h.onDisconnect).toHaveBeenCalledTimes(1);
  });

  it("delete: offers disconnecting them or moving them to Default instead", () => {
    const h = renderAsk({ kind: "delete", pool: g1, accounts: [claude, { id: "openai:b", name: "OpenAI" }] });
    expect(screen.getByText(/2 accounts are in no other pool and will be disconnected: Claude Work, OpenAI\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Move them to Default instead" }));
    expect(h.onMoveToDefault).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Disconnect and delete" }));
    expect(h.onDisconnect).toHaveBeenCalledTimes(1);
  });
});

describe("disconnecting in turn before a pool change", () => {
  const nameOf = (id: string) => ({ "a:1": "First", "a:2": "Second", "a:3": "Third" })[id] ?? id;
  const asksOwnQuestion = (res: RemoveResponse) => res.error?.code === "references_left";

  it("3 accounts, the 2nd's own ask cancelled: the 3rd is untouched and nothing is saved", async () => {
    const remove = vi.fn(async (id: string): Promise<RemoveResponse> =>
      id === "a:2" ? { ok: false, error: { code: "references_left" } } : { ok: true },
    );
    const handOver = vi.fn();
    const apply = vi.fn(async () => undefined);
    const result = await disconnectThenApply({ ids: ["a:1", "a:2", "a:3"], nameOf, remove, asksOwnQuestion, handOver, apply });
    expect(remove.mock.calls.map((c) => c[0])).toEqual(["a:1", "a:2"]);
    expect(handOver).toHaveBeenCalledWith("a:2");
    expect(apply).not.toHaveBeenCalled();
    expect(result).toMatchObject({ done: 1, total: 3, applied: false, stopped: { id: "a:2", asks: true } });
    expect(disconnectStopNote(result, "G1")).toBe(
      "1 of 3 disconnected; Second asks first, so G1 wasn't changed. Answer it, then try again.",
    );
  });

  it("stops on a failure too, saying why, and saves nothing", async () => {
    const remove = vi.fn(async (id: string): Promise<RemoveResponse> =>
      id === "a:2" ? { ok: false, error: { code: "onboard_auth_remove_failed", message: "store unreadable" } } : { ok: true },
    );
    const apply = vi.fn(async () => undefined);
    const result = await disconnectThenApply({ ids: ["a:1", "a:2", "a:3"], nameOf, remove, asksOwnQuestion, handOver: vi.fn(), apply });
    expect(apply).not.toHaveBeenCalled();
    expect(disconnectStopNote(result, "G1")).toBe(
      "1 of 3 disconnected; Second couldn't be disconnected (store unreadable), so G1 wasn't changed.",
    );
  });

  it("applies the change once every account is disconnected", async () => {
    const remove = vi.fn(async (): Promise<RemoveResponse> => ({ ok: true }));
    const apply = vi.fn(async () => undefined);
    const result = await disconnectThenApply({ ids: ["a:1", "a:2", "a:3"], nameOf, remove, asksOwnQuestion, handOver: vi.fn(), apply });
    expect(result).toEqual({ done: 3, total: 3, applied: true });
    expect(apply).toHaveBeenCalledTimes(1);
  });
});

describe("the pool noted for a new account (review R2-1, T-1208)", () => {
  const DIVERGING_CARDS: ReadonlyArray<readonly [cardId: string, storedProvider: string]> = [
    ["claude-code", "anthropic"],
    ["anthropic-api", "anthropic"],
    ["anthropic-oauth", "anthropic"],
    ["anthropic-api-key", "anthropic"],
    ["codex", "openai-codex"],
    ["openai-api", "openai"],
    ["openai-api-key", "openai"],
    ["google-api", "google"],
    ["google-api-key", "google"],
    ["xai-api", "xai"],
    ["xai-oauth", "xai"],
    ["xai-api-key", "xai"],
    ["github-copilot-token", "github-copilot"],
  ];

  for (const [cardId, storedProvider] of DIVERGING_CARDS) {
    it(`maps card "${cardId}" to stored provider "${storedProvider}"`, () => {
      expect(storedProviderOfChoice(cardId)).toBe(storedProvider);
    });
  }

  it("resolves dynamic extension connectCards via active providerDefs", () => {
    const defs = providerDefs([
      {
        id: "acme",
        label: "Acme AI",
        authKinds: ["oauth"],
        connectCards: [{ cardId: "acme-oauth", provider: "acme", title: "Acme Sign-in", auth: "oauth" }],
      },
    ]);
    expect(storedProviderOfChoice("acme-oauth", defs)).toBe("acme");
  });

  it("keeps non-diverging cards as-is and leaves custom and memory cards unscoped", () => {
    expect(storedProviderOfChoice("anthropic")).toBe("anthropic");
    expect(storedProviderOfChoice("google-gemini-cli")).toBe("google-gemini-cli");
    expect(storedProviderOfChoice("google-antigravity")).toBe("google-antigravity");
    expect(storedProviderOfChoice("kimi")).toBe("kimi");
    expect(storedProviderOfChoice("volcengine-plan")).toBe("volcengine-plan");
    // The custom endpoint is the Done Gate's test account: added with G1 open, it must land in G1.
    expect(storedProviderOfChoice(CUSTOM_CHOICE_ID)).toBeUndefined();
    expect(storedProviderOfChoice("memory:fold-community")).toBeUndefined();
  });
});

describe("details window Remove from pool and Disconnect controls (T-1208)", () => {
  it("shows Remove from <pool> and Disconnect when opened inside a pool, and Disconnect only outside a pool", () => {
    const onRemoveFromPool = vi.fn();
    const onDisconnectClick = vi.fn();
    const { rerender } = render(
      <AccountActionBar
        actions={{
          profileId: "anthropic:a",
          providerName: "Claude",
          accountName: "Claude Work",
          poolName: "Default Pool",
          onRemoveFromPool,
          onDisconnectClick,
        }}
      />,
    );
    const removeFromBtn = screen.getByRole("button", { name: "Remove from Default Pool" });
    const disconnectBtn = screen.getByRole("button", { name: "Disconnect" });
    expect(removeFromBtn.getAttribute("data-account-remove-from-pool")).toBe("anthropic:a");
    expect(disconnectBtn.getAttribute("data-account-disconnect")).toBe("anthropic:a");
    fireEvent.click(removeFromBtn);
    fireEvent.click(disconnectBtn);
    expect(onRemoveFromPool).toHaveBeenCalledTimes(1);
    expect(onDisconnectClick).toHaveBeenCalledTimes(1);

    rerender(
      <AccountActionBar
        actions={{
          profileId: "anthropic:a",
          providerName: "Claude",
          accountName: "Claude Work",
          onDisconnectClick,
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: /^Remove from / })).toBeNull();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
  });

  it("Disconnect confirmation dialog names every pool the account leaves and passes their ids", () => {
    const h = renderAsk({ kind: "disconnect", account: claude, pools: [defaultPool, g1] });
    expect(screen.getByText("Disconnect Claude Work?")).toBeTruthy();
    expect(screen.getByText("This disconnects it from Default Pool, G1.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(h.onDisconnect).toHaveBeenCalledWith(["default", "g1"]);
  });
});

describe("one-account pool remove reachability (D-1207 done-gate gap A)", () => {
  function OneAccountPoolHarness({
    otherPools,
    onRemove,
    onDisconnect,
  }: {
    otherPools: Array<{ id: string; name: string }>;
    onRemove: (alsoFrom: string[]) => void;
    onDisconnect: (alsoFrom: string[]) => void;
  }) {
    const [ask, setAsk] = useState<PoolMembershipAsk | null>(null);
    return (
      <>
        <RoutingList
          rows={[
            {
              id: "anthropic:g1",
              place: "routable",
              name: "Claude G1",
              provider: "anthropic",
              account: "Anthropic · Direct",
              menuItems: [
                {
                  label: "Remove from G1",
                  onSelect: () =>
                    setAsk({
                      kind: "remove",
                      account: { id: "anthropic:g1", name: "Claude G1" },
                      pool: g1,
                      otherPools,
                    }),
                },
              ],
            },
          ]}
          line={false}
          plainWhenAlone
          label="G1 accounts"
          onChange={() => {}}
        />
        <PoolMembershipDialog
          ask={ask}
          onOpenChange={(open) => {
            if (!open) setAsk(null);
          }}
          onRemove={onRemove}
          onDisconnect={onDisconnect}
          onMoveToDefault={() => {}}
        />
      </>
    );
  }

  it("reaches Remove from G1 without a drag handle and opens the full multi-pool dialog", async () => {
    const onRemove = vi.fn();
    const onDisconnect = vi.fn();
    render(<OneAccountPoolHarness otherPools={[defaultPool]} onRemove={onRemove} onDisconnect={onDisconnect} />);

    // Plain one-account row has no drag grip, yet exposes its row options button.
    expect(document.querySelector("[data-routing-grip]")).toBeNull();
    const trigger = screen.getByRole("button", { name: "Options for Claude G1" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    const removeItem = await screen.findByRole("menuitem", { name: "Remove from G1" });
    fireEvent.click(removeItem);

    expect(screen.getByText("Remove Claude G1 from G1?")).toBeTruthy();
    expect(screen.getByText("It stays in Default Pool unless you remove it from those too.")).toBeTruthy();
    expect(screen.getByText("Also remove it from those")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove from G1" }));
    expect(onRemove).toHaveBeenCalledWith([]);
    expect(onDisconnect).not.toHaveBeenCalled();
  });

  it("warns and disconnects when the lone account is in no other pool", async () => {
    const onRemove = vi.fn();
    const onDisconnect = vi.fn();
    render(<OneAccountPoolHarness otherPools={[]} onRemove={onRemove} onDisconnect={onDisconnect} />);

    const trigger = screen.getByRole("button", { name: "Options for Claude G1" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from G1" }));

    expect(screen.getByText("G1 is the only pool it's in.")).toBeTruthy();
    expect(document.querySelector("[data-last-pool-warning]")?.textContent).toContain(
      "This is its last pool, so this disconnects the account.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(onDisconnect).toHaveBeenCalledWith([]);
    expect(onRemove).not.toHaveBeenCalled();
  });
});

describe("delete-pool confirmation wording (D-1207 done-gate gap C)", () => {
  it("explains that accounts only in the pool ask whether to disconnect or move to Default", () => {
    render(
      <PoolSettingsModal
        open
        mode="edit"
        pool={{
          id: "g1",
          name: "G1",
          isDefault: false,
          accountOrder: ["anthropic:g1"],
          accountCount: 1,
          strategy: { kind: "inherit" },
        }}
        accounts={[{ id: "anthropic:g1", name: "Claude G1", logoId: "anthropic", tag: "Anthropic · Direct" }]}
        profiles={[]}
        onOpenChange={vi.fn()}
        onSave={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Delete pool" }));
    const confirm = document.querySelector("[data-pool-delete-confirm]");
    expect(confirm).not.toBeNull();
    expect(confirm?.textContent).not.toContain("remain in Default Pool");
    expect(confirm?.textContent).toContain("disconnect it or move it to Default Pool");
  });
});
