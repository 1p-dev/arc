---
name: tools-router
description: "Routes any 'give an agent a tool / wrap a capability / connect an API / install a CLI' request to the one skill that owns the lane. Use whenever the operator says add a tool, custom tool, wrap, connect this API, give the bot access to X, rotate the tool's key, the bot can't use its tool, install a CLI, or MCP. The #1 job: 'give the bot a tool' is the dynamic-tools lane (tool-author + agent-tools-sandboxed), never toolbox (CLI installs) or flowdown-tools (flow surface). Load this first; it names the skill to load next."
tier: core
tags: [tools, routing, map, custom, dynamic, alias, http, api, wrap, sandbox, mcp, cli]
metadata:
  openclaw:
    emoji: "\U0001F9F0"
    always: false
disable-model-invocation: true
---

# Tools Router — give an agent a capability

A thin map. When a request is about tools -- authoring one, giving one to
an agent, fixing one, installing one -- this names the one skill that owns
it. Load that skill with `skills_load` and stop here; this router holds
none of their steps.

## The rule that fixes the common failure

**"Give the bot a tool" is the dynamic-tools lane**: design it with
`tool-author` (which picks the kind: `alias` wraps an existing platform
tool; `http` calls an external API), run its lifecycle with
`agent-tools-sandboxed`. It is **not** `toolbox` (that installs CLI
binaries for YOUR shell) and not `flowdown-tools` (that is the flow
runtime's surface).

**Standing a tool up for a jailed agent is main's job, not yours** unless
you are main. Authoring, testing, targeting and retiring are all
owner-gated, so `agent-tools-sandboxed` is a main skill and will not load
for anyone else. If the request reaches you and you are not main, say so
and point the operator at main rather than attempting the steps and
failing partway.

## Which skill owns what

| The request | Load |
|---|---|
| Design/author a custom tool for an agent -- wrap a platform capability or connect an external API | `tool-author` (it routes to the `alias` / `http` kind child) |
| Give a sandboxed agent a tool, rotate its key, "the bot can't reach its tool", update/retire a tool | `agent-tools-sandboxed` (main only) |
| Install a persistent CLI binary for your own shell work | `toolbox` |
| Install a daemon that must keep running and start at boot (sync agent, userspace VPN) | `background-services` |
| Connect or call an MCP server's tools | `mcporter` |
| Pick the right web search / scrape / research tool | `web-tools` |

## Not this lane (fence-outs)

- Flowdown runtime verbs, flow toolsets, `flow_runs_*` → `flow-router` /
  `flowdown-tools`.
- "Tool not found" / `unavailable_for_agent` errors → `nano-tool-naming`
  is already force-loaded; follow its escalation, load nothing.
- Hosting a service or site → `hosting-router`.
