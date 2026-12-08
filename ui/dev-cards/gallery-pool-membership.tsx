/**
 * The pool membership dialog (D-1207, Frank 7 Dec 2026) in each of its states, over the real `PoolMembershipDialog`:
 * `?case=remove-others` (Remove from Default, the account also in G1 and Studio), `remove-last` (G1 is its only pool,
 * so it disconnects), `remove-router` (a router copy in its last pool), `edit` (a pool save that would leave an
 * account in no pool), `delete` (a pool delete), `stopped` (2 of 3 disconnected, the rest kept), and
 * `one-account-remove` (a one-account pool's bare row opening the Remove dialog from its row options menu).
 * `&theme=dark`. Served by `vite` from `ui/` at `/dev-cards/gallery-pool-membership.html`;
 * `gallery-pool-membership.shoot.mjs` shoots it. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { RoutingList } from "../src/components/routing-list/RoutingList";
import { PoolMembershipDialog, type PoolMembershipAsk } from "../src/components/settings/pools/PoolMembershipDialog";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
const noop = () => {};
const claude = { id: "anthropic:work", name: "Claude Work" };
const g1 = { id: "g1", name: "G1" };
const studio = { id: "studio", name: "Studio" };
const defaultPool = { id: "default", name: "Default Pool" };

const CASES: Record<string, { ask: PoolMembershipAsk; note?: string }> = {
  "remove-others": { ask: { kind: "remove", account: claude, pool: defaultPool, otherPools: [g1, studio] } },
  "remove-last": { ask: { kind: "remove", account: claude, pool: g1, otherPools: [] } },
  "remove-router": {
    ask: {
      kind: "remove",
      account: { id: "anthropic:via:cliproxy:a3", name: "D3", routerCopy: true, routerName: "CLIProxyAPI" },
      pool: defaultPool,
      otherPools: [],
    },
  },
  edit: { ask: { kind: "edit", pool: g1, accounts: [claude] } },
  delete: { ask: { kind: "delete", pool: studio, accounts: [claude, { id: "openai:team", name: "OpenAI Team" }] } },
  stopped: {
    ask: { kind: "edit", pool: g1, accounts: [claude, { id: "openai:team", name: "OpenAI Team" }] },
    note: "1 of 2 disconnected; OpenAI Team couldn't be disconnected (the store could not be read), so G1 wasn't changed.",
  },
};

function OneAccountPoolGallery() {
  const [ask, setAsk] = useState<PoolMembershipAsk | null>(null);
  return (
    <div className="min-h-[100dvh] bg-background p-6">
      <div className="mx-auto max-w-2xl space-y-3">
        <p className="text-sm font-semibold text-foreground">G1</p>
        <RoutingList
          rows={[
            {
              id: "anthropic:g1",
              place: "routable",
              name: "Claude G1",
              provider: "anthropic",
              account: "Anthropic · Direct",
              accountKind: "subscription",
              billing: "in_your_plan",
              menuItems: [
                {
                  label: "Remove from G1",
                  onSelect: () =>
                    setAsk({
                      kind: "remove",
                      account: { id: "anthropic:g1", name: "Claude G1" },
                      pool: g1,
                      otherPools: [defaultPool],
                    }),
                },
              ],
            },
          ]}
          line={false}
          plainWhenAlone
          label="G1 accounts"
          onChange={noop}
        />
      </div>
      <PoolMembershipDialog
        ask={ask}
        onOpenChange={(open) => {
          if (!open) setAsk(null);
        }}
        onRemove={noop}
        onDisconnect={noop}
        onMoveToDefault={noop}
      />
    </div>
  );
}

const scenario = params.get("case") ?? "remove-others";

if (scenario === "one-account-remove") {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <OneAccountPoolGallery />
    </StrictMode>,
  );
} else {
  const chosen = CASES[scenario] ?? CASES["remove-others"]!;
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <div className="min-h-[100dvh] bg-background" />
      <PoolMembershipDialog
        ask={chosen.ask}
        note={chosen.note ?? null}
        onOpenChange={noop}
        onRemove={noop}
        onDisconnect={noop}
        onMoveToDefault={noop}
      />
    </StrictMode>,
  );
}
document.body.dataset.galleryReady = "1";
