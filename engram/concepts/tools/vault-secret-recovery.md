---
created: 2026-05-13
updated: 2026-05-13
---
# Vault Secret Recovery

The in-memory vault is a chat-redaction layer, not durable secret storage. Plaintext from `user_prompt` secret fields is exchanged for an opaque token, resolved server-side, and lost on gateway restart regardless of TTL.

## TTLs

Owner-visible vault tokens last longer than sandbox tokens, but TTL only covers a live process. Use persistent named secrets for anything a coordinator or worker may need after a handoff, sleep, restart, or future session.

## Agent Contract

When `vault_resolve` returns `expired_or_not_found`, re-issue the same `user_prompt` secret field, briefly explain that the previous token expired, and continue. Do not fail a task or job for token expiry alone.

For long-lived credentials, default to `persist: { name }` unless the value is genuinely one-shot, such as an OTP.

## History

- 2026-05-13: TTLs were increased and recovery instructions were added to skills and the tool error payload.
