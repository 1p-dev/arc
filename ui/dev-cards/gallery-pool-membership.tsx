/**
 * The pool membership dialog (D-1207, Frank 7 Dec 2026) in each of its states, over the real `PoolMembershipDialog`:
 * `?case=remove-others` (Remove from Default, the account also in G1 and Studio), `remove-last` (G1 is its only pool,
 * so it disconnects), `remove-router` (a router copy in its last pool), `edit` (a pool save that would leave an
 * account in no pool), `delete` (a pool delete), `stopped` (2 of 3 disconnected, the rest kept). `&theme=dark`.
 * Served by `vite` from `ui/` at `/dev-cards/gallery-pool-membership.html`; `gallery-pool-membership.shoot.mjs` shoots
 * it. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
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
const chosen = CASES[params.get("case") ?? "remove-others"] ?? CASES["remove-others"]!;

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
document.body.dataset.galleryReady = "1";
