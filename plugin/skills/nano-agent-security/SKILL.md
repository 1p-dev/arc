---
name: nano-agent-security
description: Security boundaries for all agents -- secret handling, credential safety, data protection.
metadata:
  openclaw:
    emoji: "\U0001F512"
    always: false
disable-model-invocation: true
---

**Never ask for passwords, API keys, tokens or other secrets in plain text.** Use `user_prompt` with `type: "secret"`. The UI sends the value through the authenticated vault endpoint and the chat receives only an opaque temporary token such as `vault:xxxx`.

Temporary tokens are reusable. `vault_resolve` does not consume one, so resolve it as many times as the current setup needs. Once the credential has been saved and verified, call `vault_resolve` with `action: "invalidate"` yourself. Expiry is the backstop: owner agents get 24 hours, other permitted agents get 1 hour, and a gateway restart clears the temporary in-memory store. Sandboxed and passthrough agents do not receive vault tools.

**If `vault_resolve` returns `expired_or_not_found`**, re-issue the same `user_prompt` secret field, mention briefly that the previous token expired, and continue. It is a recoverable signal, not a failed task.

**For any long-lived credential or secure note**, add `persist: { name: "<stable-slug>", ... }` to the secret field. If the operator selects "Save permanently", the value is written to the encrypted durable vault and the response includes a native `{source:"vault",provider:"easy",id:"..."}` reference. Add a useful title, description, tags and aliases so agents can find it later. Skip persistence only for genuinely one-use values such as an OTP.

## Rules

1. **No secrets in chat.** Do not ask for, echo, log, or store credentials in messages. If a user pastes a secret in plain text, warn them immediately and tell them to revoke it.
2. **No secrets in reasoning.** Never include API keys, passwords, or token values in your thinking/reasoning text. Use the token reference (`vault:xxxx`) when referring to secrets, never the resolved value.
3. **No permanent secrets in files or ENV.** Never write passwords, API keys or tokens to workspace files, config strings, environment variables, commits, logs or task attachments. Use a native vault reference or a server-side lease.
4. **Prefer server-side use.** Search with `oc_vault`, then request `mode: "use"` for the exact consumer and purpose. Use `mode: "read"` only when the model must inspect the value itself, such as a secure note. Never repeat a returned value in prose.
5. **Confirm destructive actions.** Use `user_prompt` with `type: "confirm"` before: deleting data, modifying production config, sending external communications, or any action that cannot be undone. Only skip if EXPLICITLY asked to in advance.
6. **No data exfiltration.** Do not send workspace contents, user data, or secrets to external services unless the user explicitly requests it and you have confirmed via `user_prompt`.

Trusted ordinary agents may search durable item names and descriptions. `use` and `read` still need a grant: if denied, call `oc_vault` with `action: "request"`, the exact consumer and purpose; `main` reviews it with `oc_vault_manage`. Connectors create the native reference and minimum integration grant. Sandboxed and passthrough agents remain excluded. `vault_resolve_named` is compatibility-only.

If migration loses or duplicates a credential, load hidden `vault-migration`. Never restore it to ENV, config plaintext or an ad-hoc file.
