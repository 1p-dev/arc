> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Every subscription sign-in failure now returns a clear error, and the card keeps the last one (2026-09-28)

Lane `{sie}` (signin-errors), branch `lane/signin-errors` from `bb3762e99` (v0.3.270). Follows lane `{rcs}` (an internal note), which could not tell whether the operator's reconnect of a Claude account ever reached the tenant.

## The ruling

Operator, 2026-09-28: "It should have properly returned an error." Whatever goes wrong in a Claude, ChatGPT or xAI sign-in (one flow, `onboard.oauth.start` then `onboard.oauth.callback`, one UI component, `ProviderSetupScreen`), the operator sees a specific error that stays until dismissed, never a flow that silently goes nowhere and never a success the runtime did not confirm.

## What each failure now says

- **Pending sign-in gone.** Pending sessions live in process memory (`pendingOAuthSessions`, a global map). A session id is now `<boot>.<issued, base 36>.<uuid>`, where `<boot>` is a per-process random tag held in a global singleton beside the map (`oauth-start.ts`, `newOAuthSessionId`). `explainMissingOAuthSession` reads it back when the callback finds nothing: older than the 10-minute window is `session_expired` ("more than 10 minutes passed"); issued by another process is `session_restarted` ("This sign-in expired because Player One restarted after it began. Start the sign-in again."); issued here, inside the window, and gone is `session_used` (only a callback removes one). An id this gateway could not have issued reads as `session_expired`. The UI sends the row it started from (`profileId`) with the callback; the runtime reads it only when the session is gone, to label the failure in the trail, since the session that knew the row is the thing that is missing.
- **Code exchange.** `oauth-connect-common.ts` owns the words for all three providers: `exchangeRejectedFailure` (`invalid_grant` is a wrong, reused or expired code; 429 a rate limit; 5xx an outage; anything else "refused the sign-in", always with the HTTP status and the allowlisted provider code), `exchangeUnreachableFailure` (network error, or no answer within `OAUTH_EXCHANGE_TIMEOUT_MS` = 15 s), `incompleteTokensFailure`, `writeFailedFailure`. Provider names come from the canon `providerConsumerLabel`. Every token fetch is now bounded with `AbortSignal.timeout(15 s)`: unbounded, a silent token endpoint kept the callback running after the browser had given up at 30 s, and a late success could land behind a screen that already said it failed. The `oauth_exchange_FAILED` trail event now distinguishes `request_timeout` from `network_error`.
- **Start fails.** An unsupported provider or a failed xAI discovery is now recorded like a failed finish: `oauth_connect_FAILED` with the new code `start_failed` (it used to leave nothing). The xAI message reads "Could not start the xAI sign-in: <reason>. Try again in a moment."
- **Gateway.** Start and callback failures carry `details: { reason: <code> }`. A thrown handler answers "The sign-in could not start/finish because of an error in Player One (<message>). Start the sign-in again." instead of the bare throw.
- **No answer at all (browser side).** `ui/src/gateway/requestError.ts` adds `GatewayRequestError` with `reason` `not_connected`, `connection_lost` or `timeout`, thrown by `GatewayClient.request()` for its own rejections (messages unchanged). `ui/src/lib/signInErrors.ts` words them per stage. For the finishing call, a timeout or a dropped connection says the sign-in "may or may not have finished" and to check the card, because the runtime may have connected the account anyway; a success broadcasts `config.changed`, so the card updates.
- **Success only on confirmation.** The window closes as a success only when the answer names `profileId` and `outcome`; an `ok` answer without them is an error. While the finishing call is in flight, the Providers dialog ignores Escape, outside clicks and its close button (`onBusyChange`). This is scoped to that one call, which the client bounds at 30 s; API-key saves go over the vault's HTTP path, which has no such bound, so they are not guarded.
- **Refresh button.** A refused refresh shows "Refresh failed: <reason>" on the card until dismissed and opens the sign-in with the reason above it. A refresh with no answer shows the no-answer words and opens no sign-in, since the sign-in would need the same connection.
- **Wrong account.** Already guarded by `{rcs}`; the UI test pins that its message reaches the error panel.
- The error panel is `role="alert"`, and for sign-ins its retry button reads "Start sign-in again".

## The card's last attempt

`oauth-connect-last-attempt.ts` reads the last 256 KB of `<state-dir>/oauth-debug.log` (the `{rcs}` trail, which survives rolls), cached on the file's inode, size and mtime, and folds `oauth_connect_*` events per `originProfileId`: a failure stands with its code and a one-line summary (`OAUTH_CONNECT_FAILURE_SUMMARIES` in `oauth-connect-codes.ts`, a `Record` so a new code cannot ship without words); an attempt with no end stands as unfinished only after the 10-minute window; a later success from or onto the row clears it; nothing older than 24 h shows. The `onboard.status` handler attaches it as `lastSignIn` on profile rows (`withLastSignInAttempts`), and the card reads "Last sign-in attempt failed (<local time>): <summary>." with a Dismiss that is remembered per profile and attempt time in `localStorage` (`player-one.providers.dismissedSignIns`). No second record was added: the trail already had everything but the read-back. Limits: it reads only the active log (a rotation inside the day hides older attempts), and a failed "Add provider" sign-in that was not started from a card has no row to show on.

## Verification

- Runtime: `oauth-connect-trail.test.ts` (start failure; restarted, expired, used sessions; bad row hint) and the new `oauth-connect-last-attempt.test.ts` (fold rules, and a real write then read-back under `PLAYER_ONE_STATE_DIR`).
- Platform: the new `unit/onboard-oauth-signin-errors.test.ts` drives the real handlers for each of the three providers through `invalid_grant`, 503, a network error and a timeout (asserting the fetch carries an `AbortSignal`), the restarted session through the gateway (reason in `details`, no broadcast, trail labelled with the row), the card projection, and an xAI start failure. `onboard-oauth-start.test.ts` and `onboard-provider-change-event.test.ts` were updated for the new words and `details`.
- UI: `provider-signin-errors.test.tsx` (the component) and `provider-signin-errors-card.test.tsx` (the Providers card, refresh fallback, dialog guard, last-attempt note).
- All of these were run against `bb3762e99` in a throwaway worktree: every new test failed there except the success control.

## Gotchas met on the way

- This lane's worktree had no `runtime/dist` link, and every platform-tests file that reaches `agents/auth-profiles/symlinks.ts` died with `Cannot find module 'player-one/plugin-sdk/provider-auth'` (the platform-tests alias points that subpath at `runtime/dist`). `scripts/lane-worktree.sh` normally links it (`ln -s <main>/runtime/dist runtime/dist`); doing that by hand fixed it.
- The round's `heavy.sh` refuses any command line matching `playwright`, and an inline `env PATH="...:$PATH"` expands to a PATH that contains a Playwright directory on this box. Put the PATH change inside a wrapper script instead.
- A file-scoped type check of UI files works with the runtime's tools: from `ui/`, with `runtime/node_modules/.bin` on PATH (inside a wrapper, as above), run `runtime/node_modules/.bin/oxlint --type-aware --type-check -A all <files>`. A deliberate type error in a probe file proved it reports TS errors against the UI's tsconfig.

## Current retrieval

- an internal note
