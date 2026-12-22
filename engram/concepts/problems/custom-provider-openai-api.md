---
created: 2026-05-13
updated: 2026-05-13
---
# Custom OpenAI-Compatible Provider Contract

Custom OpenAI-compatible model providers must save enough config for Player One's resolver, not just enough for a model-list request.

## Contract

Each OpenAI-compatible custom provider needs:

- `api: "openai-completions"` unless a different transport adapter is deliberately selected.
- A non-empty `apiKey`, even for local servers that ignore the bearer token.
- A `baseUrl` ending in `/v1` for OpenAI-compatible adapters. Ollama uses the bare host with `api: "ollama"`.

Without `api`, the runtime has no transport adapter. Without a non-empty key, auth resolution fails even when the server does not enforce auth.

## UI Rule

The setup form should normalise pasted URLs, compose test URLs deterministically, set the adapter explicitly, and default a harmless local key when the operator leaves the key blank for a local OpenAI-compatible provider.

Do not hand-edit provider config while an old setup UI tab is open; a stale form save can overwrite the fixed fields.

## History

- 2026-05-13: Captured after the custom provider UI saved entries that could list models but could not route chat completions.
