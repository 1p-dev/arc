---
name: cliproxy-setup
description: "Set up a private CLIProxyAPI router beside the gateway or connect one running elsewhere: already-installed check, pinned install, Vault keys, loopback config, host-app supervision, connect and link the management key, built-in router panel, and live check. Adding or signing in accounts on an existing router is cliproxy-use. Triggers: set up a CLIProxyAPI router, private router, install cliproxy, connect a router."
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

To add an account, sign in, or open management on an existing router, load `cliproxy-use`.

## Remote or local

Arc connects one `cliproxy` router row (`connect_router` accepts only `provider: "cliproxy"`): a local router replaces an existing `cliproxy` connection rather than sitting beside it.

- **Connecting a router running elsewhere:** get its address and management key in the Vault (the operator's own capture on a secret field, or an item already there), connect it with `providers connect_router` (step 6), verify step 7, then load `cliproxy-use` for sign-ins, naming and billing.
- **Installing one locally:** check [Already installed?](#already-installed), then follow steps 1 to 7 and load `cliproxy-use` to add accounts.

## Already installed?

Before downloading or generating keys, check whether a local router already exists:
- `hosting list` for a `cliproxyapi` app;
- `<state>/services.json` for a `cliproxyapi` entry and its configured port/config path;
- local listeners (`ss -tln`) for that router port already listening;
- `oc_vault` search (by `kind: "api-key"` and router alias or title) for existing management-key and client-key Vault items.

If a local router is already installed, skip steps 1 to 5 and do not regenerate its keys unless the operator asked to rotate them: `oc_vault generate` under an existing item's name rotates the key in place, which breaks the running router until `config.yaml` is re-rendered and the router restarted — say that and confirm once first before rotating. Otherwise go straight to step 6 if it is not yet connected in Accounts, or load `cliproxy-use` if it is.

## 1. Where the gateway runs

Find it out with `exec` on the gateway host; never assume it. Check:
- architecture: `uname -m` (`amd64` or `aarch64`);
- state and tools folders: read `$PLAYER_ONE_STATE_DIR` and `$PLAYER_ONE_TOOLS`; when unset, take `State dir` (and `tools directory`, or `<state>/tools`) from your `System paths` prompt block — never `~`. Invoke `<tools>/bin/cli-proxy-api` by its resolved path, since `<tools>/bin` may not be on `PATH`;
- whether `<state>` is mounted `noexec`: `findmnt -T <state>`;
- whether `KUBERNETES_SERVICE_HOST` is set;
- free memory: `free -m`.

Check download size from the release headers (`curl -fsIL`) and run `storage-preflight` before downloading (allow space for both archive and unpacked binary unless streaming straight into place). On hosted installs, the resolved state and tools folders sit on persistent storage across restarts and image upgrades, and hosted auto-start launches the router before the gateway takes turns. On any Kubernetes or constrained host, if `<state>` is `noexec` or disk/memory headroom is tight, say so and offer the remote path. *Why: roots, mounts and limits vary by host, and filling the volume takes the gateway down.*

## 2. The pinned build

| Asset | SHA-256 |
|---|---|
| `CLIProxyAPI_8.0.52_linux_amd64.tar.gz` | `4f8855647b3107b83e6b4a2d9418f95d8c53c57827b7f0910cf5ee9c849ff88b` |
| `CLIProxyAPI_8.0.52_linux_aarch64.tar.gz` | `1f231e6a76f1324b48f9712066b88e81f6de3fe21b29ce897069c36242510eb7` |
| `management.html` (panel v1.27.2) | `2f6cf57a8ca4ace1fadde0280cbd41084f56999738d0e692a30b135420f7fc30` |

Download from (both tags carry a leading `v`):
- `https://github.com/router-for-me/CLIProxyAPI/releases/download/v8.0.52/CLIProxyAPI_8.0.52_linux_<amd64|aarch64>.tar.gz`
- `https://github.com/router-for-me/Cli-Proxy-API-Management-Center/releases/download/v1.27.2/management.html`

Verify both files before unpacking with `printf '%s  %s\n' '<sha256>' '<file>' | sha256sum -c -`, and stop on a mismatch. Unpack only the `cli-proxy-api` binary (ignore the tarball's README, licence and example config) to `<tools>/bin/cli-proxy-api`, and place `management.html` at `<state>/services/cliproxyapi/static/management.html`. *Why: Arc reads this version's management answers field by field, and a pinned panel with auto-update disabled keeps it from fetching itself from the internet.*

## 3. Keys

On a fresh install, generate two Vault items with `oc_vault` `generate` (`kind: "api-key"`, `format: "hex"`, `length: 48`): `cliproxy-management-key` (title `"CLIProxyAPI management key"`) and a bootstrap `cliproxy-client-key` (title `"CLIProxyAPI client key"`, so `access.api-keys` is never empty on boot; Arc mints its own client key in step 6). Do not call `oc_vault generate` under an existing item's name unless the operator asked to rotate it — rotating replaces the key in place and requires re-rendering `config.yaml` and restarting the router, so say that and confirm once first.

Render the config from a template holding `@CLIENT@` and `@MGMT@` placeholders with a small script using shell builtins only (`while IFS= read -r line; do ...` and parameter expansion), run via `player-one-vault env CLIENT='vault:{id}' MGMT='vault:{id}' sh render.sh`, then `chmod 600` the output. Never pass `$CLIENT` or `$MGMT` as arguments to `sed`, `awk` or any external command, and never echo, cat or diff the rendered file. Verify it without printing it: check permissions (`stat -c '%a %s'`), line count (`wc -l`), and that each key appears once inside `player-one-vault env` via `bash` process substitution (`grep -F -c -f <(printf '%s\n' "$CLIENT") <config>`, never passing the key on `grep`'s command line), then confirm on boot with `/healthz` and the 401/200 check. *Why: a key that reaches chat or `argv` lands in the transcript or process table.*

## 4. The config

Choose a free loopback port (check listeners with `ss -tln`) and render `<state>/services/cliproxyapi/config.yaml` (mode `0600`) from this v8 shape:

```yaml
config-version: 8
server:
  host: "127.0.0.1"
  port: <port>
management:
  allow-remote: false
  secret-key: "@MGMT@"
  disable-auto-update-panel: true
access:
  api-keys:
    - "@CLIENT@"
oauth:
  auth-dir: "<state>/services/cliproxyapi/auths"
routing:
  session-affinity: true
observability:
  logs:
    request-log: false
  usage:
    usage-statistics-enabled: true
```

On first start CLIProxyAPI rewrites `config.yaml` in place, replacing plaintext `management.secret-key` with a bcrypt hash while keeping `access.api-keys` plaintext; expect that difference if you re-check or restore the file. *Why: an empty `access.api-keys` lets anyone use every account, remote management would expose the management API beyond this computer, and disabling panel auto-update keeps the pinned build intact.*

## 5. Supervision

Start it with `hosting host-app`: **no port**, `workspaceId` set to the main workspace, `name: "cliproxyapi"`, binary `<tools>/bin/cli-proxy-api`, and args `-config <state>/services/cliproxyapi/config.yaml`. Check `hosting list` shows it running; ignore the hosted-site `url` field it prints for a portless app (with no port nothing routes there and it answers 404). On a fresh boot the supervisor autostarts it and clears a prior `failed` state automatically, while an operator `hosting stop` (`stopped`) stays sticky until `hosting restart`.

Record the router in `<state>/services.json` (name, loopback address and chosen port, config path, and Vault item names — never key values) so health checks and troubleshooting know it runs here.

Tell the operator: because `hosting host-app` runs the router as a child of the gateway, every gateway restart drops it briefly (in-flight router requests fail) and a failed restart leaves it down; past 5 rapid crashes in 10 minutes it stays stopped until restarted (or cleared on the next fresh boot), so plan rolls around it and check `<router-root>/healthz` afterward. *Why: autostart and crash restart come from the one supervisor, no port keeps it off any public or GUID address, and `services.json` is Arc's source of truth for running services.*

## 6. Connect and link

Local or remote, connect with `providers connect_router`: `baseUrl` set to the router's `/v1` URL (`http://127.0.0.1:<port>/v1` for a local install, using the port chosen in step 4) and `managementKey` set to the management-key Vault item's `ref`. It answers `confirm_required` once (naming the management key and host); confirm with a reason. Arc mints its own endpoint-bound client key (no agent holds it), adds it to the router, connects `cliproxy`, and links the management key in one step. Keep the bootstrap `cliproxy-client-key` for boot-time `access.api-keys` and local checks rather than `providers connect` (which asks for a confirm on your own generated key and refuses another agent's). Run `providers link_router_key` only if `connect_router` reports that the management key was not linked.

**If a router is already connected:** `connect_router` returns `router_elsewhere` when `cliproxy` points at another router — moving the row moves every account on it, so only the operator can change the router's address in Admin → Accounts & Pools. Once they move it (and disconnect the old `cliproxy:default` account if Arc minted its key), run `connect_router` again with the new address and management key; run `providers link_router_key` only if the result says it was not linked.

**Built-in router panel:** enable it by default as part of connecting a router so **Accounts → the router → Open management** works with the operator's Arc login and no key typed. The panel is ready once `cliproxy` is enabled with a linked management key and the served `management.html` matches the pinned digest. Check that **Open management** opens; if the router's window on Accounts says the panel still needs something from the install, do that if it is our own setup, otherwise say so and ask the operator — never offer the management key or an SSH tunnel.

*Why: one connect path avoids cross-agent Vault refusals, keeps Arc's inference key endpoint-bound with zero agent access, ensures Arc sends the management key only over https or loopback for the router panel and usage reads, and keeps the built-in panel signed in by Arc's login so the operator never types a key.*

## 7. Check the router works

Using `<router-root>` from the `cliproxy` connection (or local `config.yaml`):
- `GET <router-root>/healthz` answers 200.
- `GET <router-root>/v1/models` with no key answers 401.
- With a client key (on a local install, the bootstrap `cliproxy-client-key` via `player-one-vault`), `GET <router-root>/v1/models` answers 200.
- Accounts → the router → **Open management** opens the built-in router panel with no key typed (or report why the panel could not be enabled).

Report what passed and what didn't, then load `cliproxy-use` to sign in accounts, name them, set billing, and verify per-account routing.

## Checklist

- [ ] SHA-256 matched before unpacking
- [ ] No key printed, echoed or put on a command line
- [ ] Loopback, remote management off, client-key list not empty, recorded in `services.json`
- [ ] Connected via `connect_router`, **Open management** checked, and `/healthz` + 401 check passed
