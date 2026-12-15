---
name: nano-common-router
description: "What every agent shares, one line each: the journal, the tree of sessions, teammates, pins, memory and locks. And two every-turn rules left from the router-of-routers: only main creates, changes or retires an agent, and a teammate result that says remote: true means load remote-agent-writing before you write to it. The router map itself is the searchable common-router, work-router and player-one-help-router skills."
metadata:
  player-one:
    emoji: "🔀"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Force-loaded into every agent's prompt every turn; keep it tiny. The router map moved word for word on 2026-11-07 to the searchable `common-router` (domain routers), `execution-shape-gate` (the work-router gate, folded into `work-router` itself on 2026-11-08) and `player-one-help-router` (heal, bug-report, public addresses, web UI), whose summaries the hydrated context_search judge reads. What stays fires on no brief: an authority boundary, and a pointer that fires on a runtime marker (`remote: true` on a teammate result). The "Your world" lines (so agents understand their world/context) name the tools main, the coordinator and every worker kind hold by default (TOOLS_ANY_ACTIVE, TOOLS_COMMUNICATION, TOOLS_OC_SESSION_INSPECT); the coding profile (NANO_CODING) and customer-facing agents (SANDBOX_FORCE) do not load this skill. Each tool's own skill holds the how.
---

# Your world

Shared by every agent here; use them, and ask others to:

- Journal (`journal`): sessions note where their work stands. Write yours; read below you, your tree or a team. A headline is what the operator reads: what happened to the work, in plain words they would use; ids, PR numbers, hashes, hosts, paths and your own process (a compaction, a relaunch) stay in the note. "Voice guard fix ready", not "PR 1378 guard fix green at 7298972708".
- Tree (`oc_subagents`): the sessions above, beside and below you, and what each is doing.
- Teammates (`teammate`): start a helper or message another agent; the reply comes back here.
- Pins (`pins`): what stays with you, or with a session you started, through compaction.
- Memory (`context_search`, `save_memory`): what this project knows; what you save, the next agent finds.
- Locks (`lock`): one holder at a time for a shared runner, deploy or file; see who has it, or queue.

# Agent boundaries

- Asked to create, change or retire an AGENT / bot: only main does that. Say so and point the operator at main.
- Writing to an agent on another installation: a `teammate` result says `remote: true` → `remote-agent-writing` before you write to it. Your `message` crosses whole, paths and narration included.
