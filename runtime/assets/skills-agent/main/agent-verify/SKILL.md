---
name: agent-verify
description: "Prove a newly created agent actually works before handing it over -- infra, resolved toolset, live message round-trip, live tool invocation, recall smoke-check, and project/access. Includes the rule that a tenant-wide sandbox-agent check finding is never this agent's blocker. Load from agent-router at the end of a build."
metadata:
  player-one:
    emoji: "\U00002705"
    always: false
    summary: "Main only: proving a newly created agent works before handing it over, with the infra check, resolved toolset, live message round-trip, live tool call, recall check and project access check. Loaded from `agent-router` at the end of a build."
---

# Confirm a new agent: ready to work, ready to go

The build isn't done because every tool returned ok. Before you hand
the operator the link, **prove the agent actually works.** Which checks
apply depends on the agent -- that's your and the operator's judgment --
but the bar is fixed: **ready to work, ready to go.** The toolkit:

1. **Infra reachable.** For sandboxed agents run `sudo sandbox-agent check
   <id>` (the CLI) -- it verifies the uid, keys, and SSH path exist and
   work. Known failure modes it catches: missing runtime identity file,
   CLI recreate wiping metadata (see the critical rules in `agent-create-sandboxed`). Always
   with `sudo`; without it the check cannot read agent homes and reports
   false "home dir missing" / "workspace missing" against a healthy agent.
2. **Tools reachable.** `oc_agents_list({ agentId, tools: true })` shows the resolved
   toolset -- confirm the expected tools are there and nothing broader
   leaked in. For each `sandbox_` dynamic tool, `tool_reachable`
   proves the jail can actually call it (verified + targeted + allowed).
3. **Live message round-trip.** Drive one real turn with `teammate(action: "start", agentId, message)` for an internal worker. Its explicit reply is injected back automatically and must reflect its ROLE.md and KNOWLEDGE/, not a generic persona or an "I need to be set up" stall.
4. **Live tool invocation.** Have the agent exercise one representative
   dynamic tool end-to-end in that turn (the live-smoke technique in
   `agent-tools-sandboxed`). A tool that "verified" at author time can
   still be missing from the agent's advertised set -- only the agent
   calling it proves the chain.
5. **Recall smoke-check.** If you set up a memory system (`agent-memory-setup`), after seeding it run one `context_search` with `raw: true` as/for the new agent and confirm a hit comes back from the new memory system. Raw mode shows what retrieval found, before a ranker could drop it. "Created and seeded" is not "recallable" -- this is the check that catches a dead Fold binding before the operator does.
6. **Project and access check.** Confirm the agent belongs to the agreed Project, then run `context_connections({ action: "preview", project: "<id>", agent_id: "<agentId>" })`. Verify its canonical Workspace, primary Memory Space, agreed shared resources, `use`/`manage` rights and internal-only Vault grants. Nothing from an unrelated Project should appear.

**A check is green when nothing in it names YOUR agent.** Both check 1 and
check 6 report tenant-wide state alongside the agent's own: `sandbox-agent
check` always adds `runtime`/`global`/`share`/`orphan` findings, so filter its
issues to `type: "agent"` + your id. A pre-existing host finding is the
operator's item, never your agent's blocker -- and never evidence that a step of
yours (a create, a deprovision) failed. Say which findings you are treating as
out of scope rather than reporting the agent as blocked.

Scale to the agent: a support bot with three `sandbox_` tools, memory and a Telegram binding gets checks 1, 2, 4, 5 and 6 plus a real customer-channel round-trip. Never use `teammate` for that round-trip. An internal writer on role defaults may only need the teammate round-trip (plus the recall check if you gave it memory). **Do not hand over the chat link until the checks you picked are green.** If one fails, fix it (or say plainly what's broken and what you're doing about it); never hand the operator an agent you haven't seen work. For a sandboxed agent whose failure is behavioural -- wrong persona, over-refusing, ignoring in-scope asks -- load `agent-tune-sandboxed` and run its loop with the operator instead of re-forging: ROLE.md is live-editable and the prompt rebuilds every turn.

Everything post-creation goes through the owner (you, as main) -- the sandboxed agent cannot self-modify. Route to `agent-sandboxed` skill for the maintenance loop (KNOWLEDGE/ updates, tool retirement, suggestion review with `agent_suggestions`, workspace sharing changes).

