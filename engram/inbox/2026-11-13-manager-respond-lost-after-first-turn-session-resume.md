---
date: 2026-11-13
kind: bug
tags: [mcp, manager_respond, acpx, mcp-proxy, session-resume, harness, claude-code, codex, queue-owner, roll-40]
topic: manager_respond vanished after a harness session's first turn because the MCP proxy did not add Player One's server to acpx's session/resume
---

# `manager_respond` lost after the first turn: the proxy skipped `session/resume` (2026-11-13)

Roll 40 on dev-host found that `manager_respond` worked only in a harness session's first turn. On the second turn Claude Code said the Player One MCP was not among the servers reconnecting, and Codex said the tool was unavailable in this turn. The gateway had minted each credential once and logged no 401.

## Cause

acpx's queue owner exits about 0.1 s after each turn, so every turn starts a new MCP proxy and a new harness process. The first turn opens with `session/new`. Every later turn reopens the session, and acpx prefers `session/resume` whenever the agent advertises it (`loadOrCreateRuntimeSession` in acpx 0.12.1: resume, else load, else a fresh session). Claude Code's adapter and codex-acp both advertise it.

`mcp-proxy.mjs` rewrote the MCP list only on `session/new`, `session/load` and `session/fork`. `session/resume` went through with acpx's own empty list, so the harness started with no `player-one` server. The token was never the problem: the manager kept it for the whole session, and the proxy served it on every start. It was never asked for, which is why no 401 appeared.

The same gap dropped the operator's own configured MCP servers (the proxy's older job) from every turn after the first.

## Fix

`session/resume` is in the proxy's list of calls that carry the session's MCP list (`MCP_BOOTSTRAP_METHODS`). The credential lifecycle is unchanged: minted before a runtime starts or resumes, revoked when it is let go, in the environment of the acpx process only. A test runs the proxy as a session's first, second, third and fourth turns (new, resume, resume, load) and checks each gets the bridge and the same credential on the socket, with none in the harness's environment or the list.

## Gotcha

An ACP method that carries `mcpServers` is any of `session/new`, `session/load`, `session/resume` and `session/fork`. When acpx or the SDK adds one, the proxy's list needs it, or that turn runs without Player One's server. A unit test that opens only with `session/new` will not see it.
