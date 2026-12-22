# A sign-in that fails transiently for a day is reported once (#14 ruling, 2026-10-19)

Lane `lane/issue-14-notice`, commit `835915b295`, on main after `ff93754966`. Not yet pushed or on dev-host.

## The ruling

The operator ruled on the two questions #14 left open. A bare 400 or 401 from a token endpoint stays transient: only a canon dead-credential code, or a status a provider documents as a dead credential when the body names no code, is terminal. Transient failures keep retrying on the hourly backoff (1, 5, 25, 60 minutes, then hourly). But once a credential has failed transiently for 24 hours the operator is told, once per run of failures, so a login that is dead without the provider saying so does not sit unnoticed.

## How it works

The auth-profiles failure state (`usageStats[profileId].oauthRefreshFailure`) gained two optional fields: `firstFailedAt`, when the current run of failures for this credential began, and `transientNoticeAt`, when the operator was told. `computeOAuthRefreshFailureState` (`runtime/src/agents/auth-profiles/oauth-refresh-failure.ts`) keeps the run for the same credential, starts a new one for a new credential, and records the notice at the first transient failure at least a day into the run. The in-flight checkpoint carries the run through each attempt. Because the notice time is in the same store write, a restart neither repeats the notice nor forgets the run. A success clears the state; a reconnect brings a new credential. A state an older build wrote has no `firstFailedAt` and counts from its last failure, so the first notice after the upgrade can come late, never early.

`oauth-transient-streak.ts` owns the 24-hour threshold and the decision, announces the event beside the terminal one at the two places exchange failures are persisted, and logs `evt=oauth-refresh-failing-for-a-day` once (provider, profile, run start, attempt count). `runtime/src/gateway/provider-terminal-notices.ts` delivers it like the terminal notice: a `connection-status` entry on the main session, severity warn, `data.status: "failed"` (the existing UI card renders it as "<account> connection failed"), rollup key `provider-auth:<profileId>` so a later terminal card replaces it, idempotency key `provider-transient:<profileId>:<hash16>:<firstFailedAt>`.

## Verifying live

Waiting a day on dev-host is impractical; the end-to-end test in `oauth-transient-streak.test.ts` drives the real store-backed coordinator through it with a fake clock. On a live instance a notice shows as the log line above and a "connection failed" card on the main session reading "<account> has not been able to refresh its sign-in for 24 hours ...". The stored state shows `firstFailedAt` and, once notified, `transientNoticeAt`.
