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
- On WebSocket connect when a checker is registered: if `auth.platformToken` is presented alongside another credential (`not-alone`) or the address is rate-limited (`rate-limited`), it is refused first as today. If a `device` block and the device verifier are present, the device verifier runs first; if it accepts the token, the person's device path runs untouched. Only when the device verifier refuses the token as `invalid` (or when no `device` block is present, since software has no Sidekick device keypair) does the token go to the registered software checker.
- On HTTP bearer calls when a checker is registered: gateway shared token/password, local runtime capability tokens, and `ek_` API keys are checked first as today (without recording a shared-secret rate-limit failure on valid software tokens). Only when a presented JWT bearer token does not match those does it enter the platform caller tier gate and checker.

## Attribution and operator-guard scope

- `runtime/src/gateway/connection-user.ts`: returns `{ id: actor, username: actor, role: "software", createdAt: "", isSeedUser: false }` for `client.internal.platformCaller` without consulting the person roster or `getUserByDeviceId`. Software connections never call `signInPlatformTokenUser` and never pair or bind a device record.
- `runtime/src/gateway/operator-chat-connection.ts`: one-line guard (`if (client?.internal?.platformCaller) return false;`) — authorisation, not just attribution: without it, a software WS client declaring a chat UI `client.id` would pass `isOperatorChatConnection` on read/write RPCs.
- `runtime/src/gateway/server-methods/agent-config-writer.ts`: one-line guard (`if (client?.internal?.platformCaller) return false;` in `isOperatorCaller`) — authorisation, not just attribution: without it, a software WS client declaring any `client.id` other than `gateway-client` would pass `isOperatorCaller` on operator-only read/write RPCs (such as `apps.session.mint`, `shares.create`, and `arc.tree`).
- Software WS connections cap `connect.scopes` to `["operator.read", "operator.write"]`, clear `connectParams.auth` immediately after handshake, hold the raw token only inside an opaque closure cleared on socket close (never logged or serialized), and close with `4401` (`platform-token-expired`) at `platformTokenDeadlineMs(expiresAtMs)`.
