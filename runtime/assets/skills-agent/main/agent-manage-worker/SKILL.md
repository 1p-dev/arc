---
name: agent-manage-worker
description: "Main only: everything done to a trusted internal agent (worker or coordinator) after it exists: re-inspect it, change skills, tools, channels, memory, team or identity, repurpose or retire it. Sandboxed agents follow `agent-manage-sandboxed`; building one is `agent-create-worker`."
tags: [membership]
metadata:
  player-one:
    emoji: "\U0001F527"
    always: false
---

# Managing a trusted internal agent

A worker is not finished at creation. It is re-inspected, adjusted, retasked and
eventually retired -- and unlike a jailed agent it can do much of that itself, so
your job is usually the parts that touch platform config.

## Know what you're changing first

Call `oc_agents_list` for the roster of agents in this Project -- one line each. Add `all: true` to include agents outside it, `agentId` to narrow to one, and `detail: true` for the full breakdown: profile, sandbox flag, model, identity, preload skills and the agent's `workspace` path. Add `tools: true` for that one agent's resolved tool policy, which is deliberately separate because it is large. Read ROLE.md from that path if you need the personality text. Use this when you've lost track of what an agent does or before delegating to one.
## Where each change lives

| Change | Path |
|---|---|
| Skills (force-loaded / hinted) | the skill-fit pass in `agent-router`, then prompt-config |
| A new external capability | `tool-author`; credentials via `vault-use` |
| Memory: add, hydrate, re-index | `agent-memory-setup` |
| Channels: connect or disconnect | `comms-router`, then the channel's own skill |
| The name/avatar people see on a channel | the provider, not Arc -- see `agent-manage-sandboxed` |
| Team membership and its role there | `team-manage` |
| Identity (`name`, `title`, avatar) | `site_admin` update_agent; avatar via `avatar-pool` |
| Capability profile / routing card | `agent_profile_update` -- routing only, never behaviour |
| Its type, worker or coding agent | `permission_request` with `kind: "tools"` and `profile: "coding"` or `"worker"`, nothing else: the operator approves it on a card. Its role, memory, files and chats stay |
| Repurpose or rebuild wholesale | `reforge-agent` |
| Retire it | `agent-delete` |

A skill list saved for an agent replaces its role's or profile's own skills and always keeps their nano and security skills, so a coding agent's `coding-best-practices` comes off, or makes way for the operator's own coding rules, when its list is saved without it or with theirs (the agent page's Skills, or `skills.forceLoaded` in its `prompt-config.json`).

`agentId` is the one field that never changes: it is baked into session keys,
URLs and logs. Everything else is editable.

## Behaviour changes: the agent is a participant

Unlike a jailed agent, a worker reads its own `ROLE.md`, `AGENTS.md` and memory,
and can be told directly what to do differently -- often the cheapest fix is to
message it rather than edit its files. Reach for config edits when the change
must survive every future session, and for `reforge-agent` when the role itself
was wrong.

Its primary Memory Space follows the agent and is writable by the agent itself;
you seed it at creation (`agent-memory-setup`) but afterwards the agent owns it.
Corrections it should carry forward are best given to the agent to record.

## Related skills

- `agent-router` -- the entry point; routes creation, verification and retirement.
- `agent-create-worker` -- the build path this manages the aftermath of.
- `agent-manage-sandboxed` -- the same territory for a jailed customer-facing agent.
- `reforge-agent`, `team-manage`, `tool-author`, `vault-use`, `comms-router`.
