---
created: 2026-05-15
updated: 2026-05-15
---
# Email Channel Inbound Pipeline Gotchas

Real inbound email testing exposed several independent bugs that can look like one dedupe or trigger issue.

## IMAP Monitor Rules

- Mark processed messages as `\Seen` so restarts do not replay the unseen backlog.
- Buffer the full FETCH result before calling handlers or issuing STORE commands; some IMAP servers abort an active FETCH when STORE interleaves.
- Register the EXISTS listener before the initial drain, then serialise drains with a re-entrancy guard and pending-drain follow-up.

## Pipeline Rules

- Drop self-loop messages before dedupe when an outbound reply returns to the same monitored inbox through forwarding.
- Treat rejects, bounces, security drops, and self-loop drops as successfully processed for marking seen.
- Do not alert the operator for routine self-loop prevention.

## Artifact Input Shape

Channel-message artifacts should unwrap inbound payloads defensively. Email subjects may live in a header prefix inside message text rather than a `subject` field. Prefer a multi-candidate normalisation helper that scans the observed wrapper shapes and then parses header-style text if needed.

## Testing Notes

Fake IMAP clients can mask wire-protocol semantics. Live IMAP or a protocol-faithful test is needed for FETCH/STORE and EXISTS race behaviour.

## History

- 2026-05-15: Captured after real email flow testing found self-loop, seen-flag, FETCH/STORE, EXISTS-race, and inbound-shape bugs.
