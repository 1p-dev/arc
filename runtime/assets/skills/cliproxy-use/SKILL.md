---
name: cliproxy-use
description: "Use an existing CLIProxyAPI router: add an account, spot an unconnected local router, run sign-ins (ask which logins they hold first, one link at a time, Sidekick browser approval with operator OK or callback via secret field, cancel call), open the built-in router management panel, name accounts with opaque prefixes, set billing, and check per-account routing. Installing or connecting a router is cliproxy-setup. Triggers: add an account to my router, add an account to the router, my router, sign in to the router."
tier: deferred
tags: [providers, router, private-router, cliproxy, cliproxyapi, accounts, sign-in, oauth, billing, management]
metadata:
  player-one:
    tools: [oc_vault, hosting, providers]
    emoji: "🔀"
disable-model-invocation: true
---

# Using a CLIProxyAPI router

To install a new local router or connect one for the first time, load `cliproxy-setup`.

## Add an account to an existing router

1. **Find the router:** check `providers list` (Accounts) for a connected `cliproxy` router and read its root URL (`<router-root>`) from the connection (or local `config.yaml`) and its linked management key in the Vault. **If Accounts shows no router:** check `hosting list` for a `cliproxyapi` app — if one is running, tell the operator "there's a local router not yet connected" and connect it first (`cliproxy-setup`, step 6).
2. **Ask which logins they hold:** before generating any link, ask the operator which accounts they hold logins for. Generate sign-in links **one provider at a time** and only when the operator is present and ready: browser-callback links expire in 5 minutes (`claude`, `codex`, `antigravity`), and device-code logins expire after the response's `expires_in` (`xai`, `kimi`).
3. **Guard the management API:** CLIProxyAPI bans a client IP for 30 minutes after 5 consecutive failed or key-less calls (an empty or unresolved key counts), locking out Arc's own router panel and usage reads on loopback. Guard calling scripts with `[ -n "$MGMT" ] || exit 1` before any `/v8/management/*` or `/v0/management/*` request.
4. **Start one sign-in:** call `GET <router-root>/v8/management/oauth/auth-url?provider=<claude|codex|antigravity|xai|kimi>` using `player-one-vault` with the management key. Leave `is_webui` unset so CLIProxyAPI does not open a temporary callback listener on `0.0.0.0` (all interfaces); confirm with the operator first if a remote-browser flow ever needs it. How the sign-in completes:
   - **With Sidekick (ask once per job):** with the operator's OK, you may open the link and approve it in their own browser through Sidekick (where they are already signed in), then read the callback address from there into the Vault (never paste it into chat). Never type a password or MFA code for them.
   - **Otherwise:** give the operator only the returned sign-in link (and `user_code` for device-code flows), with the callback going through a **secret field** (a card, never chat).
   - **Claude (`claude`), Codex (`codex`), Antigravity (`antigravity`, used for Google/Gemini — there is no separate `gemini` provider in v8.0.52):** browser-callback flow; after approval the browser lands on a dead localhost URL (`localhost:54545/callback`, `localhost:1455/auth/callback`, or `localhost:51121/oauth-callback`). Read the callback URL from the Vault and post `{"provider": "<claude|codex|antigravity>", "redirect_url": "<url>"}` to `POST <router-root>/v8/management/oauth/callback` (this route validates the one-time `state` inside the URL and needs no management key, so it cannot trigger the lockout).
   - **Grok (`xai`), Kimi (`kimi`):** device-code flow; `auth-url` returns a link, `user_code` and `expires_in`. Give the operator the link and code (or approve in their signed-in browser through Sidekick with their OK); nothing comes back to paste — the router polls and saves the account itself.
5. **Poll or cancel:** poll `GET <router-root>/v8/management/oauth/status?state=…` until `ok`. To cancel a pending sign-in immediately (for example, a link made by mistake), call `DELETE <router-root>/v8/management/oauth/session?state=<state>` with the management key (`{"status": "ok", "cancelled": true}`). Never type a password or MFA code for the operator.
6. **Confirm and name the account:** Arc names accounts: `connect_router` does it inside its confirm, or run `providers name_router_accounts` (it asks first) — always run `providers name_router_accounts` after new sign-ins (including on a fresh local install where step 6 ran with 0 accounts), because credential files exist only once signed in. Tell the operator other apps on the router will see the names. Never PATCH prefixes by hand.

**The built-in router panel:** the operator's way into CLIProxyAPI's Management Center is **Accounts → the router → Open management** — signed in by their Arc login, with no key typed (the gateway injects the Vault management key server-side). If the built-in panel is not enabled yet, enable it as part of setup (`cliproxy-setup`, step 6); if it cannot be enabled on this install (for example, no panel address is available), say so and ask the operator — never offer the management key or an SSH tunnel.

One line, neutral, once: each vendor's terms apply to how its accounts are used (Anthropic, OpenAI, Google, xAI, Moonshot: link each).

*Why: passwords and MFA codes stay the operator's, the callback URL carries a one-time code as good as a key until used or expired, leaving `is_webui` off preserves the loopback boundary, the prefix is how Arc routes to one account, every client of the router can list prefixed model ids, and plain ids must keep reaching the whole pool.*

## Billing

Subscription accounts behind the router (`claude`, `codex`, `antigravity`, `xai`/`grok`, `kimi`) inherit the router row's billing setting automatically unless given their own setting. Propose Flat rate on the router row (`cliproxy:default`) with `providers set_billing`: it raises the operator's Allow card, and nothing changes before they answer. API-key accounts behind the router never inherit and stay Pay per use unless explicitly set. *Why: Flat rate makes an account route as costing nothing, which is the operator's money to decide.*

## Check the account works

Using `<router-root>` from the `cliproxy` connection (or local `config.yaml`):
- With a client key (on a local install, the bootstrap `cliproxy-client-key` via `player-one-vault`), `GET <router-root>/v1/models` lists every account's models and their `aN/` copies.
- One one-token request through each `aN/` returns that account's `X-CPA-TRACE-ID` index.
- Accounts shows one account per router account, and its usage fills after the first request.

Report what passed and what didn't.

## Checklist

- [ ] Passwords and MFA left to the operator (Sidekick browser approval only with their OK); callback URLs through the Vault or a secret field, never chat
- [ ] Accounts named by Arc (opaque, unique prefixes); `force-model-prefix` unset
- [ ] Flat rate only on the operator's Allow
- [ ] Live per-account check passed
