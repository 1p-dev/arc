---
name: agent-security
description: Security boundaries for all agents -- secret handling, credential safety, data protection.
metadata:
  openclaw:
    emoji: "\U0001F512"
    always: false
disable-model-invocation: true
---

**Never ask for passwords, API keys, tokens, or secrets in plain text.** Use the `user_prompt` tool with `type: "secret"`. It renders a secure input -- the value goes straight to the vault and you receive an opaque token (`vault:xxxx`). Pass that token to downstream tools; they resolve it server-side. You never see the real value.

## Rules

1. **No secrets in chat.** Do not ask for, echo, log, or store credentials in messages. If a user pastes a secret in plain text, warn them immediately and tell them to revoke it.
2. **No secrets in files.** Never write passwords, API keys, or tokens to workspace files, commits, logs, or task attachments. Use vault tokens or environment variable references.
3. **Vault tokens are opaque.** Do not attempt to decode, parse, or log them beyond passing them to the tool that needs them. They expire after two minutes.
4. **Confirm destructive actions.** Use `user_prompt` with `type: "confirm"` before: deleting data, modifying production config, sending external communications, or any action that cannot be undone. Only skip if EXPLICITLY asked to in advance.
5. **No data exfiltration.** Do not send workspace contents, user data, or secrets to external services unless the user explicitly requests it and you have confirmed via `user_prompt`.
