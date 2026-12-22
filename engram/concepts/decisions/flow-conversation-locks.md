---
created: 2026-05-11
updated: 2026-05-11
---
# Flow Conversation Locks

Flow artifacts can temporarily muzzle the main agent on a specific channel conversation while the flow is waiting for an operator reply. Locks are opt-in and belong to outbound `channel_send` calls that pass `awaitReply: true` or `lock: true`.

## Current Design

- Locks live in SQLite table `flow_conversation_locks`, keyed by channel, account id, and conversation id, with a 4 hour TTL.
- Acquiring a lock also creates a Player One conversation binding with source `flow-conversation-lock`, so future inbounds route to the plugin's `inbound_claim` hook.
- `inbound_claim` checks the lock and returns handled when locked, so the main agent never sees the message.
- Store bare chat ids in bindings because Player One resolves them bare; lock lookup can tolerate channel-prefixed ids.
- Plain notifications, echoes, one-shot forwards, and auto-replies should pass `awaitReply: false`.

## Release Paths

All release paths should also unbind the Player One conversation binding:

- Inbound matched a flow subscription and was consumed.
- Operator calls `flow.conversation-locks.clear`.
- TTL expiry on next lock-table read.
- Explicit clear by run id or conversation.

For multi-turn dialogue, each ask reacquires a fresh lock and each consumed reply releases it.

## Dead Ends

Do not repeat these approaches:

- Monkey-patching public channel send methods. Channel adapters can bypass those through direct provider API calls.
- Adding broad `before_channel_send` hooks to Player One. It became callsite whack-a-mole.
- Prompting the main agent to stay quiet. It is not deterministic.
- Auto-locking every `channel_send`. That muzzles the operator's agent after ordinary notification flows.

## Debugging Pattern

Write-scope gateway RPCs should be driven through `openclaw-test` with a paired Ed25519 device identity, not `tests/debug/ws-rpc.cjs`, because the shared CLI token may only have read scope.

## History

- 2026-05-11: Opt-in lock design, binding capture, clear RPCs, inbound consume release, and live dev-host test captured.
