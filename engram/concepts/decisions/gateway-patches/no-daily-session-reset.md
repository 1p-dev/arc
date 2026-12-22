# Default sessions to no automatic reset (stop daily-resetting persistent chats)

**Patches (earlier fork)**: `[patch] session: stop daily-resetting persistent chats by default`; `[patch] session: only rotate a content-bearing chat on an explicit reset` (hardening below).

## Problem

Player One's default session reset policy is **daily at 04:00 local**
(`DEFAULT_RESET_MODE = "daily"`, `DEFAULT_RESET_AT_HOUR = 4` in
`src/config/sessions/reset.ts`). A session resolves to `resetType: "direct"` for
webchat, and with no explicit `session.reset` config the daily policy applies.

`evaluateSessionFreshness` marks a session **stale** when
`updatedAt < today's 04:00`. On the next inbound message, `initSessionState`
(`src/auto-reply/reply/session.ts`) takes the `!freshEntry` branch: it mints a
new `sessionId`, archives the old transcript to `<id>.jsonl.reset.<ts>`, and
starts an empty session. So **reopening a webchat chat from a previous day and
sending any message wiped it** — the chat opened blank (the conversation was in
the `.reset` archive, detached from the URL). This is correct for a
messaging-bot DM that should reset daily, but wrong for the Player One webchat UI,
where named chats are expected to persist across days.

Confirmed on dev-host: most webchat transcripts that *were* used within the same day
survived, but any chat returned to on a later day rotated on the next message;
38 multi-day transcripts that happened to stay same-day-active survived, which
is why it looked intermittent.

## Fix

Change `DEFAULT_RESET_MODE` from `"daily"` to `"idle"`. Combined with
`DEFAULT_IDLE_MINUTES = 0` and `evaluateSessionFreshness` only expiring when
`idleMinutes > 0`, an **unconfigured session is always fresh** and is never
archived-and-rotated on staleness. One-line behaviour change; no schema change
(the `mode` enum already includes `idle`).

Sessions still rotate on the explicit triggers `/new`, `/reset`, `/clear`.
Operators who want time-based rollover can still set `session.reset.mode =
"daily"` (or `"idle"` with `idleMinutes > 0`), per type via `resetByType`, or
per channel via `resetByChannel`.

## Files

| File | Change |
|---|---|
| `src/config/sessions/reset.ts` | `DEFAULT_RESET_MODE: "daily"` -> `"idle"` (+ comment). |
| `src/config/sessions/sessions.test.ts` | `resolveSessionResetPolicy` default test now asserts idle/0 (no auto-reset); the dm-fallback test asserts the new default. |
| `src/auto-reply/reply/session.test.ts` | Daily-reset mechanism tests now configure an explicit `reset.mode = "daily"`; added a test asserting the new no-auto-reset default; the resetByType-scoping test asserts the new default for uncovered types. |

## Hardening

Removing the daily default is necessary but not sufficient: a misconfigured
reset policy, a `model_change`-rooted transcript, or a future regression could
still drive `initSessionState` down the rotation branch and blank a real chat.
So `initSessionState` (`src/auto-reply/reply/session.ts`) now **refuses to
archive-and-rotate a session that already holds real conversation content unless
the reset was explicitly triggered** (`/new`, `/reset`, `/clear` ->
`resetTriggered`). A staleness/idle/daily policy may still rotate an empty or
directive-only stub, but it can never silently wipe a chat with content.

Content is inferred from recorded usage on the session entry
(`totalTokens`/`inputTokens` > 0), which stays 0 for a fresh session or a stub —
cheap, no transcript read in the hot path. The rotation also logs a warning when
it keeps a stale content session, so the decision is auditable. Net effect:
**"start a new chat" is an explicit action**, and persistent webchat/UI
conversations are protected against every accidental reset path.

## What this does NOT do

- Does not touch the explicit reset triggers (`/new`, `/reset`, `/clear`) or the
  configured reset policies (`session.reset` / `resetByType` / `resetByChannel`).
- Does not address the in-memory `resetLeaf()` orphan-repair paths
  (`attempt.ts`, `btw.ts`, `transcript-rewrite.ts`). Those drop a lone orphaned
  trailing user message and do not archive or rotate the session; they are a
  separate concern (tracked as a `parentId:null` hardening follow-up).

## On upstream rebase

If upstream changes the default reset mode or the freshness evaluation, re-apply
the `"idle"` default in `reset.ts` and keep the test expectations. If upstream
adds an explicit "off"/"none"/"manual" reset mode, prefer that over `idle/0` and
default to it.
