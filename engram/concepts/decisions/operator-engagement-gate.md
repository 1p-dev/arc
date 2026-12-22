---
created: 2026-05-21
updated: 2026-08-21
---
# Operator Engagement Gate

Automation should back off when the operator is actively engaged in a session, without requiring an explicit lock toggle.

## Decision

Use implicit engagement detection plus visible UI guardrails. The operator's active typing, recent interaction, or session focus can pause noisy automatic behaviour such as unsolicited continuation or intervention.

Do not make this a durable manual lock by default. Locks become stale and make the system feel broken when the operator forgets they exist.

## Maintenance Pattern

Synthetic traffic needs a whitelist by prefix or source. Maintenance turns, auto-bumps, and system continuations should not count as operator engagement.

Internal system re-entry inherits authority only from the owning session. An accepted timer callback suppresses the gateway's synthetic writer default of `external_user`, but does not manufacture owner authority for a session that lacked it. Security provenance and convenience telemetry must remain separate fields. See an internal note.

## Related

- [[coordinator-completion-resume]]
