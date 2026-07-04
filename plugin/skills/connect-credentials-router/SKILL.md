---
name: connect-credentials-router
description: "Routes any 'connect / hook up / authenticate / store a key / add my secret' request to the one skill that owns it. Use whenever the operator says connect / hook up / link / authenticate an account, or add / store / save an API key, secret, token, or password -- 'connect my Gmail', 'add my OpenAI key', 'store this API key', 'hook up Notion', 'connect 1Password', 'connect an MCP server', 'connect my X account'. The #1 job: a MODEL-provider key goes to models-providers (auth-profiles), NEVER the generic vault. Load this first; it names the skill to load next."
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

**A model-provider key** (OpenAI, Anthropic, Ollama, any OpenAI-compatible endpoint) goes to `models-providers` -- its `providers` tool stores it in auth-profiles where the model can use it. Do **not** collect it with the generic vault or hand-write it into config: stored there, the model never sees it.

## Route by what kind of credential it is

| The request | Load |
|---|---|
| Store a bare secret / API key / password for Easy to keep and reuse (no dedicated connect skill exists) | `user-prompt` (`user_prompt type:secret` + persist) -- follow `nano-agent-security` for which store |
| Connect an email inbox | `email-connect` (comms-router owns "connect my email"; defer to it) |
| Connect WhatsApp | `whatsapp-connect` |
| Connect a cloud DRIVE so its folders sync into a workspace -- Google Drive / Dropbox / OneDrive / Box file sync ("sync my Drive folder", "attach Dropbox to my workspace") | `cloud-drives` |
| Connect Google APIs (Sheets / Docs / Calendar / Gmail read -- programmatic API access; for Drive folder SYNC into a workspace use `cloud-drives`) | `google-workspace` |
| Connect X / Twitter | `xurl` |
| Connect any other named service (Notion, Slack, GitHub, …) | that service's own skill (it carries its key setup) |
| Connect or authenticate an MCP server | `mcporter` |
| A model-provider key | `models-providers` |
| Read a secret from the operator's external 1Password vault | `1password` |
| Hand-write `secrets.*` / `auth.*` in config (SecretRef, provider auth profiles) | `config-secrets` / `config-auth` (via `config-safety`) |

## Two things to get right

- **Two stores** (see `nano-agent-security`): system/shared keys (LLM, channel, platform) live in `env.vars` in gateway config; user-supplied service creds go through `user_prompt` secret with **persist** -- the vault is wiped on restart without it.
- **"Provider" is overloaded.** Model-provider keys -> `models-providers`. Flowdown *trigger* sources -> `provider-setup` (an event source, **not** a credential). Config credential sources -> `config-secrets`. Never send a model key into trigger setup.
