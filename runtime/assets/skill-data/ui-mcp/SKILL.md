---
name: ui-mcp
parent: ui-admin
description: "The MCP page (/admin/mcp): Connect a harness, for a coding harness such as Claude Code, Codex, Cursor or VS Code reaching Player One over MCP, in three steps with a key picker. Load when the operator asks how to connect a harness, which key to use, what a lost key means, what the prompts do, or what a harness can do here; and for its Signed connections, the services such as Meme this installation signs in to and their MCP servers."
tags: [mcp, harness, connect-a-harness, more-about-harnesses, manage-keys, signed-connections, add-connection, signing, not-signing, signed-paths, mcp-server, key-id, public-key, meme, coding-harness, claude-code, codex, cursor, vs-code, vscode, claude-desktop, mcp-remote, stdio, local-only, other, server-address, key, key-picker, create-new-key, existing-key, paste, reissue, lost-key, owner, permissions, show, copy, your-key, agent-prompt, let-the-agent-do-it, do-it-myself, setup, setup-prompt, player-one-skill, skill-md, download, watch, inbox, connect-and-watch, what-can-a-harness-do, tools, scopes, read, chat, decide, notify, memory, unsaved-key, not-copied, leave-anyway]
metadata:
  player-one:
    emoji: "\U0001F9F0"
disable-model-invocation: true
---

# MCP (/admin/mcp)

In the sidebar: Admin → Communications → MCP. The page has two sections: **Connect a harness**, where a coding harness is connected to this installation in three steps with the detail in closed panels under them, and **Signed connections**, where this installation's agents sign in to outside services and use their MCP servers. **Manage keys**, in the page header, goes to API keys → MCP. Connect a harness starts with the **Server address**, the installation's own address followed by `/mcp`, with **Copy**.

1. **Key**: one dropdown. **Create new key** asks for a name, what the key may do as toggles (Read, Chat, Decide, Notify and Memory on, **Change a chat's model** and **Owner** off; Owner has a one-line warning), and an expiry. Or choose one of the existing MCP keys, shown with its permissions and last use. Player One keeps only a fingerprint of a key, so an existing key's secret can never be shown again, and the page offers two ways on:
   - **Paste the key** the operator saved. The page checks it starts with that key's stored prefix and keeps it in its own memory only.
   - **Reissue key**, behind a confirm: the same key (same id, contact, permissions and history) gets a new secret, and the old one stops working at once, wherever it is used.
   Once the page holds a key it shows it masked, with **Show** and **Copy**, fills it into everything below, and forgets it when the operator leaves the page. A key just created or reissued that has not been copied anywhere (the key itself, or a prompt or command carrying it) makes the page, and the harness-key dialog on API keys, ask before they are left, because its secret cannot be shown again: "Your new key has not been copied anywhere. Leave now and it cannot be shown again (you could only reissue it). Leave anyway?" A pasted key never asks.
2. **Harness**: tabs for **Claude Code** (the default), **Codex**, **Cursor**, **VS Code** and **Other**. Each has two tabs:
   - **Let the agent do it** (the default): one prompt to paste into the harness. The harness adds Player One's server to its own user settings with the key, tells the operator what to do for the new server to load (a restart, or checking `/mcp`), then calls the `setup` MCP tool, saves the Player One skill where it says, and says what it can do.
   - **Do it myself**: the command or config for that harness (Claude Code a terminal command; Codex a table in `~/.codex/config.toml`; Cursor `~/.cursor/mcp.json`; VS Code the user `mcp.json`; Other the common HTTP JSON and an `npx mcp-remote` line), then a short setup prompt that holds no key.
   With no key held, everything says `<your key>`, the agent prompt has the harness ask for the key first, and a **Choose a key** button goes back to step 1.
3. **Watch** (optional): the line to paste when the harness should take up work Player One's agents leave for it: "Connect to Player One and watch your inbox; take up what arrives and answer in the same chat."

Closed panels, under **More about harnesses**:

- **What a harness can do**: the MCP tools grouped by the permission that opens each, with `setup` open to every key. With **Change a chat's model** on (it needs Chat), a message that is only `/model provider/model` sets the model of a chat the harness started or was given (`/model` alone reads it), and Player One answers with one line in the chat; no other command in a message is run. With **Owner** on, agents treat the harness's messages with the operator's authority, owner-only tools included; it needs Chat.
- **The Player One skill**: the file `setup` hands over, with its version, to download or copy, and where each harness keeps it.
- **Stdio-only clients**: the config for a client that runs only local servers, such as Claude Desktop, which bridges to Player One through `mcp-remote` and needs Node.js.

**Signed connections** (the section at the bottom, `/admin/mcp#signed-connections`): services this installation signs in to with its own identity, so no key or token is shared, each with the MCP server whose tools reach the agents. Its heading counts them ("2 services") and carries **Add connection**. First the services, one row each: its name with a state tag (**Signing** while on; **Off** in solid red once the operator switches it off, and then no request to it is signed; **Not signing** in amber while it is on but this installation's identity cannot be read), its origin, its **Signed paths** and its **MCP server** address (or None), then its switch, **Edit** and **Remove** (which asks first, and takes the MCP server with it). With none yet, the section says "No signed connections yet" with its own **Add connection**. Under the services is **This installation's identity**: its **Key ID** and **Public key**, each with a copy button, which are what a service such as Meme needs to link the installation to the operator's account; both are public. The form has two parts, **The service** (ID, Name, Origin, Allowed paths, Profile) and **Its MCP server** (its path), then **Enabled**; for a new connection, **Start from** offers a **Meme** button that fills in Meme's creator API (`https://us.meme.1p.dev`, paths `/owner/` and `/v1/`, MCP server `/owner/mcp`). A refused save shows the runtime's words in the form; a refused switch or removal shows them in a message. A read that fails shows its reason with **Try again**. Once Meme has linked the key, the bound MCP server's tools reach every agent that is not sandboxed, signed on every request. The page does not show how many tools a server offers or whether the service has linked the key yet.

## Your half

- No agent tool creates, pastes, reissues or revokes a key, and you never see one. The operator does all of it on this page; never ask them to paste a key into the chat.
- Help them pick their harness and the tab that suits them, and choose permissions. Recommend Owner only for a harness they trust as themselves, and Change a chat's model only when they want the harness to pin models.
- A lost key is not a new key: reissuing keeps the harness's contact and history. Warn that every place still using the old secret stops working until it gets the new one, so the harness must be given the new prompt or config.
- Signed connections are the operator's alone: no agent tool adds, changes or removes one, and a config write from an agent that touches them is refused. Explain the form; they press Save. A service that refuses every signed request (Meme answers one generic 401) has not linked this installation's key yet, or has the old one after a rotation: the operator gives it the key id and public key shown here.
- A harness refused every call has a revoked, expired, mistyped or reissued-since key; one that sees fewer tools than expected has fewer permissions. Reissue it, or create a key with the right permissions, here.

## Related places

Common destinations from here, with the routes to build links from. The route is the link target, shown to the operator only as a readable label. Or use the `page.navigate` panel command when they ask to be taken there:

- Harness keys (API keys → MCP), to see and revoke them -- `/admin/api-keys/mcp`
- Contacts, where each harness appears as an agent -- `/manage/contacts`
- Sharing, for another Player One installation rather than a harness -- `/admin/agent-sharing`

The `web-ui-pages` skill is the authority for any route not listed here.
