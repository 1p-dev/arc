# CLIProxyAPI in-place key rotation on same address (T-1212 PR 2)

Date: 2026-12-13
Task: `T-1212-second-cliproxy-connection-silently-replaces-first` (PR 2, follow-up to #1284)

## Invariants

1. **Same-address equality (`isSameCliProxyRouterAddress` / `isSameRouterAddress`):**
   - Canonicalized via `normalizeRouterUpstreamRootUrl` (server) and `normalizeRouterRootUrl` (UI), pinned by parity tests (`ui/src/test/router-address-parity.test.ts` + `runtime/src/gateway/server-methods/providers.router-rotation.test.ts`).
   - Normalizes scheme/host case, default `:80`/`:443` ports, trailing slashes, and wire suffixes (`/v1`, `/v1/chat/completions`, `/v1/responses`, `/v1/messages`, `/v1beta`).
   - Fails closed (treated as different address, requiring replace confirm) on missing/invalid URLs, credentials, query/fragment, distinct scheme/port/host, `localhost` vs `127.0.0.1`, distinct path prefix, or path case differences.
   - `routerProviderSecurityChange` in `runtime/src/gateway/server-methods/providers.ts` no longer triggers `endpointOrTypeChanged` via `rawBaseChanged` on CLIProxyAPI same-root saves (previously saving without `/v1` falsely tripped `rawBaseChanged` and treated the save as a router move).

2. **Owner-authority boundary for `ownerBilling` and `order` (A-1129-01 P2-3 + T-1212 ruling):**
   - Same-address CLIProxyAPI rotation preserves `ownerBilling` and `order` ONLY when the caller holds owner authority: an operator connection (`isOperatorCaller(client)`) OR a loopback tool call carrying the server-resolved owner flag (`senderIsOwner: true`) recorded in `turn-origin.ts` (`holdRunTurnOrigin` -> `isHeldRunOwnerTurn(requestedRunId, requestedFrom)`).
   - Callers without owner authority keep P2-3 (`clearOwnerBilling: true`). P2-3 also remains unchanged for every non-CLIProxyAPI provider and every different-address router move.

3. **Zero-401 minted rotation (`routers.panel.rotateClientKey`):**
   - Shared in `runtime/src/gateway/router-panel/rotate-client-key.ts` between `routers.panel.rotateClientKey` and `providers` tool `connect_router (rotate: true)`.
   - Operator-only (`ADMIN_ONLY_METHODS` + `isAuthoritativeRouterOperator(client)`), refusing agent, node, app, and write-only operator callers.
   - Concurrent pasted and minted rotations serialize on `beginRouterKeyRotation(profileId)` (`rotation_in_progress`).

4. **Cross-router retired-key isolation (P3-5):**
   - `router-key-rotation.ts` keeps `swapped` (same-router rotations) separate from `blocked` (`retired_no_successor` keys from a different-router move). Same-router unchanged-key reconnects call `unretireRouterKey` instead of `forgetRouterKeyRotation`, and subsequent rotations on the new router never swap a blocked key from the old router into the new router's current key.

5. **UI restarting-timer cleanup (`ProviderSetupScreen.tsx`):**
   - The 1500ms `"restarting"` handoff timer lives in a cleaned-up `useEffect` with a fired-once guard instead of a render-body `setTimeout`. Same-address rotation closes `AddAccountDialog` via `onDone()`, which re-renders `ProviderSetupScreen` during Radix's exit animation; a render-body timer that reset its ref inside the callback scheduled a zombie second timer that closed the next dialog opening mid-connect.
