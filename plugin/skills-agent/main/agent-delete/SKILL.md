---
name: agent-delete
description: "Remove an agent safely and completely -- the confirm-locked agent_delete tool, the follow-ups it deliberately leaves to you (team roster, channel bindings, cron jobs, on-disk data), how to confirm a sandbox deprovision by absence, and the leftover that makes a same-id rebuild fail. Load from agent-router when asked to delete, remove or retire an agent."
metadata:
  openclaw:
    emoji: "\U0001F5D1"
    always: false
---

# Deleting an agent

`agent_delete` is the ONLY sanctioned way to remove an agent -- never
edit openclaw.json by hand. It is confirm-locked: the first call (no
`confirm`) changes nothing and returns a preview of what will be
removed, what stays, and what breaks; execute by calling again with
`confirm: "<agentId>"`.

The tool does the full registration teardown (config entry + a deletion
tombstone so nothing resurrects it, security group + credentials unlink,
registry + profile, sandbox uid deprovision for jailed agents). What it
deliberately does NOT do -- **your follow-ups, run them in the same
pass**:

1. **Team roster.** For a trusted internal agent, if the instance runs teams, load `team-management` and remove the agent from its owning team skill's roster (the same two-level rule as registration; the roster is the half that survives deletion and must be edited). Sandboxed agents have no team entry to remove.
2. **Channel bindings.** The preview lists bindings routed at the agent
   -- those chats go silently dead (fail closed) until re-bound.
   Re-bind or remove them.
3. **Cron jobs.** Jobs pinned to the agent keep firing as the DEFAULT
   agent with owner tooling -- delete or repoint every job the preview
   lists.
4. **Data.** The workspace, session transcripts, and memory systems
   stay on disk (listed in the response). Trash, archive, or keep --
   operator's call. Memory systems keep working standalone; reassign
   their access via the Memories page if another agent should own them.

Refused: `main`, the default agent, and core-provisioned agents (boot
re-creates those -- disable or repurpose them instead).

**Confirming a sandbox deprovision.** `agent_delete` reports its
`sandbox_deprovision` step as `ok: true` with "attempted (best-effort) -- verify
with `sandbox-agent check`", so the step's own `ok` is not proof. Verify by
ABSENCE instead, and prefer the checks that carry no path:

- `getent passwd oc-<agentId>` returns nothing -- the jail uid is the identity,
  and this reads the user database, not a directory.
- The check reports *no* `type: "agent"` finding naming the agent. A lingering
  tenant-wide `gateway`/`global` finding is unrelated and does not mean the
  deprovision failed (2026-08-18: reported as a failure on exactly this mistake,
  when the uid had in fact been removed cleanly).

**Do not hardcode the home or the key directory to check them.** Neither is at
the same place on every instance -- a k8s tenant's state lives under
`OPENCLAW_STATE_DIR` where a bare-metal install uses `~/.openclaw`, and the
gateway user is not the same account either. Take the home from the sixth field
of the passwd entry you just looked up, and let `sandbox-agent` resolve its own
key directory rather than naming one.

**Recreating an agent under a name you just deleted.** Deletion leaves the
workspace and memory systems on disk on purpose, and the old Space folder still
sits at `<agent-ws>/memory`. `memory_system_create` reads that folder as proof
the agent already holds a primary, so the rebuild is REFUSED --
`shared_owner_not_allowed`, "already has an in-workspace primary Memory Space",
before any file is written. It is not a seeding or naming problem and a fresh
slug does not dodge it: clear the leftover Space first (trash it, or delete the
workspace), then create.

