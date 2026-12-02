---
name: cliproxy-setup
description: "Set up a private CLIProxyAPI router beside the gateway or connect one running elsewhere: pinned install, Vault keys, loopback config, host-app supervision, connect and link the management key, operator sign-ins, opaque per-account prefixes, billing, and live check. Triggers: set up a CLIProxyAPI router, private router, install cliproxy, connect a router, add an account to the router."
tier: deferred
tags: [providers, router, private-router, cliproxy, cliproxyapi, setup, install, vault, hosting]
metadata:
  player-one:
    tools: [oc_vault, hosting, providers]
    emoji: "🔀"
disable-model-invocation: true
---

# Setting up a CLIProxyAPI router

**The goal:** one CLIProxyAPI connected to Arc once, with each account behind it a normal Arc account (its own usage, order, Used for, billing and pause). **Why it is set up this way:** the router holds the operator's subscriptions, so its keys stay in the Vault, it listens only where the gateway can reach it, and each account is named by an opaque prefix, so Arc can route to one account without that name telling anyone whose it is.

## Remote or local

A router the operator already runs elsewhere needs its address and its management key in the Vault (the operator's own capture on a secret field, or an item already there). Then `providers connect_router` with `baseUrl` and `managementKey`: Arc makes a new client key, adds it to the router and connects it, so nobody types or sees the client key. It asks to confirm once, naming the management key and the router's host. Then steps 7 to 10. Everything below installs one locally.

## 1. Where the gateway runs

Find it out with `exec` on the gateway host; never assume it. Read:
- `uname -m` (amd64 or aarch64);
- `$PLAYER_ONE_TOOLS` and `$PLAYER_ONE_STATE_DIR` (through the path resolver, never `~`);
- whether that state folder is mounted `noexec`;
- whether `KUBERNETES_SERVICE_HOST` is set;
- free memory.

Run `storage-preflight`. The install needs about 60 MB of disk and 30 to 80 MB of memory. On Kubernetes it works only with an executable state folder and memory headroom; otherwise say so and offer the remote path. *Why: roots and limits differ between bare metal and Kubernetes, and a full disk takes the gateway down.*

## 2. The pinned build

| Asset | SHA-256 |
|---|---|
| `CLIProxyAPI_8.0.52_linux_amd64.tar.gz` | `4f8855647b3107b83e6b4a2d9418f95d8c53c57827b7f0910cf5ee9c849ff88b` |
| `CLIProxyAPI_8.0.52_linux_aarch64.tar.gz` | `1f231e6a76f1324b48f9712066b88e81f6de3fe21b29ce897069c36242510eb7` |
| `management.html` (panel v1.27.2) | `2f6cf57a8ca4ace1fadde0280cbd41084f56999738d0e692a30b135420f7fc30` |

From the GitHub releases of `router-for-me/CLIProxyAPI` and `router-for-me/Cli-Proxy-API-Management-Center`:
- Check each file against this table before unpacking, and stop on a mismatch.
- The binary goes in `$PLAYER_ONE_TOOLS/bin/`, and the panel in `$PLAYER_ONE_STATE_DIR/services/cliproxyapi/static/`.
- Set `management.disable-auto-update-panel: true`.

*Why: Arc reads this version's management answers field by field, and the panel would otherwise update itself from the internet.*

## 3. Keys

Generate two items with `oc_vault` `generate` (format: hex, length 48): `cliproxy-client-key` (title "CLIProxyAPI client key") and `cliproxy-management-key` (title "CLIProxyAPI management key"). Write them into the config only inside one `player-one-vault env CLIENT='vault:{id}' MGMT='vault:{id}' sh -c '…'` command that renders the file. Never echo, cat or diff the rendered file. *Why: a key that reaches the chat or a command line is in the transcript and the process table.*

## 4. The config

`$PLAYER_ONE_STATE_DIR/services/cliproxyapi/config.yaml`, mode 0600:
- `server.host: "127.0.0.1"`, `server.port: 8317`;
- `management.allow-remote: false`, `management.secret-key` the management key (CLIProxyAPI hashes it on first start);
- `access.api-keys` holding only the client key, never empty;
- `oauth.auth-dir` under the same folder;
- `routing.session-affinity: true`;
- `observability.usage.usage-statistics-enabled: true`, request logging off.

*Why: an empty `access.api-keys` lets anyone use every account, and remote management would expose the management API beyond this computer.*

## 5. Supervision

`hosting host-app` with **no port**, the binary and `-config <that file>`. Then check `hosting list` shows it running. On a fresh boot the supervisor autostarts it and clears a prior `failed` state automatically, while an operator `hosting stop` (`stopped`) stays sticky until `hosting restart`. *Why: autostart and crash restart come from the one supervisor, and no port means no public or GUID address.*

## 6. Connect and link

1. `providers connect` `provider=cliproxy`, `baseUrl=http://127.0.0.1:8317/v1`, `credentialRef` the client-key item.
2. `providers link_router_key` with the management-key item.

Each answers `confirm_required` first; confirm with a reason. *Why: Arc sends the management key only over https or to this computer, and only from the router panel and the usage read.*

## 7. Sign-ins (the operator's own hand)

For each account the operator wants, start the login with the management API:
- `GET /v8/management/oauth/auth-url?provider=<claude|codex|antigravity|xai|kimi>`, using `player-one-vault` with the management key;
- give the operator only the returned sign-in link.

How the operator finishes depends on the provider:
- **Claude, Codex, Antigravity:** after signing in, the browser lands on an address that doesn't load. The operator pastes that whole address into a **secret field** (a card, never the chat). Post it as `redirect_url` to `POST /v8/management/oauth/callback` from the Vault.
- **Grok, Kimi:** the page shows a code to type, and nothing comes back.

Poll `GET /v8/management/oauth/status?state=…` until `ok`. Never sign in for the operator. *Why: the sign-in is the person's, and the returned address carries a one-time code that is as good as a key for a minute.*

With a router panel origin configured (`PLAYER_ONE_ROUTER_URL`), the operator can do all of this in CLIProxyAPI's own panel from the account's window instead.

One line, neutral, once: each vendor's terms apply to how its accounts are used (Anthropic, OpenAI, Google, xAI, Moonshot: link each).

## 8. Prefixes

Arc names them automatically: `connect_router` records naming consent inside its confirm (or run `providers name_router_accounts`, which asks first), and Arc then names any new unnamed accounts automatically on read for that router root and management key. Tell the operator other apps on the router will see the names. Never PATCH prefixes by hand. *Why: the prefix is how Arc routes to one account, every client of the router can list prefixed model ids, and plain ids must keep reaching the whole pool.*

## 9. Billing

Subscription accounts behind the router (`claude`, `codex`, `antigravity`, `xai`/`grok`, `kimi`) inherit the router row's billing setting automatically unless given their own setting. Propose Flat rate on the router row (`cliproxy:default`) with `providers set_billing`: it raises the operator's Allow card, and nothing changes before they answer. API-key accounts behind the router never inherit and stay Pay per use unless explicitly set. *Why: Flat rate makes an account route as costing nothing, which is the operator's money to decide.*

## 10. Check it works

- `GET http://127.0.0.1:8317/healthz` answers 200.
- `GET /v1/models` with no key answers 401.
- With the client key, `/v1/models` lists every account's models and their `aN/` copies.
- One one-token request through each `aN/` returns that account's `X-CPA-TRACE-ID` index.
- Accounts shows one account per router account, and its usage fills after the first request.

Report what passed and what didn't.

## Checklist

- [ ] SHA-256 matched before unpacking
- [ ] No key printed, echoed or put on a command line
- [ ] Loopback, remote management off, client-key list not empty
- [ ] Sign-ins by the operator; callback addresses only through a secret field
- [ ] Prefixes opaque and unique; `force-model-prefix` unset
- [ ] Flat rate only on the operator's Allow
- [ ] Live check passed, per account
