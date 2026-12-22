# Platform caller checker seam (`player-one/plugin-sdk/host-apps`)

Interface for the operator-only runtime seam that lets a hosting extension verify and authorise software callers presenting exchanged platform tokens on HTTP bearer calls and WebSocket connections. Written against `1p-dev/arc` `main` `c6f911e2a9`.

## Subpath and registration

`registerPlatformCallerChecker` is exported from **`player-one/plugin-sdk/host-apps`**, the existing operator-only subpath (`OPERATOR_ONLY_PLUGIN_SDK_SUBPATHS` in `runtime/src/plugins/sdk-alias.ts`). It reuses the existing host-apps operator bridge (`runtime/src/plugins/host-apps-bridge.ts`, `runtime/src/gateway/host-apps-operator.ts`) and keeps the subpath at its 3-module leaf budget with no new `package.json` export or budget file.

```ts
export function registerPlatformCallerChecker(
  api: object,
  checker: PlatformCallerChecker,
): PlatformCallerCheckerRegisterResult;
```

- **Caller guard:** `api` is the calling extension's own plugin `api` (the object passed to `register(api)`). The gateway side checks `operatorExtensionCallerId(api)` (`runtime/src/plugins/operator-callers.ts`) at call time and refuses any other caller with `operator_only`. As documented in `operator-callers.ts`, this is a guard against mistakes by ordinary plugins, not an in-process security boundary.
- **Single registration:** Only one checker may be registered at a time. A second call while one is active is refused with `already_registered` and does not replace the active checker. Calling the returned `unregister()` clears only that registration (idempotent).
- **Never throws:** Expected refusals return `{ ok: false, code, message }` using `HostAppOperatorRefusal`. Registration is synchronous (no I/O) and may be called from `register(api)` or a pre-listen task; `await`ing the return value also works.
- **Older gateways:** Import `"player-one/plugin-sdk/host-apps"` as a namespace (`import("player-one/plugin-sdk/host-apps")`) and check `typeof sdk.registerPlatformCallerChecker === "function"`. When absent, skip registration with one log line.
- **First gateway version carrying this seam:** The first release tag after `v4.0.54` that includes this PR's merge. As of `c6f911e2a9`, `v4.0.55` has not been tagged yet and `#1052` / `#1056` are on `main` after `v4.0.54`, so this seam can land in **`v4.0.55`** alongside `#1052` and `#1056` if Ops cuts `v4.0.55` after this PR merges, or in **`v4.0.56`** if `v4.0.55` is cut first. Hosting extensions keep their `gateway` compatibility range at `>=4.0.13 <5.0.0` and feature-check the export.

```ts
export type PlatformCallerCheckerRegisterCode =
  | HostAppOperatorCommonCode // "operator_only" | "invalid_params" | "unavailable"
  | "already_registered";

export type PlatformCallerCheckerRegisterResult =
  | { ok: true; unregister: () => void }
  | HostAppOperatorRefusal<PlatformCallerCheckerRegisterCode>;

export type PlatformCallerChecker = {
  check: (input: PlatformCallerCheckInput) => Promise<PlatformCallerCheckResult>;
};
```

Registration refusal codes:

- `operator_only`: `api` is not an operator extension `api` marked by the plugin registry.
- `unavailable`: the host-apps operator bridge has not been initialised yet.
- `invalid_params`: `checker` is missing or `checker.check` is not a function.
- `already_registered`: another checker is already registered.

## Checker input

```ts
/**
 * The only access tiers that ever reach the checker:
 * - "read"  (operator.read  -> platform permission "view")
 * - "write" (operator.write -> platform permission "login")
 *
 * Admin, approvals, pairing and unclassified methods/routes are refused by the
 * gateway with "manage-is-a-persons" before the checker is called.
 */
export type PlatformCallerTier = "read" | "write";

export type PlatformCallerCheckInput =
  | {
      /** Raw bearer token from HTTP Authorization header. Never log or echo. */
      token: string;
      transport: "http";
      /** Normalized HTTP route identifier, e.g. "GET /v1/models" or "POST /v1/chat/completions". */
      route: string;
      tier: PlatformCallerTier;
    }
  | {
      /** Raw platform token from the WebSocket connect frame. Never log or echo. */
      token: string;
      transport: "ws";
      /** "connect" during the WebSocket handshake, or the RPC method name (e.g. "chat.history", "chat.send"). */
      method: string;
      tier: PlatformCallerTier;
    };
```

The gateway calls `checker.check` on every HTTP request, at WebSocket connect (`method: "connect"`, `tier: "read"`), and again on every WebSocket method frame at that method's tier. The gateway caches no access decision between calls.

## Checker answer

```ts
export type PlatformCallerRefusalCode =
  | "invalid_token"
  | "manage-is-a-persons"
  | "no-access"
  | "view-only"
  | "check-failed";

export type PlatformCallerCheckResult =
  | {
      outcome: "allow";
      /** Verified software actor subject (act.sub / credential.rightsSubject, e.g. "product:fold" or "instance:<id>"). */
      actor: string;
      /** Token expiry in epoch milliseconds (exp * 1000). Used to close WS connections on expiry (4401 platform-token-expired). */
      expiresAtMs: number;
    }
  | {
      outcome: "refuse";
      code: PlatformCallerRefusalCode;
      message: string;
    }
  | {
      outcome: "unavailable";
      /** Retry delay in milliseconds; rounded up to whole seconds (>= 1) for HTTP Retry-After. */
      retryAfterMs: number;
      /** Optional caller-facing message; defaults to "The platform couldn't be asked just now. Try again in N seconds." */
      message?: string;
    };
```

Fail-closed handling on bad checker outputs:

- If `checker.check` throws or rejects unexpectedly, the gateway logs only the error name (never the error message or token) and answers `503 access-unavailable` (HTTP) or retryable `access-unavailable` (WS) with a default `retryAfterMs` of `5000` ms.
- If `checker.check` returns a malformed result (unknown `outcome`, empty/overlong `actor`, non-finite `expiresAtMs`, or unknown refusal code), the gateway fails closed as `check-failed` (HTTP `500` / WS non-retryable error) and never allows the call.
- Even though the gateway enforces the Manage/no-tier gate before calling the checker, the checker should also refuse any unexpected tier with `manage-is-a-persons` and never default to `login`.

## Refusal codes and wire responses

| Condition | Checker result (or gateway pre-check) | HTTP response | WebSocket response |
| --- | --- | --- | --- |
| Invalid, expired, wrong-audience, scoped, wrong-org, self-actor, or device token | `{ outcome: "refuse", code: "invalid_token", message }` | `401` `{ error: { code: "invalid_token", type: "authentication_error", message } }` | Connect refused: `INVALID_REQUEST`, `details: { code: "PLATFORM_TOKEN_INVALID", reason: "platform-token-invalid" }`, `retryable: false`. Method frame: `INVALID_REQUEST`, `details: { code: "platform-token-invalid", reason: "platform-token-invalid" }`, `retryable: false`. |
| Admin, approvals, pairing, or any method/route with no tier | Gateway pre-check (checker never called), or `{ outcome: "refuse", code: "manage-is-a-persons", message }` | `403` `{ error: { code: "manage-is-a-persons", type: "permission_error", message } }` | Connect refused or method error: `INVALID_REQUEST`, `details: { code: "manage-is-a-persons", reason: "manage-is-a-persons" }`, `retryable: false`. Default message: `"Managing an installation is kept for a person. Software may see and use it, not manage it."` |
| Access denied on `view` | `{ outcome: "refuse", code: "no-access", message }` | `403` `{ error: { code: "no-access", type: "permission_error", message } }` | Connect refused or method error: `INVALID_REQUEST`, `details: { code: "no-access", reason: "no-access" }`, `retryable: false`. |
| Access denied on `login` (View only) | `{ outcome: "refuse", code: "view-only", message }` | `403` `{ error: { code: "view-only", type: "permission_error", message } }` | Connect refused or method error: `INVALID_REQUEST`, `details: { code: "view-only", reason: "view-only" }`, `retryable: false`. |
| SDK `rejected` or malformed checker answer | `{ outcome: "refuse", code: "check-failed", message }` | `500` `{ error: { code: "check-failed", type: "api_error", message } }`, logged as error | Connect refused or method error: `UNAVAILABLE`, `details: { code: "check-failed", reason: "check-failed" }`, `retryable: false`, logged as error. |
| Platform unreachable, slow, or key fetch failed | `{ outcome: "unavailable", retryAfterMs, message? }` | `503` with `Retry-After: <ceil(retryAfterMs/1000)>` and `{ error: { code: "access-unavailable", type: "service_unavailable", message } }` | Connect refused or method error: `UNAVAILABLE`, `retryable: true`, `retryAfterMs`, `details: { code: "access-unavailable", reason: "access-unavailable" }`. |

## Tier resolution: WebSocket methods and HTTP routes

One helper, `resolvePlatformCallerTier(scope: OperatorScope | undefined): PlatformCallerTier | null`, maps scopes from `runtime/src/gateway/method-scopes.ts` for both transports:

- `operator.read` -> `"read"`
- `operator.write` -> `"write"`
- `operator.admin`, `operator.approvals`, `operator.pairing`, or `undefined` (no tier) -> `null` -> refused with `manage-is-a-persons` before the checker is called.

The operator path's unclassified write-scope fallback (`resolveRequiredOperatorScopeForMethod(method) ?? WRITE_SCOPE`) is never used for software callers.

- **WebSocket connect:** Checked at `"read"` (`method: "connect"`). Only `role: "operator"` is permitted; `role: "node"` is refused with `manage-is-a-persons` before the checker is called.
- **WebSocket method frames:** Every frame (including `health`) resolves `resolveRequiredOperatorScopeForMethod(req.method)` from `method-scopes.ts` and maps it via `resolvePlatformCallerTier`. Admin, approvals, pairing, node-only, unknown, and unclassified plugin methods all yield `null` and return `manage-is-a-persons` without calling the checker.
- **HTTP bearer routes:** Every HTTP bearer entry point (`authorizeHttpGatewayConnect`, `authorizeGatewayBearerRequestOrReply`, `authorizeGatewayRouteBearerRequestOrReply`, `handleGatewayPostJsonEndpoint`) accepts an explicit optional `platformCallerScope?: OperatorScope` (sourced from `method-scopes.ts`) and `platformCallerRoute?: string`. Only routes that explicitly pass `READ_SCOPE` or `WRITE_SCOPE` can reach the checker:
  - `GET /v1/models` (`openai-models-http.ts`): `READ_SCOPE` -> `"read"`
  - `GET /sessions/:sessionKey/history` (`sessions-history-http.ts`, `allowGatewayAuth: true`): `READ_SCOPE` -> `"read"`
  - `POST /v1/chat/completions` (`openai-http.ts`): `WRITE_SCOPE` -> `"write"`
  - `POST /v1/responses` (`openresponses-http.ts`): `WRITE_SCOPE` -> `"write"`
  - `POST /tools/invoke` (`tools-invoke-http.ts`): `WRITE_SCOPE` -> `"write"` (and `ownerAuthorized` remains `false` because `authResult.method` is `"platform-caller"`, not `"token"` or `"password"`)
  - **Every other HTTP bearer route** (`POST /sessions/:sessionKey/kill`, `GET|POST /platform/public-url`, `POST /platform/ai-plans/check`, plugin HTTP routes via `enforcePluginRouteGatewayAuth`, canvas routes via `authorizeCanvasRequest`, and any future route that omits `platformCallerScope` or passes a Manage scope) has `platformCallerScope` unset or non-read/write -> when a JWT bearer token is presented and a checker is registered, the gateway refuses it with `403 manage-is-a-persons` before the checker is ever called. Non-JWT wrong secrets keep returning `401`.
  - API-key-only routes (`allowGatewayAuth: false`, such as `/proxy/*`, `/mcp`, `/sessions/catalog`, `/sessions/:sessionKey/reports`) do not accept gateway or platform bearer tokens.

## No checker registered (self-hosted) and device-token path

- When no checker is registered, nothing changes: WebSocket connect and HTTP bearer paths behave identically to today, and exchanged tokens are refused as today.
- On WebSocket connect when a checker is registered: if `auth.platformToken` is presented alongside another credential (`not-alone`) or the address is rate-limited (`rate-limited`), it is refused first as today. If a `device` block and the device verifier are present, the device verifier runs first; if it accepts the token, the person's device path runs untouched. Before falling through to the registered software checker (either after a device verifier `invalid` result or on a device-less connect), the seam inspects the unverified JWT payload for device-token claims (`device_id` or `client_id: "sidekick"`): device-shaped tokens are refused on the device-token path and never handed to the software checker (never used for trust, only to keep device tokens off the software path; step 1's `verifyExchangedToken` independently refuses any device token too).
- On HTTP bearer calls when a checker is registered: gateway shared token/password, local runtime capability tokens, and `ek_` API keys are checked first as today (without recording a shared-secret rate-limit failure on valid software tokens). Only when a presented JWT bearer token does not match those and is not device-shaped (`device_id` / `client_id: "sidekick"`) does it enter the platform caller tier gate and checker.

## Attribution and operator-guard scope

- `runtime/src/gateway/connection-user.ts`: returns `{ id: actor, username: actor, role: "software", createdAt: "", isSeedUser: false }` for `client.internal.platformCaller` without consulting the person roster or `getUserByDeviceId`. Software connections never call `signInPlatformTokenUser` and never pair or bind a device record.
- `runtime/src/gateway/operator-chat-connection.ts`: one-line guard (`if (client?.internal?.platformCaller) return false;`) for authorisation, not just attribution (defence in depth alongside the runtime-written software `client.id` and `client.mode`).
- `runtime/src/gateway/server-methods/agent-config-writer.ts`: one-line guard (`if (client?.internal?.platformCaller) return false;` in `isOperatorCaller`) for authorisation, not just attribution (prevents software from passing `isOperatorCaller` on operator-only read/write RPCs such as `apps.session.mint`, `shares.create`, and `arc.tree`).
- Software WS connections rebuild `connectParams` from a fresh allow-list object (`buildSoftwareConnectParams`), never copying the incoming frame; clear `device` before all post-auth handshake steps (signature verification, pairing, `ensureDeviceToken`, `markDevicePairingConnected`, presence, and `allowGatewayRuntimeSessionMutation`); hold the raw token only inside an opaque closure cleared on socket close (never logged or serialised); and close with `4401` (`platform-token-expired`) at `platformTokenDeadlineMs(expiresAtMs)`.

## WebSocket `ConnectParams` allow-list for software callers

Every field of `ConnectParamsSchema` (`runtime/src/gateway/protocol/schema/frames.ts`) is accounted for below. When `softwareConnect` succeeds, `message-handler.ts` discards the frame's `ConnectParams` and constructs a fresh object via `buildSoftwareConnectParams` (`runtime/src/gateway/server/ws-connection/platform-token-connect.ts`), and sets the local `device`, `isControlUi`, and `isWebchat` bindings to `undefined` / `false`.

| `ConnectParamsSchema` field | Disposition for software | Reason |
| --- | --- | --- |
| `minProtocol` | Kept from frame | Validated protocol version integer negotiated at handshake. |
| `maxProtocol` | Kept from frame | Validated protocol version integer negotiated at handshake. |
| `client.id` | Runtime-written (`"player-one-software"`) | Software-only `GATEWAY_CLIENT_IDS.SOFTWARE` used by no other client; matches none of the ~30 readers that trust `client.id` (see below). |
| `client.mode` | Runtime-written (`"software"`) | Software-only `GATEWAY_CLIENT_MODES.SOFTWARE`; matches none of `ui`, `webchat`, `cli`, `backend`, `node`, `probe`, `test`, or `app`. |
| `client.displayName` | Runtime-written (`actor`) | Verified actor from the registered checker (`act.sub`), never self-declared text from the frame. |
| `client.version` | Kept from frame (text only) | Already validated `NonEmptyString`; diagnostic/logging only, matching `appClientInfo`. |
| `client.platform` | Runtime-written (`"software"`) | Constant platform label; software carries no host OS claim into logs or presence. |
| `client.deviceFamily` | Dropped | Device/hardware metadata; software has no device. |
| `client.modelIdentifier` | Dropped | Device/hardware metadata; software has no device. |
| `client.hardware` | Dropped | Host hardware description (reaches prompts on companions); software has no host hardware. |
| `client.machineId` | Dropped | Physical-machine fingerprint; software has no physical machine. |
| `client.instanceId` | Dropped | Used in `presenceKey` fallback (`device?.id ?? instanceId ?? connId`); dropping it pins `presenceKey` to `connId` so software cannot collide with another client's presence entry. |
| Unknown extra properties on `client` (`additionalProperties: true`) | Dropped | Fresh object literal copies only the five allow-listed `client` keys. |
| `role` | Runtime-written (`"operator"`) | Software connects only as `operator` (`checkSoftwareConnect` refuses any other role before the checker). |
| `scopes` | Runtime-written (`["operator.read", "operator.write"]`) | Software is bounded to View/Use tiers at most and re-checked per method frame against the registered checker; frame-requested scopes are ignored. |
| `device` (`id`, `publicKey`, `signature`, `signedAt`, `nonce`) | Dropped (and local `device = undefined`) | Software has no paired device identity; dropping it prevents spoofing paired device ids on `push.*`, `ui.cards.*`, `ensureDeviceToken`, `markDevicePairingConnected`, presence, and `allowGatewayRuntimeSessionMutation`. |
| `auth` (`token`, `bootstrapToken`, `deviceToken`, `password`, `appCredential`, `platformToken`) | Dropped | Bearer token is closed over inside `PlatformCallerConnection` and wiped on close; never stored on `client.connect`. |
| `caps` | Dropped | Client capability claims (`tool-events`, node caps); not granted to software. |
| `commands` | Dropped | Node command list; software never registers as a node. |
| `permissions` | Dropped | Host OS permission flags; software has no host device. |
| `pathEnv` | Dropped | Host `PATH` environment string; software has no host device. |
| `locale` | Dropped | Untrusted client locale; unused for software callers. |
| `userAgent` | Dropped | Untrusted client user-agent; unused for software callers. |

Why rebuilding `client` matters: roughly 30 runtime readers inspect `connect.client.id` or `connect.client.mode` to make trust or routing decisions, including `isGatewayCliClient` (used by `localHostOperator` and `chat-reports.ts`), `isControlUiClientId` (`sessions.ts:379`), `isChatUiClient` / `isWebchatClient` (`operator-chat-connection.ts`, `cron.ts`, `server-methods.ts`, `server-push.ts`, `server-reply-alerts.ts`), `personDrivenConnection` (`person-driven-connection.ts`, which gates `shares.*` and `a2a.*` on `ui`/`webchat` modes), `GATEWAY_CLIENT` (`agent.ts:1415`, `agent-config-writer.ts:49`, and `allowGatewayRuntimeSessionMutation` with `BACKEND`), and the `device?.id ?? client.id` fallbacks (`nodes.ts`, `nodes-pending.ts`, `nodes.handlers.invoke-result.ts`, `instance-overview.ts`, `faults.ts`, `node-registry.ts`). Writing `GATEWAY_CLIENT_IDS.SOFTWARE` (`"player-one-software"`) and `GATEWAY_CLIENT_MODES.SOFTWARE` (`"software"`) guarantees a software connection matches none of them.

## Write tier is an allow-list (`PLATFORM_CALLER_WRITE_METHODS`)

On WebSocket, software's `write` (Use) tier is an explicit allow-list (`PLATFORM_CALLER_WRITE_METHODS` in `runtime/src/gateway/platform-caller.ts`), not "every `WRITE_SCOPE` method in `method-scopes.ts`". Many operator/management methods sit in `WRITE_SCOPE` for historical migration reasons (such as `pools.*`, `operator.setConfig`, `gateway.restart`, `agent.delete`, `onboard.*`, `providers.migrateFromEnv`, `webhook.*`, `instructions.set`, `memory_accounts.*`, `flow.providers.*`, and `contacts.channels.*`). Any `WRITE_SCOPE` method not on `PLATFORM_CALLER_WRITE_METHODS` is refused `manage-is-a-persons` **before** the registered checker is called, so newly added `WRITE_SCOPE` methods default to refused until explicitly reviewed and added. On the `READ_SCOPE` tier, software follows the decided D-1126 rule below (installation state and its own conversations only, on every HTTP, WebSocket RPC, and WebSocket event-broadcast path), and HTTP routes continue to opt in route by route (`GET /v1/models` and `GET /sessions/:sessionKey/history` at `READ_SCOPE`; `POST /v1/chat/completions`, `POST /v1/responses`, and `POST /tools/invoke` at `WRITE_SCOPE`).

`PLATFORM_CALLER_WRITE_METHODS` currently allows these 7 `WRITE_SCOPE` methods:

- `agent`, `agent.wait`: start an agent turn as a non-owner `"api"` caller and wait for its completion.
- `chat.send`, `chat.abort`: send a chat message as a non-owner `"api"` caller or abort an in-flight chat turn.
- `sessions.send`, `sessions.abort`: send into a session (delegating to `chat.send` with non-owner `"api"` provenance) or abort an in-flight session turn.
- `wake`: enqueue a wake system event stamped `origin: "api"` and rendered `System (untrusted):`.

Everything else in `WRITE_SCOPE` (including `chat.appendMessage`, `chat.compact`, `sessions.steer`, `surface.presence`, `flow.runs.start`, `flowdown.startRun`, `pools.*`, `operator.setConfig`, `gateway.restart`, `agent.delete`, `onboard.*`, `providers.migrateFromEnv`, `webhook.*`, `instructions.set`, `memory_accounts.*`, `flow.providers.*`, and `contacts.channels.*`) is refused `manage-is-a-persons` before the checker is called.

## Per-method parameter allow-list (`platformCallerParamsRefusal`)

Beside `appParamsRefusal` in `handleGatewayRequest` (`runtime/src/gateway/server-methods.ts`), `platformCallerParamsRefusal` (`runtime/src/gateway/platform-caller.ts`) enforces an explicit per-method parameter allow-list (`PLATFORM_CALLER_WRITE_METHOD_ALLOWED_PARAMS`) before any handler runs. Any parameter present that is not on its method's allow-list is refused with `manage-is-a-persons`, so newly added schema fields default to refused:

| Method | Allowed parameters | Notes |
| --- | --- | --- |
| `agent` | `message`, `agentId`, `sessionKey`, `sessionId`, `attachments`, `idempotencyKey`, `thinking`, `timeout` | Refuses `deliver`, `bestEffortDeliver`, `channel`, `to`, `replyTo`, `accountId`, `replyChannel`, `replyAccountId`, `threadId`, `provider`, `model`, `routing`, `routingScope`, `routingAccount`, `sessionOverrides`, `extraSystemPrompt`, `inputProvenance`, `internalEvents`, `inputSystemEntry*`, `teamChat`, `lane`, `groupId`, `groupChannel`, `groupSpace`, `label`, `uiResponse`, etc. |
| `agent.wait` | `runId`, `timeoutMs` | Exact `AgentWaitParamsSchema` fields. |
| `chat.send` | `sessionKey`, `message`, `attachments`, `idempotencyKey`, `timeoutMs`, `thinking` | Refuses `deliver`, `systemInputProvenance`, `systemProvenanceReceipt`, `uiResponse`, `extraSystemPrompt`, and any target fields. |
| `sessions.send` | `key`, `message`, `thinking`, `attachments`, `timeoutMs`, `idempotencyKey` | Exact `SessionsSendParamsSchema` fields (`key`, not `sessionKey`); checked at the `sessions.send` door before delegating to `chat.send`. |
| `chat.abort` | `sessionKey`, `runId` | Exact `ChatAbortParamsSchema` fields. |
| `sessions.abort` | `key`, `runId` | Exact `SessionsAbortParamsSchema` fields (`key`, not `sessionKey`). |
| `wake` | `mode`, `text` | Exact `WakeParamsSchema` fields. |

On `agent`, `chat.send`, and `sessions.send`, `attachments` is restricted to inline `ChatAttachment` objects carrying only `type`, `mimeType`, `fileName`, and `content` (`PLATFORM_CALLER_INLINE_ATTACHMENT_KEYS`): any reference field such as `workspaceId` or `path` is refused so software cannot pull operator files into an outside turn. `APP_STAMPED_PARAMS`, `APP_REFUSED_PARAMS` (`apps/permissions/index.ts`), and non-`"user"` `chat.appendMessage` roles are also enforced as defence in depth.

## Session ownership, untrusted HTTP system text, abort scope, and turn rate limit

- **HTTP system text stays untrusted (`foldPlatformCallerUntrustedSystemText`):** on `POST /v1/chat/completions` (`openai-http.ts`) and `POST /v1/responses` (`openresponses-http.ts`), software caller `system`/`developer` messages, `instructions`, `fileContext`, and `tool_choice` prompts are folded into the turn's user message wrapped with `wrapExternalContent({ source: "api", sender: actor })`, and `extraSystemPrompt` is never passed into the agent run. Normal shared-token callers keep their existing behaviour.
- **Software only in sessions it started (`checkPlatformCallerSessionAccess`):** on WS `agent`, `chat.send`, `sessions.send`, and HTTP `/v1/chat/completions` and `/v1/responses` (including `x-player-one-session-key` and default fallback sessions), any agent's main session, `global`, `<main>:sentry`, or any key outside the dedicated `agent:<agentId>:software:<id>` namespace is refused `manage-is-a-persons` even when no entry exists yet (preventing software from pre-squatting operator, channel, hook, or `openai-user:*` keys). HTTP default sessions for software use `software:openai` / `software:openresponses` prefixes so `user` stays inside `agent:<agentId>:software:*`. WS `agent` with no `sessionKey` mints a fresh `agent:<agentId>:software:<uuid>` session (and bare `sessionId` without `sessionKey` is refused `manage-is-a-persons`). A new software session is stamped `messageOrigin: "api"` and `startedBy: "software:<actor>"` without overwriting any existing entry; an existing session is allowed only when both stamps match this software actor (and `ownerAuthority !== true`).
- **Abort limited to software's own runs (`canRequesterAbortChatRun`):** both `agent` and `chat.send` record `ownerConnId`, `ownerDeviceId`, and `ownerSoftwareActor` on `chatAbortControllers`. For software callers, `chat.abort` and `sessions.abort` never abort unowned runs or other callers' runs (including operator runs or another software actor's runs), skip `cancelA2aDirectChatTurns`, and do not cascade-abort subagents.
- **Per-caller agent-turn rate limit (`runtime/src/infra/outside-turn-limit.ts`):** software-started agent turns share a per-actor sliding-window cap of 10 turns per 60 seconds across WS (`agent`, `chat.send`, `sessions.send` counted once via `chat.send` delegation) and HTTP (`/v1/chat/completions`, `/v1/responses`). Over limit returns WS `UNAVAILABLE` (`retryable: true`, `retryAfterMs`, `details.code: "rate-limited"`) and HTTP `429` with `Retry-After` (`error.code: "rate_limit_exceeded"`).

## Read-tier conversation isolation and WebSocket event fence (D-1126)

Under the decided D-1126 rule, software sees installation state and **its own conversations only**, on every path (HTTP history reads, WebSocket `READ_SCOPE` methods, and WebSocket event broadcasts):

- **Own-session read check (`checkPlatformCallerSessionReadAccess`):** unlike writes, reads never allow a non-existent session key; the session must already exist in `agent:<agentId>:software:<id>` with `messageOrigin: "api"`, `startedBy: "software:<actor>"`, and `ownerAuthority !== true`.
- **Uniform refusal (no existence oracle):** every denied session read on HTTP (`403`) and WebSocket (`INVALID_REQUEST`) returns `manage-is-a-persons` with the single constant message `"Software callers may only read sessions they started."`, so missing keys, wrong-namespace keys, operator sessions (`agent:main:main`), and another software actor's sessions are indistinguishable.
- **HTTP `GET /sessions/:sessionKey/history` (`runtime/src/gateway/sessions-history-http.ts`) and `POST /tools/invoke` (`runtime/src/gateway/tools-invoke-http.ts`):** `GET /sessions/:sessionKey/history` runs `checkPlatformCallerSessionReadAccess` before the `404` and SSE branches, refusing non-owned or missing sessions with `403 manage-is-a-persons` while allowing the caller's own stamped software sessions (`/sessions/catalog` and `/sessions/:sessionKey/reports` keep `allowGatewayAuth: false`). `POST /tools/invoke` requires an explicit existing software-owned `sessionKey` via `isPlatformCallerOwnedSessionKey` before `openAgentToolDoor`, never defaults to `main`, strips outbound channel/target wire headers for software, and returns the same uniform `403 manage-is-a-persons` for omitted, `"main"`, operator, jailed/public-agent, missing, or other-actor keys.
- **Redactions on kept installation-state reads and events for software callers:**
  - `status` (`commands/status.summary.ts`): clears `queuedSystemEvents` (keeping `queuedSystemEventCount`) and passes `includeAllowFrom: false` for non-admin callers.
  - `health` (`server-methods/health.ts`): redacts top-level and per-agent `sessions.recent`, `sessions.path`, `heartbeat.prompt`, and `idleCompactionFailures` for software callers.
  - `system.resources.status`, `system.resources.events`, and `system.resources.pressure` (`server-methods/system-resources.ts`, `server-broadcast.ts`): redacts `topProcesses[].owner` (sessionKey, runId, raw exec command) and `execReservations[].owner` for software callers.
  - `system.queues.status` (`server-methods/system-queues.ts`): redacts lane names, queue names, and `turns.holds` naming any session other than this software actor's own (`session:<redacted>`).
  - `backup.export.status` and `backup.export.list` (`backup/gateway.ts`, `backup/gateway-paging.ts`): redacts `startedBySessionKey`, `selection.chats`, `exclude.chats`, and chat entries in `added` for software callers.
  - `routing.test` (`server-methods/routing.ts`): refuses any `context.chatSessionKey` or `context.sessionId` that is not an existing software-owned session with the uniform `manage-is-a-persons` read refusal.
- **WebSocket `READ_SCOPE` methods (`PLATFORM_CALLER_READ_METHOD_POLICY` + `platformCallerReadRefusal`):** every `READ_SCOPE` method in `runtime/src/gateway/method-scopes.ts` has an explicit classification (`"keep"`, `"own-session"`, or `"refuse"`), enforced by an exhaustive table test in `runtime/src/gateway/platform-caller.history-reads.test.ts` (any new `READ_SCOPE` method defaults to refused until classified):
  - **`"keep"` (79 methods: installation state with no conversation content):** `health`, `status` (redacts sensitive fields and recent sessions for non-admin), `instance.overview`, `gateway.identity.get`, `platform.upgrade.status`, `signedRequests.status`, `chatMeaning.status`, `system-presence`, `system.resources.*`, `system.queues.status`, `maintenance.tasks.list`, `sessions.cache_status`, `cron.status`, `config.schema.lookup`, `instructions.limits`, `sessions.subscribe` / `sessions.unsubscribe` (delivery fenced in `hasEventScope` to own sessions only), `agents.list`, `agent.identity.get`, `agent.examplePrompts`, `models.*`, `voice.models`, `voicewake.get`, `talk.config`, `tts.*`, `routing.get` / `routing.profiles.list` / `routing.test` / `routing.providers` / `routing.flagships`, `providers.*`, `cooldowns.list`, `pools.list`, `apikeys.list`, `endpoints.list`, `tools.catalog`, `skills.status`, `channels.status`, `channels.ingress.check`, `notifications.channels.list`, `connections.*`, `node.list`, `node.describe`, `usage.status` / `usage.clients` / `usage.cost` / `usage.apiKeys` / `usage.summary`, `project.list`, `project.get`, `teams.list`, `teams.get`, `fold_sources.list`, `memory_accounts.*`, `memory_systems.global_access_get`, `backup.export.status` / `backup.export.counts` / `backup.export.list` / `backup.import.status` / `backup.move.*` / `backup.pull.status`.
  - **`"own-session"` (23 methods: enforced centrally in `handleGatewayRequest`):** `chat.activity`, `chat.deliveryStatus`, `chat.history`, `chat.history.page`, `chat.reports.list` (refuses cross-session listing without `sessionKey` or with `cursor`/`limit`), `cron.callbacks`, `panels.get`, `pins.list`, `routing.session.get`, `session_group.get`, `session_team.get`, `session_team.tree`, `sessions.compaction.get`, `sessions.get`, `sessions.messages.open`, `sessions.messages.subscribe`, `sessions.messages.unsubscribe`, `sessions.preview` (every element of `keys`), `sessions.resolve` (by `key` only; refuses `sessionId`/`label`/`spawnedBy`/`includeGlobal`/`includeUnknown`), `sessions.usage.logs`, `sessions.usage.timeseries`, `ui.cards.get` (also suppresses cards whose stored `card.sessionKey` is not owned by the caller in `runtime/src/ui-cards/rpc.ts`, returning `{ card: null }` so `uiId` probes reveal nothing), and `ui.cards.list`.
  - **`"refuse"` (51 methods: refused `manage-is-a-persons` before the checker):** `chat.queue.held`, `sessions.list`, `sessions.active`, `sessions.usage`, `sidebar.chats.list`, `usage.log`, `logs.tail`, `last-sentry`, `cron.list`, `cron.runs`, `locks.status`, `harnesses.overview.get`, `harnesses.pool.effective`, `harnesses.pool.get`, `engram.coordinator.status`, `engram.queue.list`, `engram.runs.list`, `journal.query`, `context_connections.inspect`, `context_connections.entity_projects`, `context_connections.preview`, `inbox.read`, `arc.tree`, `arc.waiting`, `arc.records.list`, `arc.target`, `shares.list`, `shares.get`, `shares.requests.list`, `shares.sends.list`, `shares.readonly.signin`, `agents.files.list`, `agents.files.get`, `instructions.get`, `skills.notes`, `config.get`, `ui.prefs.get`, `channels.inbound.get`, `project.links.list`, `project.members.list`, `project.membership.get`, `auth.renew`, `backup.export.notes`, `backup.import.items`, `backup.audit.list`, and all `debug.*` (`debug.eventloop`, `debug.forge_search`, `debug.meminfo`, `debug.session.list`, `debug.session.read`, `debug.session.tokenUsage`).
- **WebSocket event broadcast fence (`PLATFORM_CALLER_EVENT_POLICY` + `platformCallerHearsEvent` in `runtime/src/gateway/server-broadcast.ts`):** modeled on `appHearsPayload`, `hasEventScope` checks `platformCallerHearsEvent` for every `platformCaller` connection across both global `broadcast` and targeted `broadcastToConnIds`, failing closed on any unknown event name, and guarded by an exhaustive table test over `GATEWAY_EVENTS`, `listDeclaredEvents()`, and `EVENT_SCOPE_GUARDS`:
  - **`"keep"` (12 installation/ambient events with no conversation content):** `connect.challenge`, `cooldowns.changed`, `health`, `instance.overview.changed`, `platform.upgrade.changed`, `presence`, `shutdown`, `system.resources.posture`, `system.resources.pressure`, `teams.changed`, `tick`, `update.available`.
  - **`"own-session"` (9 session-bound events: delivered only when `payload.sessionKey` passes `isPlatformCallerOwnedSessionKey`):** `agent`, `chat`, `chat.side_result`, `panels.changed`, `session.message`, `session.participants.changed`, `session.tool`, `sessions.changed`, `ui.cards.changed`.
  - **`"fence"` (26 operator/conversation/private/manage events: always dropped for software):** `apikeys.changed`, `apps.changed`, `arc.changed`, `chat.queue.held.changed`, `config.changed`, `contacts.changed`, `contacts.modes.changed`, `cron`, `device.pair.requested`, `device.pair.resolved`, `engram.coordinator.updated`, `exec.approval.requested`, `exec.approval.resolved`, `node.invoke.request`, `node.pair.requested`, `node.pair.resolved`, `notification.web.alert`, `projects.updated`, `routing.event`, `sentry`, `shares.changed`, `talk.mode`, `ui.prefs.updated`, `voice.config.changed`, `voice.dictation.event`, `voicewake.changed`.

## Methods refused by name or prefix before the checker

As a second guard alongside Manage scopes (`operator.admin`, `operator.approvals`, `operator.pairing`), unclassified methods, and the `PLATFORM_CALLER_WRITE_METHODS` allow-list, `isPlatformCallerRefusedMethod` (`runtime/src/gateway/platform-caller.ts`) refuses the following methods by name or prefix with `manage-is-a-persons` **before** calling the registered checker:

- **Diagnostics (`debug.*` prefix across all tiers):** every `debug.*` method, including `debug.eventloop`, `debug.meminfo`, `debug.forge_search`, `debug.session.list`, `debug.session.read` (which is `READ_SCOPE` and accepts a `transcriptFile` path), `debug.session.tokenUsage`, `debug.profile.start`, `debug.profile.stop`, `debug.heapsnapshot`, and any future `debug.*` method.
- **Push registrations and incoming calls (write tier, device-bound):** `push.register`, `push.unregister`, `push.selfTest`, `push.test`, `push.declineCall`.
- **Paired-node command dispatch (write tier, drives the operator's paired machines):** `node.invoke`, `node.pending.enqueue`. Software "Use" does not run commands on paired computers.
- **Belt-and-braces device/node/approval methods (also unreachable via operator role or approvals scope):** `node.invoke.result`, `node.event`, `node.pending.drain`, `node.pending.pull`, `node.pending.ack`, `node.unpair.self`, and all `exec.approval.*` (`exec.approval.list`, `exec.approval.request`, `exec.approval.waitDecision`, `exec.approval.resolve`).
- `ui.cards.get` and `ui.cards.list` remain reachable on the `READ_SCOPE` tier (safe once `connect.device` is absent).

## Owner authority and turn-origin audit

Software callers never hold the owner's authority on any path (D-1126, plan 01 step 6). Enforcement goes through the single owner flag checked at tool dispatch (`TurnOrigin.origin === "operator"`, checked once in `runtime/src/agents/tools/policy/outside-turn-gate.ts` via `runBeforeToolCallHook`, PR `#1081`), with no new per-tool fences. Every software entry marks the caller non-owner (`fromSoftware: true` / `senderIsOwner: false` / `ownerAuthorized: false`) and stamps the turn's origin as `"api"`, so `#1081`'s dispatch gate refuses non-allowlisted tools (and `createPlayerOneCodingTools` drops `ownerOnly` tools) even when software writes into an owner-stamped session or starts a queued turn, flow run, or wake.

One central helper in `runtime/src/gateway/platform-caller.ts` (`platformCallerSenderFields`, `isPlatformCallerClient`, `resolvePlatformCallerHttpInputProvenance`) produces the non-owner connection mark (`fromSoftware: true`), the non-owner `MsgContext` overrides (`CommandAuthorized: false`, `SessionOwnerAuthority: undefined`, `SenderIsSoftware: true`), the `"api"` provenance (`kind: "external_user"`, `sourceChannel: "platform-caller"`, `origin: "api"`), and `textMayCommand: false`, and `runtime/src/agents/session-owner-authority.ts` (`connectionCarriesOwnerAuthority` and `resolveSessionOwnerAuthority`) treats `connection.fromSoftware === true` as non-owner before `ownerTurnAuthorized`, connection scopes, and the `session-stamp` arm.

### Reachable by a software platform caller (with Use / `operator.write`)

| Path / site | What sets or derives authority / origin | How software is kept non-owner and off `"operator"` origin | Proof test (through `#1081` dispatch gate) |
| --- | --- | --- | --- |
| `POST /v1/chat/completions` (`runtime/src/gateway/openai-http.ts`) | `resolveOpenAiRequestExecutionContext` sets `senderIsOwner` and `inputProvenance`. | `authorizeGatewayRouteBearerRequestOrReply` -> `handleGatewayPostJsonEndpoint` returns `platformCaller: { actor }`; `resolveOpenAiRequestExecutionContext` sets `senderIsOwner: false` and `inputProvenance: resolvePlatformCallerHttpInputProvenance(...)` (`origin: "api"`, bypassing `hasActiveVoiceCall`). | `runtime/src/gateway/platform-caller.owner-authority.test.ts` (`POST /v1/chat/completions` -> `readTurnOrigin` -> `runBeforeToolCallHook` / `outside-turn-gate`). |
| `POST /v1/responses` (`runtime/src/gateway/openresponses-http.ts`) | `runResponsesAgentCommand` sets `senderIsOwner`; `handleOpenResponsesHttpRequest` sets `inputProvenance`. | `authorizeGatewayBearerRequestResultOrReply` -> `handleGatewayPostJsonEndpoint` returns `platformCaller: { actor }`; both non-streaming and streaming calls pass `senderIsOwner: false` and `resolvePlatformCallerHttpInputProvenance(...)` (`origin: "api"`, bypassing `hasActiveVoiceCall`). | `runtime/src/gateway/platform-caller.owner-authority.test.ts` (`POST /v1/responses` -> `readTurnOrigin` -> `runBeforeToolCallHook` / `outside-turn-gate`). |
| `POST /tools/invoke` (`runtime/src/gateway/tools-invoke-http.ts`, `agent-tool-door-invoke.ts`) | `ownerAuthorized = authResult.method === "token" \|\| authResult.method === "password"` passed into `invokeAgentDoorTool` -> `runBeforeToolCallHook({ enforceOutsideTurnGate: true })`. | `authResult.method` is `"platform-caller"`, so `ownerAuthorized` is `false` and `#1081`'s dispatch gate (`checkOutsideTurnToolCall`) refuses non-allowlisted tools with `403 outside_turn`. | `runtime/src/gateway/platform-caller.tools-invoke.test.ts` (real `handleToolsInvokeHttpRequest` + unmocked `outside-turn-gate` refuses owner-only tool with `403 outside_turn`). |
| WS `agent` (`runtime/src/gateway/server-methods/agent.ts`) | Two `resolveSessionOwnerAuthority` calls (including `session-stamp` arm against `entry?.ownerAuthority`), `textMayCommand`, and `inputProvenance`. | `ownerAuthorityConnection` spreads `platformCallerSenderFields(client).ownerConnection` (`fromSoftware: true`), blocking `session-stamp` and `ownerTurnAuthorized`; `textMayCommand` is `false`; `inputProvenance` is stamped `{ kind: "external_user", sourceChannel: "platform-caller", origin: "api" }`; wire-supplied `origin` / `inter_session` / `localAuthor` are already refused. | `runtime/src/gateway/platform-caller.owner-authority.test.ts` (WS `agent` into an `ownerAuthority: true` session -> `readTurnOrigin` -> `runBeforeToolCallHook` / `outside-turn-gate`). |
| WS `chat.send`, `sessions.send`, `sessions.steer` (`runtime/src/gateway/server-methods/chat.ts`, `sessions.ts`, `auto-reply/command-auth.ts`, `auto-reply/reply/agent-runner.ts`) | `resolveSessionOwnerAuthority` (with `session-stamp`), `MsgContext` -> `auto-reply/command-auth.ts` (`resolveSessionOwnerAuthority` + `isOwnerForCommands`), and `agent-runner.ts` (`steerEligible`). | `chat.ts` spreads `platformCallerSenderFields(client)` into `resolveSessionOwnerAuthority`, `turnProvenance` (`origin: "api"`), and `MsgContext` (`CommandAuthorized: false`, `SessionOwnerAuthority: undefined`, `SenderIsSoftware: true`). `command-auth.ts` passes `fromSoftware: true` and returns `isOwnerForCommands: false` even on slash commands into an owner-stamped session. `agent-runner.ts` refuses mid-turn steer when `SenderIsSoftware === true`. `sessions.send` and `sessions.steer` delegate to `chat.send` with the same `client`. | `runtime/src/gateway/platform-caller.owner-authority.test.ts` (WS `chat.send` + `resolveCommandAuthorization` slash-command path into an `ownerAuthority: true` session -> `readTurnOrigin` -> `runBeforeToolCallHook` / `outside-turn-gate`). |
| WS `chat.appendMessage` with `startTurn: true` (`runtime/src/gateway/server-methods/chat-append.ts`) | `hostedOwner` (`deliverA2aHostedOwnerSessionInput` + `A2A_HOSTED_OWNER_PROVENANCE`) and queued `sessionInput.deliver` rows re-entering `agent` on the runtime's internal client. | Software sets `hostedOwner = false` (never uses the hosted-chat owner door) and spreads `platformCallerSenderFields(client).queuedInput` (`inputProvenance` with `kind: "external_user"`, `sourceChannel: "platform-caller"`, `origin: "api"`), so the queued turn suppresses `session-stamp`, sets `textMayCommand: false`, and resolves `origin: "api"`. | `runtime/src/gateway/platform-caller.owner-authority.test.ts` (`chat.appendMessage` `startTurn: true` queued provenance -> `resolveSessionOwnerAuthority` + `readTurnOrigin` -> `outside-turn-gate`). |
| WS `chat.compact` (`runtime/src/gateway/server-methods/chat-compact.ts`) | `isOperatorCompactClient` (`connectionCarriesOwnerAuthority`) and `compactWithSeparateCompactor` (`senderIsOwner` passed to `compactEmbeddedPiSession`). | `isOperatorCompactClient` spreads `platformCallerSenderFields(client).ownerConnection` (`personsOwnChat = false`, `turnContext = UNKNOWN_TURN_USE_CONTEXT`), and `compactWithSeparateCompactor` passes `senderIsOwner: params.personsOwnChat` (`false` for software). Compaction runs `session.compact()` (LLM summary only, no tool dispatch); `senderIsOwner` only shapes tool schemas built for token-budget accounting. | `runtime/src/gateway/platform-caller.owner-authority.test.ts` (`chat.compact` passes `senderIsOwner: false` and `UNKNOWN_TURN_USE_CONTEXT` for a software caller). |
| WS `flow.runs.start` / `flowdown.startRun` (`runtime/src/gateway/player-one-registrations/flowRuntimeGateway.ts`) | `gatewayRuntimeParams` -> `flowRunStarterOrigin` (`flow_runs.starterOrigin`, which caps an operator-built flow's run origin). | `gatewayRuntimeParams` checks `isPlatformCallerClient(client)` alongside `isNonOwnerApiKeyClient(client)` and injects `__starterOrigin: "api"`, so software starting an operator-built flow cannot borrow the flow's `"operator"` origin. | `runtime/src/gateway/platform-caller.owner-authority.test.ts` (`gatewayRuntimeParams` + `flowRunStarterOrigin` yields `"api"` -> `outside-turn-gate`). |
| WS `wake` (`runtime/src/gateway/server-methods/cron.ts`, `gateway/server-cron.ts`, `infra/sentry-runner.ts`, `auto-reply/reply/session-system-events.ts`) | `cronHandlers.wake` -> `enqueueSystemEvent` -> `runSentryOnce` heartbeat/exec-event turn or the operator's next `chat.send` drain on `agent:main:main`. | `cronHandlers.wake` passes `origin: "api"` when `isPlatformCallerClient(client)`; `server-cron.ts` omits `runAuthority: "owner"` for outside origins; `sentry-runner.ts` stamps the most outside pending event origin onto both plain heartbeat and exec-completion `InputProvenance` so the woken turn resolves `origin: "api"`; and `session-system-events.ts` renders any non-operator-origin event as `System (untrusted):` rather than trusted `System:` when drained into an operator turn or heartbeat. | `runtime/src/gateway/platform-caller.owner-authority.test.ts` (`wake` stamps `origin: "api"` -> `drainSystemEventsEntry` renders `System (untrusted):` in operator turn and exec-completion heartbeat + `readTurnOrigin` -> `outside-turn-gate`). |
| WS `prompt-config.assemble` (`runtime/src/agents/prompt-config/assemble.runtime.ts`) | Calls `runEmbeddedPiAgent({ senderIsOwner: true, ownerAuthoritySource: "connection", promptDryRun: true })`. | Dry-run prompt preview only (`promptDryRun: true`): returns the assembled prompt before any model call or tool dispatch. No turn runs and no tool can be dispatched. | Documented; read-only dry run with no model or tool execution. |

### Not reachable by a software platform caller (or scope-fenced to `false`)

| Site | Why software cannot gain owner authority here |
| --- | --- |
| `runtime/src/gateway/voice-call-owner-authority.ts` (`stampCallOwnerAuthority`), `runtime/src/voice/call-starter-origin.ts`, `runtime/src/gateway/server-methods/voice-dictation.ts`, `runtime/src/gateway/server-methods/agent.ts:887`, `runtime/src/gateway/server-methods/chat.ts:1504` | Decide strictly from `connectionCarriesOwnerAuthority` (no `session-stamp` arm). Software never receives `operator.admin` and additionally carries `fromSoftware: true` (and `client.internal` is defined on the harness chat gates). |
| `runtime/src/apps/app-session-rpc.ts` (`apps.session.mint`) | Refused by `isOperatorCaller(client)` (`false` for `platformCaller`) and `connectionCarriesOwnerAuthority({ scopes })` (`false`). |
| `runtime/src/gateway/player-one-http/handler.ts` (`/__jobs__/*`, Vault admin) | Uses its own operator UI / `paired.json` auth (`checkBearerAuth`), not `authorizeHttpGatewayConnect`; rejects platform JWTs with `401`. |
| `runtime/src/gateway/boot.ts`, `runtime/src/cron/isolated-agent/run.ts`, `runtime/src/gateway/server-node-events.ts` | Internal runtime boot, scheduled-job executor, and node-event paths; not callable over HTTP or WS by software. |
| `runtime/src/voice/telephony/resolver.ts` | Reached only with a `phone-line` `ek_` API key (`kind: "phone-line-key"`), never a `platform-caller` JWT. |
| `runtime/src/mcp-server/*` (`/mcp`) | Requires `ek_` API keys (`allowGatewayAuth: false`); rejects platform JWTs. |
| `runtime/src/commands/agent.ts` (`opts.senderIsOwner ?? true`) | CLI / internal default only; every HTTP and WS software entry path passes explicit `senderIsOwner: false`. |
