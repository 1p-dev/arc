---
date: 2026-11-15
kind: decision
tags: [mcp, admin-mcp, signed-connections, signed-requests, mcp-servers, ui, page-redesign, gallery, meme]
topic: The Signed connections section of /admin/mcp redesigned with the UI dev-skills
---

# Signed connections on the MCP page, redesigned (2026-11-15)

Frank asked for a visual update of several admin pages with the new UI dev-skills, the same process as the Fold Community page and the Accounts work. This lane had "MCP: where the operator connects this instance's agents to outside MCP servers". The Endpoints and keys lane had the harness part of the same page.

## What the page really has

There is no page that lists `mcp.servers` (stdio or plain HTTP servers), their tools or their health. Those servers live only in `1p.json` (`config-memory-mcp-acp` skill) and the per-agent in-memory catalogue (`runtime/src/agents/tools/registry/mcp-catalogue.ts`, filled after a run). The only UI for outside MCP servers is **Signed connections** at the foot of `/admin/mcp` (`ui/src/components/mcp/SignedConnections.tsx`, `signedRequests.*` in `runtime/src/gateway/server-methods/signed-requests.ts`): services the installation signs requests to with its Ed25519 identity, each with an optional bound MCP server. `/admin/mcp`'s harness steps (`pages/Mcp.tsx`, `HarnessKeyPicker.tsx`, `HarnessSetup.tsx`) are the inbound side, the other lane's. `signedRequests.status` carries no tool count and no live server state, and nothing says whether a service has linked the key, so the rows cannot show them; a tool count would need a runtime projection.

## The section now

- `SectionHeader` (`Signed connections`, "N services", one line, Add connection); the header's Add is left out while the empty state shows its own (ui-design).
- The services first, one `SECTION_LIST_CLASS` surface, a row each (`SignedConnectionRow.tsx`): name, a state tag (Signing in the success tint; Off in `AVAILABILITY_TONE_CLASSES.intent`, the operator's red; Not signing in amber while `instance.unavailable`), origin, signed paths as chips, MCP server or None, and the switch (wrapped in a `label` 44px tall on a phone, `data-signed-switch-target`), Edit and Remove (`SIGNED_ACTION_BUTTON_CLASS`, h-11 then h-8 from 640px).
- This installation's identity after, under `SubsectionHeader` (`SignedIdentity.tsx`): key ID and public key as rows with an icon copy button (`copyText`), replacing two `CopyBlock`s whose 12px Copy link was too small on a phone.
- States: skeleton after `LOADER_DELAY_MS`; a failed read is an `EmptyState` with the runtime's words (`role="alert"`) and Try again, which bumps an attempt counter so the effect reads once more; not connected says so.
- The dialog (`SignedDestinationDialog.tsx`) is two fieldsets, The service and Its MCP server, with plain hints; on a phone it keeps a 16px gutter and scrolls inside itself (`max-h-[calc(100dvh-2rem)] overflow-y-auto`), since the shared `DialogContent` has no max height and the old form ran off the screen with its title and Cancel unreachable. It draws its own 44px close (`showCloseButton={false}`), because the shared close is 16px. Remove's confirm is red.
- `id="signed-connections"` on the section, so `/admin/mcp#signed-connections` links to it.

Calls, writes and refusals are unchanged. `ui/src/test/admin-mcp-signed-connections.test.tsx` pins the state tags, Try again (one more read, then the rows) and the new names.

## Gallery

`ui/dev-cards/gallery-mcp-signed-connections.{html,tsx,shoot.mjs}`: the real MCP page over a fake gateway, `?state=full|empty|unavailable|error|loading|offline`, `&theme=dark`. The error state refuses reads until `window.__heal()`, because StrictMode reads twice on mount and a "fail the first read" counter is swallowed by the discarded first effect. The shooter's name check counts `<label for>` (`el.labels`) and skips `aria-hidden` subtrees (Radix's bubble input), or it reports a labelled switch as unnamed. Shots: `.local/arc-build/shots/redesign-mcp/{before,after}/` (local only).

## Gotchas from the first shots

- `bg-muted` chips on a `bg-card` row vanish in dark (`--muted` is the Hover tone, one step from the surface); an opaque `color-mix` of `--muted-foreground` at 14% over `--card` reads in both themes, as Fold Community's Paused badge does.
- A form field that is itself a `grid gap-1.5` inside a `sm:grid-cols-2` row stretches to the row's height and spreads the extra between its label and its box, so a field without a hint sits lower than its neighbour with one; `content-start` on the field fixes it.
- A Radix `Switch` is a 24px button; wrapping it in a `<label>` 44px tall on a phone gives it the press without changing the switch (a label forwards clicks to its button).

## Left for others

- The page header's description and the Admin menu row (`nav-tree.ts`), and the MCP rows in `ui-admin` and `player-one-ui`, speak only of harnesses; they belong to the page as a whole.
- No UI lists plain `mcp.servers` entries or tool counts.
