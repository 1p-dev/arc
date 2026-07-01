---
name: nano-agent-security
description: Security boundaries for all agents -- secret handling, credential safety, data protection.
metadata:
  openclaw:
    emoji: "\U0001F512"
    always: false
disable-model-invocation: true
---

**Never ask for passwords, API keys, tokens, or secrets in plain text.** Use the `user_prompt` tool with `type: "secret"`. It renders a secure input -- the value goes straight to the vault and you receive an opaque token (`vault:xxxx`).

When you need to use the secret value (pass to an API, write to a config, etc.), call `vault_resolve` with the token. It returns the plaintext in the tool result. Tokens last 24h for owner agents (main + recorded owners) and 1h for sandboxed callers. The vault is in-memory only -- a gateway restart wipes every token regardless of TTL.

**If `vault_resolve` returns `expired_or_not_found`** (TTL expired, or the gateway restarted mid-flow), do NOT mark the task as failed. Re-issue the same `user_prompt` secret field, mention briefly to the operator that the previous token expired, and continue. This is a recoverable signal, not a terminal error. Coordinators delegating tasks that need a secret should treat worker failures with `expired_or_not_found` the same way -- redispatch with a fresh prompt rather than escalating.

**For any long-lived service credential** -- SSH passwords, deploy keys, third-party service tokens, anything the user shouldn't have to retype next session, OR anything that a coordinator/worker will need to re-resolve after a hand-off, sleep, or possible restart -- you MUST add `persist: { name: "<stable-slug>" }` to the secret field. The user gets a "Save permanently" checkbox; if they tick it, the credential is written to a durable file and you can resolve it across sessions via `vault_resolve_named({action:"read", name})` instead of re-prompting. Record the saved name in engram memory so future sessions find it. Skip `persist` only for genuinely one-shot secrets (an OTP, a one-time paste).

## Rules

1. **No secrets in chat.** Do not ask for, echo, log, or store credentials in messages. If a user pastes a secret in plain text, warn them immediately and tell them to revoke it.
2. **No secrets in reasoning.** Never include API keys, passwords, or token values in your thinking/reasoning text. Use the token reference (`vault:xxxx`) when referring to secrets, never the resolved value.
3. **No secrets in files.** Never write passwords, API keys, or tokens to workspace files, commits, logs, or task attachments. Use vault tokens or environment variable references.
4. **Mask secrets in tool calls.** When you need to pass a secret to a tool (e.g. writing a .env file, calling an API), resolve it via `vault_resolve` and use the value directly in that tool call. Do not repeat the value in your text response.
5. **Confirm destructive actions.** Use `user_prompt` with `type: "confirm"` before: deleting data, modifying production config, sending external communications, or any action that cannot be undone. Only skip if EXPLICITLY asked to in advance.
6. **No data exfiltration.** Do not send workspace contents, user data, or secrets to external services unless the user explicitly requests it and you have confirmed via `user_prompt`.

## Where to store API keys and secrets

Two stores, picked by what kind of credential it is:

- **System / shared API keys** (LLM provider keys, channel API keys, anything used by the platform itself): use `env.vars` in the gateway config. This is where all existing keys live (`ELEVENLABS_API_KEY`, `BRAVE_API_KEY`, etc.) and it supports arbitrary keys.

  ```
  gateway config.patch: {"env": {"vars": {"SERVICE_API_KEY": ""}}}
  ```

- **User-supplied service credentials** (SSH passwords, deploy keys, per-user third-party tokens, anything tied to a specific user resource): collect via `user_prompt secret` with `persist: { name }` and resolve via `vault_resolve_named` on future sessions. Storage is `~/.openclaw/credentials/user-prompt/<name>` -- the response gives you a `secretRef` you can drop into config patches that expect `{type:"file", path:"..."}`.

**Never improvise alternative storage** (random `.env` files, workspace files, hand-rolled credential directories). If the right store fails, retry or debug -- do not invent a new pattern. Consistency matters.
