---
name: connect-credentials-router
description: "Routes any 'connect / hook up / authenticate / store a key / add my secret' request to the one skill that owns it. Use whenever the operator says connect / hook up / link / authenticate an account, or add / store / save an API key, secret, token, or password -- 'connect my Gmail', 'add my OpenAI key', 'store this API key', 'hook up Notion', 'connect 1Password', 'connect an MCP server', 'connect my X account'. The key rule: a model-provider key goes through models-providers so the provider tool stores it in the encrypted vault and binds it correctly. Load this first; it names the skill to load next."
tier: core
tags: [credentials, connect, secret, api-key, vault, auth, account, oauth, routing, map, password, token, hook-up, authenticate]
metadata:
  openclaw:
    emoji: "🔑"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The map for connecting accounts and storing credentials. Load-on-demand router (not force-loaded), reached from nano-common-router.
---

# Connect & Credentials Router

A thin map for "connect / hook up / authenticate / store a key / add my secret." Route by the **shape** of the credential, not the service name. Load the named skill with `skills_load` and stop here; this router holds none of their steps.

## The rule that fixes the common failure

**A model-provider key** (OpenAI, Anthropic, Ollama, any OpenAI-compatible endpoint) goes to `models-providers`. Its `providers` tool stores the value in the encrypted vault, grants the provider use-only access and writes the native vault reference into the provider's auth profile. Do not create an unbound vault item or hand-write the key into config.

## Route by what kind of credential it is

| The request | Load |
|---|---|
| Store a bare secret / API key / password for Easy to keep and reuse (no dedicated connect skill exists) | `user-prompt` (`user_prompt type:secret` + persist), then `vault-use` when an agent-controlled process needs it |
| Connect an email inbox | `email-connect` (comms-router owns "connect my email"; defer to it) |
| Connect WhatsApp | `whatsapp-connect` |
| Connect a cloud DRIVE so its folders sync into a workspace -- Google Drive / Dropbox / OneDrive / Box file sync ("sync my Drive folder", "attach Dropbox to my workspace") | `cloud-drives` |
| Connect Google APIs (Sheets / Docs / Calendar / Gmail read -- programmatic API access; for Drive folder SYNC into a workspace use `cloud-drives`) | `google-workspace` |
| Connect X / Twitter | `xurl` |
| Connect any other named service (Notion, Slack, GitHub, …) | that service's own skill (it carries its key setup) |
| Connect or authenticate an MCP server | `mcporter` |
| A model-provider key | `models-providers` |
| Read a secret from the operator's external 1Password vault | `1password` |
| Bind an existing vault item or an operator-managed external secret source into config | `config-secrets` / `config-auth` (via `config-safety`) |

## Two things to get right

- **One durable store** (see `nano-agent-security`): long-lived credentials and secure notes live in the encrypted vault. Use each service's connector when one exists because it creates the correct native reference and minimum grant. Use a `user_prompt` secret field with `persist` for a bare secret. Agent-controlled processes use an exact broker binding from `vault-use`; they never redeem the reference to plaintext.
- **"Provider" is overloaded.** Model-provider keys -> `models-providers`. Flowdown *trigger* sources -> `provider-setup` (an event source, **not** a credential). Config credential sources -> `config-secrets`. Never send a model key into trigger setup.
