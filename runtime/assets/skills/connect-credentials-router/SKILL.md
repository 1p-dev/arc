---
name: connect-credentials-router
description: "Router for connecting an account or service and storing a credential: connect Gmail or an email inbox, WhatsApp, a cloud drive, the Google Sheets, Docs or Calendar APIs, X or Twitter, an MCP server, 1Password, or any other named business service (Notion and the like) through the connections catalogue; save an API key, secret, token or password in the Vault. Names the skill for each; a model-provider or TypeSafe key goes through models-providers so the vault stores and binds it."
tier: core
tags: [credentials, connect, secret, api-key, vault, auth, account, oauth, routing, map, password, token, hook-up, authenticate, link, keep]
metadata:
  player-one:
    emoji: "🔑"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The map for connecting accounts and storing credentials. Load-on-demand router (not force-loaded), reached from common-router.
---

# Connect & Credentials Router

A thin map for "connect / hook up / authenticate / store a key / add my secret." Start named business connections with the runtime-owned `connections` catalogue. It publishes the adapter's staged setup forms (shown as `form` cards) and capabilities, so a new service normally adds an adapter manifest rather than another agent tool. Load the named walkthrough skill when the catalogue adapter points to one.

**To see what is connected**, call `connections` `list`: any owner-run agent can, and it answers for its project, with no secrets. Only the main agent runs a setup; any other agent sends the operator to the [Connections page](/admin/connections), where they can connect it themselves.

**When something the person asks for is not connected,** `list` hands you a `connectCard` under `notConnected`: show it with `ui_show` as it is, and carry on once it is connected. Do not walk them through a provider's console unless they ask to.

**To call a provider's API under a connection,** use what you already know of the API: `connections` `request` with the `connectionRef`, a capability from `catalogue`, a method, a path and a body. The gateway makes the call and adds the token, so you never hold it, and each capability reaches one host. For a large or streamed transfer, `connections` `use` returns a `vaultBinding` for `exec` instead, where the runtime can carry it. There is no provider-specific tool to look for.

**A failure says what to offer:** `not_connected` and `needs_reconnect` carry a `connectCard`; `missing_capability` means this connection does not give that; `invalid_request` means the call itself was wrong, so correct it and call again, and say nothing of reconnecting; `not_allowed` means Vault has not given it to this agent, so ask with `oc_vault` `access_request`. Never ask for a key instead.

## The rule that fixes the common failure

**A model-provider key** (OpenAI, Anthropic, Ollama, any OpenAI-compatible endpoint) goes to `models-providers`. Its `providers` tool stores the value in the encrypted vault, grants the provider use-only access and writes the native vault reference into the provider's auth profile. Do not create an unbound vault item or hand-write the key into config.

## Route by what kind of credential it is

| The request | Load |
|---|---|
| Store a bare secret / API key / password for Arc to keep and reuse (no dedicated connect skill exists) | a `secret` field with `persist` in a `form` card (`ui_show`), then `vault-router` for use, grants or legacy conversion |
| Connect an email inbox | `email-connect` (comms-router owns "connect my email"; defer to it) |
| Connect WhatsApp | `whatsapp-connect` |
| Connect a cloud DRIVE so its folders sync into a workspace -- Google Drive / Dropbox / OneDrive / Box file sync ("sync my Drive folder", "attach Dropbox to my workspace") | `cloud-drives` |
| Connect Google APIs (Sheets / Docs / Calendar / Gmail read / YouTube read-only -- programmatic API access; for Drive folder SYNC into a workspace use `cloud-drives`) | Call `connections` `catalogue` for `google-workspace`, then load `google-workspace` for its provider walkthrough |
| Connect X / Twitter | `xurl` |
| Connect any other named business service | Call `connections` `catalogue` first. If an adapter exists, render its returned setup steps and load its walkthrough skill when named. If no adapter exists, load the service skill when available; otherwise use the bare-secret route and an exact Vault use policy. Do not invent a new tool. |
| Connect or authenticate an MCP server | `mcporter` |
| A model-provider key | `models-providers` |
| A TypeSafe key (a decision model provider: it answers the `decide` tool and has no chat models) | `judge-typesafe` for what it is and its beta status, then `models-providers`: it connects through `providers` like any provider key |
| Read a secret from the operator's external 1Password vault | `1password` |
| Bind an existing vault item or an operator-managed external secret source into config | `config-secrets` / `config-auth` (via `config-safety`) |

## Three things to get right

- **One durable store** (see `nano-agent-security`): new long-lived credentials and secure notes live in the encrypted vault. A catalogue adapter returns a stable connection reference while Vault retains the credential material and exact use grants. Render the adapter's staged forms unchanged. Use a `secret` field with `persist` in a `form` card for a bare secret. Load `vault-router` for agent use or an existing legacy source. Never write a credential into a skill, agent prompt, command or flow body; store it here and use its Vault reference.
- **A model provider has its own data terms.** Before you connect one, the customer confirms they have checked them: `models-providers` has the statement to say and what counts as a yes.
- **"Provider" is overloaded.** Model-provider keys -> `models-providers`. Flowdown *trigger* sources -> `provider-setup` (an event source, **not** a credential). Config credential sources -> `config-secrets`. Never send a model key into trigger setup.
