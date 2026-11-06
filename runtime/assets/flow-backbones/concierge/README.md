# Concierge backbone (agent shape)

The shared, pre-written runtime substrate for **agent-shape** flows (v6). The
operator's agent owns the control loop; this artifact is the durable plumbing:
it sends the agent's messages to contacts on their channel, awaits replies,
correlates them, and surfaces each reply into the operator's session as an
`[[e:inbound-flow-message]]` turn. It authors no content — it delivers what the
agent wrote, and holds per-campaign state across calls and restarts.

An agent flow does not compile its own artifact. It **instantiates this
backbone**: the charter (a `shape: agent` FLOW.md — goal + playbook + the skills
and contacts it needs) is wired onto this artifact as config. See
`private-repo/1p/plans/flowdown-v6/sections/05-shape-agent.md` and `private-repo/1p/plans/concierge/PLAN.md`.

## Files

- `artifact.mjs` — the backbone. Actions (`start` / `send` / `status` / `close`)
  are direct calls from the driving agent; partner replies arrive as resume runs.
  No operator config is baked in: the email sending account comes from
  `FLOWDOWN_EMAIL_ACCOUNT` (charter binding), falling back to the workspace
  default at send time.
- `FLOW.md` — the charter template (declares `## Shape` `agent`).
- `manifest.json` — entry-point schema + smoke run; `shape: "agent"`.

## Status

Proven live end to end (email): single campaign, parallel isolation (no
cross-talk), and restart recovery — see `platform-tests/concierge-*.mjs` and
`private-repo/1p/plans/concierge/PLAN.md`. The telegram path correlates by sender and uses
the conversation-lock muzzle (`askHuman` honours `lock`).

## Provenance

Generalised from the proven build in `.local/tmp/concierge-build/` (gitignored,
deployed to mai). The one operator-specific value (the email account) was lifted
out to config so this template carries no PII.
