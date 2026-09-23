---
name: ui-endpoints
description: "Three Admin pages for external apps: LLM Endpoints (/admin/endpoints), API keys (/admin/api-keys, harness keys on /admin/api-keys/mcp), and the API call log (/admin/usage/calls). Load when the operator asks to call Easy from another app, create or revoke a key, or see what an app called."
tags: [endpoints, llm-endpoint, mcp, harness, harness-keys, mcp-tab, llm-endpoints-tab, coding-harness, claude-code, codex, cursor, openai-compatible, anthropic-compatible, base-url, raw-paths, model-names, quickstart, copy, api, api-key, keys, authenticate, one-time, expiry, revocation, call-log, calls, usage, prompt, tokens, cost, outcome, external-app, security, informational, harness-key, new-harness-key, act-as-you, connect-a-harness, vs-code, vscode, mcp-json, easy-token, never-used]
parent: ui-admin
metadata:
  easy:
    emoji: "🔑"
disable-model-invocation: true
---

# LLM Endpoints (/admin/endpoints) and API keys (/admin/api-keys)

Two pages, because they are two different things. **LLM Endpoints** is the door: routes to the raw models connected to the Easy instance. Calls receive model streams, not Easy agents, project context, tools, memory or sandboxed sessions. **API keys** is the credential that opens it, and it lives under **Security** with the Vault and paired Devices, because that is what an operator is doing when they make or revoke one.

The keys were a section on the endpoints page until 2026-08-18. Each page links to the other, so send an operator to **API keys** for anything about creating, expiring or revoking a key, and to **LLM Endpoints** for the URL and the quickstarts.

Each endpoint has its own card with the base URL its clients expect, the route they post to, the model count it can serve and copyable examples. One `ek_` key with the `completions` scope opens all of them.

## Which endpoint to point someone at

| They are connecting | Send them to |
|---|---|
| Claude Code, or anything reading `ANTHROPIC_BASE_URL`, to Claude models | **Anthropic-compatible (Claude models)**, plain model ids such as `claude-sonnet-4-6` |
| An Anthropic-wire client to a model from another family | **Anthropic-compatible (any model)**, `provider/model` ids |
| An OpenAI SDK, Codex CLI, Aider, Roo Code, Cline | **OpenAI-compatible**, `provider/model` ids |

The Claude-models endpoint sends the request to the provider untouched, so thinking, prompt caching, tool schemas and beta headers all keep working. The any-model one translates, which costs whatever the chosen family does not have: those losses come back in an `x-easy-proxy-unsupported` response header rather than silently, and it has no token-counting route because only Claude models can be counted exactly. The same header carries `reasoning-budget` when a `max_tokens` too small for the model's thinking would otherwise return an empty answer.

Claude Code on the any-model endpoint needs one thing on its own side: a `behavesAs` row in its settings mapping the qualified `provider/model` ID to a model that Claude Code release knows, because it drives only IDs its release describes. The endpoint card's quickstart shows the block. Without it the client warns, assumes a 200k context window, and sends instruction in a `system`-role message that the Anthropic wire has no room for.

A card showing zero models means the instance holds no usable credential for that endpoint's models. The Claude-models card counts every connected Anthropic account -- an API key, a Claude subscription or a setup token all serve it -- so zero there means no Anthropic account is connected, and the fix is connecting one on the Providers page, not a new access key. The other cards need a plain API key for the provider.

Use a model name from the endpoint's own model list. The `models` tool can help identify a suitable connected model, while the `models-providers` skill explains the provider and transport layer.

## Access keys (`/admin/api-keys`)

Keys authorise external apps to use the endpoint. The operator creates and revokes them on the API keys page under Security; there is no agent action tool for this lifecycle.

- Give each key a name that identifies the app or device using it.
- Prefer the shortest useful expiry. An expired or revoked key stops authenticating immediately.
- The full key is shown once after creation. The operator must copy it into the app's secure credential store before closing the dialog. Easy retains only safe metadata and cannot reveal the full key again.
- Revocation cannot be undone. Create and distribute a replacement before revoking when uninterrupted access matters.

## Harness access (MCP), the MCP tab (`/admin/api-keys/mcp`)

The API keys page has two tabs, each its own route: **LLM endpoints** (the bare path) for the keys above, and **MCP**, whose **Harness access (MCP)** section holds harness keys: the key a coding harness (Claude Code, Codex, Cursor, VS Code) uses to connect to Easy over MCP at `<this instance>/mcp`. It is not a model key and opens no LLM endpoint, and harness keys are listed only on this tab, not among the model keys. **New harness key** opens the create dialog. Each row shows the key's prefix, its ticks, when it was made and expires, when it was last used ("never used" until the harness first connects), and **Revoke**.

- **What it may do** is ticked per key: Read (agents, chats and the decisions waiting for the operator), Chat (start chats and add messages), Decide (answer those decisions), Notify (send the operator a notification), Memory (search and read what Easy knows). Read is on by default. The harness sees only the tools its ticks allow.
- **Act as you** is the owner switch, offered only with Chat; without it the box is greyed and reads "Needs Chat." Agents then treat the harness's messages with the operator's authority, owner-only tools included. Recommend it only for a harness the operator trusts as themselves.
- Each harness key is a contact of its own, an agent on channel `mcp`, so what the harness says is attributed to it and never shown as the operator's words. Revoking the key leaves the contact, so its history stays attributed.
- The dialog that shows the key once also has the two setup steps with the key already in: **1. Add the server**, one line of setup per harness with its own copy button, and **2. Paste this prompt into your harness**, the setup prompt naming the key. For Claude Code the line is `claude mcp add --transport http easy <origin>/mcp --header "Authorization: Bearer <key>"`, run in a terminal. Codex takes the key only from an `EASY_TOKEN` environment variable, so the line sets it and the page says to keep it set wherever Codex is started.
- How to connect a harness, every client's line, the setup prompt and what a harness can do live on the MCP page, and the `ui-mcp` skill covers it; the tab and the dialog link there.

## Call log (Admin > Usage > API calls, `/admin/usage/calls`)

The spend column on the API keys page says what a key has cost. The call log says what it actually did: one row per call, newest first, with the model, how big the prompt was and a short excerpt of it, the tokens, the cost, how long it took and whether it succeeded. Filter by key, model or outcome. It is a tab of Usage, not part of the API keys page.

- Use it to trace a spend spike to the calls behind it, or to audit what a key did before revoking it.
- Failed and aborted calls appear with no tokens and no cost. They billed nothing, and are shown because a key that is failing is exactly what an operator needs to see.
- Requests on the API keys page still count every authentication, including model listings, so it is legitimately higher than the number of calls in this log.
- The excerpt is a short piece of the last user message and never any part of the answer. It is on by default and can be turned off per key by an operator; counts, cost and the prompt fingerprint are recorded either way.
- Rows age out after a rolling window. The daily spend totals behind the API keys page and Admin > Usage are kept permanently, so an old figure stays readable after its individual calls have gone.

If the page says the runtime does not support endpoints, the instance needs a newer runtime. A disabled endpoint or zero model count is a platform/provider configuration issue, not something an API key fixes.

## Related places

- API keys -- `/admin/api-keys`
- Harness keys (API keys > MCP) -- `/admin/api-keys/mcp`
- Connecting a coding harness (MCP) -- `/admin/mcp`
- API call log -- `/admin/usage/calls`
- LLM Endpoints -- `/admin/endpoints`
- Provider settings -- `/admin/providers`
- Model defaults -- `/admin/models`
- Model routing -- `/admin/models/routing`

The `page.navigate` panel command can take the operator to these places when asked. The `web-ui-pages` skill is the authority for any route not listed here.

Coverage is informational: explain setup, model choice, expiry and rotation, then leave key creation, copying and revocation to the operator on the API keys page.
