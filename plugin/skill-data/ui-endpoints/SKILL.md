---
name: ui-endpoints
description: "Two Admin pages: LLM Endpoints (/admin/endpoints -- the OpenAI-compatible base URL and raw paths for external apps, qualified Easy model names, copyable quickstarts) and API keys (/admin/api-keys, under Security -- the keys those apps authenticate with, one-time display, expiry and revocation). Informational because key lifecycle is operator-only in the UI."
parent: ui-admin
metadata:
  openclaw:
    emoji: "🔑"
disable-model-invocation: true
---

# LLM Endpoints (/admin/endpoints) and API keys (/admin/api-keys)

Two pages, because they are two different things. **LLM Endpoints** is the door: an OpenAI-compatible route to the raw models connected to the Easy instance. Calls receive model streams, not Easy agents, project context, tools, memory or sandboxed sessions. **API keys** is the credential that opens it, and it lives under **Security** with the Vault and paired Devices, because that is what an operator is doing when they make or revoke one.

The keys were a section on the endpoints page until 2026-08-18. Each page links to the other, so send an operator to **API keys** for anything about creating, expiring or revoking a key, and to **LLM Endpoints** for the URL and the quickstarts.

The endpoint card provides the base URL expected by OpenAI-compatible SDKs and coding tools, the raw chat-completions and models paths, the available model count and copyable examples. Use a qualified model name from the endpoint's model list. The `models` tool can help identify a suitable connected model, while the `models-providers` skill explains the provider and transport layer.

## Access keys (`/admin/api-keys`)

Keys authorise external apps to use the endpoint. The operator creates and revokes them on the API keys page under Security; there is no agent action tool for this lifecycle.

- Give each key a name that identifies the app or device using it.
- Prefer the shortest useful expiry. An expired or revoked key stops authenticating immediately.
- The full key is shown once after creation. The operator must copy it into the app's secure credential store before closing the dialog. Easy retains only safe metadata and cannot reveal the full key again.
- Revocation cannot be undone. Create and distribute a replacement before revoking when uninterrupted access matters.

If the page says the gateway does not support endpoints, the instance needs a newer gateway. A disabled endpoint or zero model count is a platform/provider configuration issue, not something an API key fixes.

## Related places

- API keys -- `/admin/api-keys`
- LLM Endpoints -- `/admin/endpoints`
- Provider settings -- `/admin/providers`
- Model defaults -- `/admin/models`
- Model routing -- `/admin/models/routing`

The `page.navigate` panel command can take the operator to these places when asked. The `web-ui-pages` skill is the authority for any route not listed here.

Coverage is informational: explain setup, model choice, expiry and rotation, then leave key creation, copying and revocation to the operator on the API keys page.
