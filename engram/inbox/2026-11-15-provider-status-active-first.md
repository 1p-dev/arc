---
date: 2026-11-15
kind: decision
tags: [providers, ui, header, status-corner, provider-status, tiles, order, usage]
topic: The provider status panel's tiles, active accounts first in one list
---

# Provider status panel: active accounts first (2026-11-15)

Frank: "on the new provider dropdown i'd like to always see the active accounts first, with everything else in its usual order after .. one list", then "things with progress meters first", clarified as "providers that supply usage".

The strip's order is now four parts of one list, with no heading or divider, each part in the usual order (the Accounts page's provider order, then each provider's failover order, `sortHeaderChipsByProviderOrder`):

1. active, provider supplies usage;
2. active, provider does not;
3. inactive, provider supplies usage;
4. inactive, provider does not.

Background services stays the last tile.

- **Active** is read from the tile's state (`ui/src/components/shell/provider-status/tile-order.ts`, a `Record` over every `HeaderTileState` kind so a new kind must be placed): `meter`, `tokens`, `balance` and `no-limits` are active; `paused` (cooldown, "back in ..."), `waiting` ("Not read yet"), `idle`, `signed-out` and `problem` are not. A switched-off account has no tile.
- **Supplies usage** is the chip's family (`headerChipSuppliesUsage` in `header-chips.ts`): the families read from a usage snapshot (Claude, ChatGPT, Kimi Code, Kimi API, all with a runtime `UsageProviderId` reader) say yes whether or not a figure has arrived; Ollama and Grok (xAI has no usage reader) say no. No runtime field was needed. `tile-state.ts`'s token-tile test reads the same rule.
- **No jitter**: `useHeldTileOrder.ts` takes each tile's part when the panel opens and again when a refresh the operator pressed has landed (the usage store's `refreshing` going true then false); between those a state change shows on its tile but moves nothing. Closed, the live parts apply. A refresh pins the account on show, so the detail does not switch to the new first tile.
- **Opening**: unchanged rule (first alert, else the tile last chosen, else the first tile), and the first tile is now the first active account. The first-alert scan follows the new order, so an active account near its limit is chosen ahead of a paused one.

Tests: `ui/src/test/provider-status-tile-order.test.ts` (the four parts, the active and usage rules) and the "active accounts first" block in `ui/src/test/provider-status-readout.test.tsx` (default selection, held order, reopen, refresh). The `ui-header` skill says the order.
