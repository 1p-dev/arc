# Chat UI ENV masking for lower and mixed-case names (T-1213, 14 Dec 2026)

Follow-up from the third review of #1332. `runtime/src/canon/token-shapes.ts` holds `CONTEXT_REDACT_PATTERNS` (which runtime `logging/redact.ts` compiles with `/gi`), while `ui/src/components/assistant-ui/thread/utils.ts` previously compiled the ENV-assignment pattern case-sensitively (`g`) so prose such as `Primary key: id` and `Password: required for login` stayed readable. That left short values unmasked after lower or mixed-case env and YAML names (`api_key=…`, `password=…`, `openai_api_key: …`, `export api_key="…"`).

## Fix and traps

- **Encode the UI narrowing in regexes derived from the canon, not in the replace callback:** compiling the canon ENV pattern broadly with `/gi` and skipping prose in the `replace` callback fails on `"Key: api_key=…"` or `"Password: password=…"`, because the first match consumes the trailing assignment as the value of `Key:` or `Password:`, skips it as prose, and advances `lastIndex` past the real assignment. `compileUiContextPatterns` in `ui/src/components/assistant-ui/thread/utils.ts` instead derives three regexes from `CONTEXT_REDACT_PATTERNS`'s ENV entry: all-uppercase names (`g`), lower/mixed-case names containing `_` (`gi`, for YAML and `.env`), and lower/mixed-case names immediately followed by `=` with no preceding whitespace (`gi`). `runtime/src/canon/token-shapes.ts` stays unchanged.
- **Exempt plain agent session keys in UI context masking (`isSessionKeyValue`):** once tight `=` matches lower/mixed-case names, `sessionKey=agent:main:…` matches the ENV rule. Mirroring `runtime/src/logging/redact.ts`'s `isSessionKeyValue` in `ui/src/components/assistant-ui/thread/utils.ts` keeps plain `agent:<id>:<rest>` addresses readable in step 1 while steps 2 and 4 still mask real secrets glued onto a session-key prefix (`sessionKey=agent:main:sk-…`).

## Verification

Unit coverage in `ui/src/test/mask-secrets.test.ts` (including red-at-base proof), UI typecheck (`npm --prefix ui run typecheck`), UI lint (`npm --prefix ui run lint`), and before/after real Chromium screenshots of chat lines rendered through `Thread`/`SmartText`.

## Curation follow-up

Related known Engram nodes: concept `user-prompt`; the event for 22 May 2026.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
