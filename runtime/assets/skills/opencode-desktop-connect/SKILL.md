---
name: opencode-desktop-connect
description: "Help the operator connect their own OpenCode Desktop app (the one they run on their own computer, not a harness Arc starts) to Arc: Arc as its model provider through the OpenAI-compatible LLM endpoint with a model key they make, and Arc's MCP server so OpenCode can talk to their agents and search memory, the way Claude Code connects. Covers the keys, OpenCode's config file and its two shapes (OpenCode 2 and 1), model ids, checking it works, and what this does not give compared with a harness Arc starts. For: connect OpenCode Desktop to Arc, use Arc's models in OpenCode, add Arc's MCP to OpenCode. A harness Arc starts itself is opencode-setup."
metadata:
  player-one:
    emoji: "🔌"
tier: deferred
tags: [opencode, opencode-desktop, desktop-app, own-app, connect, model-provider, openai-compatible, llm-endpoint, api-key, model-key, mcp, mcp-server, harness-key, memory-search, external-app, opencode-json, setup]
disable-model-invocation: true
---

# Connect OpenCode Desktop to Arc

The operator's own OpenCode Desktop app can use Arc in two ways, either or both:

1. **Arc as its model provider**: OpenCode calls models through Arc's LLM endpoint, served by the accounts connected to Arc.
2. **Arc's MCP server**: OpenCode can talk to the operator's agents, read their chats, answer decisions and search memory, as Claude Code does when connected.

This is the app they run themselves. A coding session Arc starts with OpenCode is `opencode-setup`.

## What it does not give

Say this before they start, so the choice is theirs. Compared with a harness Arc starts:

- **No place in an arc**: OpenCode Desktop is not a teammate. It has no position, manager or division, and agents cannot start or assign work to it. It can only reach agents through MCP chats, as the operator's guest.
- **No heartbeat and no end notices**: Arc does not watch its sessions. Nobody is told when it stops, finishes or gets stuck.
- **No harness account list**: its model calls are served like any app's calls on the endpoint, from the accounts connected to Arc in their usual order, not from a harness's own list with its limits and waits. A key that bills can serve them. Every call is in **Admin > Usage > Calls** under the key's name.
- **No session key**: it uses keys the operator makes and revokes.

## Before you start

- Ask what they want: models, MCP, or both. Do only that.
- Ask which OpenCode they run (**Settings > About**, or `opencode --version` in a terminal). OpenCode 2 and OpenCode 1 read different config shapes, both below.
- The keys are the operator's to make. They are shown once, on the API keys page, and you never see them: never ask for a key in chat. The operator saves each in a file of its own beside OpenCode's config, and the config reads the file.

## The steps, with the operator

### 1. Make the keys

- **For models**, a model key: **Admin > Security > API keys** (`/admin/api-keys`), **New API key**, permission **Calls models**, named for the app and computer ("OpenCode Desktop, laptop"), with the shortest expiry that suits them.
- **For MCP**, a harness key: the **MCP** tab of the same page (`/admin/api-keys/mcp`), **New harness key**, with **Read** and **Chat** to talk to agents, **Memory** to search memory, and **Decide** or **Notify** only if they want those. Leave **Owner** off unless they want OpenCode's messages treated as theirs.

These are two keys: a harness key opens no model endpoint, and a model key opens no MCP. Ask them to save each into a file only they can read, in OpenCode's config folder: `~/.config/opencode/arc-key` and `~/.config/opencode/arc-mcp-key`. On Windows that folder is `C:\Users\<them>\.config\opencode`; if they set `XDG_CONFIG_HOME`, it is the `opencode` folder there.

### 2. Gather what goes in the config

- **The address**: this installation's address as they reach it in the browser. Models are at `<address>/proxy/openai/v1` (LLM Endpoints, `/admin/harnesses?tab=endpoints`, shows it with **Copy**); MCP is at `<address>/mcp`.
- **The models**: the endpoint takes qualified `provider/model` ids, exactly as its model list gives them (`GET <address>/proxy/openai/v1/models`, or the list on LLM Endpoints); a bare id is refused. Pick the ones they want, usually the coding pick and a small one. In OpenCode each model has a short name of its own, which is what its picker shows and what `arc/<name>` refers to, and the qualified id is what it sends.

### 3. Write OpenCode's config

OpenCode Desktop runs the OpenCode CLI it bundles, which reads `~/.config/opencode/opencode.json` (or `.jsonc`). Merge into what is there rather than replacing it. `{file:...}` puts the content of the key files in at load time. Both shapes below were run with the real CLIs (2.3.2 and 1.19.6) against a stand-in for Arc.

**OpenCode 2**:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "model": "arc/<short name>",
  "providers": {
    "arc": {
      "name": "Arc",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "<address>/proxy/openai/v1", "apiKey": "{file:~/.config/opencode/arc-key}" },
      "models": {
        "<short name>": { "modelID": "<provider/model>", "name": "<what the picker shows>", "limit": { "context": <its context>, "output": <its output limit> } }
      }
    }
  },
  "mcp": {
    "servers": {
      "arc": { "type": "remote", "url": "<address>/mcp", "oauth": false, "headers": { "Authorization": "Bearer {file:~/.config/opencode/arc-mcp-key}" } }
    }
  }
}
```

**OpenCode 1**: `provider` in place of `providers`, with `npm: "@ai-sdk/openai-compatible"`, `options` in place of `settings`, and `id` in place of `modelID`; and the server straight under `mcp` (`"mcp": { "arc": { "type": "remote", "url": ..., "enabled": true, "headers": { ... } } }`).

Leave out the `providers` block for MCP only, and the `mcp` block for models only. The sizes are on the model's catalogue row (the `models` tool); OpenCode uses them to know how much context is left.

### 4. Restart and check

- Restart OpenCode Desktop. Arc's models are in its model picker under **Arc**; a one-line message answers, and the call is in **Admin > Usage > Calls** under the key's name.
- For MCP, OpenCode connects to Arc when a session starts. Have them paste the setup prompt from **Admin > MCP > Harnesses** (the **Other** harness) into OpenCode: it calls `setup` and saves the Player One skill where it says (OpenCode also reads `~/.config/opencode/skills`). Asking it to list Arc's agents is the test. OpenCode 2 hands MCP tools to the model through its Code Mode, so they show there as code it runs, not as separate tools.
- A 401 is the key: the file holds something else, or the key was revoked or expired. A 404 on a model is its id: use the qualified id from the model list.

If Sidekick is paired on that computer and they say yes, you can write the config there yourself (`sidekick-use`). The key files stay theirs to fill.

## Linked skills

| When you... | Read |
|---|---|
| Explain the LLM endpoint, its keys or the call log | `ui-endpoints` |
| Explain the MCP page, harness keys and what each permission opens | `ui-mcp` |
| Start OpenCode as a harness of Arc's instead | `opencode-setup` |
