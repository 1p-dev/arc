# `instance.overview`: one gateway read of what an instance is

Date: 2026-09-06. Built for the Sidekick companion's Connections page, per the operator ruling in an internal plan: centralise the instance facts in one gateway method, because the companion, the browser extension and the chat windows all need the same ones.

## What it returns

`{ server: {version, commit?, builtAt?, uptimeMs, bootedAtMs}, site: {name, accentColor?, hasLogo}, agents: [{id, name?, isDefault, avatarUrl?, sessions:{count}, heartbeat?}], sessions: {count}, models?: {default?}, user?: {id, username} }`.

Nothing in it is computed here. The agent roster is the slim health snapshot the hello frame already carries (`toSlimHealth`), the avatar URLs come from `listAgentsForGateway` so they are byte-identical to `agents.list`'s, the counts and default model are `status`'s, and the site fields are the ones `/__branding__` serves. Implemented in `runtime/src/gateway/server-methods/instance-overview.ts`.

## The first method both gateway roles may call

The companion connects as a `node`, the web client as an `operator`. `isRoleAuthorizedForMethod` was a strict either/or: a method in `NODE_ROLE_METHODS` answers nodes and nobody else, everything else answers operators only. Putting a shared read into `NODE_ROLE_METHODS` would therefore have taken it away from operators, which is the opposite of what was wanted.

The fix is a second, deliberately tiny set: `DUAL_ROLE_METHODS` in `runtime/src/gateway/method-scopes.ts`, checked before the other two in `role-policy.ts`. The closed node set is untouched, so `agents.list` and the rest stay operator-only. `instance.overview` is also classified READ in `METHOD_SCOPE_GROUPS`, so a read-only operator token can call it.

## Event delivery split

Live updates go out as `instance.overview.changed`. A node receives it only after calling `instance.overview` at least once on its current connection.

`instance.overview.changed` carries a READ guard in `EVENT_SCOPE_GUARDS` for operator clients; node watchers receive updates via the explicit per-watcher fan-out in `server-maintenance.ts`. Regression test: `runtime/src/gateway/server-broadcast.instance-overview.test.ts`.

## Watchers, triggers and coalescing

`runtime/src/gateway/server/instance-overview-events.ts` holds the watcher set (keyed by nodeId, cleared in the same place node subscriptions are cleared on disconnect, so the watch is genuinely per-connection) and the coalescing trigger. Leading edge, then at most one event per 2 s.

`createInstanceOverviewEmitter` fingerprints the payload's material fields and sends nothing when they match the last event, so triggers can fire on suspicion alone. `uptimeMs` is outside the fingerprint on purpose: it moves every build, and including it would have made every health refresh "a change" and turned the trigger into a 30-second timer that coalesced nothing.

Two triggers, because there is **no dedicated agent-identity-changed event in the gateway** (searched for one; `agents.changed` does not exist, and the UI has always refreshed agent state off `config.changed`):

- the health refresh in `server-maintenance.ts`, which is where the roster changes appear; and
- the config reload in `server-reload-handlers.ts`, called for every applied reload rather than only the hot ones, because an identity edit can land in the dynamic-read path and never reach `hotReasons`.

Gateway start needs no event: the hello frame already carries the snapshot.

## `user` needed a link that did not exist

There was no way to get from a gateway connection to a signed-in user. `PairedDevice` has no `userId`, and the Player One auth service could map a token to a device but not a device to a user.

The link that does exist: the browser signs in with the same Ed25519 device id it later presents on the gateway handshake (`SetupForm.tsx` passes `loadOrCreateDeviceIdentity().deviceId` to `/api/auth/login`, and the service already keeps `deviceTokens: Map<deviceId, token>`). So `getUserByDeviceId` on `PlayerOneAuthService` is a lookup over state it already holds, and it goes through `validTokenRecord` so an expired session stops naming its user.

Reaching the service was the other half: the process singleton was a module-local in `server-runtime-state.ts`, so the only way to it was importing the whole HTTP/WS runtime graph. It now lives in `runtime/src/gateway/player-one-auth-process.ts`, which also exposes `peekProcessPlayerOneAuthService` — a peek that never constructs the service, because construction seeds a user from the environment and a read-only caller must not be the thing that brings an auth service into existence.

`user` is omitted for node connections unconditionally (a companion is a computer, not a person), and omitted for operators with no live sign-in behind the device, which is normal for direct-mode and CLI clients.

## Two deliberate deviations from the brief

- **The event carries no `user`.** One fan-out reaches many connections and that field differs per connection. It stays on the method's reply. The event is otherwise the same payload.
- **`getStatusSummary({ includeSensitive: true })`, then two scalars copied out by hand.** The redacting projection blanks `sessions.defaults.model` along with the session store paths and the recent-session detail, so `includeSensitive: false` would have made `models` permanently absent. The paths and the detail are what the redaction protects; a default model name is already a READ through `models.list`, and neither of the two values copied out is a path or a secret.
