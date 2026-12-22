---
created: 2026-02-22
updated: 2026-02-22
---
# Direct Gateway Connection

**Decision:** Replace the .NET wrapper proxy with a direct browser-to-Player-One WebSocket connection.

**What changed:** The UI previously connected to Player One via a .NET WebSocket proxy (`wrapper/`). Now the browser connects directly to the Player One gateway using protocol v3.

**Rationale:** Removes an intermediary layer, reducing latency and complexity. The wrapper was a translation layer that added maintenance burden without essential functionality.

**Implementation:** `ui/src/gateway/` contains the `GatewayClient` class (framework-agnostic WebSocket client), React context provider (`GatewayProvider`), hooks, types, and settings persistence.

**Connection lifecycle:** disconnected -> connecting -> challenge -> authenticating -> connected (or error/pairing-required/reconnecting)

**Protocol details:** Sends `connect` request with client identity, role (operator), scopes, auth token, and optional device token. Receives hello-ok with server info, snapshot (presence, health, agents), and gateway policy.

**Removed:** `lib/wrapperAdapter.ts`, `lib/gatewaySettings.ts`

**Commit:** `30eb755` (2026-02-22)
