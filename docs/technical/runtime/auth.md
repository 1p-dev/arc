# Auth, devices and API keys

This page explains how [Your installation](https://docs.1p.dev/parts/your-installation/) works out who is calling.

Three very different callers reach the same runtime: a browser with the web UI open, a paired device such as a companion app or the command line, and an external application calling the LLM endpoint over plain HTTP. Each proves itself differently, is stored and revoked elsewhere, and ends up entitled to a different set of calls. This page answers what the proof is in each case, and what it buys.

## The three identities

| Caller | What it presents | Where its secret lives | How it is revoked |
|---|---|---|---|
| The operator's browser | A signed connect frame plus a runtime-issued device token | `localStorage` in that browser profile | Admin > Devices (`/admin/devices`), or `device.token.revoke` |
| A paired device | The same signed frame, under role `operator` or `node` | That device's own state directory | The same |
| An external application | A bearer API key on an HTTP request | Wherever that application keeps secrets | Admin > API keys (`/admin/api-keys`), or `apikeys.revoke` |

Beneath all three sits the installation credential, `gateway.auth`, which decides whether a shared secret is required at all. Its `mode` is `none`, `token`, `password` or `trusted-proxy`, and a token may come from config or from `PLAYER_ONE_GATEWAY_TOKEN`. Tailscale header identity is accepted on the WebSocket control-UI surface and deliberately not on plain HTTP (`authorizeHttpGatewayConnect` against `authorizeWsControlUiGatewayConnect` in `runtime/src/gateway/auth.ts`). Failed attempts are counted per client IP under separate scopes for shared secrets, device tokens, API keys and hooks, so failures against one class cannot lock out another. The defaults are ten failures in a minute and a five-minute lockout, with loopback exempt.

## One browser connect, step by step

The clearest way into the model is to follow one browser opening the web UI for the first time.

1. The browser opens a WebSocket, and the runtime answers with a `connect.challenge` event carrying a nonce.
2. The browser loads or generates an Ed25519 keypair, held in `localStorage` under `agency-device-identity-v1`. The device id is the SHA-256 hex digest of the raw public key, so a fresh browser profile is always a new device.
3. It signs a pipe-delimited payload built by `runtime/src/gateway/device-auth.ts`: the device id, the client id and mode, the role, the requested scopes, the signing timestamp, the credential presented and the nonce. The runtime verifies the `v3` payload, which also covers platform and device family, and falls back to the older `v2` payload the current web UI still signs.
4. It presents exactly one credential: a stored device token if it has one, otherwise a bootstrap token from the runtime's own auth API at login or refresh (`/api/auth/login`, `/api/auth/refresh`). The shared installation token is never handed to a browser.
5. The runtime checks the signature, and rejects a timestamp more than two minutes out or a nonce it did not issue.
6. It then looks the device up. With no pairing record, a request is written to `devices/pending.json` and lives for five minutes. A connection that authenticated with a bootstrap token is auto-approved on the spot, because that token is itself proof of authorisation: single-use, expiring after ten minutes, and bound to the role and scope profile it was issued for.
7. On approval the pairing moves to `devices/paired.json`, the runtime mints a per-role device token, and the `hello` response carries it back. The browser stores it under `player-one-device-auth` and uses it on every later connect, so a bootstrap token is needed once per device rather than once per session.

## Bootstrap profiles and the role parameter

A bootstrap token carries a profile, and the profile decides what the device redeeming it becomes. Two exist, one per gateway role. `operator` carries the five operator scopes and is what a browser has always been given. `node` carries no scopes at all and is what a companion pairs with, the desktop application and the browser extension included; it is the same profile a pairing setup code issues.

Both `/api/auth/login` and `/api/auth/refresh` accept an optional `role` field, `"operator"` or `"node"`. Absent means `operator`, so existing clients are unaffected. Any other value is a 400 and mints nothing. The response echoes the profile back as `bootstrapRole`, which is how a client that asked for `node` tells a runtime that honoured the request from an older one that ignored the field and returned an operator bootstrap.

Redemption is bound to the exact profile the token was issued for. The connect frame's role and scopes are compared against it, and anything else is refused as `bootstrap_token_invalid`, so a node bootstrap presented on an operator connect fails outright rather than pairing with fewer privileges. That is what the node profile rests on: a companion's credential cannot carry operator scope, whatever it asks for at connect time.

The session token these two calls return is per user and per device, not per role. It binds the user record and the optional `deviceId`, and nothing about the profile an earlier call asked for, so a session may mint either role on refresh. That is deliberate, and it is what lets one sign-in cover both a companion's node pairing and the chat windows it later opens as an operator.

The web UI refreshes its session on every page load, and every tab of one browser shares that token in `localStorage`. Because a refresh spends the token it presents, two tabs loading at once used to present the same token, and the loser's 401, like any failed refresh, cleared the shared token and signed every tab out (#892). Tabs now take turns under a Web Lock, `player-one:auth-session-refresh`: each re-reads storage once it holds the lock, and a tab that finds a newer token takes it up instead of presenting a spent one. A browser without Web Locks watches storage for a sibling's token for up to three seconds instead. Only a 401 ends the session, and only once the tab has re-read storage and found no newer token; it clears the stored credentials for every tab. Any other failure, whether a network error, a 5xx, another status or a wait of more than fifteen seconds for the lock, leaves the session as it was, since the device token still carries the connection (`ui/src/gateway/sessionRefresh.ts`).

The session also slides while the browser is in use. A session token lives 24 hours from issue (`PLAYER_ONE_AUTH_TOKEN_LIFETIME_MS` in `runtime/src/gateway/player-one-auth-service.ts`), and no configuration changes that. Login and refresh report the lifetime as `expiresInMs` (`sessionLifetimeMs` on the auth service), and the browser stores when its token was issued and when it lapses, on its own clock. An open tab renews the session through the same lock once 80% of that lifetime has passed, checking every minute and whenever the tab gains focus or comes back into view, so a laptop that slept renews when its tab is next shown. A tab renews only if somebody has used it since the session was last issued, by a click, a key press or bringing it back into view, and a page load does not count, so a session nobody touches still lapses a day after it was last issued. A renewal refused with 401 signs the tab out and disconnects it; any other failure keeps the session and is retried after one minute, doubling to fifteen. A token stored without its issue and expiry times is never renewed by an open tab, only refreshed by the next page load.

One limit is worth knowing before building on the node profile. A node pairs with no scopes, and the pairing record stores an empty scope list as absent rather than empty, so the approved scope baseline reads as missing and every later check against it fails closed. A node device therefore receives no device token in its `hello` response and cannot authenticate with the token its pairing did mint, so it needs a fresh single-use bootstrap on every connect.

## Browser sign-in for a companion

A desktop companion never hosts a login of its own. It sends the user to their own instance in their own browser, and collects the result on a loopback listener, so the password, the password manager and any single sign-on the instance adopts later all stay on the one origin that owns them. The Chromium extension takes the same path, being a companion whose computer is a browser.

The companion starts a listener on `http://127.0.0.1:<random port>/callback`, generates a state nonce and a PKCE verifier, and opens `https://<instance>/connect-device?state=..&code_challenge=..&redirect_uri=..&device=<computer name>&platform=windows|macos|linux`. That page is an ordinary page of the web UI, so an unauthenticated visit meets the normal login form at the same URL and the query survives it. It shows the computer's name, one line saying that approving lets agents on this instance reach that computer under the mode chosen in the companion, and Approve and Cancel. The page only ever navigates to a redirect the rules below allow, whatever the query says.

An extension cannot listen on a loopback port. Its first sign in called `chrome.identity.launchWebAuthFlow`, which opens the same page in an ordinary browser window and intercepts the redirect to `https://<extension id>.chromiumapp.org/` itself: the browser reserves that name for the extension whose id it spells, never puts the request on the network, and the name resolves nowhere if one ever escaped. So the approval accepts that one further shape and nothing looser: `https` only, a host of exactly 32 characters of `a` to `p` followed by `.chromiumapp.org`, no port, no credentials, no query and no fragment, with the path free. A deeper subdomain, `chromiumapp.org` itself, a look-alike such as `chromiumapp.org.evil.test`, and plain `http` are all refused, because this check is the whole of the open-redirect guard: the page navigates to whatever passes it carrying a live authorisation code, and whoever composed the request also chose the PKCE challenge. Such a request names `platform=browser`, and the page says it is a browser extension and shows the id the browser holds that address for, which is the one part of the request the browser itself vouches for.

Since 2026-09-20 the extension opens the page in an ordinary tab instead, where the person's cookies and password manager are, and asks to be sent back to this instance's own `/connect-device` with the code in the query. That third shape is accepted only when a request header says which origin this instance is (`Origin`, or `Host` with `X-Forwarded-Proto`), and only as exactly that origin and path with no query or fragment of its own, so the code lands on the origin that issued it and no redirect leaves the instance (`isSelfReturnUri` in `runtime/src/gateway/player-one-auth-http.ts`). The page shows one line while the extension reads the code from the tab it opened and closes it.

`POST /api/auth/device-code` is the approval. It needs the session bearer, and takes `{state, codeChallenge, redirectUri, deviceName, platform}`: a state of 16 to 128 base64url characters, an S256 challenge of exactly 43, a redirect that is either plain `http` on `127.0.0.1` or `localhost`, the extension address above, or this instance's own `/connect-device`, a trimmed device name of 1 to 64 characters, and one of `windows`, `macos`, `linux` or `browser`. Anything else is a 400 and stores nothing. It answers `{code}`, 32 random bytes in base64url, and stores a record beside the bootstrap tokens in `devices/device-codes.json` under the state directory, holding the approving user, the state, the challenge, the redirect and the device. Codes live five minutes and are single use. The browser then leaves for `<redirect_uri>?code=..&state=..`, or `<redirect_uri>?error=access_denied&state=..` if the user cancelled.

`POST /api/auth/device-exchange` is the redemption, and carries no bearer at all: possession of the code and the verifier is the proof. It takes `{code, codeVerifier, deviceId}` and answers `{gatewayUrl, user: {id, username}, bootstrapToken, bootstrapRole: "node", operatorBootstrapToken, companionKey}`, the same two bootstrap profiles a login mints, so one sign-in covers both the companion's node pairing and the chat windows it opens later. `companionKey` is the renewal key described below, and it is present only when the request named a `deviceId`. A match spends the code before the tokens are minted. A wrong verifier costs the code one of three attempts and burns it on the last, and a bad code, a wrong verifier, a replay and an expiry all answer the same 400, so a caller learns only that the attempt bought nothing.

Both calls are validated again on the runtime side whatever the page did, and the redirect rules are duplicated in the UI only because the page performs the navigation itself. The redirect is not presented again at the exchange and is not compared there: a code is tied to its destination by being delivered only there, and to its holder by PKCE, so one extension cannot redeem the code issued to another.

## Companion renewal key

A signed-in companion stays signed in until the person signs out of it or the device is removed. The renewal key is what makes that true.

Both bootstrap tokens the exchange hands back are single use and expire ten minutes after they are minted, and a session token is bound to one browser device and expires within the day. (Until 2026-09-20 a session also died with the gateway process, which meant every deploy signed every open browser out without saying so; sessions are mirrored to `devices/auth-sessions.json` as digests now and are restored at boot.) Between them they could not answer for a chat window opened an hour later, a web view whose storage had been cleared, or a runtime that had restarted, and the person met the login form again with nothing able to mint them a way back in. The renewal key is the persisted authority that answers instead.

It is a `crk_` prefix followed by 32 random bytes in base64url, and only its SHA-256 digest is written to disk, in `devices/companion-keys.json` beside the bootstrap tokens and the device codes under the state directory. Each record holds the user, the device id it is bound to, and when it was created and last used, so the file is worth nothing to whoever reads it and an operator can still see which companions are live. A device holds one key at a time: signing in again from the same computer retires the previous one, whoever signs in.

`POST /api/auth/device-exchange` is what mints it, as part of the browser sign-in above, and only when the companion named a `deviceId`: a key with no pairing behind it would be a credential nothing could revoke.

Two routes take it as the bearer. `POST /api/auth/companion/bootstrap` mints a fresh single-use bootstrap token, taking the same optional `role` field as login and refresh, and answers `{bootstrapToken, bootstrapRole, gatewayUrl, user}`. An invalid role is a 400 before the key is looked at; an unknown, revoked or expired-user key is a 401 with no body, whatever went wrong. `POST /api/auth/companion/logout` revokes the key and answers `{revoked}`. That is the whole surface: possession of a key buys a bootstrap token for the user it names, and nothing else.

Everything that takes a device away takes its key with it. Signing out of the companion revokes it directly; `device.pair.remove` and `device.token.revoke` revoke it whether or not the removal was a revocation, which covers the Devices page and the command line; and the admin route `POST /api/devices/:id/revoke` does the same alongside the session it kills. A removed computer therefore keeps no authority to mint itself a new connection, which is the property the ten-minute bootstrap window gave for free and this key has to earn.

## A browser session is a device, not a login

Calling this a session is convenient and slightly wrong. What the browser holds afterwards is a device credential, not a session cookie. Signing out clears the stored device token so a shared machine is genuinely de-authorised, and the next login pairs again from a fresh bootstrap token. Two profiles on one laptop are two devices with two revocable tokens, and an automated browser that starts from a fresh profile each run is a new device every time.

## Paired devices

Every WebSocket client presenting a device identity lands in the same store: `devices/pending.json`, `devices/paired.json` and `devices/revoked.json` under the state directory. A device carries a role, `operator` or `node`, and one token per role, and each token's scopes stay within the baseline approved at pairing, so a rotation cannot widen them. `device.pair.list` strips raw token values and returns per-role summaries.

Three properties matter before touching this store.

**Revocation is permanent and immediate.** `device.token.revoke` and `device.pair.remove` both close the device's live socket with WebSocket code 1008 rather than waiting for a reconnect, and revoking adds the device id to a denylist that is never cleared. A revoked browser cannot silently re-pair with a fresh bootstrap token: it has to generate a new identity, which is a new device id.

**One pairing is reserved.** The runtime's own identity, at `identity/device.json` under the state directory, is what internal loopback clients use to dispatch work. `device.pair.list` marks it `reserved: true`, `device.pair.remove` and `device.token.revoke` refuse it server-side, and the Devices page shows it as `Player One Internal Network` with no revoke control. The server-side refusal is the real guard: a UI-only filter would miss older clients, and revoking this record breaks sub-agent dispatch.

**Identity means possession of a private key, and nothing else.** Devices are never deduplicated by display name, platform or IP address, because a name can belong to a legitimate automation client. Recognising two rows as one computer is what `machineId` is for, below, and it never acts on its own: a person still approves every pairing.

Beside the display name, platform and device family a connect frame carries, a client may claim `client.hardware`: the machine itself in one phrase, `MacBook Air (Mac15,12), Apple M3, 16 GB`, stored on the pairing so an agent can read what a computer actually is even while it is offline. It is descriptive only, neither covered by the v3 signature nor pinned across reconnects, and `normalizeDeviceHardware` trims it to one line and caps it at 64 characters or drops it, so a bad phrase costs a companion the phrase rather than its connection.

A client may also claim `client.machineId`: which physical machine it runs on, hashed. It is 64 lowercase hex characters, the SHA-256 of a fixed prefix and the platform's own machine identifier, so the runtime learns that two devices are one computer without ever seeing the identifier itself. `normalizeDeviceMachineId` accepts that shape and nothing else, and a claim in any other shape is dropped rather than stored, because a value that is not a hash of that construction cannot be compared with the ones that are. Like `hardware` it is descriptive: not covered by the v3 signature, not pinned across reconnects, never used to route, gate, authorise or auto-approve, and it is stored on the pairing record so an offline computer still answers the question. It is never written to a log in full; eight characters are enough where a log line needs one.

What it is for is the duplicate a reinstall creates. Identity is possession of a private key, so a clean install or a credential wipe mints a new one and the same PC joins the paired list a second time, with nothing on screen to say the two rows are one computer. A pending request therefore carries `sameMachineAs`, the device ids of already-paired records with the same `machineId` under a different key, computed by the store each time the request is written and absent when nothing matches. Nothing auto-approves on it: an operator says yes to every request, exactly as before.

What changed on 2026-09-12 is what a yes does. `device.pair.approve` takes `replace`, default true, and when the request carries a non-empty `sameMachineAs` it retires those rows as part of approving: their renewal keys go, their live sockets close with code 1008, and the records are removed with revocation, because these are the same hardware's dead keys and a still-open browser holding one must not be able to walk back in. The label the operator gave the old row is carried onto the new one when the new one has none, since the name belongs to the computer rather than to the keypair the reinstall destroyed. One log line names each retired device. Passing `replace: false` approves and leaves them alone. The reserved identity can never appear in the list: it is stored with no machine id at all, so nothing matches it as the same machine.

Approval is still the whole of the authority here. A machine id says two rows are probably one computer; it authorises nothing by itself.

### What a paired record says about being seen

Three fields beside the metadata a connect frame carries. `lastConnectedAtMs` is written on every completed handshake, and `lastDisconnectedAtMs` when the socket closes, so an offline row can say how long a computer has been away rather than only when somebody approved it. A reconnecting computer's superseded socket closes after its replacement opened, so the gateway skips the disconnect stamp when another live connection still holds the same device id. `label` is the operator's own name for the computer, one to 64 characters after trimming, and it replaces `displayName` everywhere a name is shown to a person or to the agent: the Devices list, `1p devices list`, `nodes devices`, `node.list`, `node.describe` and the standing per-computer line in the prompt. `displayName` keeps its meaning as the machine's own answer, which is `host.example.com` on both of the operator's PCs and is why the label exists. `device.pair.rename {deviceId, label}` sets it; an empty or whitespace label clears it and the machine's name comes back; the reserved identity refuses to be renamed.

`device.pair.list` computes three things per paired row at request time rather than storing them. `connected` is read from the live connection table, the same one a removal closes sockets through, so a row cannot claim to be here while a remove would find nothing to cut off. `stale` means not connected now and last seen more than `STALE_AFTER_DAYS` ago, which is 14, one exported constant in `infra/device-pairing.ts`; a device that has never connected at all counts from the day it was paired, which is the abandoned half-finished pairing. The reserved row is never stale. `nameClash` says another paired row is showing the same name, compared case-insensitively, which is the thing a label fixes. A pending request gains `sameMachineAsNames` beside the ids, resolved against the paired list when the listing is built, because nobody approving a request knows a device id by sight.

### Forget and revoke are opposite intentions

Both drop the paired record; they differ on the denylist, and the difference is the device's future. Revoking adds the device id to `devices/revoked.json`, which is never cleared, so that identity is finished: the computer has to generate a new keypair and therefore a new device id. Forgetting removes the row and leaves the identity alone, so the same computer knocks again tomorrow under the identity it still holds and raises an ordinary pairing request. Using the denylist where forgetting was meant is exactly how one computer ends up with several rows, which is the defect the operator found on 2026-09-06.

`device.pair.remove` carries the choice in a flag and defaults to revoking, because that is what the Devices page's remove has always meant. Two thin methods name the intentions instead, so a button cannot be wired to the wrong default of a shared verb. `device.pair.forget {deviceId}` forgets and can mean nothing else. `device.pair.forgetStale {}` forgets every row `stale` is true for and answers `{forgotten}`; it never revokes, never touches a computer that is connected right now, and never touches the reserved identity. Every one of these paths still takes the device's companion renewal keys with it.

Approving an interactive pairing request is not on the Devices page: it is a command-line action (`1p devices approve`, `1p devices rotate`, `1p devices revoke`) or an RPC call. Companion nodes have a second registry under `nodes/`, reached through the `node.pair.*` methods. No agent tool touches any of this, which is why the shipped skill for the page describes its coverage as informational.

## API keys and the LLM endpoint

An API key is the only identity here that never opens a WebSocket. It authenticates plain HTTP requests to the three model surfaces, the OpenAI-compatible endpoint at `/proxy/openai/v1` (`/chat/completions`, `/responses` and `/models`) and the Anthropic-format endpoints at `/proxy/anthropic` and `/proxy/anthropic-any`, presented as a bearer token or in an `x-api-key` header. A key with MCP scopes authenticates `/mcp` instead, the endpoint a coding harness connects to, and the installation's shared credential is refused there as it is on the model surfaces.

The token format is an `ek_` prefix followed by 32 random bytes in base64url. Only its SHA-256 digest is stored, in the `api_keys` table of `1p.db`, alongside the first twelve characters for display, so the full key is shown once at creation and cannot be recovered. An operator who has lost one reissues it instead (`apikeys.reissue`): the same key, with its id, name, scopes, contact and history, gets a new secret, shown once, and the old one stops resolving at once. Only a live key the operator could have issued can be reissued; a service key the runtime minted for itself cannot. Lookup fails closed: an unknown, wrong-prefix, revoked or expired token, or any storage error, resolves to nothing.

Keys carry scopes, and `runtime/src/canon/api-key-scopes.ts` owns the vocabulary. The create method accepts `completions` (a model key, the default) or a non-empty set of MCP scopes: `mcp.read`, `mcp.chat`, `mcp.decide`, `mcp.notify`, `mcp.memory`, and `mcp.owner`, which needs `mcp.chat`. A key with any MCP scope carries only MCP scopes, so one key never opens two surfaces. A harness key is filed as a contact of its own on channel `mcp`, and revoking it leaves the contact. `history.read` gates the session history HTTP routes and is provisioned for the search indexer's own reader key, and `phone-line` opens one telephony line; neither is offered in the UI. The endpoint refuses the installation's shared credential outright: `allowGatewayAuth: false` means a valid shared token gets a 401 there, and only a scoped key works. The surface can be switched off with `gateway.http.endpoints.proxy.enabled`, which defaults to on.

Usage is metered on the hot path as fire and forget: every authenticated call increments a counter, and the last-used timestamp is written at most once a minute per key. An operator can turn the call log's readable prompt excerpt off per key, which leaves counts, cost and the prompt fingerprint untouched. Key creation, reissue and revocation are operator actions too: no agent tool issues, reissues or revokes one.

## What a caller may do: method scopes

Authorisation is decided per method, from five operator scopes in `runtime/src/gateway/method-scopes.ts`.

| Scope | Covers |
|---|---|
| `operator.read` | Health, status and listing methods, `apikeys.list` and `endpoints.list` among them |
| `operator.write` | Ordinary work: sessions, chat, jobs, projects, backups |
| `operator.admin` | Config, updates, agent and provider mutations, and the API-key lifecycle (`apikeys.create`, `apikeys.reissue`, `apikeys.revoke`, `apikeys.setPreview`) |
| `operator.approvals` | The `exec.approval.*` family |
| `operator.pairing` | `device.*`, `node.pair.*` and `channel.pair.*` |

`operator.admin` satisfies any operator scope, and `operator.write` satisfies a read requirement but not the reverse. An unclassified method, in practice one a plugin registered, defaults to `operator.write`, so any authenticated operator connection can call it. The least-privilege helper used when issuing credentials returns nothing for that same method, which is default-deny. The two answers differ on purpose: authorisation must not lock out plugin methods, and credential issue must not grant a scope for a method nobody has classified.

Role sits above scope. A short list of methods is node-only and refused to operators; everything else is operator-only and refused to nodes.

## Related

- [Protocol and connection](protocol.md)
- [Configuration](configuration.md)
- [The LLM endpoint](../reference/llm-endpoint.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- [Vault](../subsystems/vault.md)
- [Self-hosting](../operate/self-hosting.md)
- [Providers](../operate/providers.md), for signing in to a model provider's account
- Customer page: [Your installation](https://docs.1p.dev/parts/your-installation/)
