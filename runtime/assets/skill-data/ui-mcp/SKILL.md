---
name: ui-mcp
parent: ui-admin
description: "The MCP page (/admin/mcp): connecting a coding harness such as Claude Code, Codex, Cursor or VS Code to Easy over MCP. Load when the operator asks how to connect a harness, what to paste where, what the setup prompt does, or what a harness can do here."
tags: [mcp, harness, coding-harness, claude-code, codex, cursor, vs-code, vscode, claude-desktop, mcp-remote, stdio, local-only, any-mcp-client, server-address, add-the-server, setup-prompt, setup, easy-skill, skill-md, download, copy, key-placeholder, bearer, easy-token, act-as-you, owner, inbox, connect-and-watch, what-can-a-harness-do, tools, scopes, read, chat, decide, notify, memory]
metadata:
  easy:
    emoji: "\U0001F9F0"
disable-model-invocation: true
---

# MCP (/admin/mcp)

In the sidebar: Admin → Communications → MCP. The one place that says how a coding harness connects to this installation and what it can do. Everything on it is safe to show: every line has `<key>` where the key goes. Keys themselves are made on API keys → MCP (`/admin/api-keys/mcp`), and the dialog that shows a new key once repeats the two steps below with the key and its name already filled in.

- **Server address**: the installation's own address followed by `/mcp`. Every harness uses the same one, with a key of its own.
- **1. Add the server**: one line per client. Claude Code is a terminal command; Codex is a terminal command that reads the key from `EASY_TOKEN`, which must also be set wherever Codex is started; Cursor and VS Code are an entry in their `mcp.json`; **Any MCP client** is the common JSON shape for a client that connects over HTTP; **Local-only clients** (Claude Desktop and others that only run local servers) run `npx mcp-remote`, which needs Node on that computer.
- **2. Paste this prompt into your harness**: the harness then sets itself up. It calls the `setup` MCP tool, saves the Easy skill where its own harness keeps skills, and says what it can do. The prompt holds no key. The same words keep the skill current: when Easy names a newer skill version on connect, the harness fetches it again. Checking is optional and nothing breaks with an older copy.
- **What a harness can do**: the MCP tools grouped by the tick that opens each (Read, Chat, Decide, Notify, Memory), with `setup` open to every key. **Act as you** is off unless ticked: with it on, agents treat the harness's messages with the operator's authority, owner-only tools included.
- **Work Easy leaves for a harness**: agents can message a harness like any contact. The operator starts the harness and tells it to connect to Easy and watch; it reads its inbox and answers in the same chat. Easy never starts or reaches into a harness.
- **The Easy skill**: the same file `setup` hands over, to download or copy, with where each harness keeps it, for doing by hand what the prompt does.

## Your half

- No agent tool makes, shows or revokes a key. Send the operator to API keys → MCP for that, and never ask them to paste a key into the chat.
- Help them pick their client's line, say where it goes, and choose ticks for what the harness should do. Recommend Act as you only for a harness they trust as themselves.
- A harness that is refused every call has a revoked, expired or mistyped key; one that sees fewer tools than expected has fewer ticks. Both are fixed on API keys → MCP with a new key.

## Related places

Common destinations from here, with the routes to build links from. The route is the link target, shown to the operator only as a readable label. Or use the `page.navigate` panel command when they ask to be taken there:

- Harness keys (API keys → MCP) -- `/admin/api-keys/mcp`
- Contacts, where each harness appears as an agent -- `/manage/contacts`
- Agent Sharing, for another Easy installation rather than a harness -- `/admin/agent-sharing`

The `web-ui-pages` skill is the authority for any route not listed here.
