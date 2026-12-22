---
created: 2026-05-20
updated: 2026-05-20
---
# node:sqlite Bindings

`node:sqlite` rejects `undefined` binding values. Coerce optional values at the binding boundary before the statement runs.

## Rule

Use `null` for SQL nulls and omit fields that should not be bound. Do not let `undefined` leak into SQLite parameter arrays or named bindings.

## Diagnostic Pattern

Errors that reach the LLM can mask their own cause. A generic tool failure may look like an agent logic issue, a silent exit, or a missing prompt instruction while the real bug is a low-level database binding exception.

When a tool unexpectedly ends without useful model-visible detail, inspect the server log around the exact tool call before adding prompt rules.

## Related

- [[flowdown-compiler-hardening]]
