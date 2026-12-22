# Diagnosing codex / xAI "auth failing" in the providers page (dev-host, 2026-06-25)

## Correction, 2026-07-15

The original Codex conclusion below was wrong. A ChatGPT subscription OAuth
token can be valid for Codex dispatch without carrying the OpenAI Platform
`api.model.read` scope. The manual refresh path exchanged and rotated the
credential successfully, then tested the new access token against
`https://api.openai.com/v1/models`. Its 403 discarded the only usable rotated
credential and retained the now-invalid old refresh token.

The token endpoint response is the authority for refresh. Do not validate a
ChatGPT subscription credential against a Platform API scope, and never discard
a rotated refresh credential after a secondary probe. Full regression history
and verification: `engram/inbox/2026-07-15-chatgpt-oauth-reload-and-pre-prompt-fallback-regressions.md`.

The original observation that provider-page refresh errors are distinct from
dispatch failures remains useful. The account-role diagnosis does not.

## Original diagnosis, superseded where noted

Symptom: ChatGPT (`openai-codex`) and xAI both showed as failing to authenticate in
Settings -> Providers, but dispatch actually worked. Findings (this thread was forked to a
separate agent, but the diagnostic is reusable):

- **codex**: `onboard.oauth.refresh` returned HTTP 403 "insufficient permissions ...
  Missing scopes: api.model.read" on the post-refresh token validation. The
  original diagnosis treated this as an account/org/project role issue. That
  interpretation is superseded by the correction above: the validation endpoint
  was incompatible with a valid ChatGPT subscription token and the refresh path
  was destructive.
- **xAI**: `onboard.oauth.refresh` returned "No refresh config for provider: xai", which is
  benign/expected. xAI refreshes through its own provider path, not the generic refresh
  RPC; its token was valid the whole time.
- Both errors surfaced together in the providers-page bulk refresh, so they looked like a
  joint auth failure. Clearing codex turned the page green; xAI was never actually broken.

Lesson: providers-page refresh/validation errors are not the same as dispatch
failures. A Codex 403 for `api.model.read` does not establish an account-role
problem. An xAI "no refresh config" was expected on the generic RPC at the time
of this diagnostic and did not prove that dispatch was broken.

Related: an internal note.
