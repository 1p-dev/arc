# Companion renewal key: a signed-in companion stays signed in

Runtime session, 2026-09-11, commit 290cf6a55 on main.

## The problem

Sidekick signs in through the browser. `POST /api/auth/device-exchange` handed it two single-use bootstrap tokens: a node one it spends on its own gateway connect, and `operatorBootstrapToken` for the first chat window's web client, seeded into `localStorage` under `oc:gateway`. Both expire ten minutes after they are minted (`DEVICE_BOOTSTRAP_TOKEN_TTL_MS` in `runtime/src/infra/device-bootstrap.ts`), and the session tokens `InMemoryPlayerOneAuthService` issues live in memory only, so they die with the gateway process. A person who opened their first chat later than that window, a web view whose storage had been cleared, or a restarted runtime all landed on the login form, and nothing short of a fresh browser sign-in could mint a way back in.

## The ruling and the shape of the fix

Operator ruling, 2026-09-11: once a connection is signed in it stays signed in until the person signs out or the device is removed. A platform fix, not a workaround. That means the renewal authority has to be persisted (it must survive a gateway restart) and bound to the companion's device pairing (so removing the device removes it).

A companion renewal key is `crk_` plus 32 random bytes in base64url. Only its SHA-256 digest reaches disk, in `devices/companion-keys.json` beside `bootstrap.json` and `device-codes.json` under the state directory, with `{userId, deviceId, createdAtMs, lastUsedAtMs}`. Store: `runtime/src/infra/companion-keys.ts` (`issueCompanionKey`, `lookupCompanionKey`, `revokeCompanionKey`, `revokeCompanionKeysForDevice`), which uses the same `resolvePairingPaths` / `readJsonFile` / `writeJsonAtomic` / `createAsyncLock` family as `device-bootstrap.ts`.

One live key per device. Issuing for a device drops every record naming that device, whoever signed in, so a shared computer never leaves a previous sign-in holding renewal authority over it.

## The wire contract other work codes against

- `POST /api/auth/device-exchange` answers `{gatewayUrl, user: {id, username}, bootstrapToken, bootstrapRole: "node", operatorBootstrapToken, companionKey}`. `companionKey` is present only when the request named a `deviceId`: a key with no pairing behind it would be a credential nothing could revoke. A store failure logs a warning and omits the field rather than failing an exchange whose code is already spent.
- `POST /api/auth/companion/bootstrap`, bearer is the key, optional `{role}` resolved by the existing `resolveBootstrapRole`. 200 `{bootstrapToken, bootstrapRole, gatewayUrl, user: {id, username, role}}`; 400 `{error: "Invalid request"}` for a bad role, checked before the key exactly as refresh does; 401 empty for no, unknown, revoked or orphaned key; 503 `{error: "Bootstrap unavailable"}` when nothing can be minted.
- `POST /api/auth/companion/logout`, bearer is the key. 200 `{revoked: true|false}`, 401 with no bearer.

## What takes the key away

Companion sign-out; `device.pair.remove` and `device.token.revoke` in `runtime/src/gateway/server-methods/devices.ts`, whether or not the removal revokes, through `peekProcessPlayerOneAuthService()?.revokeCompanionKeysForDevice(deviceId)` (the peek never constructs a service, so a process that never started one has no store to clear either); and the admin route `POST /api/devices/:id/revoke`. Each logs the count as `companionKeys=<n>`.

`crk_` also joined the redaction dictionary in `runtime/src/logging/redact.ts`, beside `ek_`, `uat_` and `fold_`.

## Notes for whoever continues this

- The companion side is not written yet. Sidekick has to store the key, call `companion/bootstrap` whenever it needs a bootstrap token for a chat window or a reconnect, and call `companion/logout` on sign-out.
- A key whose user record was deleted resolves to nothing: the roster decides, not the store.
- Test proving the core claim: "outlives the process that issued it" in `runtime/src/gateway/player-one-auth-http.test.ts` builds a second service over the same base directory, which has no sessions at all, and renews on the key alone.
