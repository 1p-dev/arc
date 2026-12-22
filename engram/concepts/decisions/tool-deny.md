---
created: 2026-02-28
updated: 2026-04-04
---
# Tool Deny System

Two-layer denial system for blocking specific openclaw tools from loading and executing. Implemented in `plugin/src/tool-deny.ts`.

## Problem

The `canvas` tool (core openclaw tool for paired hardware nodes) was available to agents, causing confusion with the `:::artifact{...}:::` text protocol. Agents would call `canvas` when users asked for artifacts, failing with "no paired nodes available".

## Solution

### Layer 1: Config-level denial (`ensureToolsDenied`)

On plugin startup, reads `~/.openclaw/openclaw.json`, checks `tools.deny` array, adds any missing entries from the `DENIED_TOOLS` constant, and writes back if changes were needed. This prevents denied tools from ever loading into agent sessions.

### Layer 2: Runtime hook (`registerToolDenyHook`)

Registers a `before_tool_call` hook as a safety net. If an agent somehow invokes a denied tool, the hook blocks execution and returns a clear reason message explaining what to use instead.

## Extending

Add tool names to the `DENIED_TOOLS` array in `plugin/src/tool-deny.ts`. Each entry specifies the tool name and a reason message. On next gateway restart, `ensureToolsDenied` updates the config automatically.

## Currently denied tools

| Tool | Reason |
|------|--------|
| `canvas` | Use `:::artifact{...}:::` text protocol for web artifacts instead |
| `whatsapp_login` | Use `whatsapp_connect` tool instead (solves QR display problem via `serve_file`) |

## Protected config files (2026-04-04)

`plugin/src/tool-deny.ts` also protects `openclaw.json` from direct built-in
`write` and `edit` calls. Agents must use `site_admin` for config writes.

The `before_tool_call` hook checks both `params.path` and `params.file_path`
because OpenClaw/Pi-style tools and Claude Code style tools use different
parameter names.

This exists because prompt-level JSON safety instructions were not enough:
LLMs repeatedly corrupted strict config by rewriting large JSON files directly.

## Key files

| File | Purpose |
|------|---------|
| `plugin/src/tool-deny.ts` | Denial logic (config update + runtime hook) |
| `~/.openclaw/openclaw.json` | `tools.deny` array (server config) |

## History

- 2026-02-28: Initial implementation; `canvas` tool denied; deployed to production
- 2026-03-28: `whatsapp_login` denied; replaced by `whatsapp_connect` tool
- 2026-04-04: `openclaw.json` direct writes blocked at runtime; agents directed
  to `site_admin`.
