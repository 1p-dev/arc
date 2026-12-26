---
name: ui-endpoints
description: "Three Admin pages for external apps: LLM Endpoints (/admin/endpoints), API keys (/admin/api-keys, harness keys on /admin/api-keys/mcp), and the API call log (/admin/usage/calls). Load when the operator asks to call Arc from another app, create, reissue or revoke a key, or see what an app called."
tags: [endpoints, llm-endpoint, no-models, endpoint-off, raw-http, model-list, search-api-keys, filter, revoke-button, mcp, harness, harness-keys, mcp-tab, llm-endpoints-tab, coding-harness, claude-code, codex, cursor, openai-compatible, anthropic-compatible, base-url, raw-paths, model-names, quickstart, copy, api, api-key, keys, authenticate, one-time, expiry, revocation, reissue, lost-key, call-log, calls, usage, prompt, tokens, cost, outcome, external-app, security, informational, harness-key, new-harness-key, owner, connect-a-harness, vs-code, vscode, key-picker, never-used, seat-key, seat-keys, machine, agent-made-key, change-a-chats-model, model-scope, permissions, it-may]
parent: ui-admin
metadata:
  player-one:
    emoji: "🔑"
disable-model-invocation: true
---

# LLM Endpoints (`/admin/harnesses?tab=endpoints`) and API keys (`/admin/api-keys`)

Two surfaces, because they are two different things. **LLM Endpoints** lives as the second tab of **Admin → Harnesses** (`/admin/harnesses?tab=endpoints`; `/admin/endpoints` redirects here): it is the door to the raw models connected to the Arc instance. Calls receive model streams, not Arc agents, project context, tools, memory or sandboxed sessions. **API keys** (`/admin/api-keys`) is the credential that opens it, under **Security** with Vault and Devices. Each links to the other: send an operator to **API keys** to create, expire or revoke a key, and to **LLM Endpoints** for the URL and quickstarts.

The page's title carries the endpoint count ("LLM Endpoints (3)"), an **Early access** notice heads it, and a line above the list links **API keys**. Each endpoint is a row: its name with its model count, one line on who it is for, then **Base URL** (with the environment variable it goes in), **Raw HTTP** (the route a plain HTTP call posts to) and **Model list**, each with **Copy**, and **Quickstart**, which opens **Coding agents**, SDK and **curl** snippets in place, each with **Copy**. One `ek_` key that can call models (the `completions` scope) opens all of them.

## Which endpoint to point someone at

| They are connecting | Send them to |
|---|---|
| Claude Code, or anything reading `ANTHROPIC_BASE_URL`, to Claude models | **Anthropic-compatible (Claude models)**, plain model ids such as `claude-sonnet-4-6` |
| An Anthropic-wire client to a model from another family | **Anthropic-compatible (any model)**, `provider/model` ids |
| An OpenAI SDK, Codex CLI, Aider, Roo Code, Cline | **OpenAI-compatible**, `provider/model` ids |
| The operator's own OpenCode Desktop app (models, and Arc's MCP) | **OpenAI-compatible**; the steps are `opencode-desktop-connect` |

The Claude-models endpoint sends the request to the provider untouched, so thinking, prompt caching, tool schemas and beta headers all keep working. The any-model one translates, which costs whatever the chosen family does not have: those losses come back in an `x-player-one-proxy-unsupported` response header rather than silently, and it has no token-counting route because only Claude models can be counted exactly. The same header carries `reasoning-budget` when a `max_tokens` too small for the model's thinking would otherwise return an empty answer.

Claude Code on the any-model endpoint needs one thing on its own side: a `behavesAs` row in its settings mapping the qualified `provider/model` ID to a model that Claude Code release knows, because it drives only IDs its release describes. The endpoint card's quickstart shows the block. Without it the client warns, assumes a 200k context window, and sends instruction in a `system`-role message that the Anthropic wire has no room for.

An endpoint marked **No models** (amber, with a line linking Accounts) means the instance holds no usable credential for that endpoint's models. The Claude-models endpoint counts every connected Anthropic account -- an API key, a Claude subscription or a setup token all serve it -- so No models there means no Anthropic account is connected, and the fix is connecting one on the Accounts page, not a new access key. The others count the same Anthropic accounts, a connected ChatGPT sign-in for the ChatGPT subscription's own models (`openai-codex/...`), and a plain API key for every other provider. An endpoint marked **Off** (red) is turned off in the runtime's settings and answers no calls.

Use a model name from the endpoint's own model list. The `models` tool can help identify a suitable connected model, while the `models-providers` skill explains the provider and transport layer.

## Access keys (`/admin/api-keys`)

Keys authorise external apps to use the endpoint. The operator creates and revokes them on the API keys page under Security; there is no agent action tool for this lifecycle, and no agent can have a key made.

The **LLM endpoint keys** section (with its count) has **New API key** at its right. Each row shows the key's name, **Expired** or **Revoked** beside it when it no longer works, then the start of the key (never the whole key), what it may do in words (**Calls models**, **Reads chat history**, **Phone line**), when it was made and expires, its requests and last use; at the right its spend over the last 30 days, and **Revoke** on every key still working. Revoked keys are left out of the count and hidden until **Show revoked**, the list's last row, is pressed. The header's filter, **Search API keys...**, narrows every list on both tabs by name, the start of the key or what it may do, and says when nothing matches.

A live plain model key can be bound, when made or under **Settings**, to one **Account pool** and to **Allowed models** (any other model is refused); with neither set it follows default routing. Deleting its pool leaves it **Blocked: pool deleted** until it is moved to another pool in **Settings** or revoked.

- Give each key a name that identifies the app or device using it.
- Prefer the shortest useful expiry. An expired or revoked key stops authenticating immediately.
- The full key is shown once after creation. The operator must copy it into the app's secure credential store before closing the dialog. Arc retains only safe metadata and cannot reveal the full key again.
- Revocation cannot be undone. Create and distribute a replacement before revoking when uninterrupted access matters.

## Seat keys made by agents (`/admin/api-keys`, below the keys, only while there is one)

An older version let an agent have a model key made for a seat it held on another machine, so a coding harness there could call this instance's models. That route is gone: a harness agent now runs on a paired computer through Sidekick, and agents make no keys. There is no switch for them any more.

- The section shows only while it has a key to list: the seat keys an older version made, each with its machine, the agent and session that held the seat, its division and task, when it was made, and why it ended. Each one still live when Arc started on the new version was ended then, shown as **Retired**, and none of them works. Each leaves the list a day after it ended, and then the section goes.
- Seat keys are not listed among the operator's own model keys, and none can be reissued.
- A coding harness Arc runs (Claude Code, Codex and the others) has a model key of its own for its session, made by Arc, not by an agent, so it is not listed here. It opens the LLM endpoints and nothing else, lasts the session, and stops when the session is closed or halted and when Arc restarts. The session and the account it is on are on Admin, Harnesses.
- What a seat key spent is in the call log under its key, like any key.

## Harness access (MCP), the MCP tab (`/admin/api-keys/mcp`)

The API keys page has two tabs, each its own route: **LLM endpoints** (the bare path) for the keys above, and **MCP**, whose **Harness access (MCP)** section holds harness keys: the key a coding harness (Claude Code, Codex, Cursor, VS Code) uses to connect to Arc over MCP at `<this instance>/mcp`. It is not a model key and opens no LLM endpoint, and harness keys are listed only on this tab, not among the model keys. Each row shows the key's name, **Expired** or **Revoked** beside it when it no longer works, the start of the key, its permissions, when it was made and expires, when it was last used ("never used" until the harness first connects), and **Revoke**. Revoked keys are behind **Show revoked** here too. **New harness key** sits at the section's right.

- **New harness key** opens the same key picker as the MCP page: create a key, or choose an existing one and paste the key the operator saved or reissue it. Once the dialog holds a key it shows it masked with Show and Copy, and below it how to connect a harness with it filled in (Claude Code first; **Let the agent do it** or **Do it myself**). Closing the dialog forgets the key.
- **It may** is set per key as toggles: Read (agents, chats and the decisions waiting for the operator), Chat (start chats and add messages), Decide (answer those decisions), Notify (send the operator a notification), Memory (search and read what Arc knows), and **Change a chat's model** (a message that is only `/model provider/model` sets the model of a chat the harness started or was given; it needs Chat). The first five start on; Change a chat's model starts off. The harness sees only the tools its permissions allow.
- **Owner** starts off and needs Chat. With it on, agents treat the harness's messages with the operator's authority, owner-only tools included. Recommend it only for a harness the operator trusts as themselves.
- A lost harness key is reissued rather than replaced: the same key, contact and history get a new secret, and the old one stops working at once, so every place still using it needs the new one.
- Each harness key is a contact of its own, an agent on channel `mcp`, so what the harness says is attributed to it and never shown as the operator's words. Revoking the key leaves the contact, so its history stays attributed.
- How to connect a harness and what it can do live on the MCP page, which the `ui-mcp` skill covers; the tab and the dialog link there.

## Call log (Admin > Usage > API calls, `/admin/usage/calls`)

The cost shown at the right of each key's row on the API keys page (the last 30 days) says what a key has spent. The call log says what it actually did: one row per call, newest first, with the model, how big the prompt was and a short excerpt of it, the tokens, the cost, how long it took and whether it succeeded. Filter by key, model or outcome. It is a tab of Usage, not part of the API keys page.

- Use it to trace a spend spike to the calls behind it, or to audit what a key did before revoking it.
- Failed and aborted calls appear with no tokens and no cost. They billed nothing, and are shown because a key that is failing is exactly what an operator needs to see.
- Requests on the API keys page still count every authentication, including model listings, so it is legitimately higher than the number of calls in this log.
- The excerpt is a short piece of the last user message and never any part of the answer. It is stored by default; a call from a key that stores none shows "No excerpt stored", and the API keys page has no switch for it. Counts, cost and the prompt fingerprint are recorded either way.
- Rows age out after a rolling window. The daily spend totals behind the API keys page and Admin > Usage are kept permanently, so an old figure stays readable after its individual calls have gone.

If the page says the runtime does not support endpoints, the instance needs a newer runtime. An endpoint marked Off or No models is a platform or provider configuration issue, not something an API key fixes.

## Related places

- API keys -- `/admin/api-keys`
- Harness keys (API keys > MCP) -- `/admin/api-keys/mcp`
- Connecting a coding harness (MCP) -- `/admin/mcp`
- API call log -- `/admin/usage/calls`
- LLM Endpoints (Harnesses tab) -- `/admin/harnesses?tab=endpoints`
- Accounts & Pools -- `/admin/accounts`
- Routing & Models (default strategy and rules) -- `/admin/routing`

The `page.navigate` panel command can take the operator to these places when asked. The `web-ui-pages` skill is the authority for any route not listed here.

Coverage is informational: explain setup, model choice, expiry and rotation, then leave key creation, copying and revocation to the operator on the API keys page.
