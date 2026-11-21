---
name: mcp-connect
parent: config-safety
description: "Connecting an MCP server to Arc, for Arc's own agents or for a harness agent (Claude Code, Codex): when a CLI is the better choice, local versus remote, where a key goes, what each harness can take, and who adds a server. One skill for every harness. Triggers: connect an MCP server, add an MCP server, give an agent an MCP server, MCP for Claude Code, MCP for Codex, mcp.servers, vault in an MCP server."
tier: deferred
tags: [mcp, mcp-servers, registry, harness-agent, claude-code, codex, vault, secrets, cli, local, remote]
metadata: { "player-one": { "emoji": "🔌" } }
disable-model-invocation: true
---

# Connecting an MCP server

Arc has one MCP registry, `mcp.servers` in the config ([config-memory-mcp-acp](../config-memory-mcp-acp/SKILL.md) holds its shape). Arc's own agents load its servers' tools on demand. A harness agent is given only the servers its profile names, in each of its sessions, beside Arc's own MCP, which it always has.

## First, is a CLI better?

When the work runs in a harness that has a shell, and the service has a good CLI (`gh`, `glab`, a cloud's own CLI), prefer the CLI: nothing to install as a server, nothing to keep running, the same in every harness, and its key can be a file the harness reads (Vault, as a file). Reach for an MCP server when there is no good CLI, or the server gives the agent something a CLI does not.

## Local or remote

The entry's shape says which it is:

- **Local** (`command`, `args`, `env`): a program started where its user runs. For a harness agent that is the harness's own machine, so the program must be installed there, on another machine too.
- **Remote** (`url`, `headers`): reached over HTTP. Nothing to install, so it is the one to choose for a harness agent on another machine.

An entry with both, or neither, is no server and is never given to anyone.

## Keys

A key is a `vault:{id}` reference, never the value, and only where the server is handed a value: a local server's `env` value, or a remote server's `headers` value (`"Authorization": "Bearer vault:{id}"`). It is filled when a harness agent's session starts, as that agent, so the agent needs a grant for it (Vault, `access: "file"`, recipient the harness agent). A reference anywhere else (`args`, `command`, `url`) would put the key on a command line or in a log, so that entry is refused.

What each kind of agent can take, so you choose a shape that works:

- **Claude Code** blanks every variable named like a credential (a name with KEY, TOKEN, SECRET, PASSWORD, JWT or DSN in it, or AUTH, PASS, PAT, CREDS or COOKIE as a word), so a local server that needs `GITHUB_TOKEN` would start without it and is left out. Give Claude Code the remote form, with the key in a header, or use the CLI.
- **Codex** takes both forms.
- **Arc's own agents** take no key in an entry at all: no credential in `env`, no `headers`, no key in the URL. A server that needs one is for harness agents, or connects through Signed connections, which is the operator's (Admin > Communications > MCP).

A server a harness agent cannot be given (one that needs a working folder, or signs its requests with this instance's identity) is left out of its session with a line saying why, and the rest still go.

## Who does what

- Adding or changing a registry entry is a config write ([config-safety](../../skills/config-safety/SKILL.md)), so it is for an agent with `site_admin`, or the operator. A harness agent has no config access: it asks whoever started it, or tells the operator what it needs.
- A server that needs a key is added only with the operator's yes, since its key goes to every session given it.
- Which servers a harness agent is given is part of its profile: set when it is made (`harness.mcpServers`), and changed on its page or with the same tool. The names must be registry entries. Its next session takes the change.

## Check

- [ ] A good CLI was considered first
- [ ] Local for a program on the harness's own machine, remote otherwise
- [ ] Every key is a `vault:{id}` in an `env` or `headers` value, granted to the agent that uses it
- [ ] Claude Code: no key in a local server's credential-named variable
